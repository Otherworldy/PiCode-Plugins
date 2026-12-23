import assert from "node:assert/strict";
import test from "node:test";
import { ENTER_TOOL, EXIT_TOOL, reviewRequest } from "../src/protocol.mjs";
import {
  ENTER_ONLY_IN_EXECUTION, EXECUTION, EXIT_ONLY_IN_PLANNING, PLAN_EMPTY, PLANNING, REASON_EMPTY, createWorkflow,
} from "../src/workflow.mjs";

const started = (options) => { const flow = createWorkflow(options); flow.start(); return flow; };
const executing = (options, plan = "Do the thing.") => {
  const flow = started(options);
  flow.exitPlan(plan);
  return flow;
};

test("a new user message opens a planning turn whatever phase the last turn ended in", () => {
  const flow = executing();
  assert.equal(flow.phase, EXECUTION);
  flow.openPlanningTurn();
  assert.equal(flow.phase, PLANNING);
  assert.equal(flow.forced, null);
  assert.equal(flow.pendingStep(), null);
});

test("only exit_plan_mode crosses into execution, and it resets the review counter", () => {
  const flow = started();
  assert.equal(flow.phase, PLANNING);
  const handoff = flow.exitPlan("1. Edit a.mjs\n2. Run node --test");
  assert.equal(handoff.ok, true);
  assert.equal(flow.phase, EXECUTION);
  assert.equal(flow.since, 0);
  assert.ok(handoff.notice.startsWith("Plan mode is off:"));
  assert.ok(handoff.notice.includes("<plan>\n1. Edit a.mjs\n2. Run node --test\n</plan>"));
});

test("an empty plan or reason is refused with the original wording", () => {
  const flow = started();
  assert.deepEqual(flow.exitPlan("   "), { ok: false, error: PLAN_EMPTY });
  assert.deepEqual(flow.exitPlan(undefined), { ok: false, error: PLAN_EMPTY });
  assert.equal(flow.phase, PLANNING);
  flow.exitPlan("Plan.");
  assert.deepEqual(flow.enterPlan(""), { ok: false, error: REASON_EMPTY });
  assert.equal(flow.phase, EXECUTION);
});

test("the tools are refused in the phase they do not belong to", () => {
  const flow = started();
  assert.equal(flow.refusal(ENTER_TOOL), ENTER_ONLY_IN_EXECUTION);
  flow.exitPlan("Plan.");
  assert.equal(flow.refusal(EXIT_TOOL), EXIT_ONLY_IN_PLANNING);
});

test("the gate refuses workspace changes while plan mode is on and names the exit tool", () => {
  const flow = started();
  for (const [name, input] of [["edit", {}], ["write", {}], ["bash", { command: "rm -rf build" }], ["picode_subagent", {}], ["unknown_tool", {}]]) {
    const refusal = flow.refusal(name, input);
    assert.ok(refusal?.startsWith("Plan mode is on, and " + name + " changes the workspace."), name);
    assert.ok(refusal.includes("call exit_plan_mode with it"), name);
  }
  for (const [name, input] of [["read", {}], ["grep", {}], ["bash", { command: "node --test" }], ["bash", { command: "git status" }], ["ask_user_question", {}]]) {
    assert.equal(flow.refusal(name, input), null, name);
  }
});

test("the review comes due after exactly 30 execution turns and forces a hand-back", () => {
  const flow = executing();
  for (let turn = 1; turn < 30; turn++) {
    const result = flow.finishExecutionTurn({});
    assert.equal(result.since, turn);
    assert.equal(result.forced, null, `turn ${turn}`);
    assert.equal(flow.pendingStep(), null);
  }
  const due = flow.finishExecutionTurn({});
  assert.equal(due.since, 30);
  assert.equal(due.forced, "review");
  assert.equal(flow.pendingStep(), reviewRequest(30));
});

