import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkflow } from "../src/workflow.mjs";
import { createEvidence } from "../src/evidence.mjs";
import { mergePlan, planFields } from "../src/plan.mjs";
import { CHECKPOINT, resumePoint, snapshot } from "../src/runtime.mjs";

const work = { outcome: "completed", hasTools: true };
const guide = { ...work, guide: "replan" };
const node = { command: "node --test", directory: "cart", required: true };
const npm = { command: "npm test", directory: "cart", required: true };
const lint = { command: "npm run lint", required: false };
const initial = { constraints: ["Payable >= 0", "Single reduction"], checks: [node] };
function start(options) {
  const w = createWorkflow(options);
  w.start();
  assert.ok(w.handoffToExecutor(initial));
  w.finishTurn(work);
  return w;
}

test("GUIDE inherits unchanged constraints and checks; only explicit obsolete items are removed", () => {
  const w = start();
  w.finishTurn(guide);
  assert.ok(w.userChanged);
  assert.equal(w.handoffToExecutor({ supersededConstraints: ["invented"] }), false);
  assert.ok(w.handoffToExecutor({ constraints: ["Repeat up to 60"], supersededConstraints: ["Single reduction"],
    checks: [{ ...node, required: false }, npm] }));
  assert.deepEqual(w.contract, initial);
  w.finishTurn(work);
  assert.equal(w.userChanged, false);
  assert.deepEqual(w.contract, { constraints: ["Payable >= 0", "Repeat up to 60"], checks: [node, npm] });
  w.handoffToPlanner({ reason: "completed" });
  w.finishTurn(work);
  assert.equal(w.handoffToExecutor({ supersededChecks: [node] }), false);
  assert.equal(w.handoffToExecutor({ supersededConstraints: ["Payable >= 0"] }), false);
  assert.ok(w.handoffToExecutor({ checks: [], constraints: [] }));
  w.finishTurn(work);
  assert.deepEqual(w.contract.checks, [node, npm]);
  w.finishTurn(guide);
  assert.ok(w.handoffToExecutor({ supersededChecks: [npm], checks: [lint] }));
  w.finishTurn(work);
  assert.deepEqual(w.contract.checks, [node, lint]);
});

test("preempted, cancelled and over-budget plans do not change the active contract", () => {
  for (const stop of [guide, { outcome: "aborted" }, { outcome: "error" }, work]) {
    const w = start({ maxHandoffs: 2 });
    w.finishTurn(guide);
    assert.ok(w.handoffToExecutor({ constraints: ["Uncommitted"], checks: [npm] }));
    w.finishTurn(stop);
    assert.deepEqual(w.contract, initial);
    assert.equal(w.pending, null);
  }
});

test("contract validation rejects unsafe commands, paths and overflow and does not retain mutable inputs", () => {
  for (const item of [null, { ...node, command: "node --test | tail -1" }, { ...node, directory: "../cart" },
    { ...node, timeout: 15 }, { ...node, required: 1 }]) assert.equal(mergePlan(null, { checks: [item] }), null);
  for (const constraints of [[" "], ["x".repeat(513)], Array(33).fill("test")]) {
    assert.equal(mergePlan(null, { constraints }), null);
  }
  const item = { ...node };
  const active = mergePlan(null, { checks: [item] });
  item.directory = "changed";
  assert.deepEqual(active.checks, [node]);
  assert.throws(() => { active.checks[0].required = false; });
});

test("the shopping-cart GUIDE can replace two of fifteen constraints with four or two long ones", () => {
  const constraints = Array.from({ length: 15 }, (_, i) => "constraint " + i);
  const base = mergePlan(null, { constraints, checks: [node, lint] });
  const supersededConstraints = constraints.slice(6, 8);
  for (const additions of [["repeat", "cap", "order", "amount"], ["额".repeat(244), "order"]]) {
    assert.ok(additions.every(s => s.length <= planFields.constraints.items.maxLength));
    const updated = mergePlan(base, { constraints: additions, supersededConstraints }, true);
    assert.deepEqual(updated.constraints, [...constraints.slice(0, 6), ...constraints.slice(8), ...additions]);
    assert.deepEqual(updated.checks, base.checks);
    assert.equal(base.constraints.length, 15);
  }
});

test("rejected deltas give exact feedback, preserve the previous plan and have a finite repair budget", () => {
  const w = start();
  w.finishTurn(guide);
  const full = Array.from({ length: 31 }, (_, i) => "rule " + i);
  const rejected = { ...work, invalidHandoff: true, failedTools: 1 };
  const errors = [];
  const report = reason => errors.push(reason);
  assert.equal(w.handoffToExecutor({ constraints: full }, report), false);
  assert.match(errors.pop(), /33\/32/);
  assert.equal(w.finishTurn(rejected).continue, true);
  assert.equal(w.handoffToExecutor({ supersededConstraints: ["wrong"] }, report), false);
  assert.match(errors.pop(), /supersededConstraints\[0\]/);
  assert.equal(w.finishTurn(rejected).continue, true);
  assert.equal(w.handoffToExecutor({ constraints: full.slice(0, 17).map((s, i) => String(i).padStart(512, "x")) }, report), false);
  assert.match(errors.pop(), /\/8192/);
  assert.equal(w.finishTurn(rejected).continue, false);
  assert.equal(w.phase, "blocked");
  assert.equal(w.checkpoint.revisions, 0);
  assert.equal(w.checkpoint.userChanged, true);
  assert.deepEqual(w.contract, initial);
});

