import assert from "node:assert/strict";
import { test } from "node:test";
import { createVerification, batchEvidence, validChecks, validReports } from "../src/verification.mjs";
import { createWorkflow } from "../src/workflow.mjs";

const args = { path: "fixture", flags: { a: 1, b: 2 } };
const check = { id: "V1", expect: "The result is correct", action: { tool: "probe", arguments: args } };
const collect = (id, error = false, input = args, name = "probe") => batchEvidence(
  [{ type: "toolCall", name, id, arguments: input }], [{ role: "toolResult", toolName: name, toolCallId: id, isError: error }]);
const claim = (refs, verdict = "supported", id = "V1") => [{ id, verdict, refs }];
const tools = { outcome: "completed", hasTools: true };
const prose = { outcome: "completed", hasFinalText: true };
function start(checks = [check]) {
  const w = createWorkflow(); w.start();
  assert.ok(w.handoffToExecutor({ checks })); w.finishTurn(tools); return w;
}

test("check declarations are bounded, unambiguous and exclude the handoff tools", () => {
  assert.ok(validChecks([check]));
  for (const bad of [[], [check, check], [{ ...check, id: "private label" }], [{ ...check, expect: " " }],
    [{ ...check, action: { tool: "handoff_to_planner", arguments: {} } }]]) assert.equal(Boolean(validChecks(bad)), false);
  assert.equal(validReports([{ id: "V1", verdict: "supported" }]), false);
});
test("evidence requires the actual finalized result and matching non-handoff call in this batch", () => {
  const c = { type: "toolCall", id: "id", name: "probe", arguments: {} };
  const r = { role: "toolResult", toolCallId: "id", toolName: "probe", isError: false };
  for (const [calls, results] of [[[], [r]], [[c], []], [[c, c], [r]], [[c], [{ ...r, toolName: "different" }]],
    [[c], [r,r]], [[c], [{ ...r, role: "user" }]], [[c], [{ ...r, isError: undefined }]]]) assert.deepEqual(batchEvidence(calls, results), []);
  assert.deepEqual(collect("self", false, {}, "handoff_to_planner"), []);
});
test("successful inspections require a citation; arguments must exactly match including nested values", () => {
  const v = createVerification([check, { id: "V2", expect: "Manual only" }], 2);
  v.observe(collect("wrong", false, { path: "fixture" }), 2);
  assert.equal(v.report(claim(["wrong"])), false);
  v.observe(collect("ok", false, { flags: { b: 2, a: 1 }, path: "fixture" }), 2);
  assert.equal(v.snapshot().pending, 2);
  assert.equal(v.report(claim(["ok", "forged"])), false);
  assert.equal(v.snapshot().supported, 0);
  assert.equal(v.report(claim(["ok"])), true);
  assert.deepEqual(v.snapshot().checks, [{ id: "V1", status: "supported" }, { id: "V2", status: "pending" }]);
  v.observe(collect("broke", true), 2);
  assert.equal(v.report(claim(["ok"])), false);
  v.report(claim(["broke"]));
  assert.equal(v.snapshot().failed, 1);
});
test("failures count once per new batch per criterion; unrelated successes neither reset nor duplicate failures", () => {
  const v = createVerification([check]);
  const batch = [...collect("a", true), ...collect("b", true)];
  assert.equal(v.observe(batch, 2).failedCheck, undefined);
  assert.equal(v.observe(batch, 2).failedCheck, undefined);
  v.observe(collect("optional", false, {}), 2);
  assert.equal(v.observe(collect("c", true), 2).failedCheck, "V1");
  v.observe(collect("fixed"), 2);
  assert.equal(v.observe(collect("d", true), 2).failedCheck, undefined);
  assert.equal(v.snapshot().failed, 1);
});
test("unrelated probes do not escalate; the same unassigned operation can stall without failing a check", () => {
  const w = start();
  for (const [id, path] of [["a", "one"], ["b", "two"]]) {
    w.finishTurn({ ...tools, failedTools: 1, evidence: collect(id, true, { path }) });
    assert.equal(w.phase, "execute");
  }
  w.finishTurn({ ...tools, failedTools: 1, evidence: collect("c", true, { path: "two" }) });
  assert.equal(w.lastTransition.cause, "execution-stalled"); assert.equal(w.phase, "plan");
  assert.equal(w.verification.pending, 1);
});
test("plan replacement, new runs and concurrent workflows cannot inherit old proofs", () => {
  const w = start();
  w.finishTurn({ ...tools, evidence: collect("old") });
  w.handoffToPlanner({ reason: "verification_failed" }); w.finishTurn(tools);
  w.handoffToExecutor({ checks: [{ ...check, expect: "Different acceptance" }] }); w.finishTurn(tools);
  for (const other of [w, start()]) {
    other.handoffToPlanner({ reason: "completed", results: claim(["old"]) });
    assert.match(other.finishTurn(tools).instruction, /unavailable/);
    assert.equal(other.verification.pending, 1);
    other.finishTurn(prose); other.settle(); assert.equal(other.phase, "done");
  }
  assert.equal(w.verification.revision, 2);
  w.start(); assert.equal(w.verification.revision, 0); assert.equal(w.verification.checks.length, 0);
});
test("a completed batch can cite its own real result, even when the handoff was queued first", () => {
  const w = start();
  w.handoffToPlanner({ reason: "completed", results: claim(["same"]) });
  assert.equal(w.verification.pending, 1);
  w.finishTurn({ ...tools, evidence: collect("same") });
  assert.equal(w.phase, "review"); assert.equal(w.verification.supported, 1);
  w.finishTurn(prose); w.settle(); assert.equal(w.phase, "done");
});
test("batch failure beats success, evidence informs Review, and prose does not clear a known failure", () => {
  const w = start();
  w.handoffToPlanner({ reason: "completed", results: claim(["passed"]) });
  assert.match(w.finishTurn({ ...tools, failedTools: 1, evidence: [...collect("failed", true), ...collect("passed")] }).instruction, /V1=failed/);
  assert.equal(w.phase, "review"); assert.ok(w.finishTurn(prose).notice); w.settle();
  assert.equal(w.phase, "blocked"); assert.equal(w.records.at(-1).reason, "unresolved-check");
});
test("Review may independently run a declared self-check; output inspection alone never certifies semantics", () => {
  const w = start([{ ...check, action: { ...check.action, assertSuccess: true } }, { id: "V2", expect: "Inspect UI manually" }]);
  w.finishTurn(prose); w.finishTurn({ ...tools, evidence: collect("test") });
  w.finishTurn(prose); w.settle();
  assert.equal(w.phase, "done"); assert.equal(w.verification.supported, 1); assert.equal(w.verification.pending, 1);
});
test("ambiguous tool IDs cannot keep earlier support; a successful read does not reverse a reported semantic failure", () => {
  const v = createVerification([check]);
  v.observe(collect("id"), 2); v.report(claim(["id"]));
  assert.equal(v.snapshot().supported, 1);
  v.observe(collect("id", false, { path: "different" }), 2);
  assert.equal(v.report(claim(["id"])), false); assert.equal(v.snapshot().pending, 1);
  v.observe(collect("mismatch"), 2); v.report(claim(["mismatch"], "failed"));
  v.observe(collect("reread"), 2); assert.equal(v.snapshot().failed, 1);
});

test("checked plans do not go green on a stale receipt or an exhausted proof cache", () => {
  const w = start();
  w.handoffToPlanner({ reason: "completed" }, "registered");
  assert.ok(w.finishTurn({ ...tools, handoffConfirmed: false }).notice);
  assert.equal(w.phase, "blocked");
  const v = createVerification([{ ...check, action: { ...check.action, assertSuccess: true } }]);
  v.observe(collect("real"), 2);
  for (let i = 0; i < 2048; i++) v.observe(collect("extra" + i, false, { path: "optional" }), 2);
  assert.equal(v.snapshot().limited, true);
  assert.equal(v.snapshot().supported, 0);
  assert.equal(v.report(claim(["real"])), false);
});

test("errors and truncated attempts do not commit pending handoffs or register tool failures", () => {
  for (const interruption of [{ outcome: "error" }, { truncated: true }]) {
    const w = start();
    w.handoffToPlanner({ reason: "verification_failed" });
    w.finishTurn({ ...tools, ...interruption, failedTools: 1, evidence: collect("bad", true) });
    assert.equal(w.phase, "execute"); assert.equal(w.pending, null); assert.equal(w.verification.failed, 0);
  }
});
