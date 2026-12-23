import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkflow } from "../src/workflow.mjs";
import { createProgress, checkpointMessages, reportsConflict } from "../src/progress.mjs";
import { canCall, projectTools } from "../src/policy.mjs";

const work = { outcome: "completed", hasTools: true, didWork: true };
const prose = { outcome: "completed", hasFinalText: true };

function execution() {
  const w = createWorkflow({ checkpointInterval: 4 });
  w.start();
  w.handoffToExecutor({ goal: "Deliver", plan: "Build", verification: "Run tests" });
  w.finishTurn(work);
  return w;
}
function check() {
  const w = execution();
  for (let i = 0; i < 4; i++) w.finishTurn(work);
  assert.equal(w.checking, true);
  assert.equal(w.phase, "plan");
  return w;
}

test("periodic check takes one decision without consuming revision budget or replacing the plan", () => {
  for (const [action, target] of [["continue", "execute"], ["review", "review"], ["replan", "plan"]]) {
    const w = check();
    const before = w.checkpoint;
    assert.equal(w.decideProgress({ action, summary: "status" }), true);
    assert.equal(w.decideProgress({ action, summary: "duplicate" }), false);
    w.finishTurn(work);
    assert.equal(w.phase, target);
    assert.equal(w.checking, false);
    assert.equal(w.checkpoint.lastPlan, before.lastPlan);
    assert.equal(w.checkpoint.revisions, 0);
    assert.equal(w.decideProgress({ action, summary: "stale" }), false);
  }
});

test("checkpoint permissions restrict nested tools and keep the host selection intact", () => {
  const w = check();
  for (const toolName of ["read", "bash", "handoff_to_executor"]) {
    assert.equal(canCall(w.phase, { toolName }, false, w), false);
  }
  assert.equal(canCall(w.phase, { toolName: "decide_progress", parentToolCallId: "n" }, false, w), false);
  assert.equal(canCall(w.phase, { toolName: "decide_progress" }, false, w), true);
  const prior = [
    { role: "system", toolsAdded: [{ name: "read" }, { name: "write" }, { name: "edit" }] },
    { role: "user", content: "task" },
    { role: "system", toolsRemoved: [{ name: "edit" }] },
  ];
  const execute = projectTools(prior, "execute", false);
  const planner = projectTools(prior, "plan", false);
  assert.deepEqual(execute.slice(0, -1), planner);
  assert.deepEqual(execute.at(-1).toolsAdded, [{ name: "write" }]);
  assert.equal(prior[0].toolsAdded.length, 3);
});

test("only affirmative Executor reports or an explicit conflict tool flag the batch", () => {
  const check = (text, role = "assistant", type = "text") => reportsConflict({ role, content: [{ type, text }] });
  assert.equal(check("两处失败都源于计划里的一处自相矛盾。"), true);
  assert.equal(check("The requirements are contradictory."), true);
  assert.equal(check("The requirements are not contradictory."), false);
  assert.equal(check("计划中不存在矛盾。"), false);
  assert.equal(check("计划自相矛盾", "toolResult"), false);
  assert.equal(check("计划自相矛盾", "assistant", "thinking"), false);
  assert.equal(reportsConflict({ role: "assistant", content: [{ type: "toolCall", name: "handoff_to_planner",
    arguments: { reason: "plan_conflict" } }] }), true);
});

test("a clean test at the boundary gets one final handoff opportunity, never auto-passes", () => {
  const w = execution();
  for (let i = 0; i < 3; i++) w.finishTurn(work);
  const next = w.finishTurn({ ...work, verified: true });
  assert.match(next.instruction, /handoff_to_planner/);
  assert.equal(w.phase, "execute");
  w.handoffToPlanner({ reason: "completed" });
  w.finishTurn(work);
  assert.equal(w.phase, "review");
  assert.equal(w.finishTurn(prose).suppressResponse, true);
  const ignored = execution();
  for (let i = 0; i < 5; i++) ignored.finishTurn({ ...work, verified: true });
  assert.equal(ignored.checking, true);
});

