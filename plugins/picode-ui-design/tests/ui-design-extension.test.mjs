import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UI_DESIGN_NUDGE, UI_DESIGN_SYSTEM_PROMPT, UI_DESIGN_TURN_ORDER } from "../src/prompts/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_GUI_SYMBOL = Symbol.for("picode.plugin.gui");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@picode/plugin-sdk") {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(`
            const SYM = Symbol.for("picode.plugin.gui");
            export function getPluginGui(pi) {
              if (!pi || (typeof pi !== "object" && typeof pi !== "function")) return undefined;
              return pi[SYM] ?? pi.gui;
            }
          `),
      };
    }
    return nextResolve(specifier, context);
  },
});

const { createUiDesignExtension } = await import(
  pathToFileURL(join(ROOT, "extensions/ui-design.ts")).href
);
const { UI_DESIGN_ENTRY_TYPE, UI_DESIGN_MAX_SOURCE_BYTES } = await import(
  pathToFileURL(join(ROOT, "src/ui-design-state.mjs")).href
);

const scratchDirs = [];
function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "picode-ui-design-ws-"));
  scratchDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of scratchDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockHarness({
  cwd,
  initialActiveMode = null,
  branchEntries = [],
  initialActiveTools = ["read", "bash", "edit", "write"],
  exposeToolLoadoutApi = true,
  sendMessage,
}) {
  const tools = new Map();
  const events = new Map();
  const callHandlers = new Map();
  const modeListeners = new Set();
  const published = [];
  const latestState = new Map();
  const appendedEntries = [];
  const sentMessages = [];
  const activeTools = new Set(initialActiveTools);
  const activeToolWrites = [];
  let toolWriteFailures = 0;
  const reviewHolds = [];
  const settledHolds = [];
  const openedSurfaces = [];
  const modeRequests = [];

  let activeMode = initialActiveMode;

  const gui = {
    pluginId: "picode-ui-design@local",
    workspaceKey: "ws-test",
    sessionId: "sess-test",
    publishState(surfaceId, state) {
      published.push({ surfaceId, state });
      latestState.set(surfaceId, state);
    },
    pushStream() {},
    clearStream() {},
    onCall(method, handler) {
      callHandlers.set(method, handler);
      return () => callHandlers.delete(method);
    },
    openSurface(surfaceId, params) {
      openedSurfaces.push({ surfaceId, params });
    },
    closeSurface() {},
    getActiveMode() {
      return activeMode;
    },
    onModeChange(listener) {
      modeListeners.add(listener);
      return () => modeListeners.delete(listener);
    },
    async requestModeChange(modeId) {
      modeRequests.push(modeId);
      if (modeId === null) {
        if (!activeMode || activeMode.pluginId !== gui.pluginId) return false;
        activeMode = null;
        for (const l of modeListeners) l(false, null);
        return true;
      }
      activeMode = { pluginId: gui.pluginId, modeId };
      for (const l of modeListeners) l(true, modeId);
      return true;
    },
    beginReviewHold(holdId, options) {
      reviewHolds.push({ holdId, options });
    },
    settleReviewHold(holdId) {
      settledHolds.push(holdId);
    },
  };

  const pi = {
    [PLUGIN_GUI_SYMBOL]: gui,
    sendMessage,
    registerTool(def) {
      tools.set(def.name, def);
      if (def.defaultActive !== false) activeTools.add(def.name);
    },
    on(name, handler) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
    },
    appendEntry(customType, data) {
      const entry = { type: "custom", customType, data };
      appendedEntries.push(entry);
      branchEntries.push(entry);
    },
    sendUserMessage(message) {
      sentMessages.push(message);
    },
  };

  if (exposeToolLoadoutApi) {
    pi.getActiveTools = () => [...activeTools];
    pi.setActiveTools = (next) => {
      if (toolWriteFailures > 0) {
        toolWriteFailures -= 1;
        throw new Error("host tool runtime not ready");
      }
      activeToolWrites.push([...next]);
      activeTools.clear();
      for (const name of next) activeTools.add(name);
    };
  }

  const ctx = {
    cwd,
    sessionManager: {
      getBranch: () => branchEntries,
    },
  };

  createUiDesignExtension()(pi);

  return {
    gui,
    pi,
    ctx,
    tools,
    callHandlers,
    published,
    latestState,
    appendedEntries,
    sentMessages,
    reviewHolds,
    settledHolds,
    openedSurfaces,
    modeRequests,
    activeToolWrites,
    activeTools() {
      return [...activeTools];
    },
    setHostTools(next) {
      activeTools.clear();
      for (const name of next) activeTools.add(name);
    },
    failToolWrites(count) {
      toolWriteFailures = count;
    },
    setHostMode(next) {
      activeMode = next;
      const isOwn = Boolean(next && next.pluginId === gui.pluginId);
      for (const l of modeListeners) l(isOwn, isOwn ? next.modeId : null);
    },
    async emit(name, event = {}) {
      let lastResult;
      for (const h of events.get(name) ?? []) {
        lastResult = await h(event, ctx);
      }
      return lastResult;
    },
  };
}

