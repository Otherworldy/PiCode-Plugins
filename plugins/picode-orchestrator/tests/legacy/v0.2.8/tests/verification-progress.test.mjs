import test from "node:test";
import assert from "node:assert/strict";
import { createEvidence } from "../src/evidence.mjs";
import { createProgress } from "../src/progress.mjs";
import { createWorkflow } from "../src/workflow.mjs";
import { canCall, projectTools, RUN, TO_PLANNER } from "../src/policy.mjs";

const command = "node --test";
const counts = "ℹ tests 30\nℹ pass 30\nℹ fail 0";
const proof = { status: "passed", summary: "checked", evidenceIds: ["E1"] };
const work = { outcome: "completed", hasTools: true };

function fixture() {
  const e = createEvidence(null, process.cwd()), p = createProgress();
  function step(name, args, text = "", note = "", exitCode = 0) {
    const msg = { content: [{ type: "text", text: note }, { type: "toolCall", name, arguments: args, id: "t" }] };
    const results = [{ toolName: name, toolCallId: "t", content: text, details: { exitCode } }];
    e.ingest(msg, results);
    return p.ingest(msg, results, e.lastBatch);
  }
  return { e, p, step, data: () => JSON.parse(p.summary()) };
}

test("pre-write prose expires, documentation keeps history only, code invalidates it", () => {
  const { e, step, data } = fixture();
  step(RUN, { command }, counts);
  assert.ok(e.record(proof));
  step("write", { path: "cart/README.md" }, "private", "README is missing");
  assert.equal(data().latestNote, "");
  assert.deepEqual(data().observedEdits, ["cart/README.md"]);
  assert.match(data().latestTest, /pass 30/);
  assert.match(data().testScope, /before documentation/);
  assert.equal(e.record(proof), false);
  step("edit", { path: "cart/main.js" });
  assert.equal(data().latestTest, "unknown");
  assert.equal(step(RUN, { command }, counts), false);
});

test("an exit-code failure survives a pipeline, a different directory and a read", () => {
  const { e, step } = fixture();
  step(RUN, { command, directory: "cart" }, counts, "", 1);
  assert.ok(e.hasFailures);
  step("bash", { command: "cd cart && node --test | tail -12" }, counts);
  step(RUN, { command }, counts);
  step("read", { path: "README.md" });
  assert.ok(e.hasFailures);
  assert.equal(e.record({ ...proof, evidenceIds: ["E4"] }), false);
  step("bash", { command: "cd ./cart && node --test" }, counts);
  assert.equal(e.hasFailures, false);
  assert.ok(e.record({ ...proof, evidenceIds: ["E5"] }));
});

test("a missing status and zero discovered Node tests are not passes", () => {
  for (const [text, code] of [[counts, null], ["ℹ tests 0\nℹ pass 0\nℹ fail 0", 0]]) {
    const { e, step } = fixture();
    step(RUN, { command }, text, "", code);
    assert.equal(e.lastBatch.verified, false);
    assert.equal(e.record(proof), false);
  }
});

test("simple inspections preserve evidence; repeat detection is scoped and resets after work", () => {
  const { e, p, step } = fixture();
  assert.equal(step(RUN, { command }, counts), false);
  step("bash", { command: "git status --short" });
  assert.ok(e.record(proof));
  assert.equal(step(RUN, { command }, counts), true);
  assert.equal(step(RUN, { command, directory: "cart" }, counts), false);
  step("edit", { path: "cart/test.js" });
  assert.equal(step(RUN, { command, directory: "cart" }, counts), false);
  step("bash", { command: "echo update > cart/test.js" });
  assert.equal(step(RUN, { command, directory: "cart" }, counts), false);
  p.newPlan();
  assert.equal(step(RUN, { command, directory: "cart" }, counts), false);
});

test("three advisory successes request reporting without supplying evidence", () => {
  const { e, step, data } = fixture();
  const check = cmd => step("bash", { command: "cd cart && node --test" + cmd }, counts);
  assert.equal(check('; echo "EXIT_STATUS=$?"'), false);
  assert.equal(check(' > out; echo "EXIT=$?"'), false);
  assert.equal(check(' --test-reporter=spec > tmp; echo "REAL_EXIT=$?"'), true);
  assert.match(data().testScope, /observation only/);
  assert.equal(e.lastBatch.verified, false);
  assert.equal(e.describe(), "");
  assert.equal(e.record(proof), false);
  step("write", { path: "cart/test.js" });
  assert.equal(check('; echo "EXIT_STATUS=$?"'), false);
});

test("only the current top-level role may submit fixed checks", () => {
  const allowed = (phase, input, parentToolCallId) => canCall(phase, { toolName: RUN, input, parentToolCallId });
  assert.equal(allowed("plan", { command }), false);
  assert.ok(allowed("execute", { command, directory: "cart" }));
  assert.ok(allowed("review", { command }));
  assert.equal(allowed("review", { command, directory: "cart" }), false);
  assert.equal(allowed("review", { command }, "x"), false);
  assert.equal(allowed("execute", { command: "npm test && echo ok" }), false);
});

test("forced handoff is a single restricted turn and a new requirement supersedes completion", () => {
  for (const next of ["missing", "progress", "completed", "guide"]) {
    const w = createWorkflow();
    w.start();
    w.handoffToExecutor({ goal: "cart" });
    w.finishTurn(work);
    w.finishTurn({ ...work, repeatedSuccess: true });
    assert.ok(w.reporting);
    const names = ["write", "read", "bash", RUN, TO_PLANNER];
    const messages = projectTools([{ role: "system", toolsAdded: names.map(name => ({ name })) }], "execute", false, w);
    assert.deepEqual(messages.flatMap(m => m.toolsAdded.map(t => t.name)), [TO_PLANNER]);
    for (const toolName of names) assert.equal(canCall("execute", { toolName }, false, w), toolName === TO_PLANNER);
    if (next === "missing") {
      assert.ok(w.finishTurn({ outcome: "completed", hasFinalText: true }).suppressResponse);
    } else {
      w.handoffToPlanner({ reason: next === "guide" ? "completed" : next });
      w.finishTurn({ ...work, guide: next === "guide" ? "replan" : "none" });
    }
    assert.equal(w.reporting, false);
    assert.equal(w.phase, next === "completed" ? "review" : "plan");
    assert.equal(w.checking, ["missing", "progress"].includes(next));
    assert.equal(w.checkpoint.revisions, 0);
  }
});
