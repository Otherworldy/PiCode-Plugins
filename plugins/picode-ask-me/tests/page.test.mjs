import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { richProtocol } from "../src/interaction.mjs";
import { renderQuestions } from "../ui/questions.js";
import { renderMarkdown } from "../ui/markdown.js";
import { appearance } from "../ui/messages.js";

const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
const { frame } = richProtocol.prepare({
  questions: [
    {
      question: "Which **design**?",
      context: "| Cost | Time |\n| --- | --- |\n| Low | 2d |",
      options: [
        { label: "One", description: "Short **reason**", preview: "~~~js\nconst value = 1;\n~~~" },
        { label: "Two" },
      ],
    },
    { question: "Show the failure?" },
  ],
});
const initial = {
  kind: "draft",
  revision: 1,
  request: frame.request,
  fields: [{ fieldId: "q1", selected: ["o2"], text: "keep me" }, { fieldId: "q2" }],
};
function open(api = {}, route = "enabled") {
  const { document, Event } = parseHTML(html);
  const root = document.querySelector("main");
  renderQuestions(root, api, initial, route);
  return { root, document, Event };
}

test("renders rich content, per-option details and restored controls; raw HTML, images and links are inert", () => {
  const { root, document } = open();
  assert.equal(root.querySelector("strong").textContent, "design");
  assert.equal(root.querySelector("tbody td").textContent, "Low");
  assert.match(root.querySelector("details pre code").textContent, /const value/);
  assert.equal(root.querySelector("#q1-note").value, "keep me");
  assert.equal(root.querySelector('input[value="o2"]').checked, true);
  const target = document.createElement("div");
  renderMarkdown(
    target,
    '# Title\n\n- one\n- two\n\n> quote\n\n[manual](https://example.org) ![diagram](image.png)\n\n<img src="outside.png"><button>Not a control</button>',
  );
  assert.ok(target.querySelector("h2"));
  assert.equal(target.querySelectorAll("li").length, 2);
  assert.ok(target.querySelector("blockquote"));
  assert.match(target.textContent, /manual diagram/);
  assert.equal(target.querySelector("img,a,script,iframe,button,[src],[href]"), null);
  appearance(document, { locale: "zh-CN", theme: "dark" });
  assert.equal(root.querySelector("summary").textContent, "查看示例");
  assert.equal(document.documentElement.dataset.theme, "dark");
});

test("rapid typing preserves choices, coalesces pending edits and blocks page review until acknowledged", async () => {
  const gate = Promise.withResolvers(),
    writes = [];
  let reviews = 0;
  const { root, Event } = open({
    setField(value) {
      writes.push(value);
      return writes.length === 1 ? gate.promise : Promise.resolve({ kind: "draft" });
    },
    async review() {
      reviews++;
      return { kind: "ok" };
    },
  });
  const note = root.querySelector("#q1-note"),
    button = root.querySelector(".primary");
  for (const text of ["a", "ab", "abc"]) {
    note.value = text;
    note.dispatchEvent(new Event("input"));
  }
  const openNote = root.querySelector("#q2-note");
  openNote.value = "second";
  openNote.dispatchEvent(new Event("input"));
  assert.equal(button.disabled, true);
  button.click();
  assert.equal(reviews, 0);
  gate.resolve({ kind: "draft" });
  await tick();
  assert.deepEqual(writes, [
    { fieldId: "q1", selected: ["o2"], text: "a" },
    { fieldId: "q1", selected: ["o2"], text: "abc" },
    { fieldId: "q2", text: "second" },
  ]);
  root.querySelector(".quiet").click();
  await tick();
  assert.deepEqual(writes.at(-1), { fieldId: "q1", selected: [], text: "abc" });
  button.click();
  await tick();
  assert.equal(reviews, 1);
});

