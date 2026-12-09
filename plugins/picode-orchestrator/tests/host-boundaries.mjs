import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const model = (id, reasoningLevel) => ({ providerId: `offline-${id}`, modelId: id, reasoningLevel });
const roles = { planner: model("planner-a", "high"), executor: model("executor", "off"), review: model("review", "low") };
const selected = { providerId: "picode-orchestrator", modelId: "orchestrator", pluginConfiguration: JSON.stringify({ version: 1, ...roles }) };
const forward = "handoff_to_executor";
const back = "handoff_to_planner";
const call = (id, name, args) => ({ type: "tool_call", id, name, arguments: args });
const handoff = (id) => call(id, forward, { goal: "Check fixture", plan: "Inspect fixture.txt", verification: "Read the file", escalateWhen: "Missing", requireReview: true });
const complete = () => call("complete", back, { reason: "completed", summary: "Fixture checked", changedFiles: [] });
const read = (id, path = "fixture.txt") => call(id, "read", { path });
const text = (value) => ({ type: "text", text: value });
const final = text("Verified the boundary fixture.");
const contains = (value, fragment) => JSON.stringify(value).includes(fragment);

export async function checkHostBoundaries({ session, send, scenarios, hub }) {
  async function run(name, steps, terminal = "done", inspect = () => {}) {
    const key = "task-boundary-" + name;
    const seen = [];
    let scriptError;
    scenarios.set(key, async (request) => {
      const step = steps[seen.length];
      seen.push(request);
      if (!step) return [final];
      try { await step[2]?.(); } catch (error) { scriptError = error; }
      return step[1];
    });
    try { await send(key, selected); } finally { scenarios.delete(key); }
    if (scriptError) throw scriptError;
    assert.deepEqual(seen.map(({ modelId, thought, tools }) => [modelId, thought, tools.filter((t) => t === forward || t === back)]),
      steps.map(([phase]) => {
        const role = phase === "normal" ? model("planner-a", "off") : roles[phase === "paused" ? "planner" : phase];
        return [role.modelId, role.reasoningLevel, phase === "paused" || phase === "normal" ? [] : [phase === "executor" ? back : forward]];
      }), name);
    const activity = hub.readSurfaceSnapshot({ pluginId: "picode-orchestrator@offline", surfaceId: "orchestrator-activity",
      workspaceKey: session.cwd, sessionId: session.sessionId }).state;
    assert.equal(activity?.phase, terminal, name);
    assert.deepEqual(activity.roles.map(r => r.routes), ["planner", "executor", "review"].map(role =>
      steps.filter(([phase]) => phase === role).length), name + ": count main routes, not successes or bypasses");
    inspect(activity);
    if (terminal === "done") {
      const leaf = session.readSessionTree().find(({ leaf }) => leaf);
      assert.equal(leaf?.role, "assistant");
      assert.equal(leaf.preview, final.text);
    }
    return seen;
  }

  const guidetext = "Please check the fixture name too.";
  const guided = await run("guide", [
    ["planner", [handoff("plan")]],
    ["executor", [read("before-guide")], async () => {
      const ack = await session.bridge.admitSend({ text: guidetext, commandId: "fixture-guide", clientId: "offline", delivery: "guide", streaming: true });
      assert.equal(ack.kind, "steer");
    }],
    ["executor", [complete()]], ["review", [final]],
  ]);
  assert.ok(guided[2].messages.some((m) => m.role === "user" && contains(m.content, guidetext)));
  assert.ok(guided[3].messages.some((m) => m.role === "toolResult" && m.toolCallId === "complete" && !m.isError && contains(m.content, "交接已登记")));

  const reviewGuide = "Also mention which fixture you checked.";
  const reviewGuided = await run("review-guide", [
    ["planner", [handoff("plan")]], ["executor", [complete()]],
    ["review", [text("Initial finding.")], async () => {
      const ack = await session.bridge.admitSend({ text: reviewGuide, commandId: "review-guide", clientId: "offline", delivery: "guide", streaming: true });
      assert.equal(ack.kind, "steer");
    }],
    ["review", [final]],
  ]);
  assert.ok(reviewGuided[3].messages.some((m) => m.role === "user" && contains(m.content, reviewGuide)));

  await run("retry-executor", [
    ["planner", [handoff("plan")]], ["executor", [{ type: "error", error: "503 Service Unavailable" }]],
    ["executor", [complete()]], ["review", [final]],
  ], "done", ({ roles }) => {
    const e = roles.find(r => r.role === "Executor");
    assert.deepEqual([e.routes, e.retries, e.failed, e.completed], [2, 1, 1, 1]);
  });

  const mode = { pluginId: "picode-plan@offline", modeId: "plan" };
  const suspended = await run("plan-mode", [
    ["planner", [handoff("plan")]],
    ["executor", [read("before-plan")], () => session.setPluginSessionMode(mode)],
    ["paused", [read("during-plan")], () => session.setPluginSessionMode(null)],
    ["paused", [text("End the suspended run.")]],
  ], "paused");
  assert.ok(suspended[2].tools.includes("plan_submit"));
  assert.ok(!suspended[3].tools.includes("plan_submit"), "do not resurrect tools removed by Plan");
  assert.ok(suspended.slice(2).every((r) => r.tools.includes("read")));

  const note = "The boundary-only fixture marker is cedar.";
  const implicit = await run("executor-note", [["planner", [handoff("plan")]], ["executor", [text(note)]], ["review", [final]]]);
  assert.ok(implicit[2].messages.some((m) => m.role === "assistant" && contains(m.content, note)), "Review receives the original assistant note");

  const failed = call("failed-verification", back, { reason: "verification_failed", summary: "Counts differ", changedFiles: [] });
  const replan = await run("no-blockers", [
    ["planner", [handoff("first")]], ["executor", [failed]], ["planner", [handoff("revision")]], ["executor", [complete()]], ["review", [final]],
  ]);
  assert.ok(replan[2].messages.some((m) => m.role === "toolResult" && m.toolCallId === "failed-verification" && !m.isError));
  assert.ok(replan[2].messages.some((m) => contains(m.content, "Reason: verification_failed")));

  const mixed = await run("mixed-batch", [
    ["planner", [handoff("first")]], ["executor", [read("bad-read", "no-such-fixture.txt"), complete()]], ["review", [final]],
  ]);
  assert.ok(mixed[2].messages.some((m) => m.role === "toolResult" && m.toolCallId === "bad-read" && m.isError));
  assert.ok(mixed[2].messages.some((m) => contains(m.content, "Completion is unverified")));

  const empty = [["planner", [handoff("first")]], ["executor", [complete()]], ["review", []]];
  const corrected = await run("empty-then-valid", [...empty, ["review", [final]]]);
  assert.ok(corrected[3].messages.some((m) => contains(m.content, "non-empty final response")));
  await run("empty-twice", [...empty, ["review", [{ type: "thinking", text: "No visible answer" }]]], "blocked");
  const entries = (await readFile(session.sessionFile, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const notices = entries.filter((e) => e.type === "custom_message" && e.customType === "picode-orchestrator.notice" && e.display);
  assert.equal(notices.length, 1);
  assert.ok(session.projector.getSnapshot().rows.window.some((r) => r.kind === "assistantText" && r.text === notices[0].content), "pause notice visible before reload");
  const checked = (id, path = "fixture.txt") => {
    const c = handoff(id);
    c.arguments.checks = [{ id: "V1", expect: "Fixture text is present", action: { tool: "read", arguments: { path } } },
      { id: "V2", expect: "Check the rendered layout manually" }];
    return c;
  };
  const cited = ref => {
    const c = complete();
    c.arguments.results = [{ id: "V1", verdict: "supported", refs: [ref] }];
    return c;
  };
  const happy = await run("evidence-simple", [
    ["planner", [checked("check-plan")]], ["executor", [cited("real-proof"), read("real-proof")]], ["review", [final]],
  ], "done", ({verification: v}) => assert.deepEqual([v.supported,v.failed,v.pending], [1,0,1]));
  assert.ok(happy[2].messages.some(m => contains(m.content, "V1=supported, V2=pending")));
  await run("stale-proof", [
    ["planner", [checked("fresh-plan")]], ["executor", [cited("real-proof")]], ["review", [final]],
  ], "done", ({verification: v}) => assert.deepEqual([v.caveat,v.supported,v.pending], ["invalid-evidence",0,2]));

  const missing = "missing-check-fixture.txt";
  const recovered = await run("two-check-failures", [
    ["planner", [checked("p1", missing)]], ["executor", [read("first-error", missing)]],
    ["executor", [read("unrelated-success")]], ["executor", [read("second-error", missing)]],
    ["planner", [checked("p2")]], ["executor", [read("new-proof"), cited("new-proof")]], ["review", [final]],
  ], "done", ({verification:v}) => assert.deepEqual([v.revision,v.supported,v.pending], [2,1,1]));
  assert.ok(recovered[4].messages.some(m => contains(m.content, "V1 failed in separate verification batches")));
  assert.ok(recovered[2].messages.some(m => contains(m.content, "Recent evidence refs") && contains(m.content, "first-error")));
  const history = (await readFile(session.sessionFile, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(!history.some(entry => entry.customType === "picode-orchestrator.evidence"), "project refs without persisting duplicate evidence messages");
  await run("independent-probes", [
    ["planner", [checked("p1")]], ["executor", [read("optional-a","missing-a.txt")]],
    ["executor", [read("optional-b","missing-b.txt")]], ["executor", [complete()]], ["review", [final]],
  ], "done", ({verification:v}) => assert.deepEqual([v.supported,v.failed,v.pending], [0,0,2]));

  const conflict = await run("check-conflict", [
    ["planner", [checked("p1", missing)]], ["executor", [read("failure", missing), cited("failure")]], ["review", [final]],
  ], "blocked", ({verification:v,records}) => {
    assert.equal(v.failed, 1); assert.equal(records.at(-1).reason, "unresolved-check");
  });
  assert.ok(conflict[2].messages.some(m => contains(m.content, "V1=failed")));
  await run("handoff-limit", [
    ["planner", [handoff("p1")]], ["executor", [failed]], ["planner", [handoff("p2")]],
    ["executor", [failed]], ["planner", [handoff("p3")]], ["executor", [failed]], ["planner", [handoff("p4")]],
  ], "blocked", ({records}) => assert.equal(records.at(-1).reason, "handoff-limit"));
  let stopping;
  await run("cancel-executor", [
    ["planner", [handoff("start")]],
    ["executor", [text("Discard this answer.")], () => { stopping = session.bridge.stop(); }],
  ], "idle", s => { assert.equal(s.visible, false); assert.equal(s.roles[1].aborted, 1); });
  await stopping;
  const manual = await run("manual-exit", [
    ["planner", [handoff("start")]],
    ["executor", [read("ordinary-read")], () => session.setModel("offline-planner-a", "planner-a", "off")],
    ["normal", [final]],
  ], "idle", s => assert.equal(s.visible, false));
  assert.ok(manual.at(-1).tools.includes("write"));
  console.log("PASS: cancellation during Executor and immediate manual-model exit without handoff tools");
  console.log("PASS: same-batch evidence in three routes, stale references, per-check recovery, unrelated probes, unresolved failures, shared handoff limit and per-role retry accounting");
  console.log("PASS: Executor/Review guidance, same-role retry, Plan co-existence and exit, reason-based return, mixed batch, retained evidence and live empty-Review notice");
}