describe("picode-ui-design extension lifecycle", () => {
  it("injects system prompt section + hidden turn order only while active, and clears on exit", async () => {
    const cwd = makeWorkspace();
    const h = createMockHarness({ cwd });
    const sections = { other: "Preserve host guidance" };

    const inactiveStart = await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections },
    });
    assert.equal(sections.picode_ui_design, undefined);
    assert.equal(inactiveStart, undefined);

    h.setHostMode({ pluginId: "picode-ui-design@local", modeId: "ui-design" });
    const activeStart = await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections },
    });
    assert.ok(
      typeof sections.picode_ui_design === "string" &&
        sections.picode_ui_design.includes("ui_design_submit"),
    );
    assert.equal(activeStart?.message?.customType, UI_DESIGN_ENTRY_TYPE);
    assert.equal(sections.picode_ui_design, UI_DESIGN_SYSTEM_PROMPT);
    assert.equal(activeStart?.message?.content, UI_DESIGN_TURN_ORDER);
    assert.equal(activeStart?.message?.display, false);
    assert.equal(h.latestState.get("ui-design-review")?.modeActive, true);

    const continuation = await h.emit("before_agent_start", {
      messageType: "custom",
      systemPromptOptions: { sections },
    });
    assert.equal(continuation, undefined);
    assert.deepEqual(sections, { other: "Preserve host guidance", picode_ui_design: UI_DESIGN_SYSTEM_PROMPT });

    h.setHostMode(null);
    const afterExitStart = await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections },
    });
    assert.equal(sections.picode_ui_design, undefined);
    assert.deepEqual(sections, { other: "Preserve host guidance" });
    assert.equal(afterExitStart, undefined);
    assert.equal(h.latestState.get("ui-design-review")?.modeActive, false);
  });

  it("filters historical hidden orders and nudges after exit in the same session", async () => {
    const mode = { pluginId: "picode-ui-design@local", modeId: "ui-design" };
    const h = createMockHarness({ cwd: makeWorkspace(), initialActiveMode: mode });
    const start = await h.emit("before_agent_start", { messageType: "user" });
    const end = await h.emit("turn_end", {
      outcome: "completed",
      message: { role: "assistant", content: [{ type: "text", text: "Sketch" }] },
    });
    const user = { role: "user", content: "Continue" };
    const other = { role: "custom", customType: "other", display: false, content: "Keep" };
    const visible = { role: "custom", ...start.message, display: true };
    const messages = Object.freeze([
      user, { role: "custom", ...start.message }, other, { role: "custom", ...end.entries[0] }, visible,
    ]);
    assert.equal(await h.emit("context", { messages }), undefined);
    h.setHostMode(null);
    await h.emit("before_agent_start", { messageType: "user" });
    assert.deepEqual((await h.emit("context", { messages })).messages, [user, other, visible]);
    h.setHostMode(mode);
    assert.equal(await h.emit("context", { messages }), undefined);
  });

  it("queues one native hidden follow-up for a completed assistant response without submission", async () => {
    const deliveries = [];
    const h = createMockHarness({
      cwd: makeWorkspace(),
      initialActiveMode: { pluginId: "picode-ui-design@local", modeId: "ui-design" },
      sendMessage: (message, options) => deliveries.push({ message, options }),
    });
    const finish = (stopReason, content = []) => h.emit("message_end", {
      message: { role: "assistant", stopReason, content },
    });
    await h.emit("before_agent_start", { messageType: "user" });
    await h.emit("message_end", { message: { role: "user" } });
    for (const reason of ["error", "aborted", "length", "toolUse"]) await finish(reason);
    await finish("stop", [{ type: "toolCall", name: "write" }]);
    assert.deepEqual(deliveries, []);

    await finish("stop", [{ type: "text", text: "Here is a sketch" }]);
    assert.equal(await h.emit("turn_end", { outcome: "completed", entries: [] }), undefined);
    await finish("stop");
    assert.deepEqual(deliveries, [{
      message: { customType: UI_DESIGN_ENTRY_TYPE, display: false, content: UI_DESIGN_NUDGE },
      options: { deliverAs: "followUp" },
    }]);
    await h.emit("before_agent_start", { messageType: "user" });
    await h.emit("tool_result", { toolName: "ui_design_submit", isError: false });
    await finish("stop");
    h.setHostMode(null);
    await h.emit("before_agent_start", { messageType: "user" });
    await finish("stop");
    assert.equal(deliveries.length, 1);
  });

  it("auto-continues at most NUDGE_LIMIT=1 time when HTML or submit is missing, and stops after limit", async () => {
    const cwd = makeWorkspace();
    const h = createMockHarness({
      cwd,
      initialActiveMode: { pluginId: "picode-ui-design@local", modeId: "ui-design" },
    });
    const sections = {};

    await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections },
    });

    // 1. Model answers with text only (no tools) -> nudge once
    const firstTurnEnd = await h.emit("turn_end", {
      outcome: "completed",
      message: { role: "assistant", content: [{ type: "text", text: "Here is a markdown sketch" }] },
      toolResults: [],
      entries: [],
    });
    assert.equal(firstTurnEnd?.continue, true);
    assert.equal(firstTurnEnd?.entries?.length, 1);
    assert.equal(firstTurnEnd?.entries?.[0]?.customType, UI_DESIGN_ENTRY_TYPE);
    assert.equal(firstTurnEnd?.entries?.[0]?.display, false);
    assert.equal(firstTurnEnd.entries[0].content, UI_DESIGN_NUDGE);

    // 2. Second turn_end on same user message hits NUDGE_LIMIT=1 -> does not nudge again
    const secondTurnEnd = await h.emit("turn_end", {
      outcome: "completed",
      message: { role: "assistant", content: [{ type: "text", text: "Still no HTML" }] },
      toolResults: [],
      entries: [],
    });
    assert.equal(secondTurnEnd, undefined);

    // 3. New user turn: write designs/page.html without ui_design_submit -> nudges once even with toolResults
    await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections },
    });
    await h.emit("tool_result", {
      toolName: "write",
      isError: false,
      input: { path: "designs/landing.html" },
    });
    const writtenNotSubmitted = await h.emit("turn_end", {
      outcome: "completed",
      message: { role: "assistant", content: [{ type: "text", text: "Wrote HTML." }] },
      toolResults: [{ toolName: "write" }],
      entries: [],
    });
    assert.equal(writtenNotSubmitted?.continue, true);

    // 4. New user turn: write and ui_design_submit -> no nudge
    await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections },
    });
    await h.emit("tool_result", {
      toolName: "ui_design_submit",
      isError: false,
      input: { path: "designs/landing.html" },
    });
    const submittedTurnEnd = await h.emit("turn_end", {
      outcome: "completed",
      message: { role: "assistant", content: [{ type: "text", text: "Submitted." }] },
      toolResults: [{ toolName: "ui_design_submit" }],
      entries: [],
    });
    assert.equal(submittedTurnEnd, undefined);
  });

  it("enforces strict designs/*.html validation on ui_design_submit (outside paths, extensions, symlinks, size)", async () => {
    const cwd = makeWorkspace();
    const outsideDir = makeWorkspace();
    mkdirSync(join(cwd, "designs/nested"), { recursive: true });
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src/app.ts"), "export const x = 1;");
    writeFileSync(join(outsideDir, "secret.html"), "<html>secret</html>");
    writeFileSync(join(cwd, "designs/empty.html"), "   \n");
    writeFileSync(join(cwd, "designs/note.txt"), "plain text");
    writeFileSync(
      join(cwd, "designs/huge.html"),
      "x".repeat(UI_DESIGN_MAX_SOURCE_BYTES + 1),
    );
    writeFileSync(join(cwd, "designs/nested/card.HTM"), "<html><body>Card</body></html>");

    const h = createMockHarness({
      cwd,
      initialActiveMode: { pluginId: "picode-ui-design@local", modeId: "ui-design" },
    });
    const submit = h.tools.get("ui_design_submit");
    assert.ok(submit);

    await assert.rejects(
      submit.execute("t1", { path: "../outside.html" }, undefined, undefined, h.ctx),
      /Invalid UI prototype path/,
    );
    await assert.rejects(
      submit.execute("t2", { path: "src/app.ts" }, undefined, undefined, h.ctx),
      /Invalid UI prototype path/,
    );
    await assert.rejects(
      submit.execute("t3", { path: "designs/note.txt" }, undefined, undefined, h.ctx),
      /Invalid UI prototype path/,
    );
    await assert.rejects(
      submit.execute("t4", { path: "designs/empty.html" }, undefined, undefined, h.ctx),
      /whitespace/,
    );
    await assert.rejects(
      submit.execute("t5", { path: "designs/huge.html" }, undefined, undefined, h.ctx),
      /64 KiB HTML source limit/,
    );

    try {
      symlinkSync(join(outsideDir, "secret.html"), join(cwd, "designs/escape.html"));
      await assert.rejects(
        submit.execute("t6", { path: "designs/escape.html" }, undefined, undefined, h.ctx),
        /Invalid UI prototype path/,
      );
    } catch {
      // Symlink creation may require privilege on some Windows hosts.
    }

    const okRes = await submit.execute(
      "t7",
      { path: "designs/nested/card.HTM", title: "Card Prototype" },
      undefined,
      undefined,
      h.ctx,
    );
    assert.equal(okRes.details.pending, true);
    assert.equal(okRes.details.revision, 1);
    assert.equal(okRes.details.filePath, "designs/nested/card.HTM");
    assert.deepEqual(okRes.details.pages, ["designs/nested/card.HTM"]);
    assert.deepEqual(h.reviewHolds, [{ holdId: "ui-design-review", options: { modeId: "ui-design" } }]);
    assert.deepEqual(h.openedSurfaces, [{ surfaceId: "ui-design-review", params: undefined }]);
    assert.deepEqual(h.latestState.get("ui-design-review")?.pages, [
      { path: "designs/nested/card.HTM", title: "Card" },
    ]);
    const pageRes = await h.callHandlers.get("getPage")({
      revision: 1,
      path: "designs/nested/card.HTM",
    });
    assert.equal(pageRes.ok, true);
    assert.match(pageRes.html, /<body>Card<\/body>/);
  });

  it("bundles multi-file prototypes, serves pages on demand, and keeps published state small", async () => {
    const cwd = makeWorkspace();
    mkdirSync(join(cwd, "designs/styles"), { recursive: true });
    writeFileSync(join(cwd, "designs/styles/app.css"), "body{margin:0}");
    writeFileSync(join(cwd, "designs/app.js"), "document.title = 'ready';");
    // A payload well above the 128 KiB host GUI state cap: it must travel through getPage, not state.
    writeFileSync(join(cwd, "designs/large.png"), Buffer.alloc(150_000));
    const filler = '<img src="large.png" alt="">';
    writeFileSync(
      join(cwd, "designs/index.html"),
      `<html><head><title>Home</title><link rel="stylesheet" href="styles/app.css"></head><body>${filler}<a href="detail.html">Detail</a><script src="app.js"></script></body></html>`,
    );
    writeFileSync(
      join(cwd, "designs/detail.html"),
      '<html><head><title>Detail</title></head><body><a href="index.html">Home</a></body></html>',
    );

    const h = createMockHarness({
      cwd,
      initialActiveMode: { pluginId: "picode-ui-design@local", modeId: "ui-design" },
    });
    const res = await h.tools
      .get("ui_design_submit")
      .execute("t1", { path: "designs/index.html" }, undefined, undefined, h.ctx);

    assert.deepEqual(res.details.pages, ["designs/index.html", "designs/detail.html"]);
    assert.deepEqual(h.latestState.get("ui-design-review")?.pages, [
      { path: "designs/index.html", title: "Home" },
      { path: "designs/detail.html", title: "Detail" },
    ]);
    const published = h.published.at(-1).state;
    assert.ok(
      Buffer.byteLength(JSON.stringify(published), "utf8") < 131_072,
      "published review state must stay under the host 128 KiB cap",
    );
    assert.equal("html" in published, false);

    const detail = await h.callHandlers.get("getPage")({
      revision: 1,
      path: "designs/detail.html",
    });
    assert.equal(detail.ok, true);
    assert.match(detail.html, /<title>Detail<\/title>/);

    const home = await h.callHandlers.get("getPage")({
      revision: 1,
      path: "designs/index.html",
    });
    assert.equal(home.ok, true);
    assert.match(home.html, /<style data-pn-source="designs\/styles\/app.css">/);
    assert.match(home.html, /<script data-pn-source="designs\/app.js">/);
    assert.equal(home.html.includes('href="styles/app.css"'), false);
    assert.equal(home.html.includes('src="app.js"'), false);
    assert.ok(Buffer.byteLength(home.html) > 131_072);

    // Unknown pages fall back to the entry page; stale revisions are rejected.
    const fallback = await h.callHandlers.get("getPage")({ revision: 1, path: "designs/missing.html" });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.path, "designs/index.html");
    const stale = await h.callHandlers.get("getPage")({ revision: 9, path: "designs/index.html" });
    assert.equal(stale.ok, false);
    assert.equal(stale.alreadySettled, true);
  });

  it("handles concurrent idempotent approve, requestChanges keeping mode, dismiss, and branch restore", async () => {
    const cwd = makeWorkspace();
    mkdirSync(join(cwd, "designs"), { recursive: true });
    writeFileSync(
      join(cwd, "designs/dashboard.html"),
      "<!doctype html><html><body><h1>v1</h1></body></html>",
    );

    const branchEntries = [];
    const h = createMockHarness({
      cwd,
      initialActiveMode: { pluginId: "picode-ui-design@local", modeId: "ui-design" },
      branchEntries,
    });
    const submit = h.tools.get("ui_design_submit");

    await submit.execute(
      "t1",
      { path: "designs/dashboard.html", title: "Dashboard" },
      undefined,
      undefined,
      h.ctx,
    );
    assert.equal(h.latestState.get("ui-design-review")?.hasPrototype, true);
    assert.equal(h.latestState.get("ui-design-review")?.badge, "1");

    // Empty requestChanges is rejected
    const emptyReq = await h.callHandlers.get("requestChanges")({ feedback: "   " });
    assert.equal(emptyReq.ok, false);

    // Valid requestChanges keeps UI Design Mode active
    const reqRes = await h.callHandlers.get("requestChanges")({
      revision: 1,
      feedback: "Move CTA button to header",
      annotationCount: 1,
    });
    assert.equal(reqRes.ok, true);
    assert.equal(reqRes.status, "changes_requested");
    assert.equal(h.gui.getActiveMode()?.modeId, "ui-design");
    assert.equal(h.settledHolds.length, 1);
    assert.equal(h.sentMessages.length, 1);
    assert.match(h.sentMessages[0], /Move CTA button to header/);
    assert.doesNotMatch(h.sentMessages[0], /Stay in UI Design Mode|ui_design_submit/);

    // Feedback starts a normal user turn. The guidance belongs in the mode, not the feedback text.
    const options = {};
    const revisionStart = await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: options,
    });
    assert.equal(options.sections.picode_ui_design, UI_DESIGN_SYSTEM_PROMPT);
    assert.equal(revisionStart.message.content, UI_DESIGN_TURN_ORDER);
    assert.equal(h.sentMessages.length, 1);

    // Submit v2
    writeFileSync(
      join(cwd, "designs/dashboard.html"),
      "<!doctype html><html><body><h1>v2</h1></body></html>",
    );
    await submit.execute(
      "t2",
      { path: "designs/dashboard.html", title: "Dashboard" },
      undefined,
      undefined,
      h.ctx,
    );
    assert.equal(h.latestState.get("ui-design-review")?.revision, 2);
    assert.deepEqual(h.latestState.get("ui-design-review")?.pages, [
      { path: "designs/dashboard.html", title: "Dashboard" },
    ]);
    const pageRes = await h.callHandlers.get("getPage")({
      revision: 2,
      path: "designs/dashboard.html",
    });
    assert.equal(pageRes.ok, true);
    assert.match(pageRes.html, /v2/);
    const stalePageRes = await h.callHandlers.get("getPage")({
      revision: 1,
      path: "designs/dashboard.html",
    });
    assert.equal(stalePageRes.ok, false);
    assert.equal(stalePageRes.alreadySettled, true);

    // Simulate double-click / concurrent approve
    const approveHandler = h.callHandlers.get("approve");
    const [a1, a2] = await Promise.all([
      approveHandler({ revision: 2 }),
      approveHandler({ revision: 2 }),
    ]);
    assert.equal(a1.ok, true);
    assert.equal(a1.exitedUiDesignMode, true);
    assert.equal(a2.ok, false);
    assert.equal(a2.alreadySettled, true);
    assert.equal(h.gui.getActiveMode(), null);
    assert.equal(h.modeRequests.length, 1);
    // Approval only exits UI Design Mode; it must not start implementation or send another turn.
    assert.equal(h.sentMessages.length, 1);
    assert.doesNotMatch(h.sentMessages[0], /Proceed with implementing/);

    // Submit v3 and test dismiss + external mode change releasing hold
    h.setHostMode({ pluginId: "picode-ui-design@local", modeId: "ui-design" });
    await submit.execute("t3", { path: "designs/dashboard.html" }, undefined, undefined, h.ctx);
    const dismissRes = await h.callHandlers.get("dismiss")({ revision: 3 });
    assert.equal(dismissRes.ok, true);
    assert.equal(dismissRes.status, "dismissed");
    assert.equal(h.gui.getActiveMode()?.modeId, "ui-design");

    // Cold restore into a fresh harness from branch entries
    const h2 = createMockHarness({ cwd, branchEntries });
    await h2.emit("session_start");
    const restored = h2.latestState.get("ui-design-review");
    assert.equal(restored?.revision, 3);
    assert.equal(restored?.status, "dismissed");
    assert.equal(restored?.hasPrototype, true);
    assert.deepEqual(restored?.pages, [{ path: "designs/dashboard.html", title: "Dashboard" }]);
  });

  it("terminates the agent loop immediately on ui_design_submit, blocks trailing same-turn tool calls, resets on before_agent_start, and settles hold on manual mode exit", async () => {
    const cwd = makeWorkspace();
    mkdirSync(join(cwd, "designs"), { recursive: true });
    writeFileSync(
      join(cwd, "designs/pause.html"),
      "<!doctype html><html><body><h1>Pause Test</h1></body></html>",
    );

    const h = createMockHarness({
      cwd,
      initialActiveMode: { pluginId: "picode-ui-design@local", modeId: "ui-design" },
    });
    const submit = h.tools.get("ui_design_submit");
    assert.equal(submit?.executionMode, "sequential");

    // Before submitting, tool_call is not blocked
    assert.equal(await h.emit("tool_call", { toolName: "read" }), undefined);

    const res = await submit.execute(
      "t-submit",
      { path: "designs/pause.html", title: "Pause Prototype" },
      undefined,
      undefined,
      h.ctx,
    );
    assert.equal(res.terminate, true);
    assert.equal(h.reviewHolds.length, 1);

    // Trailing tool calls in the same turn are blocked with terminate: true
    const blocked = await h.emit("tool_call", { toolName: "read" });
    assert.equal(blocked?.block, true);
    assert.equal(blocked?.terminate, true);

    // turn_end after ui_design_submit must not trigger an auto-continuation nudge
    const turnEnd = await h.emit("turn_end", {
      outcome: "completed",
      message: { role: "assistant", content: [] },
      toolResults: [{ toolName: "ui_design_submit" }],
      entries: [],
    });
    assert.equal(turnEnd, undefined);

    // Next turn resets submittedThisTurn so normal tool calls are not blocked
    await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections: {} },
    });
    assert.equal(await h.emit("tool_call", { toolName: "read" }), undefined);

    // Submit again, then manually exit UI Design Mode -> settles review hold and unblocks tool_call
    await submit.execute(
      "t-submit-2",
      { path: "designs/pause.html", title: "Pause Prototype v2" },
      undefined,
      undefined,
      h.ctx,
    );
    assert.equal((await h.emit("tool_call", { toolName: "read" }))?.block, true);

    h.setHostMode(null);
    assert.deepEqual(h.settledHolds, ["ui-design-review", "ui-design-review"]);
    assert.equal(await h.emit("tool_call", { toolName: "read" }), undefined);
  });
});

