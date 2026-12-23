import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const model = (id, reasoningLevel) => ({ providerId: `offline-${id}`, modelId: id, reasoningLevel });
const roles = { planner: model("planner-a", "high"), executor: model("executor", "off"), review: model("review", "low") };
const selected = { providerId: "picode-orchestrator", modelId: "orchestrator", pluginConfiguration: JSON.stringify({ version: 1, ...roles }) };
const forward = "handoff_to_executor";
const back = "handoff_to_planner";
const call = (id, name, args) => ({ type: "tool_call", id, name, arguments: args });
const handoff = (id, extra = {}) => call(id, forward, { constraints: [], checks: [], ...extra, goal: "Check fixture", plan: "Inspect fixture.txt", verification: "Read the file", escalateWhen: "Missing", requireReview: true });
const complete = (id = "complete") => call(id, back, { reason: "completed", summary: "Fixture checked", changedFiles: [] });
const read = (id, path = "fixture.txt") => call(id, "read", { path });
const text = (value) => ({ type: "text", text: value });
export const unverified = call("unverified", "record_verification", {
  status: "unverified", summary: "Cannot run fixture tests", evidenceIds: [],
});
const passed = call("passed", "record_verification", {
  status: "passed", summary: "Checked fixture", evidenceIds: ["E1"],
});
const final = text(unverified.arguments.summary);
const review = [["review", [unverified]], ["review", [final]]];
const contains = (value, fragment) => JSON.stringify(value).includes(fragment);

