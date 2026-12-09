import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as tick } from "node:timers/promises";
import { harness, ownMode, sample, plan, confirmed } from "./harness.mjs";
import { mountPanel } from "./panel-page.mjs";

async function openPage(t, h, beforeReply = async () => {}) {
  let peer,
    env,
    revision = 0;
  const send = (type, data) => peer.postMessage({ ...env, type, ...data });
  const paint = () =>
    send("guiState", {
      surfaceId: "acceptance-sheet",
      stateRevision: ++revision,
      state: h.sheet(),
    });
  const page = await mountPanel((msg, port) => {
    env = {
      protocol: msg.protocol,
      version: msg.version,
      instanceId: msg.instanceId,
      channel: msg.channel,
    };
    peer = port;
    peer.on("message", async (m) => {
      if (m.type === "guiSubscribe") {
        send("hostAppearance", { theme: "dark", locale: "zh-CN" });
        paint();
      }
      if (m.type === "guiCall") {
        try {
          const data = await h.act(m.method, m.params);
          await beforeReply(m, data);
          paint();
          send("guiCallResult", {
            requestId: m.requestId,
            result: { status: "called", outcome: "ok", data },
          });
        } catch (e) {
          send("guiCallResult", {
            requestId: m.requestId,
            result: { status: "called", outcome: "error", message: e.message },
          });
        }
      }
    });
  });
  t.after(() => {
    page.close();
    peer?.close();
  });
  return { ...page, paint, send };
}

test("the list width cap does not constrain detail content or expanded receipts", async (t) => {
  const h = harness({ mode: ownMode });
  await confirmed(h);
  await h.start();
  await h.end();
  const { d, w, until } = await openPage(t, h);
  const style = d.createElement("style");
  style.textContent = await readFile(new URL("../ui/style.css", import.meta.url), "utf8");
  d.head.append(style);
  await until(() => d.querySelector("#rows button"));
  d.querySelector("#rows button").click();
  const receipt = d.querySelector("#evidence details");
  receipt.open = true;
  const uncapped = (el) => ["", "none", "100%"].includes(w.getComputedStyle(el).maxWidth);
  assert.equal(uncapped(d.getElementById("list-page")), false, "preserve the list cap");
  for (const selector of ["#detail-page", ".detail-inner", "#decision-result", "#evidence .inside"])
    assert.ok(uncapped(d.querySelector(selector)), selector + " should grow with the pane");
});