test("while a review is due every tool but enter_plan_mode is refused", () => {
  const flow = executing();
  for (let turn = 0; turn < 30; turn++) flow.finishExecutionTurn({});
  assert.equal(flow.forced, "review");
  for (const name of [EXIT_TOOL, "edit", "read", "bash"]) {
    const refusal = flow.refusal(name, { command: "ls" });
    assert.ok(refusal?.startsWith(`A plan review is due: ${name} is refused until you hand back.`), name);
    assert.ok(refusal.includes("Call enter_plan_mode now"), name);
  }
  assert.equal(flow.refusal(ENTER_TOOL, { reason: "done" }), null);
});

test("a user message during execution interrupts it instead of starting a new plan", () => {
  const flow = executing();
  const result = flow.finishExecutionTurn({ pendingUser: true });
  assert.equal(result.forced, "interruption");
  const step = flow.pendingStep();
  assert.ok(step.startsWith("[plan review due] The user sent the message above"));
  assert.ok(!step.includes("invocations of the execution model"));
  assert.ok(flow.refusal("read").startsWith("A plan review is due: read is refused"));
});

test("an interruption takes precedence over a scheduled review", () => {
  const flow = executing();
  for (let turn = 0; turn < 30; turn++) flow.finishExecutionTurn({});
  assert.equal(flow.forced, "review");
  flow.finishExecutionTurn({ pendingUser: true });
  assert.equal(flow.forced, "interruption");
});

test("handing back closes execution, carries the report and clears the review", () => {
  const flow = executing();
  for (let turn = 0; turn < 30; turn++) flow.finishExecutionTurn({});
  const back = flow.enterPlan("Step 2 failed twice; needs a decision on approach B.");
  assert.equal(back.ok, true);
  assert.equal(flow.phase, PLANNING);
  assert.equal(flow.forced, null);
  assert.equal(flow.pendingStep(), null);
  assert.ok(back.notice.startsWith("[plan review] Plan mode is on:"));
  assert.ok(back.notice.includes("<report>\nStep 2 failed twice; needs a decision on approach B.\n</report>"));
  // The next hand-off restarts the cadence.
  flow.exitPlan("Continue with approach B.");
  assert.equal(flow.since, 0);
});

test("an execution turn that stops with prose becomes a hand-back report", () => {
  const flow = executing();
  flow.finishExecutionTurn({});
  const notice = flow.closeUnreviewedTurn("Renamed the field; node --test passes.");
  assert.equal(flow.phase, PLANNING);
  assert.equal(flow.forced, null);
  assert.ok(notice.includes("<report>\nRenamed the field; node --test passes.\n</report>"));
  assert.equal(flow.closeUnreviewedTurn("again"), null);
});

test("stop drops the forced step and settle keeps the phase", () => {
  const flow = executing();
  for (let turn = 0; turn < 30; turn++) flow.finishExecutionTurn({});
  flow.stop();
  assert.equal(flow.running, false);
  assert.equal(flow.forced, null);
  assert.equal(flow.phase, EXECUTION);
  flow.settle();
  assert.equal(flow.running, false);
});

test("the checkpoint round-trips through restore and rejects unknown fields", () => {
  const flow = executing(undefined, "Restored plan.");
  flow.finishExecutionTurn({ pendingUser: true });
  const saved = flow.checkpoint();
  assert.deepEqual(saved, { phase: EXECUTION, plan: "Restored plan.", since: 1, forced: "interruption", running: true });
  const restored = createWorkflow();
  restored.restore(saved);
  assert.equal(restored.phase, EXECUTION);
  assert.equal(restored.plan, "Restored plan.");
  assert.equal(restored.pendingStep()?.startsWith("[plan review due] The user sent"), true);
  restored.restore({ phase: "bogus", plan: 5, since: -1, forced: "nope" });
  assert.equal(restored.phase, PLANNING);
  assert.equal(restored.since, 0);
  assert.equal(restored.forced, null);
});

test("the cadence is configurable for tests but defaults to the binary value", () => {
  assert.equal(createWorkflow().cadence, 30);
  const flow = executing({ cadence: 2 });
  flow.finishExecutionTurn({});
  assert.equal(flow.forced, null);
  flow.finishExecutionTurn({});
  assert.equal(flow.forced, "review");
});