export async function checkHostBoundaries({ session, send, scenarios, hub }) {
  async function run(name, steps, terminal = "done") {
    const key = "task-boundary-" + name;
    const seen = [];
    let scriptError;
    scenarios.set(key, async (request) => {
      const step = steps[seen.length];
      seen.push(request);
      assert.ok(step, `${name} exceeded ${steps.length} requests`);
      try { await step[2]?.(); } catch (error) { scriptError = error; }
      return step[1];
    });
    try { await send(key, selected); } finally { scenarios.delete(key); }
    if (scriptError) throw scriptError;
    assert.deepEqual(seen.map(({ modelId, thought, tools }) => [modelId, thought, tools.filter((t) => t.startsWith("handoff_to_"))]),
      steps.map(([phase]) => {
        const role = roles[phase === "paused" ? "planner" : phase];
        return [role.modelId, role.reasoningLevel, phase === "paused" ? [] : [phase === "executor" ? back : forward]];
      }), name);
    for (const [index, [phase, batch]] of steps.entries()) {
      assert.equal(seen[index].tools.includes("record_verification"), phase === "review", name);
      if (batch[0]?.name === "record_verification") {
        const result = seen[index + 1].messages.findLast((m) => m.role === "toolResult" && m.toolCallId === batch[0].id);
        assert.ok(result && !result.isError, name + " verification accepted");
      }
    }
    const activity = hub.readSurfaceSnapshot({ pluginId: "picode-orchestrator@offline", surfaceId: "orchestrator-activity",
      workspaceKey: session.cwd, sessionId: session.sessionId }).state;
    assert.equal(activity?.phase, terminal, name);
    if (terminal === "done" && name !== "retry-executor") {
      for (const role of Object.keys(roles)) {
        assert.equal(activity.requests[role], steps.filter(([step]) => step === role).length, name + " " + role);
      }
    }
    if (name === "evidence") assert.equal(activity.verification?.status, "passed");
    if (terminal === "done") {
      const leaf = session.readSessionTree().find(({ leaf }) => leaf);
      assert.equal(leaf?.role, "assistant");
      assert.equal(leaf.preview, steps.at(-1)[1][0].text, name);
    }
    return seen;
  }

  await run("question", [["planner", [text("The fixture is a text file.")]]]);

  const evidence = await run("evidence", [
    ["planner", [handoff("plan")]], ["executor", [complete()]],
    ["review", [read("evidence-read")]], ["review", [passed]], ["review", [text("Checked fixture.")]],
  ]);
  assert.ok(evidence[3].messages.some((m) => m.role === "toolResult" && m.toolCallId === "evidence-read" &&
    !m.isError && contains(m.content, "fixture")));

  assert.ok(evidence[3].messages.some(m => contains(m.content, "E1 read ok")));
  const mixedEvidence = await run("mixed-evidence", [
    ["planner", [handoff("mix-plan")]], ["executor", [complete("mix-complete")]],
    ["review", [read("mix-read")]], ["review", [passed, read("concurrent")]],
    ["review", [text("Premature conclusion")]], ["review", [passed]], ["review", [text("Checked fixture again.")]],
  ]);
  assert.ok(mixedEvidence[5].messages.some(m => contains(m.content, "record_verification")));

  const shell = await run("review-shell", [
    ["planner", [handoff("plan")]], ["executor", [complete()]],
    ["review", [call("other-command", "bash", { command: "echo fixture" })]],
    ["review", [call("fixed-test", "bash", { command: "node --test" })]], ...review,
  ]);
  assert.ok(shell[3].messages.some((m) => m.role === "toolResult" && m.toolCallId === "other-command" && m.isError));
  assert.ok(shell[4].messages.some((m) => m.role === "toolResult" && m.toolCallId === "fixed-test" && !m.isError));

  const guide = (commandId, text) => async () => {
    const ack = await session.bridge.admitSend({ text, commandId, clientId: "offline", delivery: "guide", streaming: true });
    assert.equal(ack.kind, "steer");
  };
  for (const phase of ["executor", "review"]) {
    const start = [["planner", [handoff("plan")]]];
    if (phase === "review") start.push(["executor", [complete("initial-completion")]]);
    for (const pending of [false, true]) {
      const name = phase + (pending ? "-pending-guide" : "-guide");
      const change = "Also check the fixture name for " + name + ".";
      const transfer = phase === "review" ? handoff("pending-repair") : complete("pending-completion");
      const guided = await run(name, [
        ...start, [phase, [pending ? transfer : read("before-guide")], guide(name, change)],
        ["planner", [handoff("revised-plan")]], ["executor", [complete()]], ...review,
      ]);
      assert.ok(guided[start.length + 1].messages.some((m) => m.role === "user" && contains(m.content, change)));
    }
    const name = phase + "-continue";
    const continued = await run(name, [
      ...start, [phase, [read(name)], guide(name, "continue")],
      ...(phase === "executor" ? [["executor", [complete()]]] : []), ...review,
    ]);
    assert.ok(continued[start.length + 1].messages.some((m) => m.role === "user" && contains(m.content, "continue")));
    assert.ok(continued.at(-2).messages.some((m) => m.role === "toolResult" &&
      m.toolCallId === (phase === "executor" ? "complete" : "initial-completion") && !m.isError && contains(m.content, "交接已登记")));
  }

  await run("retry-executor", [
    ["planner", [handoff("plan")]], ["executor", [{ type: "error", error: "503 Service Unavailable" }]],
    ["executor", [complete()]], ...review,
  ]);

  async function routeCase(name, config, script, expected) {
    const key = "task-boundary-" + name, seen = [];
    scenarios.set(key, async request => {
      seen.push(request);
      assert.ok(seen.length <= script.length, name);
      return script[seen.length - 1];
    });
    try { await send(key, { ...selected, pluginConfiguration: JSON.stringify({ version: 1, ...roles, ...config }) }); }
    finally { scenarios.delete(key); }
    assert.deepEqual(seen.map(s => s.modelId), expected, name);
    return seen;
  }
  const decide = (id, action) => call(id, "decide_progress", { action, summary: "Next step " + action });
  const checkpoint = await routeCase("bounded-checkpoint", { checkpointInterval: 4 }, [
    [handoff("plan-light")], [read("a")], [read("b")], [read("c")], [read("d")],
    [decide("check-done", "review")], [passed], [text("Verified once.")],
  ], ["planner-a", "executor", "executor", "executor", "executor", "planner-a", "review", "review"]);
  assert.deepEqual(checkpoint[5].tools, ["decide_progress"]);
  assert.ok(!checkpoint[5].messages.some(m => m.role === "toolResult"));
  // The status line survives, but the echoed handoff never reaches the provider:
  // the tool call arguments already carry the same text.
  assert.ok(checkpoint[1].messages.some(m => m.toolCallId === "plan-light" && contains(m.content, "交接已登记") &&
    !contains(m.content, "Plan: Inspect fixture.txt")));
  assert.ok(checkpoint[6].messages.some(m => m.toolCallId === "check-done" && contains(m.content, "交接已登记") &&
    !contains(m.content, "Next step review")));
  assert.ok(checkpoint[6].messages.some(m => m.role === "toolResult" && m.toolCallId === "d"));
  assert.ok(checkpoint[3].messages.some(m => contains(m.content, "Already requested this range")));

  const milestone = call("milestone", back, { reason: "progress", summary: "first stage done, next check fixture", changedFiles: [] });
  const quick = await routeCase("milestone", {}, [
    [handoff("start-work")], [read("first-check")], [milestone],
    [decide("keep-going", "continue")], [complete("second-check")], [passed], [text("Verified.")],
  ], ["planner-a", "executor", "executor", "planner-a", "executor", "review", "review"]);
  assert.ok(quick[3].messages.some(m => contains(m.content, "first stage done, next check fixture")));
  assert.ok(quick[4].tools.includes("write"));
  assert.ok(quick[5].messages.some(m => contains(m.content, "E1 read ok")));

  const conflict = await routeCase("plan-conflict", {}, [
    [handoff("pre-conflict")],
    [text("两处失败都源于计划里的一处自相矛盾。"), call("prevented", "write", { path: "should-not-exist.txt", content: "bad" })],
    [handoff("fixed-default")], [complete("fixed")], [unverified], [final],
  ], ["planner-a", "executor", "planner-a", "executor", "review", "review"]);
  assert.ok(conflict[2].messages.some(m => m.toolCallId === "prevented" && m.isError));

  const early = "PREMATURE-CHECKPOINT-REPORT";
  const recheck = await routeCase("premature-report", {}, [
    [handoff("original")], [call("conflict", back, { reason: "plan_conflict", summary: "Resolve two defaults", changedFiles: [] })],
    [text(early)], [unverified], [final],
  ], ["planner-a", "executor", "planner-a", "review", "review"]);
  assert.ok(!recheck[3].messages.some(m => contains(m.content, early)), "no duplicate report sent to Review");
  assert.ok(!(await readFile(session.sessionFile, "utf8")).includes(early), "no premature report persisted");

  const failTest = call("write-bad-test", "write", { path: "pipeline/cart.test.cjs", content: "require('node:test')('cart', () => require('node:assert/strict').equal(0, 1));" });
  const runTests = n => call("test-" + n, "bash", { command: "cd pipeline && node --test 2>&1 | tail -" + n });
  const passTest = call("fix-test", "write", { path: "pipeline/cart.test.cjs", content: "require('node:test')('cart', () => require('node:assert/strict').equal(1, 1));" });
  const verify = (id, directory) => call(id, "run_verification", { command: "node --test", ...(directory && { directory }) });
  const piped = await routeCase("masked-test", {}, [
    [handoff("initial-plan")], [failTest], [runTests(40)], [read("read-between")], [runTests(30)],
    [handoff("repair")], [passTest], [runTests(25)], [verify("verified-fix", "pipeline")], [complete("fixed-tests")], [unverified], [final],
  ], ["planner-a", "executor", "executor", "executor", "executor", "planner-a", "executor", "executor", "executor", "executor", "review", "review"]);
  assert.ok(piped[5].messages.some(m => m.toolCallId === "test-30" && !m.isError && contains(m.content, "ERR_ASSERTION")));
  assert.ok(piped[5].messages.some(m => contains(m.content, "same verification failed repeatedly")));
  assert.ok(!piped[8].messages.some(m => contains(m.content, "Verification succeeded")));
  assert.ok(piped[9].messages.some(m => m.toolCallId === "verified-fix" && !m.isError && contains(m.content, "Exit code: 0")));
  assert.ok(piped[9].messages.some(m => contains(m.content, "Verification succeeded")));

  const direct = await routeCase("direct-exit", {}, [
    [handoff("start")], [failTest], [verify("nonzero", "pipeline")], [passTest], [verify("zero", "pipeline")],
    [complete("tested")], [call("record-fix", "record_verification", { ...passed.arguments, evidenceIds: ["E2"] })], [text("Repaired.")],
  ], ["planner-a", "executor", "executor", "executor", "executor", "executor", "review", "review"]);
  assert.ok(direct[3].messages.some(m => m.toolCallId === "nonzero" && contains(m.content, "Exit code: 1")));
  assert.ok(direct[3].messages.some(m => contains(m.content, "A verification failed")));
  assert.ok(direct[5].messages.some(m => contains(m.content, "Verification succeeded")));
  assert.ok(direct[7].messages.some(m => m.toolCallId === "record-fix" && contains(m.content, "验收已登记")));

  const contract = { constraints: ["Never charge a negative amount", "Single discount"],
    checks: [{ command: "node --test", directory: "pipeline", required: true }] };
  const marker = "EXECUTOR-RETURNED-ONCE";
  const earlyReview = "SHOULD-NOT-DELIVER-BEFORE-ACCEPTANCE";
  const revised = await run("guide-inherits", [
    ["planner", [handoff("preserve", contract)]],
    ["executor", [call("write-before-guide", "write", { path: "package-note.txt", content: "only this exists" })],
      guide("change-discount", "Repeat discounts with a total cap of 60.")],
    ["planner", [handoff("replace", { constraints: ["Repeat up to 60"], supersededConstraints: ["Single discount"] })]],
    ["executor", [verify("preserved-test", "pipeline")]],
    ["executor", [call("single-copy", back, { reason: "completed", changedFiles: [], summary: marker })], guide("progress-at-return", "进度如何？")],
    ["review", [text(earlyReview), passed]], ["review", [text("Verified the change.")]],
  ]);
  const stage = req => req.messages.findLast(m => contains(m.content, "Active constraints"))?.content;
  assert.ok(contains(stage(revised[2]), "package-note.txt") && contains(stage(revised[2]), "observedEdits"));
  for (const req of [revised[3], revised[5]]) {
    assert.ok(contains(stage(req), "Never charge a negative amount"));
    assert.ok(contains(stage(req), "Repeat up to 60"));
    assert.ok(!contains(stage(req), "Single discount"));
    assert.ok(contains(stage(req), "pipeline"));
  }
  // Only the arguments carry the summary: the stage message references them and
  // the tool result echo is stripped from the request.
  assert.equal(JSON.stringify(revised[5].messages).split(marker).length - 1, 1);
  assert.ok(!JSON.stringify(revised[6].messages).includes(earlyReview));
  assert.ok(!(await readFile(session.sessionFile, "utf8")).includes(earlyReview));
  assert.ok(revised[6].messages.some(m => m.toolCallId === "passed" && contains(m.content, "验收已登记")));

  const missed = await routeCase("checklist-repair", {}, [
    [handoff("checklist", contract)], [verify("wrong-root")], [complete("missing-check")],
    [call("reject-root", "record_verification", passed.arguments)], [handoff("must-repair")],
    [verify("correct-directory", "pipeline")], [complete("ready")],
    [call("accept-exact", "record_verification", { ...passed.arguments, evidenceIds: ["E2"] })], [text("OK")],
  ], ["planner-a", "executor", "executor", "review", "review", "executor", "executor", "review", "review"]);
  assert.ok(missed[4].messages.some(m => m.toolCallId === "reject-root" && contains(m.content, "验收无效")));
  assert.ok(contains(stage(missed[5]), "pipeline") && contains(stage(missed[5]), "missing"));
  assert.ok(missed[8].messages.some(m => m.toolCallId === "accept-exact" && contains(m.content, "验收已登记")));

  const light = await routeCase("dynamic-thinking", { dynamicThinking: true,
    executor: model("executor", "high"), review: model("review", "high") }, [
    [handoff("start")], [verify("light-one")], [verify("light-two")],
    [call("check-in", back, { reason: "progress", summary: "check status", changedFiles: [] })],
    [decide("finish-up", "continue")], [complete("finished")], [passed], [text("Done.")],
  ], ["planner-a", "executor", "executor", "executor", "planner-a", "executor", "review", "review"]);
  assert.deepEqual(light.map(r => r.thought), ["high", "high", "high", "low", "low", "high", "high", "low"]);
  assert.equal(checkpoint[5].thought, "high", "dynamic thinking is opt-in");

  const duplicate = await routeCase("forced-report", {}, [
    [handoff("start")], [verify("check1", "pipeline")], [read("inspection")], [verify("check2", "pipeline")],
    [complete("report")], [verify("root")],
    [call("record-root", "record_verification", { ...passed.arguments, evidenceIds: ["E4"] })], [text("Done.")],
  ], ["planner-a", "executor", "executor", "executor", "executor", "review", "review", "review"]);
  assert.deepEqual(duplicate[4].tools, [back]);
  assert.ok(duplicate[5].tools.includes("run_verification"));
  assert.ok(duplicate[6].messages.some(m => m.toolCallId === "root" && !m.isError && contains(m.content, "Exit code: 0")));
  assert.ok(duplicate[6].messages.some(m => contains(m.content, "E4 run_verification ok")));
  assert.ok(duplicate[7].messages.some(m => m.toolCallId === "record-root" && contains(m.content, "验收已登记")));
  const ignored = await routeCase("missed-report", {}, [
    [handoff("start")], [verify("one")], [verify("two")], [read("one-more")],
    [decide("recover", "continue")], [complete("finish")], [unverified], [final],
  ], ["planner-a", "executor", "executor", "executor", "planner-a", "executor", "review", "review"]);
  assert.deepEqual(ignored[3].tools, [back]);
  assert.deepEqual(ignored[4].tools, ["decide_progress"]);
  assert.ok(ignored[5].tools.includes("write"));
  assert.ok(ignored[5].messages.some(m => m.toolCallId === "one-more" && m.isError));
  // A configured model missing from the catalog blocks the run before any
  // provider request; runtime tests cover that notice and reselection path.
  await routeCase("retry-fallback", { fallback: roles.review },
    [[{ type: "error", error: "503 Service Unavailable" }], [text("Fallback after retry.")]], ["planner-a", "review"]);
  const solo = await routeCase("solo", { planner: roles.executor, review: roles.executor },
    [[call("new-file", "write", { path: "solo.txt", content: "hello" })], [read("check-file", "solo.txt")],
      [passed], [text("Created solo.txt.")]], ["executor", "executor", "executor", "executor"]);
  assert.ok(solo.every(s => s.tools.includes("record_verification")));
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
  const implicit = await run("executor-note", [["planner", [handoff("plan")]], ["executor", [text(note)]], ...review]);
  assert.ok(implicit[2].messages.some((m) => m.role === "assistant" && contains(m.content, note)), "Review receives the original assistant note");

  const failed = call("failed-verification", back, { reason: "verification_failed", summary: "Counts differ", changedFiles: [] });
  const replan = await run("no-blockers", [
    ["planner", [handoff("first")]], ["executor", [failed]], ["planner", [handoff("revision")]], ["executor", [complete()]], ...review,
  ]);
  assert.ok(replan[2].messages.some((m) => m.role === "toolResult" && m.toolCallId === "failed-verification" && !m.isError));
  assert.ok(replan[2].messages.some((m) => contains(m.content, "Reason: verification_failed")));

  const mixed = await run("mixed-batch", [
    ["planner", [handoff("first")]], ["executor", [read("bad-read", "no-such-fixture.txt"), complete()]], ...review,
  ]);
  assert.ok(mixed[2].messages.some((m) => m.role === "toolResult" && m.toolCallId === "bad-read" && m.isError));
  assert.ok(mixed[2].messages.some((m) => contains(m.content, "Completion is unverified")));

  const empty = [["planner", [handoff("first")]], ["executor", [complete()]], ["review", [unverified]], ["review", []]];
  const corrected = await run("empty-then-valid", [...empty, ["review", [final]]]);
  assert.ok(corrected[4].messages.some((m) => contains(m.content, "non-empty final response")));
  await run("empty-twice", [...empty, ["review", [{ type: "thinking", text: "No visible answer" }]]], "blocked");
  const entries = (await readFile(session.sessionFile, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const notices = entries.filter((e) => e.type === "custom_message" && e.customType === "picode-orchestrator.notice" && e.display);
  assert.equal(notices.length, 2);
  assert.match(notices[0].content, /execute 阶段已完成 1 个工作批次.*必查项已通过 1\/1/);
  assert.ok(session.projector.getSnapshot().rows.window.some((r) => r.kind === "assistantText" && r.text === notices[1].content), "pause notice visible before reload");
  // The stored transcript keeps the echo, which is what the chat card renders.
  assert.ok((await readFile(session.sessionFile, "utf8")).split(/\r?\n/).some(line => line.includes("交接已登记") && line.includes("Next step review")),
    "card keeps the echoed handoff");
  // The fake provider keys off the last task-* message. Resume follows the blocked run.
  const resumed = [];
  scenarios.set("task-boundary-empty-twice", async request => {
    resumed.push(request);
    return [[handoff("after-resume")], [complete("after-resume-work")], [unverified], [final]][resumed.length - 1] ?? [final];
  });
  try { await send("恢复编排", selected); }
  finally { scenarios.delete("task-boundary-empty-twice"); }
  assert.ok(resumed[0]?.messages.some(m => contains(m.content, "Explicit resume from blocked")), "resume sees branch checkpoint");
  assert.deepEqual(resumed.map(r => r.modelId), ["planner-a", "executor", "review", "review"]);
  const baseRules = Array.from({ length: 15 }, (_, i) => "Cart requirement " + i);
  const guideStart = name => [
    ["planner", [handoff(name + "-first", { constraints: baseRules, checks: contract.checks })]],
    ["executor", [read(name + "-before")], guide(name + "-guide", "Change only the single discount and its old example.")],
  ];
  const delta = { constraints: ["stack", "cap", "nonnegative", "new example"], supersededConstraints: baseRules.slice(6, 8) };
  const large = await run("seventeen", [
    ...guideStart("large"), ["planner", [handoff("update", delta)]], ["executor", [complete("large-complete")]], ...review,
  ]);
  assert.ok(contains(stage(large[2]), "15/32"));
  assert.ok(contains(stage(large[3]), "new example") && !contains(stage(large[3]), "Cart requirement 6"));
  assert.ok(contains(stage(large[3]), "pipeline"));
  const over = { constraints: Array.from({ length: 18 }, (_, i) => "added " + i) };
  const correctedDelta = { ...delta, constraints: ["折".repeat(244), "new example"] };
  const retried = await run("fix-invalid-delta", [
    ...guideStart("recover"), ["planner", [handoff("too-many", over)]],
    ["planner", [handoff("too-long", { constraints: ["x".repeat(513)] })]],
    ["planner", [handoff("fits", correctedDelta)]], ["executor", [complete("retry-complete")]], ...review,
  ]);
  assert.ok(retried[3].messages.some(m => m.toolCallId === "too-many" && contains(m.content, "33/32")));
  assert.ok(retried[4].messages.some(m => m.toolCallId === "too-long" && m.isError));
  assert.ok(contains(stage(retried[5]), "折".repeat(244)));

  await run("pause-replan", [
    ...guideStart("pause"), ...[1, 2, 3].map(i => ["planner", [handoff("bad-" + i, over)]]),
  ], "blocked");
  const pausedEntries = (await readFile(session.sessionFile, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const current = pausedEntries.slice(pausedEntries.findLastIndex(e => e.message?.role === "user"));
  assert.equal(current.filter(e => e.customType === "picode-orchestrator.notice").length, 1);
  assert.ok(!current.some(e => e.message?.stopReason === "error"));
  assert.equal(current.findLast(e => e.customType === "picode-orchestrator.checkpoint.v1").data.userChanged, true);
  const restored = [];
  scenarios.set("task-boundary-pause-replan", async request => {
    restored.push(request);
    return [[handoff("adjust-after-pause", delta)], [complete("after-pause")], [unverified], [final]][restored.length - 1] ?? [final];
  });
  try { await send("@orchestrator resume", selected); }
  finally { scenarios.delete("task-boundary-pause-replan"); }
  assert.deepEqual(restored.map(r => r.modelId), ["planner-a", "executor", "review", "review"]);
  assert.ok(contains(stage(restored[0]), "User change"));
  assert.ok(contains(stage(restored[1]), "new example"));
  console.log("PASS: 17 merged constraints, 244-character retry, bounded corrections, clean pause and GUIDE resume");
  console.log("PASS: GUIDE preserves constraints and edits, exact verification checklist, one delivery, dynamic thinking");
  console.log("PASS: fixed verification exit codes, subdirectories, repeated checks and handoff-only turn");
  console.log("PASS: direct answer, read evidence, Review shell policy, Executor/Review guidance, same-role retry, Plan co-existence and exit, reason-based return, mixed batch, retained evidence and live empty-Review notice");
}
