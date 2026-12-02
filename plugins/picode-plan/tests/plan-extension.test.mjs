import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_GUI_SYMBOL = Symbol.for("picode.plugin.gui");

// Provide `@picode/plugin-sdk` in standalone plugin tests, mirroring PiCode's runtime virtual module.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@picode/plugin-sdk") {
      return {
        shortCircuit: true,
        url: "data:text/javascript," +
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

const { createPlanExtension } = await import(pathToFileURL(join(ROOT, "extensions/plan.ts")).href);

function createMockHarness({
  initialActiveMode = null,
  initialActiveTools = ["read", "bash", "edit", "write"],
  droppedToolNames = [],
  branchEntries = [],
  sessionId = "sess-test",
  parentSession,
} = {}) {
  const tools = new Map();
  const activeTools = new Set(initialActiveTools);
  const activeToolWrites = [];
  const events = new Map();
  const callHandlers = new Map();
  const modeListeners = new Set();
  const published = [];
  const latestState = new Map();
  const appendedEntries = [];
  const sentMessages = [];
  const reviewHolds = [];
  const settledHolds = [];
  const openedSurfaces = [];
  const modeRequests = [];

  let activeMode = initialActiveMode;

  const gui = {
    pluginId: "picode-plan@local",
    workspaceKey: "ws-test",
    sessionId,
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
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next) {
      activeToolWrites.push([...next]);
      activeTools.clear();
      for (const name of next) {
        if (!droppedToolNames.includes(name)) activeTools.add(name);
      }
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

  const ctx = {
    sessionManager: {
      getBranch: () => branchEntries,
      getSessionId: () => sessionId,
      getHeader: () => ({ parentSession }),
    },
  };

  const extension = createPlanExtension();
  extension(pi);

  return {
    currentPlanId: () => latestState.get("plan-review").planId,
    gui,
    pi,
    ctx,
    tools,
    activeTools: () => [...activeTools],
    activeToolWrites,
    callHandlers,
    published,
    latestState,
    appendedEntries,
    sentMessages,
    reviewHolds,
    settledHolds,
    openedSurfaces,
    modeRequests,
    setHostMode(next) {
      activeMode = next;
      const isOwn = Boolean(next && next.pluginId === gui.pluginId);
      for (const l of modeListeners) l(isOwn, isOwn ? next.modeId : null);
    },
    async emit(name, event = {}) {
      let result;
      for (const h of events.get(name) ?? []) {
        const r = await h(event, ctx);
        if (r !== undefined) result = r;
      }
      return result;
    },
  };
}

describe("picode-plan extension lifecycle", () => {
  it("keeps plans, progress, and decisions separate across sessions in the same workspace", async () => {
    const a = createMockHarness({ sessionId: "session-a" });
    const b = createMockHarness({ sessionId: "session-b" });
    await Promise.all([a.emit("session_start"), b.emit("session_start")]);
    await Promise.all([a, b].map((h) => h.tools.get("plan_submit").execute("submit", {
      title: h.gui.sessionId,
      markdown: `# Plan for ${h.gui.sessionId}`,
      steps: [{ title: `Step for ${h.gui.sessionId}` }],
    })));
    await a.tools.get("plan_progress").execute("progress", {
      steps: [{ title: "Step for session-a", status: "in_progress" }],
    });
    await a.callHandlers.get("approve")({ revision: 1, planId: a.currentPlanId() });
    assert.equal(a.latestState.get("plan-review").status, "approved");
    assert.equal(a.latestState.get("plan-todo-drawer").hasActiveTodo, true);
    assert.equal(b.latestState.get("plan-review").status, "pending");
    assert.equal(b.latestState.get("plan-todo-drawer").hasActiveTodo, false);
    assert.equal(b.sentMessages.length, 0);
    assert.equal(a.appendedEntries.at(-1).data.sessionId, "session-a");
    assert.equal(b.appendedEntries.at(-1).data.sessionId, "session-b");

    const restored = createMockHarness({
      sessionId: "session-b",
      branchEntries: [...b.appendedEntries, ...a.appendedEntries],
    });
    await restored.emit("session_start");
    assert.equal(restored.latestState.get("plan-review").markdown, "# Plan for session-b");
    assert.equal(restored.latestState.get("plan-progress").steps[0].title, "Step for session-b");
  });

  it("rejects review actions from a different branch with the same revision", async () => {
    const branchEntries = [];
    const h = createMockHarness({ branchEntries });
    const submit = h.tools.get("plan_submit");
    await submit.execute("submit-a", { title: "A", markdown: "# A" });
    const planId = h.currentPlanId();
    branchEntries.length = 0;
    await h.emit("session_tree");
    await submit.execute("submit-b", { title: "B", markdown: "# B" });
    assert.equal(h.latestState.get("plan-review").revision, 1);
    for (const action of ["approve", "requestChanges", "dismiss"]) {
      const result = await h.callHandlers.get(action)({
        planId, revision: 1, feedbackMarkdown: "Feedback for A",
      });
      assert.equal(result.ok, false);
    }
    assert.equal(h.latestState.get("plan-review").status, "pending");
    assert.equal(h.sentMessages.length, 0);
  });

  it("restores legacy history and clears all surfaces when navigating to a branch without a plan", async () => {
    const branchEntries = [{
      type: "custom",
      customType: "picode-plan",
      data: {
        schemaVersion: 1,
        title: "Legacy plan",
        markdown: "# Legacy",
        revision: 1,
        status: "pending",
        steps: [{ title: "Legacy step" }],
      },
    }];
    const h = createMockHarness({ branchEntries });
    await h.emit("session_start");
    assert.equal(h.latestState.get("plan-review").title, "Legacy plan");
    const legacyFork = createMockHarness({
      sessionId: "legacy-fork",
      parentSession: "parent.jsonl",
      branchEntries: [...branchEntries],
    });
    await legacyFork.emit("session_start");
    assert.equal(legacyFork.latestState.get("plan-review").status, "idle");

    await h.tools.get("plan_submit").execute("submit", {
      title: "Current plan",
      markdown: "# Current",
    });
    const forked = createMockHarness({ sessionId: "fork", branchEntries: [...branchEntries] });
    await forked.emit("session_start");
    assert.equal(forked.latestState.get("plan-review").status, "idle");

    branchEntries.length = 0;
    await h.emit("session_tree");
    assert.equal(h.latestState.get("plan-review").status, "idle");
    assert.equal(h.latestState.get("plan-review").badge, "");
    assert.equal(h.latestState.get("plan-progress").hasSteps, false);
    assert.equal(h.latestState.get("plan-todo-drawer").hasActiveTodo, false);
    assert.deepEqual(h.settledHolds, ["plan-review"]);
  });
  it("injects and removes system prompt section on mode toggle", async () => {
    const h = createMockHarness();
    const sections = {};

    await h.emit("before_agent_start", { systemPromptOptions: { sections } });
    assert.equal(sections.picode_plan, undefined);

    h.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    await h.emit("before_agent_start", { systemPromptOptions: { sections } });
    assert.ok(typeof sections.picode_plan === "string" && sections.picode_plan.includes("plan_submit"));
    assert.equal(h.latestState.get("plan-review")?.modeActive, true);

    h.setHostMode(null);
    await h.emit("before_agent_start", { systemPromptOptions: { sections } });
    assert.equal(sections.picode_plan, undefined);
    assert.equal(h.latestState.get("plan-review")?.modeActive, false);
  });

  it("handles plan_submit -> requestChanges (stays in mode) -> revise -> approve (exits mode & starts implementation)", async () => {
    const h = createMockHarness({
      initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" },
    });

    const submitTool = h.tools.get("plan_submit");
    assert.ok(submitTool);

    const res1 = await submitTool.execute("tc-1", {
      title: "Add Auth Middleware",
      markdown: "# Add Auth Middleware\n\nStep 1: Parse JWT.",
      steps: [
        { id: "s1", title: "**Parse JWT**", status: "pending" },
        { id: "s2", title: "Write tests", status: "pending" },
      ],
    });

    assert.equal(res1.details.pending, true);
    assert.equal(res1.details.revision, 1);
    assert.equal(h.appendedEntries.length, 1);
    assert.equal(h.appendedEntries[0].customType, "picode-plan");
    assert.deepEqual(h.reviewHolds, [{ holdId: "plan-review", options: { modeId: "plan" } }]);
    assert.deepEqual(h.openedSurfaces, [{ surfaceId: "plan-review", params: undefined }]);

    const review1 = h.latestState.get("plan-review");
    assert.equal(review1.status, "pending");
    assert.equal(review1.revision, 1);
    assert.equal(review1.badge, "1");
    assert.equal(review1.previousMarkdown, "");

    const progress1 = h.latestState.get("plan-progress");
    assert.equal(progress1.hasSteps, true);
    assert.equal(progress1.completedCount, 0);
    assert.equal(progress1.inProgressCount, 0);
    assert.equal(progress1.pendingCount, 2);
    assert.equal(progress1.totalCount, 2);
    assert.equal(progress1.progressText, "0/2");
    assert.equal(progress1.summaryCount, "0/2");
    assert.equal(progress1.steps[0].title, "Parse JWT");
    assert.equal(progress1.steps[0].isCompleted, false);

    // While awaiting approval with no progress started, the composer todo drawer stays quiet.
    const drawer1 = h.latestState.get("plan-todo-drawer");
    assert.equal(drawer1.hasActiveTodo, false);
    assert.equal(drawer1.activeStepTitle, "Parse JWT");
    assert.equal(drawer1.activeStepStatus, "pending");
    assert.equal(drawer1.progressText, "0/2");

    // User requests changes -> settles hold, stays IN plan mode, sends feedback message
    const reqChanges = h.callHandlers.get("requestChanges");
    const changeResult = await reqChanges({
      planId: h.currentPlanId(),
      feedbackMarkdown: "# Plan Feedback\n\nPlease handle token refresh.",
      annotationCount: 1,
    });
    assert.equal(changeResult.ok, true);
    assert.equal(changeResult.status, "changes_requested");
    assert.deepEqual(h.settledHolds, ["plan-review"]);
    assert.deepEqual(h.modeRequests, []); // Must NOT exit Plan mode!
    assert.equal(h.gui.getActiveMode()?.modeId, "plan");
    assert.equal(h.sentMessages.length, 1);
    assert.match(h.sentMessages[0], /Please handle token refresh\./);
    assert.equal(h.latestState.get("plan-review")?.badge, "");

    // Agent revises and submits revision 2
    await submitTool.execute("tc-2", {
      title: "Add Auth Middleware",
      markdown: "# Add Auth Middleware\n\nStep 1: Parse JWT.\nStep 2: Refresh rotation.",
      steps: [
        { id: "s1", title: "Parse JWT", status: "pending" },
        { id: "s2", title: "Refresh rotation", status: "pending" },
        { id: "s3", title: "Write tests", status: "pending" },
      ],
    });
    const review2 = h.latestState.get("plan-review");
    assert.equal(review2.revision, 2);
    assert.equal(review2.previousMarkdown, "# Add Auth Middleware\n\nStep 1: Parse JWT.");
    assert.equal(review2.badge, "1");

    // User approves with notes -> settles hold, exits plan mode via requestModeChange(null), sends approval message
    const approve = h.callHandlers.get("approve");
    const approveResult = await approve({ planId: h.currentPlanId(), notes: "Start with step 1 first." });
    assert.equal(approveResult.ok, true);
    assert.equal(approveResult.status, "approved");
    assert.equal(approveResult.exitedPlanMode, true);
    assert.deepEqual(h.settledHolds, ["plan-review", "plan-review"]);
    assert.deepEqual(h.modeRequests, [null]);
    assert.equal(h.gui.getActiveMode(), null);
    assert.equal(h.latestState.get("plan-review")?.badge, "");
    assert.equal(h.sentMessages.length, 2);
    assert.match(h.sentMessages[1], /Plan approved/);
    assert.match(h.sentMessages[1], /Start with step 1 first\./);
  });

  it("dismiss settles review hold without approving, exiting mode, or sending a user message", async () => {
    const h = createMockHarness({
      initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" },
    });

    await h.tools.get("plan_submit").execute("tc-1", {
      title: "DB Migration",
      markdown: "# DB Migration",
    });

    const dismiss = h.callHandlers.get("dismiss");
    const res = await dismiss({ planId: h.currentPlanId() });
    assert.equal(res.ok, true);
    assert.equal(res.status, "dismissed");
    assert.deepEqual(h.settledHolds, ["plan-review"]);
    assert.deepEqual(h.modeRequests, []);
    assert.equal(h.gui.getActiveMode()?.modeId, "plan");
    assert.equal(h.sentMessages.length, 0);
    assert.equal(h.latestState.get("plan-review")?.status, "dismissed");
    assert.equal(h.latestState.get("plan-review")?.badge, "");
  });

  it("updates capsule progress & composer todo drawer via plan_progress, hides drawer when all complete, and restores persisted state", async () => {
    const h = createMockHarness();
    const progressTool = h.tools.get("plan_progress");
    assert.ok(progressTool);

    // Initially empty -> both hidden
    assert.equal(h.latestState.get("plan-progress")?.hasSteps, false);
    assert.equal(h.latestState.get("plan-todo-drawer")?.hasActiveTodo, false);

    const res = await progressTool.execute("tc-p1", {
      steps: [
        { id: "s1", title: "**Inspect codebase**", status: "completed" },
        { id: "s2", title: "**Implement handler** in `__init__.py`", status: "in_progress" },
        { id: "s3", title: "Run tests", status: "pending" },
      ],
    });
    assert.match(res.content[0].text, /1\/3 completed/);

    const capsule = h.latestState.get("plan-progress");
    assert.equal(capsule.hasSteps, true);
    assert.equal(capsule.completedCount, 1);
    assert.equal(capsule.inProgressCount, 1);
    assert.equal(capsule.pendingCount, 1);
    assert.equal(capsule.totalCount, 3);
    assert.equal(capsule.progressText, "1/3");
    assert.equal(capsule.steps[0].title, "Inspect codebase");
    assert.equal(capsule.steps[0].status, "completed");
    assert.equal(capsule.steps[0].isCompleted, true);
    assert.equal(capsule.steps[1].title, "Implement handler in `__init__.py`");
    assert.equal(capsule.steps[1].status, "in_progress");
    assert.equal(capsule.steps[1].isCompleted, false);
    assert.equal(capsule.steps[2].status, "pending");
    assert.equal(capsule.steps[2].isCompleted, false);

    const drawer = h.latestState.get("plan-todo-drawer");
    assert.equal(drawer.hasActiveTodo, true);
    assert.equal(drawer.activeStepTitle, "Implement handler in `__init__.py`");
    assert.equal(drawer.activeStepStatus, "in_progress");
    assert.equal(drawer.progressText, "1/3");
    assert.equal(drawer.steps.length, 3);

    // Simulate a fresh session start restoring from persisted branch entries
    const savedBranch = [...h.appendedEntries];
    const h2 = createMockHarness({ branchEntries: savedBranch });
    await h2.emit("session_start", {});

    const restoredCapsule = h2.latestState.get("plan-progress");
    assert.equal(restoredCapsule.completedCount, 1);
    assert.equal(restoredCapsule.totalCount, 3);
    assert.equal(restoredCapsule.steps[1].title, "Implement handler in `__init__.py`");

    const restoredDrawer = h2.latestState.get("plan-todo-drawer");
    assert.equal(restoredDrawer.hasActiveTodo, true);
    assert.equal(restoredDrawer.activeStepStatus, "in_progress");

    // Complete all steps -> capsule still shows 3/3, composer todo drawer hides automatically
    await progressTool.execute("tc-p2", {
      steps: [
        { id: "s1", title: "Inspect codebase", status: "completed" },
        { id: "s2", title: "Implement handler", status: "completed" },
        { id: "s3", title: "Run tests", status: "completed" },
      ],
    });
    assert.equal(h.latestState.get("plan-progress")?.hasSteps, true);
    assert.equal(h.latestState.get("plan-progress")?.progressText, "3/3");
    assert.equal(h.latestState.get("plan-todo-drawer")?.hasActiveTodo, false);
    assert.equal(h.latestState.get("plan-todo-drawer")?.progressText, "3/3");
  });

  it("handles concurrent double approve idempotently and blocks stale revisions or post-approval mutations", async () => {
    const h = createMockHarness({
      initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" },
    });

    // Make requestModeChange genuinely asynchronous to simulate desktop + mobile concurrent race
    const origRequestModeChange = h.gui.requestModeChange;
    h.gui.requestModeChange = async (modeId) => {
      await new Promise((r) => setTimeout(r, 15));
      return origRequestModeChange(modeId);
    };

    const approve = h.callHandlers.get("approve");
    const requestChanges = h.callHandlers.get("requestChanges");
    const dismiss = h.callHandlers.get("dismiss");

    // Before any plan is submitted (revision === 0, status === "idle")
    const idleApprove = await approve({});
    assert.equal(idleApprove.ok, false);
    assert.equal(idleApprove.alreadySettled, true);
    assert.equal(h.sentMessages.length, 0);

    await h.tools.get("plan_submit").execute("tc-race-1", {
      title: "Race Safety Plan",
      markdown: "# Race Safety Plan",
    });

    // Stale revision is rejected without settling or messaging
    const planId = h.currentPlanId();
    const staleApprove = await approve({ revision: 99, planId });
    assert.equal(staleApprove.ok, false);
    assert.equal(staleApprove.alreadySettled, true);
    assert.equal(h.latestState.get("plan-review")?.status, "pending");
    assert.equal(h.sentMessages.length, 0);

    // Simulate desktop + mobile concurrent clicks on revision 1
    const [first, second] = await Promise.all([
      approve({ revision: 1, planId, notes: "Desktop click" }),
      approve({ revision: 1, planId, notes: "Mobile click" }),
    ]);

    assert.equal(first.ok, true);
    assert.equal(first.status, "approved");
    assert.equal(first.revision, 1);
    assert.equal(first.exitedPlanMode, true);

    assert.equal(second.ok, false);
    assert.equal(second.alreadySettled, true);
    assert.equal(second.status, "approved");
    assert.equal(second.revision, 1);

    assert.equal(h.sentMessages.length, 1);
    assert.match(h.sentMessages[0], /Desktop click/);

    // Subsequent requestChanges after approval is rejected without duplicate message
    const lateChanges = await requestChanges({
      planId,
      revision: 1,
      feedbackMarkdown: "Too late",
      annotationCount: 1,
    });
    assert.equal(lateChanges.ok, false);
    assert.equal(lateChanges.alreadySettled, true);
    assert.equal(lateChanges.status, "approved");
    assert.equal(h.sentMessages.length, 1);

    // Subsequent dismiss after approval does not overwrite approved status
    const lateDismiss = await dismiss({ revision: 1, planId });
    assert.equal(lateDismiss.ok, true);
    assert.equal(lateDismiss.alreadySettled, true);
    assert.equal(lateDismiss.status, "approved");
    assert.equal(h.latestState.get("plan-review")?.status, "approved");

    // New revision can be dismissed and then still receive requestChanges (but not approve)
    await h.tools.get("plan_submit").execute("tc-race-2", {
      title: "Race Safety Plan v2",
      markdown: "# Race Safety Plan v2",
    });
    const nextPlanId = h.currentPlanId();
    const dismissV2 = await dismiss({ revision: 2, planId: nextPlanId });
    assert.equal(dismissV2.ok, true);
    assert.equal(dismissV2.status, "dismissed");

    const approveAfterDismiss = await approve({ revision: 2, planId: nextPlanId });
    assert.equal(approveAfterDismiss.ok, false);
    assert.equal(approveAfterDismiss.alreadySettled, true);
    assert.equal(approveAfterDismiss.status, "dismissed");

    const changesAfterDismiss = await requestChanges({
      planId: nextPlanId,
      revision: 2,
      feedbackMarkdown: "Revise step 2",
      annotationCount: 1,
    });
    assert.equal(changesAfterDismiss.ok, true);
    assert.equal(changesAfterDismiss.status, "changes_requested");
    assert.equal(h.sentMessages.length, 2);
    assert.match(h.sentMessages[1], /Revise step 2/);
  });
});

describe("picode-plan tool exposure", () => {
  it("registers plan tools inactive and only activates them while Plan mode is on", () => {
    const h = createMockHarness();
    assert.equal(h.tools.get("plan_submit").defaultActive, false);
    assert.equal(h.tools.get("plan_progress").defaultActive, false);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);

    h.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "plan_submit", "plan_progress"]);

    h.setHostMode(null);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });

  it("activates plan tools on session start in Plan mode and keeps plan_progress during implementation", async () => {
    const h = createMockHarness({
      initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" },
    });
    await h.emit("session_start", {});
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "plan_submit", "plan_progress"]);

    await h.tools.get("plan_submit").execute("submit", {
      title: "Ship feature",
      markdown: "# Ship feature",
      steps: [{ title: "Implement" }, { title: "Verify" }],
    });
    const approved = await h.callHandlers.get("approve")({ planId: h.currentPlanId(), revision: 1 });
    assert.equal(approved.exitedPlanMode, true);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "plan_progress"]);

    await h.tools.get("plan_progress").execute("progress", {
      steps: [
        { title: "Implement", status: "completed" },
        { title: "Verify", status: "completed" },
      ],
    });
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);

    h.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write", "plan_submit", "plan_progress"]);
  });

  it("keeps a fresh session free of plan tools outside Plan mode", async () => {
    const h = createMockHarness();
    h.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    h.setHostMode(null);
    await h.emit("session_start", {});
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });
});