describe("picode-ui-design tool exposure", () => {
  const UI_MODE = { pluginId: "picode-ui-design@local", modeId: "ui-design" };

  it("registers ui_design_submit inactive and only exposes it while UI Design Mode is on", () => {
    const h = createMockHarness({ cwd: makeWorkspace() });
    assert.equal(h.tools.get("ui_design_submit").defaultActive, false);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);

    h.setHostMode(UI_MODE);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "ui_design_submit"]);

    h.setHostMode(null);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });

  it("exposes the tool on session start in UI Design Mode and drops it after approve exits the mode", async () => {
    const cwd = makeWorkspace();
    mkdirSync(join(cwd, "designs"), { recursive: true });
    writeFileSync(join(cwd, "designs/page.html"), "<!doctype html><html><body>hi</body></html>");

    const h = createMockHarness({ cwd, initialActiveMode: UI_MODE });
    await h.emit("session_start", {});
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "ui_design_submit"]);

    await h.tools
      .get("ui_design_submit")
      .execute("t1", { path: "designs/page.html", title: "Page" }, undefined, undefined, h.ctx);
    const approved = await h.callHandlers.get("approve")({ revision: 1 });
    assert.equal(approved.exitedUiDesignMode, true);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });

  it("drops the tool when the host closes UI Design Mode while a review is still pending", async () => {
    const cwd = makeWorkspace();
    mkdirSync(join(cwd, "designs"), { recursive: true });
    writeFileSync(join(cwd, "designs/pending.html"), "<!doctype html><html><body>v1</body></html>");

    const h = createMockHarness({ cwd, initialActiveMode: UI_MODE });
    await h.emit("session_start", {});
    await h.tools
      .get("ui_design_submit")
      .execute("t1", { path: "designs/pending.html" }, undefined, undefined, h.ctx);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "ui_design_submit"]);

    h.setHostMode(null);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
    assert.equal(h.latestState.get("ui-design-review")?.status, "dismissed");
  });

  it("preserves unrelated tools and never syncs before the host resolves its loadout", async () => {
    const h = createMockHarness({
      cwd: makeWorkspace(),
      initialActiveTools: ["read", "bash", "mcp__server__tool"],
    });
    h.setHostMode(UI_MODE);
    assert.deepEqual(h.activeTools(), ["read", "bash", "mcp__server__tool", "ui_design_submit"]);
    h.setHostMode(null);
    assert.deepEqual(h.activeTools(), ["read", "bash", "mcp__server__tool"]);

    const empty = createMockHarness({ cwd: makeWorkspace(), initialActiveTools: [] });
    empty.setHostMode(UI_MODE);
    await empty.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(empty.activeTools(), []);
    assert.equal(empty.activeToolWrites.length, 0);
  });

  it("does not rewrite the tool loadout when nothing changed", async () => {
    const h = createMockHarness({ cwd: makeWorkspace(), initialActiveMode: UI_MODE });
    await h.emit("session_start", {});
    const writes = h.activeToolWrites.length;
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.equal(h.activeToolWrites.length, writes);
  });
});