test("single-model execution survives routine checks and still self-verifies changes", () => {
  const w = createWorkflow({ checkpointInterval: 4, solo: true });
  w.start();
  for (let i = 0; i < 4; i++) w.finishTurn({ ...work, dirty: true });
  assert.equal(w.checking, true);
  assert.equal(w.solo, false);
  w.decideProgress({ action: "continue", summary: "finish the remaining work" });
  w.finishTurn(work);
  assert.equal(w.solo, true);
  assert.equal(w.finishTurn({ ...prose, dirty: true }).suppressResponse, true);
  assert.equal(w.phase, "execute");
});

test("a new user request preempts a progress decision, including a queued review", () => {
  const w = check();
  w.decideProgress({ action: "review", summary: "old" });
  w.finishTurn({ ...work, guide: "replan" });
  assert.equal(w.phase, "plan");
  assert.equal(w.checking, false);
  assert.equal(w.pending, null);
  assert.equal(w.handoffToExecutor({ goal: "new" }), true);
});

test("one invalid checkpoint answer cannot start a reading loop or publish a report", () => {
  const w = check();
  const result = w.finishTurn(prose);
  assert.equal(result.suppressResponse, true);
  assert.equal(w.checking, false);
  assert.equal(w.phase, "execute");
  const other = check();
  other.finishTurn({ ...work, failedTools: 1 });
  assert.equal(other.phase, "execute");
});

test("design conflicts go back to Planner for decision and prose after execution stays internal", () => {
  const w = execution();
  w.handoffToPlanner({ reason: "plan_conflict", summary: "Incompatible defaults" });
  const result = w.finishTurn(work);
  assert.equal(w.phase, "plan");
  assert.match(result.instruction, /Incompatible defaults/);
  assert.equal(w.finishTurn(prose).suppressResponse, true);
  assert.equal(w.phase, "review");
});

test("progress summarizes observed changes and overlapping reads, avoiding raw outputs", () => {
  const progress = createProgress();
  const ingest = (name, args, signals = {}) => progress.ingest(
    { content: [{ type: "toolCall", id: "c", name, arguments: args }] },
    [{ toolName: name, toolCallId: "c", content: [{ type: "text", text: "private result" }] }], signals);
  ingest("edit", { path: "cart.js", newText: "private source" }, { changed: true });
  ingest("read", { path: "cart.js", offset: 1, limit: 100 });
  ingest("read", { path: "cart.js", offset: 80, limit: 12 });
  assert.match(progress.readHint, /cart.js/);
  ingest("bash", { command: "node --test" }, { verified: true, summary: "25 passed" });
  assert.match(progress.summary(), /cart.js/);
  assert.match(progress.summary(), /25 passed/);
  assert.doesNotMatch(progress.summary(), /private/);
  ingest("edit", { path: "cart.js" }, { changed: true });
  ingest("read", { path: "cart.js", offset: 80, limit: 12 });
  assert.equal(progress.readHint, "");
  assert.doesNotMatch(progress.summary(), /25 passed/);
});

test("checkpoint projection keeps the system and user constraints, without unmatched tool results or source", () => {
  const messages = [
    { role: "system", content: "constraints", toolsAdded: [{ name: "read" }, { name: "decide_progress" }] },
    { role: "user", content: "Build it" },
    { role: "assistant", content: [{ type: "toolCall", name: "read", id: "c" }] },
    { role: "toolResult", toolCallId: "c", content: "private source" },
    { role: "compactionSummary", summary: "earlier instructions" },
    { role: "branchSummary", summary: "branch goal" },
    { role: "user", content: "new requirement" },
  ];
  const projected = checkpointMessages(messages);
  assert.deepEqual(projected.map(m => m.role), ["system", "user", "compactionSummary", "branchSummary", "user"]);
  assert.deepEqual(projected[0].toolsAdded, [{ name: "decide_progress" }]);
  assert.equal(messages[0].toolsAdded.length, 2);
  assert.equal(messages[3].content, "private source");
});
