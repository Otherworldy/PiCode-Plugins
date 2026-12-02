import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const { UI_DESIGN_ENTRY_TYPE, UI_DESIGN_MAX_HTML_BYTES } = await import(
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
    const sections = {};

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
    assert.equal(activeStart?.message?.display, false);
    assert.equal(h.latestState.get("ui-design-review")?.modeActive, true);

    h.setHostMode(null);
    const afterExitStart = await h.emit("before_agent_start", {
      messageType: "user",
      systemPromptOptions: { sections },
    });
    assert.equal(sections.picode_ui_design, undefined);
    assert.equal(afterExitStart, undefined);
    assert.equal(h.latestState.get("ui-design-review")?.modeActive, false);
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
      "x".repeat(UI_DESIGN_MAX_HTML_BYTES + 128),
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
      /1\.8 MiB/,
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
    assert.deepEqual(h.reviewHolds, [{ holdId: "ui-design-review", options: { modeId: "ui-design" } }]);
    assert.deepEqual(h.openedSurfaces, [{ surfaceId: "ui-design-review", params: undefined }]);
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
    assert.match(h.latestState.get("ui-design-review")?.previousHtml, /v1/);

    // Simulate double-click / concurrent approve
    const approveHandler = h.callHandlers.get("approve");
    const [a1, a2] = await Promise.all([
      approveHandler({ revision: 2, implement: true }),
      approveHandler({ revision: 2, implement: true }),
    ]);
    assert.equal(a1.ok, true);
    assert.equal(a1.exitedUiDesignMode, true);
    assert.equal(a2.ok, false);
    assert.equal(a2.alreadySettled, true);
    assert.equal(h.gui.getActiveMode(), null);
    assert.equal(h.modeRequests.length, 1);
    assert.equal(h.sentMessages.length, 2);
    assert.match(h.sentMessages[1], /Proceed with implementing the approved design/);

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
    assert.deepEqual(h.settledHolds, ["ui-design-review"]);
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
    assert.equal(h.latestState.get("ui-design-review")?.status, "pending");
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