describe("review lifecycle and multi-screen authoring regressions", () => {
  const mode = { pluginId: "picode-ui-design@local", modeId: "ui-design" };
  function setup() {
    const cwd = makeWorkspace(), branch = [];
    mkdirSync(join(cwd, "designs"));
    writeFileSync(join(cwd, "designs/index.html"), "<h1>Home</h1>");
    const h = createMockHarness({ cwd, initialActiveMode: mode, branchEntries: branch });
    const submit = (extra = {}, signal) => h.tools.get("ui_design_submit").execute("submit", { path: "designs/index.html", ...extra }, signal, undefined, h.ctx);
    const state = () => h.latestState.get("ui-design-review");
    const call = (name, params = {}) => h.callHandlers.get(name)({ revision: state().revision, reviewKey: state().reviewKey, ...params });
    return { cwd, h, submit, state, branch, call };
  }

  it("reads the restored pending review from this session without republishing or creating another revision", async () => {
    const { h, cwd, branch, submit } = setup();
    const read = h.callHandlers.get("getReviewState");
    assert.equal(read(), null, "registration is not a confirmed empty branch");
    assert.equal(h.published.length, 0);
    await h.emit("session_start");
    assert.equal(read().status, "idle");
    writeFileSync(join(cwd, "designs/index.html"), '<a href="order.html">Order</a>');
    writeFileSync(join(cwd, "designs/order.html"), '<a href="ticket.html">Ticket</a>');
    writeFileSync(join(cwd, "designs/ticket.html"), "<h1>Ticket</h1>");
    await submit();

    const reopened = createMockHarness({ cwd, initialActiveMode: mode, branchEntries: branch });
    await reopened.emit("session_start");
    const count = reopened.published.length;
    const meta = reopened.callHandlers.get("getReviewState")();
    assert.deepEqual(meta, reopened.latestState.get("ui-design-review"));
    assert.deepEqual([meta.status, meta.revision, meta.pageCount], ["pending", 1, 3]);
    assert.ok(meta.pages.every(p => !("html" in p)));
    assert.equal((await reopened.callHandlers.get("getPage")({ reviewKey: meta.reviewKey, revision: meta.revision, path: meta.pages[2].path })).html, "<h1>Ticket</h1>");
    assert.equal(reopened.published.length, count);
    assert.equal(reopened.appendedEntries.length + reopened.openedSurfaces.length + reopened.sentMessages.length, 0);
    branch.length = 0;
    await reopened.emit("session_tree");
    assert.equal(reopened.callHandlers.get("getReviewState")().hasPrototype, false);
  });

  it("never opens a late review after exit, re-entry, or cancellation", async () => {
    const { h, submit } = setup();
    let pending = submit();
    h.setHostMode(null);
    await assert.rejects(pending, /mode or session changed/i);
    await assert.rejects(submit(), /must be active/i);
    h.setHostMode(mode);
    pending = submit();
    h.setHostMode(null);
    h.setHostMode(mode);
    await assert.rejects(pending, /mode or session changed/i);
    const controller = new AbortController();
    pending = submit({}, controller.signal);
    controller.abort();
    await assert.rejects(pending, /abort/i);
    assert.deepEqual([h.reviewHolds.length, h.openedSurfaces.length, h.appendedEntries.length], [0, 0, 0]);
  });

  it("rejects stale decisions after exit even after re-entering mode", async () => {
    const { h, submit, state, call } = setup();
    await submit();
    for (const next of [null, mode]) {
      h.setHostMode(next);
      assert.equal((await call("requestChanges", { feedback: "change it" })).ok, false);
      assert.equal((await call("approve")).ok, false);
      assert.equal(state().status, "dismissed");
    }
    assert.equal(h.sentMessages.length + h.modeRequests.length, 0);
    assert.equal(h.settledHolds.length, 1);
  });

  it("records approval once and retries only a failed exit, including after restoration", async () => {
    const { cwd, h, submit, state, branch, call } = setup();
    await submit();
    h.gui.requestModeChange = async () => false;
    assert.equal((await call("approve")).code, "mode_exit_failed");
    assert.equal(state().status, "approved");
    assert.equal(state().exitPending, true);
    assert.equal(h.settledHolds.length, 1);
    assert.deepEqual(branch.map(e => e.data.kind), ["prototype", "decision"]);
    const fresh = createMockHarness({ cwd, initialActiveMode: mode, branchEntries: branch });
    await fresh.emit("session_start");
    assert.equal(fresh.latestState.get("ui-design-review").exitPending, true);
    assert.equal((await fresh.callHandlers.get("approve")({ revision: 1 })).exitedUiDesignMode, true);
    assert.equal(fresh.latestState.get("ui-design-review").exitPending, false);
    assert.equal(fresh.sentMessages.length + h.sentMessages.length, 0);
    assert.equal(branch.filter(e => e.data.pages).length, 1);
    assert.deepEqual(fresh.reviewHolds, []);
  });

  it("resets empty branches and separates reviews with identical revision numbers", async () => {
    const { h, submit, state, branch, call } = setup();
    await submit();
    const oldKey = state().reviewKey;
    branch.length = 0;
    await h.emit("session_tree");
    assert.equal(state().hasPrototype, false);
    assert.equal(state().revision, 0);
    assert.equal((await call("getPage")).ok, false);
    await submit();
    assert.notEqual(state().reviewKey, oldKey);
    assert.equal((await call("requestChanges", { reviewKey: oldKey, feedback: "obsolete" })).ok, false);
    assert.equal(h.sentMessages.length, 0);
  });

  it("restores active pending snapshots with a hold from both old history formats", async () => {
    const { h, state, branch, call } = setup();
    for (const schemaVersion of [1, 2]) {
      const filePath = "designs/old.html", html = "<h1>Legacy</h1>";
      branch.push({ customType: UI_DESIGN_ENTRY_TYPE, data: { schemaVersion, status: "pending", revision: schemaVersion,
        filePath, title: "Legacy", ...(schemaVersion === 1 ? { html } : { pages: [{ path: filePath, html }] }) } });
      await h.emit("session_start");
      assert.equal(state().revision, schemaVersion);
      assert.equal(h.reviewHolds.length, schemaVersion);
      assert.equal((await call("getPage")).html, html);
    }
  });

  it("repairs tool-list resets without repeatedly fighting a host filter", async () => {
    const { h } = setup();
    await h.emit("session_start");
    const base = h.activeTools().filter(n => n !== "ui_design_submit");
    h.setHostTools(base);
    await h.emit("before_agent_start");
    assert.ok(h.activeTools().includes("ui_design_submit"));
    h.setHostTools(base);
    let writes = 0;
    h.pi.setActiveTools = () => { writes++; };
    await h.emit("before_agent_start");
    await h.emit("before_agent_start");
    assert.equal(writes, 1);
  });

  it("blocks oversized UTF-8 writes and growing edits, not small single screens or shrinking legacy files", async () => {
    const { cwd, h, submit } = setup(), path = "designs/index.html";
    const tool = (toolName, input) => h.emit("tool_call", { toolName, input: { path, ...input } });
    const big = "界".repeat(22000);
    const block = await tool("write", { content: big });
    assert.equal(block.block, true);
    assert.match(block.reason, /index\.html.*64 KiB.*sibling/);
    assert.equal(block.terminate, undefined);
    assert.equal(await tool("write", { content: "a".repeat(65536) }), undefined);
    writeFileSync(join(cwd, path), "x".repeat(65536));
    assert.equal((await tool("edit", { edits: [{ oldText: "x", newText: "xx" }] })).block, true);
    writeFileSync(join(cwd, path), big);
    assert.equal(await tool("edit", { edits: [{ oldText: big, newText: "<p>Home</p>" }] }), undefined);
    assert.equal(await tool("write", { path: "designs/shared.js", content: big }), undefined);
    await assert.rejects(submit(), /64 KiB/);
    writeFileSync(join(cwd, path), "<p>Small single screen</p>");
    assert.equal((await submit()).details.pages.length, 1);
  });

  it("warns once per turn at 48 KiB without replacing the normal write result", async () => {
    const { cwd, h } = setup(), path = "designs/index.html";
    const small = "a".repeat(48 * 1024 - 1);
    const event = { parentToolCallId: "parent", toolName: "write", input: { path, content: small },
      content: [{ type: "text", text: "Success" }], structuredContent: { written: true } };
    assert.equal(await h.emit("tool_result", event), undefined);
    event.input.content += "a";
    const res = await h.emit("tool_result", event);
    assert.deepEqual(res.content[0], event.content[0]);
    assert.deepEqual(res.structuredContent, event.structuredContent);
    assert.match(res.content[1].text, /49152 bytes.*linked sibling/);
    assert.equal(await h.emit("tool_result", event), undefined);
    await h.emit("before_agent_start");
    writeFileSync(join(cwd, path), event.input.content);
    assert.match((await h.emit("tool_result", { toolName: "edit", input: { path } })).content[0].text, /linked sibling/);
  });

  it("reports edited but unlinked screens without rejecting a valid single page", async () => {
    const { cwd, h, submit } = setup();
    writeFileSync(join(cwd, "designs/details.html"), "<h1>Details</h1>");
    await h.emit("tool_result", { parentToolCallId: "parent", toolName: "write", input: { path: "designs/details.html" } });
    assert.deepEqual((await submit()).details.unlinked, ["designs/details.html"]);
    writeFileSync(join(cwd, "designs/index.html"), '<a href="details.html">Details</a>');
    const res = await submit();
    assert.deepEqual(res.details.pages, ["designs/index.html", "designs/details.html"]);
    assert.deepEqual(res.details.unlinked, []);
  });

  it("checks metadata before committing and paginates the directory below the host cap", async () => {
    const { cwd, h, submit, state, call } = setup();
    await assert.rejects(submit({ summary: "注".repeat(45000) }), /summary.*4096/);
    await assert.rejects(submit({ title: "x".repeat(513) }), /title.*512/);
    assert.equal(h.appendedEntries.length + h.reviewHolds.length, 0);
    let index = "";
    for (let i = 0; i < 85; i++) {
      writeFileSync(join(cwd, "designs/p" + i + ".html"), "<title>" + "界".repeat(600) + "</title>");
      index += '<a href="p' + i + '.html">Page</a>';
    }
    writeFileSync(join(cwd, "designs/index.html"), index);
    await submit();
    assert.ok(Buffer.byteLength(JSON.stringify(state())) < 131072);
    const offset = state().pages.length;
    assert.ok(offset < state().pageCount);
    const tail = await call("getPages", { offset });
    assert.equal(offset + tail.pages.length, 86);
    assert.equal(tail.pages.at(-1).path, "designs/p84.html");
    assert.equal((await call("getPages", { revision: 9, offset: 0 })).ok, false);
  });

  it("reports a full review without replacing the last saved draft and allows retry after deletion", async () => {
    const { cwd, submit, call } = setup();
    const entry = "designs/index.html";
    const siblings = Array.from({ length: 8 }, (_, i) => "page" + i + ".html");
    writeFileSync(join(cwd, entry), siblings.map(name => '<a href="' + name + '">Page</a>').join(""));
    for (const name of siblings) writeFileSync(join(cwd, "designs", name), "<h1>Page</h1>");
    await submit();
    const small = { annotations: [], globalComment: "original", changeNote: "" };
    const large = { ...small, globalComment: "x".repeat(60 * 1024) };
    const save = (path, draft) => call("saveDraft", { path, draft });
    assert.ok((await save(entry, small)).ok);
    for (const name of siblings) assert.ok((await save("designs/" + name, large)).ok);
    assert.equal((await save(entry, large)).code, "draft_storage_full");
    assert.deepEqual((await call("getDrafts")).pages[entry], small);
    assert.ok((await save("designs/" + siblings[0], null)).ok);
    assert.ok((await save(entry, large)).ok);
  });

  it("allows retry after feedback delivery failure without losing the current drafts", async () => {
    const { h, submit, state, call } = setup();
    await submit();
    const draft = { annotations: [], globalComment: "A", changeNote: "B" }, path = "designs/index.html";
    assert.equal((await call("saveDraft", { path, draft })).ok, true);
    h.pi.sendUserMessage = () => { throw new Error("delivery failed"); };
    await assert.rejects(call("requestChanges", { feedback: "B" }), /delivery failed/);
    assert.equal(state().status, "pending");
    assert.equal(h.settledHolds.length, 0);
    assert.deepEqual((await call("getDrafts")).pages[path], draft);
    assert.equal(h.appendedEntries.length, 1);
    await call("dismiss");
    assert.equal("pages" in h.appendedEntries.at(-1).data, false);
    assert.equal((await call("saveDraft", { path, draft })).ok, false);
    await submit();
    assert.deepEqual((await call("getDrafts")).pages, {});
  });
});