test("explicit resume repairs only the v0.2.3 lost GUIDE flag across matching blocked checkpoints", () => {
  const w = start();
  w.finishTurn(guide);
  const branch = [], config = { version: 1 };
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "fixture", getBranch: () => branch } };
  const original = snapshot(ctx, config, w);
  const checkpoint = data => ({ type: "custom", customType: CHECKPOINT, data });
  const rejected = { type: "message", message: { role: "toolResult", toolName: "handoff_to_executor", isError: true } };
  const legacy = { ...original, phase: "blocked", userChanged: false };
  const error = { type: "message", message: { role: "assistant", stopReason: "error" } };
  branch.push(checkpoint(original), rejected, checkpoint(legacy), error, checkpoint(legacy), error);
  const saved = resumePoint(ctx, config);
  assert.deepEqual(saved, { ...legacy, userChanged: true });
  assert.equal(legacy.userChanged, false);
  const resumed = createWorkflow();
  resumed.start(saved);
  assert.ok(resumed.handoffToExecutor({ supersededConstraints: ["Single reduction"], constraints: ["Stack discounts"] }));
  resumed.finishTurn(work);
  assert.equal(resumed.userChanged, false);
  for (const barrier of [
    checkpoint({ ...original, handoffs: 99 }), checkpoint({ ...original, config: "wrong" }),
    checkpoint({ ...original, phase: "execute" }), checkpoint({ ...original, userChanged: false }),
    checkpoint({ ...original, contract: { constraints: [], checks: [] } }),
    { type: "message", message: { role: "user" } },
    { type: "message", message: { role: "assistant", stopReason: "stop" } },
    { type: "message", message: { role: "toolResult", toolName: "handoff_to_executor", details: { accepted: true } } },
  ]) {
    branch.splice(1, 0, barrier);
    assert.equal(resumePoint(ctx, config).userChanged, false);
    branch.splice(1, 1);
  }
  branch.splice(0, branch.length, checkpoint({ ...legacy, userChanged: true }));
  assert.equal(resumePoint(ctx, config).userChanged, true);
  branch.push({ type: "message", message: { role: "user" } });
  assert.equal(resumePoint(ctx, config), null);
});

test("saved plans are validated, scoped and restored without successful observations", () => {
  const w = start();
  const branch = [];
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "fixture", getBranch: () => branch } };
  const config = { version: 1 };
  w.finishTurn(guide);
  const data = snapshot(ctx, config, w);
  branch.push({ type: "custom", customType: CHECKPOINT, data });
  const resumed = createWorkflow();
  resumed.start(resumePoint(ctx, config));
  assert.deepEqual(resumed.contract, initial);
  assert.ok(resumed.userChanged);
  assert.equal(createEvidence(data).checklist(resumed.contract.checks)[0].status, "missing");
  for (const malformed of [null, {}, { constraints: [], checks: [{ ...node, directory: ".." }] }]) {
    data.contract = malformed;
    assert.equal(resumePoint(ctx, config), null);
  }
  delete data.contract;
  delete data.userChanged;
  assert.ok(resumePoint(ctx, config));
});

function observe(e, { command, directory }, exitCode = 0, tool = "run_verification", edit = false) {
  const input = directory ? { command, directory } : { command };
  const content = [{ type: "toolCall", id: "t", name: tool, arguments: input }];
  const results = [{ toolCallId: "t", toolName: tool, details: { exitCode }, content: "ℹ tests 1\nℹ pass 1\nℹ fail 0" }];
  if (edit) results.push({ toolName: "write", toolCallId: "edit" });
  e.ingest({ content }, results);
}
const passed = (e, evidenceIds, checks) => e.record({ status: "passed", summary: "OK", evidenceIds }, checks);

test("each required check needs cited evidence for the correct command and directory", () => {
  const e = createEvidence(null, process.cwd());
  const checks = [node, npm, lint];
  observe(e, {}, 0, "read");
  observe(e, { command: "node --test" });
  observe(e, { ...node, directory: "other" });
  observe(e, { command: "cd cart && node --test | tail -20" }, 0, "bash");
  for (const id of ["E1", "E2", "E3", "E4"]) assert.equal(passed(e, [id], [node]), false);
  observe(e, node);
  observe(e, npm);
  assert.equal(passed(e, ["E5"], checks), false);
  assert.equal(passed(e, ["E6", "E1"], checks), false);
  assert.ok(passed(e, ["E5", "E6"], checks));
  assert.deepEqual(e.checklist(checks).map(c => c.status), ["ok", "ok", "missing"]);
  observe(e, lint, 1);
  assert.equal(passed(e, ["E5", "E6"], checks), false);
  assert.ok(e.record({ status: "unverified", summary: "lint failed", evidenceIds: [] }, checks));
});

test("an overridden Bash execution context cannot clear a failed check", () => {
  const e = createEvidence(null, process.cwd());
  observe(e, node, 1);
  e.ingest({ content: [{ type: "toolCall", id: "t", name: "bash",
    arguments: { command: "cd cart && node --test", cwd: "elsewhere" } }] },
    [{ toolCallId: "t", toolName: "bash", isError: false }]);
  assert.ok(e.hasFailures);
  assert.equal(passed(e, ["E2"], [node]), false);
});

test("a concurrent write, a later write or a failed rerun invalidates earlier evidence", () => {
  const e = createEvidence(null, process.cwd());
  observe(e, node, 0, "run_verification", true);
  assert.equal(passed(e, ["E1"], [node]), false);
  observe(e, { command: "cd cart && node --test" }, 0, "bash");
  assert.ok(passed(e, ["E2"], [node]));
  observe(e, node, 1);
  observe(e, node);
  assert.equal(passed(e, ["E2"], [node]), false);
  assert.ok(passed(e, ["E4"], [node]));
  observe(e, {}, 0, "edit");
  assert.equal(passed(e, ["E4"], [node]), false);
});