describe("picode-plan tool exposure edge cases", () => {
  it("preserves unrelated tools and treats an empty loadout as a real loadout", async () => {
    const h = createMockHarness({ initialActiveTools: ["read", "bash", "mcp__server__tool"] });
    h.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    assert.deepEqual(h.activeTools(), ["read", "bash", "mcp__server__tool", "plan_submit", "plan_progress"]);
    h.setHostMode(null);
    assert.deepEqual(h.activeTools(), ["read", "bash", "mcp__server__tool"]);

    // A host that really resolved an empty loadout must still offer the plan tools in Plan mode.
    const empty = createMockHarness({ initialActiveTools: [] });
    empty.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    assert.deepEqual(empty.activeTools(), ["plan_submit", "plan_progress"]);
    await empty.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(empty.activeTools(), ["plan_submit", "plan_progress"]);
    empty.setHostMode(null);
    assert.deepEqual(empty.activeTools(), []);
  });

  it("does not write a tool loadout when an empty loadout needs no plan tools", async () => {
    const h = createMockHarness({ initialActiveTools: [] });
    await h.emit("session_start", {});
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.deepEqual(h.activeTools(), []);
    assert.equal(h.activeToolWrites.length, 0);
  });

  it("does not write the tool loadout again when nothing changed", async () => {
    const h = createMockHarness({ initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" } });
    await h.emit("session_start", {});
    const writes = h.activeToolWrites.length;
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    await h.emit("session_tree", {});
    assert.equal(h.activeToolWrites.length, writes);
  });

  it("drops both tools when Plan mode closes while the submitted plan is still pending", async () => {
    const h = createMockHarness({ initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" } });
    await h.emit("session_start", {});
    await h.tools.get("plan_submit").execute("submit", {
      title: "Pending plan",
      markdown: "# Pending plan",
      steps: [{ title: "Step one" }],
    });
    h.setHostMode(null);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });

  it("does not expose plan_progress for an approved plan without steps", async () => {
    const h = createMockHarness({ initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" } });
    await h.emit("session_start", {});
    await h.tools.get("plan_submit").execute("submit", { title: "No steps", markdown: "# No steps" });
    const approved = await h.callHandlers.get("approve")({ planId: h.currentPlanId(), revision: 1 });
    assert.equal(approved.exitedPlanMode, true);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });

  it("restores plan_progress on session_tree when the approved plan still has unfinished steps", async () => {
    const first = createMockHarness({ initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" } });
    await first.emit("session_start", {});
    await first.tools.get("plan_submit").execute("submit", {
      title: "Restore me",
      markdown: "# Restore me",
      steps: [{ title: "Step one" }],
    });
    await first.callHandlers.get("approve")({ planId: first.currentPlanId(), revision: 1 });
    assert.deepEqual(first.activeTools(), ["read", "bash", "edit", "write", "plan_progress"]);

    const restored = createMockHarness({ branchEntries: [...first.appendedEntries] });
    assert.deepEqual(restored.activeTools(), ["read", "bash", "edit", "write"]);
    await restored.emit("session_tree", {});
    assert.deepEqual(restored.activeTools(), ["read", "bash", "edit", "write", "plan_progress"]);
  });
});

describe("picode-plan tool exposure under host filtering", () => {
  it("stops retrying when the host drops plan tools from the loadout", async () => {
    const h = createMockHarness({
      initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" },
      droppedToolNames: ["plan_submit", "plan_progress"],
    });
    await h.emit("session_start", {});
    const writes = h.activeToolWrites.length;
    assert.equal(writes, 1);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);

    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    await h.emit("session_tree", {});
    assert.equal(h.activeToolWrites.length, writes);
    assert.deepEqual(h.activeTools(), ["read", "bash", "edit", "write"]);
  });

  it("retries after the requirement changes even if the host filtered the previous attempt", async () => {
    const h = createMockHarness({
      initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" },
      droppedToolNames: ["plan_submit", "plan_progress"],
    });
    await h.emit("session_start", {});
    assert.equal(h.activeToolWrites.length, 1);

    h.setHostMode(null);
    assert.equal(h.activeToolWrites.length, 1);

    h.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    assert.equal(h.activeToolWrites.length, 2);
    assert.deepEqual(h.activeToolWrites[1], ["read", "bash", "edit", "write", "plan_submit", "plan_progress"]);
  });
});

describe("picode-plan plan submission loop control", () => {
  it("terminates the agent loop immediately on plan_submit, blocks trailing same-turn tool calls, resets on before_agent_start, and settles hold on manual mode exit", async () => {
    const h = createMockHarness({
      initialActiveMode: { pluginId: "picode-plan@local", modeId: "plan" },
    });

    const submitTool = h.tools.get("plan_submit");
    assert.ok(submitTool);
    assert.equal(submitTool.executionMode, "sequential");
    assert.equal(submitTool.defaultActive, false);

    // Before submission, tool_call is allowed
    assert.equal(await h.emit("tool_call", { toolName: "read" }), undefined);

    const submitRes = await submitTool.execute("tc-stop-1", {
      title: "Stop Loop Plan",
      markdown: "# Stop Loop Plan",
      steps: [{ id: "s1", title: "Step 1", status: "pending" }],
    });
    assert.equal(submitRes.terminate, true);

    // Trailing tool calls queued in the same turn while pending are blocked and terminating
    const blocked = await h.emit("tool_call", { toolName: "read" });
    assert.deepEqual(blocked, {
      block: true,
      reason: "Plan submitted for review; wait for user approval before calling more tools.",
      terminate: true,
    });

    // A new before_agent_start resets the per-turn block flag even while status is still pending
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    assert.equal(await h.emit("tool_call", { toolName: "read" }), undefined);

    // Manually leaving Plan Mode while pending settles the review hold
    h.setHostMode(null);
    assert.deepEqual(h.settledHolds, ["plan-review"]);

    // Future turns after requestChanges / approve work normally
    h.setHostMode({ pluginId: "picode-plan@local", modeId: "plan" });
    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    const submitRes2 = await submitTool.execute("tc-stop-2", {
      title: "Stop Loop Plan v2",
      markdown: "# Stop Loop Plan v2",
    });
    assert.equal(submitRes2.terminate, true);
    assert.equal((await h.emit("tool_call", { toolName: "grep" }))?.block, true);

    const changesResult = await h.callHandlers.get("requestChanges")({
      planId: h.currentPlanId(),
      revision: 2,
      feedbackMarkdown: "Add migration rollback step.",
    });
    assert.equal(changesResult.ok, true);
    // requestChanges resets the per-turn flag right away, without waiting for another turn
    assert.equal(await h.emit("tool_call", { toolName: "read" }), undefined);

    await h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    await submitTool.execute("tc-stop-3", {
      title: "Stop Loop Plan v3",
      markdown: "# Stop Loop Plan v3",
    });
    assert.equal((await h.emit("tool_call", { toolName: "grep" }))?.terminate, true);

    const approveResult = await h.callHandlers.get("approve")({ planId: h.currentPlanId(), revision: 3 });
    assert.equal(approveResult.ok, true);
    // approve resets the per-turn flag right away, without waiting for another turn
    assert.equal(await h.emit("tool_call", { toolName: "edit" }), undefined);
  });
});