test("isolated page → session owner → receipt → human review → filter; never renders agent HTML", async (t) => {
  const h = harness(),
    { d, w, paint, send, until, click, byText } = await openPage(t, h);
  await until(() => d.getElementById("summary").textContent.includes("验收模式未开启"));
  assert.ok(d.getElementById("assist").disabled);
  h.select(ownMode);
  paint();
  await click("请 Agent 协助");
  await until(() => h.messages.length === 1);
  await h.tool("propose", {
    ...sample,
    markdown: "### 步骤\n\n**具名断言**\n\n<img src=x>",
    behavior: "<img src=x onerror=alert(1)>",
  });
  await h.tool("link", { ...h.tag(), ...plan });
  paint();
  await until(() => d.querySelector("#rows button[data-id]"));
  assert.equal(d.getElementById("detail-page").hidden, true);
  d.querySelector("#rows button[data-id]").click();
  await until(() => d.querySelector("#doc-reading strong"));
  assert.equal(d.querySelector("#doc-reading img"), null);
  d.getElementById("doc-toggle").click();
  assert.match(d.getElementById("doc-source").textContent, /\*\*具名断言/);
  await click("确认预期");
  await until(() => h.row().locked && d.body.textContent.includes("未执行"));
  assert.equal(d.querySelector("article img"), null);
  assert.ok(d.body.textContent.includes("<img src=x"));
  await h.start("summary-only");
  await h.end("summary-only", { result: { content: [{ type: "text", text: "1 test passed" }] } });
  paint();
  await until(() => byText("span", "缺少目标用例证据"));
  await click("登记核验");
  assert.equal(d.querySelector('select[name="verdict"] option[value="passed"]'), null);
  await click("取消");
  await h.start();
  await h.end();
  paint();
  await until(() => byText("span", "待核验"));
  const evidence = byText("summary", "查看运行回执");
  assert.ok(evidence);
  evidence.click();
  assert.match(evidence.parentElement.textContent, /ok 1 - keeps the address bar editable/);
  await click("登记核验");
  const form = d.querySelector('form[data-kind="review"]');
  assert.ok(form);
  form.elements.verdict.value = "passed";
  form.elements.verdict.dispatchEvent(new w.Event("change"));
  form.elements.observation.value = "地址栏读回 abc";
  form.elements.environment.value = "Windows 11";
  // The native frame has allow-scripts, not allow-forms. No native submit event reaches its handler.
  d.addEventListener(
    "submit",
    (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );
  await click("保存核验");
  assert.equal(form.checkValidity(), false);
  assert.equal(h.row().status, "needs_review");
  form.elements.build.value = "build-42";
  await click("保存核验");
  await until(() => h.row().status === "passed" && byText("span", "已通过"));
  assert.equal(d.getElementById("decision-result").dataset.tone, "success");
  await click("返回列表");
  d.getElementById("filter").click();
  await until(() => d.querySelectorAll("#rows button").length === 0);
  d.getElementById("all").click();
  await until(() => d.querySelectorAll("#rows button").length === 1);
  send("hostAppearance", { theme: "light", locale: "en-US" });
  await until(() => d.documentElement.lang === "en" && byText("span", "Passed"));
  d.querySelector("#rows button").click();
  await click("Request revision");
  const feedback = d.querySelector('textarea[name="feedback"]');
  feedback.value = "Also verify behavior after leaving fullscreen";
  await click("Submit revision");
  await until(() => !h.row().locked && byText("span", "Returned"));
  assert.equal(h.row().feedback, feedback.value);
  assert.equal(d.getElementById("decision-message").textContent, feedback.value);
  await click("Request revision");
  await h.tool("propose", { ...sample, ...h.tag() });
  paint();
  await until(() => !d.querySelector("dialog").open);
  await click("Request revision");
  h.select(null);
  paint();
  await until(
    () =>
      d.getElementById("detail-page").hidden &&
      !d.querySelector("dialog").open &&
      d.getElementById("assist").disabled,
  );
  assert.match(d.getElementById("summary").textContent, /mode is off/i);
});

test("late document read cannot overwrite another item; unrelated updates preserve a modal draft", async (t) => {
  const h = harness({ mode: ownMode });
  await h.tool("propose", { ...sample, markdown: "**FIRST-DOCUMENT**" });
  await h.tool("propose", { ...sample, target: "second", markdown: "**SECOND-DOCUMENT**" });
  const gate = Promise.withResolvers();
  let reads = 0;
  const { d, paint, until, click } = await openPage(t, h, async (m) => {
    if (m.method === "readDocument" && ++reads === 1) await gate.promise;
  });
  await until(() => d.querySelectorAll("#rows button").length === 2);
  assert.equal(reads, 0);
  d.querySelector("#rows button").click();
  await until(() => reads === 1);
  await click("返回列表");
  d.querySelectorAll("#rows button")[1].click();
  await until(() => d.querySelector("#doc-reading strong")?.textContent === "SECOND-DOCUMENT");
  await click("退回修改");
  const feedback = d.querySelector("textarea[name=feedback]");
  feedback.value = "keep my draft";
  await h.tool("propose", { ...sample, ...h.tag(0), target: "updated first" });
  paint();
  gate.resolve();
  await tick();
  await tick();
  assert.equal(d.querySelector("#doc-reading strong").textContent, "SECOND-DOCUMENT");
  assert.ok(d.querySelector("dialog").open);
  assert.equal(d.querySelector("textarea[name=feedback]"), feedback);
  assert.equal(feedback.value, "keep my draft");
  await click("取消");
  assert.equal(h.row(1).feedback, "");
  h.select(null);
  paint();
  await until(() => d.getElementById("detail-page").hidden);
  assert.equal(d.getElementById("doc-reading").textContent, "");
  assert.equal(d.getElementById("doc-source").textContent, "");
});
