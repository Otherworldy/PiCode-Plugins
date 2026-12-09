import assert from "node:assert/strict";
import { test } from "node:test";
import { createActivity, activityState } from "../src/activity.mjs";
import { createWorkflow } from "../src/workflow.mjs";

test("route attempts, retries and distinct outcomes belong to the issuing role; clocks include tools and stop on pause", () => {
  let now = 0;
  const a = createActivity(() => now);
  a.phase("plan"); a.route("plan", "user"); now = 12; a.finish("completed");
  a.phase("execute"); a.route("execute", "continuation"); a.route("plan", "direct");
  now += 10; a.finish("failed");
  a.route("execute", "retry"); a.finish("truncated"); now += 8;
  a.phase("review"); a.route("review", "continuation");
  now += 5; a.phase("paused"); a.route("paused", "user"); a.finish("aborted"); a.finish("aborted"); now += 1000;
  const [p,e,r] = a.snapshot();
  assert.deepEqual([p.routes,p.completed,p.elapsedMs], [1,1,12]);
  assert.deepEqual([e.routes,e.retries,e.completed,e.failed,e.truncated,e.elapsedMs], [2,1,0,1,1,18]);
  assert.deepEqual([r.routes,r.aborted,r.elapsedMs], [1,1,5]);
  a.route("plan", "retry"); a.finish("routeErrors"); a.finish("failed");
  assert.deepEqual([a.snapshot()[0].routeErrors,a.snapshot()[0].failed], [1,0]);
});

test("capsule counts do not imply billing or acceptance; only safe labels leave the workflow", () => {
  const w = createWorkflow(), a = createActivity(() => 0);
  w.start();
  w.handoffToExecutor({ goal: "private-goal", checks: [{ id: "V1", expect: "private-expectation" }] });
  w.finishTurn({ outcome: "completed", hasTools: true });
  w.handoffToPlanner({ reason: "completed", changedFiles: ["private-path"], summary: "private-log" });
  w.finishTurn({ outcome: "completed", hasTools: true });
  w.finishTurn({ outcome: "completed", hasFinalText: true }); w.settle();
  const state = activityState(w.phase, w, a);
  assert.equal(state.phase, "done"); assert.equal(state.visible, true);
  assert.match(state.evidenceZh, /1 项待验/); assert.doesNotMatch(JSON.stringify(state), /private-|全部通过/);
  assert.equal(activityState("idle", w, a).visible, false);
});
