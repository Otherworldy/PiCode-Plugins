import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

const asset = (name) => readFileSync(new URL("../ui/" + name, import.meta.url), "utf8");

class Element extends EventTarget {
  dataset = {};
  children = [];
  classList = { toggle() {}, add() {}, remove() {} };
  set innerHTML(value) { this.html = value; this.children = []; }
  append(...children) { this.children.push(...children); }
  setAttribute() {}
}

// Run the shipped scripts, with a recording host port and just the DOM used by these flows.
function panel() {
  const nodes = new Map([...asset("index.html").matchAll(/ id="([^"]+)"/g)].map(([, id]) => ["#" + id, new Element()]));
  nodes.set("#stop span", new Element());
  const $ = (selector) => {
    assert.ok(nodes.has(selector), "missing " + selector);
    return nodes.get(selector);
  };
  const document = Object.assign(new EventTarget(), {
    documentElement: new Element(), querySelector: $, querySelectorAll: () => [], createElement: () => new Element(),
  });
  const sent = [], handshakes = [], timers = new Map();
  let port;
  class MessageChannel {
    port1 = port = Object.assign(new EventTarget(), { start() {}, postMessage: (msg) => sent.push(msg) });
    port2 = {};
  }
  const window = {
    parent: { postMessage: (msg, origin, ports) => { assert.equal(ports.length, 1); handshakes.push(msg); } },
    location: new URL("https://fixture.invalid/page/1/instance/token/ui/index.html"),
  };
  runInNewContext(asset("detail.js") + "\n" + asset("app.js"), {
    window, document, navigator: { language: "zh-CN" }, MessageChannel, URLSearchParams,
    setInterval() {}, setTimeout: (fn, ms) => { timers.set(ms, fn); return ms; }, clearTimeout: (ms) => timers.delete(ms),
  }, { timeout: 1000 });
  return {
    $, sent, handshakes, timers,
    receive: (msg) => port.onmessage({ data: { ...handshakes[0], ...msg } }),
    close: () => port.dispatchEvent(new Event("close")),
  };
}

it("switches list → log → list on one port and ignores chunks for another process", () => {
  const { $, sent, handshakes, receive } = panel();
  const row = { id: "a", streamId: "proc-a", name: "worker", status: "running", startedAt: 123 };
  const done = { ...row, id: "b", streamId: "proc-b", name: "past", status: "completed" };
  const state = { processes: [row, done], detailId: null };
  const push = (rev, s, extra = {}) => receive({ type: "guiState", surfaceId: "process-logs", stateRevision: rev, state: s, ...extra });
  assert.deepEqual(sent.map((m) => m.type), ["guiSubscribe"]);
  push(1, state);
  $("#seg").closest = () => ({ dataset: { filter: "running" } });
  $("#seg").dispatchEvent(new Event("click"));
  $("#list").children.find((n) => n.dataset.id === "a").dispatchEvent(new Event("click"));
  assert.equal(sent.at(-1).method, "selectProcess");
  assert.equal(sent.at(-1).params.id, "a");
  push(2, { ...state, detailId: "a" }, { streams: [{ streamId: "proc-a", text: "first\n", watermark: "wm_e_1" }] });
  assert.equal($("#history").hidden, true);
  assert.equal($("#detail").hidden, false);
  assert.equal($("#name").textContent, "worker");
  const chunk = { type: "guiStream", streamId: "proc-a", chunk: "second\n", watermark: "wm_e_2" };
  receive(chunk);
  receive(chunk);
  receive({ ...chunk, streamId: "proc-b", chunk: "wrong" });
  push(1, state); // a delayed history snapshot cannot reset the route
  assert.equal($("#log").textContent, "first\nsecond\n");
  $("#back").dispatchEvent(new Event("click"));
  assert.equal(sent.at(-1).method, "backToList");
  push(3, state);
  assert.equal($("#detail").hidden, true);
  assert.equal($("#history").hidden, false);
  assert.deepEqual($("#list").children.map((n) => n.dataset.id), ["a"]);
  assert.equal(handshakes.length, 1);
  assert.ok(!sent.some((m) => m.type === "guiOpenSurface"));
});

it("distinguishes an unanswered/closed port from a connected empty history", () => {
  const { $, receive, timers, close } = panel();
  timers.get(2500)();
  const emptyText = () => $("#list").children[0].children.map((n) => n.html).join(" ");
  assert.match(emptyText(), /no_bridge_reply/);
  receive({ type: "guiState", stateRevision: 1, state: { processes: [], detailId: null } });
  assert.match(emptyText(), /还没有后台命令/);
  close();
  assert.match(emptyText(), /bridge_closed/);
});

it("marks list rows with the armed watch keyword and its hit state", () => {
  const { $, receive } = panel();
  const live = { id: "a", streamId: "proc-a", name: "dev", command: "npm run dev", status: "running", running: true, startedAt: 1,
    watchers: [{ pattern: "ready in", armed: true, matchedAt: null }] };
  const past = { ...live, id: "b", streamId: "proc-b", name: "worker", status: "completed", running: false, endedAt: 2, exitCode: 0,
    watchers: [{ pattern: "TypeError", armed: false, matchedAt: 2 }] };
  receive({ type: "guiState", stateRevision: 1, state: { processes: [live, past], detailId: null } });
  const texts = [];
  const walk = (node) => {
    if (node?.html) texts.push(node.html);
    for (const child of node?.children ?? []) walk(child);
  };
  walk($("#list"));
  assert.ok(texts.some((html) => html.includes("监听 ready in")), texts.join(" | "));
  assert.ok(texts.some((html) => html.includes("已命中 TypeError")), texts.join(" | "));
});

it("hides a watcher that never fired once the process is finished", () => {
  const { $, receive } = panel();
  const past = { id: "c", streamId: "proc-c", name: "old", command: "npm run dev", status: "completed", running: false,
    startedAt: 1, endedAt: 2, exitCode: 0, watchers: [{ pattern: "never", armed: false, matchedAt: null }] };
  receive({ type: "guiState", stateRevision: 1, state: { processes: [past], detailId: null } });
  const texts = [];
  const walk = (node) => {
    if (node?.html) texts.push(node.html);
    for (const child of node?.children ?? []) walk(child);
  };
  walk($("#list"));
  assert.ok(texts.length > 0);
  assert.ok(!texts.some((html) => html.includes("监听 never") || html.includes("已命中 never")), texts.join(" | "));

  // 详情页也要过滤掉已失效的监听，运行中的监听仍然显示
  receive({ type: "guiState", stateRevision: 2, state: { processes: [past], detailId: "c" } });
  assert.equal($("#history").hidden, true);
  assert.equal($("#meta").textContent.includes("never"), false);
  const live = { ...past, id: "d", streamId: "proc-d", status: "running", running: true, endedAt: null, exitCode: null,
    watchers: [{ pattern: "ready in", armed: true, matchedAt: null }] };
  receive({ type: "guiState", stateRevision: 3, state: { processes: [live], detailId: "d" } });
  assert.match($("#meta").textContent, /监听 ready in/);
});
