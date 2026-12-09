import assert from "node:assert/strict";
import { it } from "node:test";

const idle = { status: "idle", revision: 0, pages: [], hasPrototype: false };
const pending = {
  status: "pending", revision: 1, filePath: "designs/index.html", reviewKey: "review-1",
  pages: [{ path: "designs/index.html", title: "Menu" }], hasPrototype: true,
};

async function mount(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [], statuses = [], states = [], handshakes = [];
  const port = Object.assign(new EventTarget(), {
    start() {}, close() {}, postMessage(message) { sent.push(message); },
  });
  const channel = globalThis.MessageChannel;
  globalThis.MessageChannel = class { port1 = port; port2 = {}; };
  globalThis.window = {
    location: new URL("https://example.invalid/page/1/review/token/ui/index.html"),
    parent: { postMessage(message) { handshakes.push(message); } }, setTimeout, clearTimeout,
  };
  t.after(() => { delete globalThis.window; globalThis.MessageChannel = channel; });
  const { connectUiDesignReviewBridge } = await import(`../ui-src/bridge.ts?test=${encodeURIComponent(t.name)}`);
  const connect = () => connectUiDesignReviewBridge({
    onState: state => states.push(state),
    onStatusChange: status => statuses.push(status),
  });
  const bridge = connect();
  const deliver = frame => port.onmessage({ data: { ...handshakes[0], ...frame } });
  const publish = (state, stateRevision, snapshot = false) => deliver({
    type: "guiState", surfaceId: "ui-design-review", stateRevision, state,
    ...(snapshot ? { streams: [] } : {}),
  });
  const reply = (request, data) => deliver({
    type: "guiCallResult", requestId: request.requestId,
    result: { status: "called", commandId: request.requestId, outcome: "ok", data },
  });
  return { bridge, connect, handshakes, port, sent, states, statuses, publish, reply };
}

it("does not turn missing, malformed or cached idle snapshots into a confirmed empty review; retry is read-only", async t => {
  const h = await mount(t);
  h.publish(null, 0, true);
  h.publish({}, 1, true);
  h.publish(idle, 2, true);
  assert.deepEqual(h.states, []);
  t.mock.timers.tick(1000);
  assert.equal(h.sent.at(-1).method, "getReviewState");
  t.mock.timers.tick(4000);
  await Promise.resolve();
  assert.deepEqual(h.statuses, ["syncing", "unavailable"]);
  h.bridge.refreshState();
  t.mock.timers.tick(1000);
  h.reply(h.sent.at(-1), idle);
  await Promise.resolve();
  assert.equal(h.statuses.at(-1), "ready");
  assert.equal(h.states.at(-1).status, "idle");
  assert.equal(h.handshakes.length, 1);
  assert.deepEqual(h.sent.map(m => m.method || m.type), ["guiSubscribe", "getReviewState", "guiSubscribe", "getReviewState"]);
});

it("orders live pushes against recovery reads and delayed subscription replies", async t => {
  const h = await mount(t);
  t.mock.timers.tick(1000);
  h.reply(h.sent.at(-1), pending);
  await Promise.resolve();
  h.publish(idle, 2, true);
  assert.deepEqual(h.states.map(s => s.status), ["pending"]);
  t.mock.timers.tick(1);
  h.reply(h.sent.at(-1), pending);
  await Promise.resolve();
  h.publish({ ...pending, status: "dismissed" }, 3, true); // later snapshot after an event gap
  t.mock.timers.tick(1);
  h.reply(h.sent.at(-1), { ...pending, status: "dismissed" });
  await Promise.resolve();
  assert.equal(h.states.at(-1).status, "dismissed");
  h.publish(idle, 4); // genuine switch to an empty branch
  assert.equal(h.states.at(-1).status, "idle");

  h.bridge.refreshState();
  t.mock.timers.tick(1000);
  const probe = h.sent.at(-1);
  h.publish({ ...pending, reviewKey: "new-branch" }, 5);
  h.reply(probe, pending);
  await Promise.resolve();
  assert.equal(h.states.at(-1).reviewKey, "new-branch");
});

it("sends pinpoint drafts as JSON without changing their local annotations or null deletions", async t => {
  const h = await mount(t);
  const anchor = { selector: "#menu", point: { x: 0, y: 0.5 }, text: undefined };
  const annotation = { id: "pin", text: "字号", htmlAnchor: anchor, images: undefined, htmlAdditionalTargets: undefined };
  const params = { revision: 1, reviewKey: undefined, path: "designs/index.html", draft: {
    annotations: [annotation], globalComment: "", changeNote: "",
  } };
  const saved = h.bridge.call("saveDraft", params);
  const frame = h.sent.at(-1);
  assert.deepEqual(frame.params, { revision: 1, path: params.path, draft: {
    annotations: [{ id: "pin", text: "字号", htmlAnchor: { selector: "#menu", point: { x: 0, y: 0.5 } } }], globalComment: "", changeNote: "",
  } });
  assert.ok(Object.hasOwn(annotation, "images") && Object.hasOwn(anchor, "text"), "local annotation must not be mutated");
  h.reply(frame, { ok: true });
  assert.equal((await saved).data.ok, true);
  const cleared = h.bridge.call("saveDraft", { ...params, draft: null });
  assert.equal(h.sent.at(-1).params.draft, null);
  h.reply(h.sent.at(-1), { ok: true });
  await cleared;
});

it("rejects non-serializable or oversized calls locally and admits exactly 64 KiB of wire JSON", async t => {
  const h = await mount(t);
  const room = 65_536 - Buffer.byteLength(JSON.stringify({ feedback: "" }));
  const feedback = "字".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
  const allowed = h.bridge.call("requestChanges", { feedback });
  const frame = h.sent.at(-1);
  assert.equal(Buffer.byteLength(JSON.stringify(frame.params)), 65_536);
  h.reply(frame, { ok: true });
  await allowed;
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal((await h.bridge.call("saveDraft", { draft: cyclic })).code, "invalid_params");
  assert.equal((await h.bridge.call("requestChanges", { feedback: feedback + "x" })).code, "params_too_large");
  assert.equal(h.sent.at(-1), frame);
});

it("settles outstanding requests and reports a closed port even after the view remounts", async t => {
  const h = await mount(t);
  const call = h.bridge.call("getPage", { revision: 1 });
  const preview = h.bridge.registerHtmlPreview("<h1>A</h1>");
  h.port.dispatchEvent(new Event("close"));
  assert.deepEqual(await call, { outcome: "error", code: "disconnected" });
  assert.equal(await preview, null);
  h.bridge.dispose();
  const remount = h.connect();
  remount.refreshState();
  t.mock.timers.tick(60_000);
  assert.equal(h.statuses.at(-1), "closed");
  assert.equal(h.handshakes.length, 1);
  assert.equal(h.sent.filter(m => m.type === "guiSubscribe").length, 1);
  assert.equal(h.states.length, 0);
});