describe("picode-ui-design tool exposure hardening", () => {
  const UI_MODE = { pluginId: "picode-ui-design@local", modeId: "ui-design" };

  it("restores the tool after the host resolves a legitimately empty loadout", async () => {
    const h = createMockHarness({
      cwd: makeWorkspace(),
      initialActiveMode: UI_MODE,
      initialActiveTools: ["read"],
    });
    await h.emit("session_start", {});
    assert.deepEqual(h.activeTools(), ["read", "ui_design_submit"]);

    // Host disables every tool without touching the plugin's mode state.
    h.setHostTools([]);
    h.setHostMode(null);
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(h.activeTools(), []);

    h.setHostMode(UI_MODE);
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(h.activeTools(), ["ui_design_submit"]);
  });

  it("retries the loadout write on the next turn when the host rejects it", async () => {
    const h = createMockHarness({ cwd: makeWorkspace(), initialActiveMode: UI_MODE });
    h.failToolWrites(1);
    await assert.doesNotReject(h.emit("session_start", {}));
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);

    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "ui_design_submit"]);
  });

  it("stays dormant when the host exposes no tool loadout API", async () => {
    const h = createMockHarness({
      cwd: makeWorkspace(),
      initialActiveMode: UI_MODE,
      exposeToolLoadoutApi: false,
    });
    await assert.doesNotReject(h.emit("session_start", {}));
    await assert.doesNotReject(h.emit("before_agent_start", { systemPromptOptions: { sections: {} } }));
    assert.equal(h.tools.get("ui_design_submit").defaultActive, false);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });
});