test("a rejected write is visible, not silently retried; image denial leaves text usable", async () => {
  let count = 0;
  const { root, Event } = open(
    {
      async setField() {
        return ++count === 1 ? { kind: "unavailable", code: "frozen" } : { kind: "draft" };
      },
    },
    "not_granted",
  );
  assert.match(root.querySelector(".guide").textContent, /not granted/);
  assert.equal(root.querySelector(".attach"), null);
  const note = root.querySelector("#q2-note");
  note.value = "retry this";
  note.dispatchEvent(new Event("input"));
  await tick();
  assert.equal(count, 1);
  assert.equal(root.querySelector(".primary").disabled, true);
  assert.match(root.querySelector(".status").textContent, /not saved/);
  root.querySelector('[data-msg="retry"]').click();
  await tick();
  assert.equal(count, 2);
  assert.equal(root.querySelector(".primary").disabled, false);
});

// Real packaged SDK + entry module, with a private MessageChannel peer standing in for the UI host.
test(
  "packaged page handshakes, checks grants, focuses the SECOND host image field and only requests review",
  { timeout: 8000 },
  async (t) => {
    const { document } = parseHTML(html);
    const win = new EventTarget(),
      calls = [];
    win.location = { pathname: "/page/1/test/" + "a".repeat(43) + "/ui/index.html" };
    win.parent = {
      postMessage(envelope, _origin, [peer]) {
        assert.equal(envelope.type, "ready");
        t.after(() => peer.close());
        peer.onmessage = ({ data }) => {
          const reply = (type, fields) =>
            peer.postMessage({
              protocol: envelope.protocol,
              version: envelope.version,
              instanceId: envelope.instanceId,
              channel: envelope.channel,
              type,
              ...fields,
            });
          if (data.type === "guiSubscribe")
            reply("guiState", {
              surfaceId: "answer-page",
              stateRevision: 0,
              state: null,
              streams: [],
              pageFeatures: { interaction: true, apiQuery: true },
            });
          else if (data.type === "guiQueryApi") {
            calls.push(data.query.id);
            reply("guiQueryApiResult", {
              requestId: data.requestId,
              result: { status: "gesture_required", version: 1 },
            });
          } else {
            assert.equal(data.type, "guiInteraction");
            calls.push(data.action);
            reply("guiInteractionResult", {
              requestId: data.requestId,
              result: ["read", "draft"].includes(data.action.op) ? initial : { kind: "ok" },
            });
          }
        };
      },
    };
    globalThis.window = win;
    globalThis.document = document;
    t.after(() => {
      win.dispatchEvent(new Event("pagehide"));
      delete globalThis.window;
      delete globalThis.document;
    });
    await import("../ui/page.js");
    function waitForAttribute(node, predicate) {
      if (predicate()) return Promise.resolve();
      return new Promise((resolve) => {
        const observer = new document.defaultView.MutationObserver(() => {
          if (predicate()) {
            observer.disconnect();
            resolve();
          }
        });
        observer.observe(node, { attributes: true });
        t.after(() => observer.disconnect());
      });
    }
    const review = document.querySelector(".primary");
    const note = document.querySelector("#q1-note");
    note.value = "keep the choice and the note";
    note.dispatchEvent(new document.defaultView.Event("input"));
    await waitForAttribute(review, () => !review.disabled);
    const status = document.querySelector(".status");
    const confirmed = waitForAttribute(status, () => status.dataset.msg === "confirm");
    document.querySelectorAll(".attach")[1].click();
    review.click();
    await confirmed;
    assert.deepEqual(
      calls.filter((call) => typeof call === "string"),
      ["session.toolInteraction.respond", "session.toolInteraction.images"],
    );
    assert.deepEqual(
      calls.filter((call) => typeof call === "object"),
      [
        { op: "read" },
        { op: "draft", fieldId: "q1", selected: ["o2"], text: note.value },
        { op: "focusImage", fieldId: "q2" },
        { op: "review" },
      ],
    );
    assert.equal(document.querySelector('input[type="file"],img'), null);
    assert.ok(document.querySelector('[data-msg="confirm"]'));
  },
);
