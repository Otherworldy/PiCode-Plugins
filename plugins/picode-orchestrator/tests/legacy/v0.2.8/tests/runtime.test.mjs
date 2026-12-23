import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import register from "../extensions/orchestrator.mjs";
import { createWorkflow } from "../src/workflow.mjs";
import { canCall, guideKind, projectTools } from "../src/policy.mjs";
import { createEvidence } from "../src/evidence.mjs";
import { CHECKPOINT, account, configurationIssues, configurationProblem, formatMetrics, newMetrics,
  resolveRole, resumePoint, sameRoles, snapshot } from "../src/runtime.mjs";

const home = mkdtempSync(join(process.platform === "win32" ? "D:/tmp" : tmpdir(), "orchestrator-runtime-"));
process.env.USERPROFILE = process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { clearConfiguration, readConfiguration, writeConfiguration } = await import("../src/store.mjs");

const planner = { providerId: "demo", modelId: "big" };
const executor = { providerId: "demo", modelId: "small" };
const config = { version: 1, planner, executor, review: planner, fallback: executor };
const batch = { outcome: "completed", hasTools: true, didWork: true };
const final = { outcome: "completed", hasFinalText: true };

test("role restrictions apply to hidden, nested and malformed calls without modifying history", () => {
  const call = (phase, toolName, input) => canCall(phase, { toolName, input });
  for (const name of ["edit", "write", "codemode", "picode_subagent", "process", "unknown"]) {
    assert.equal(call("plan", name), false);
    assert.equal(call("review", name), false);
    assert.equal(call("execute", name), true);
  }
  assert.equal(canCall("plan", { toolName: "write", parentToolCallId: "abc" }), false);
  assert.equal(call("plan", "bash", { command: "npm test" }), false);
  assert.equal(call("review", "bash", { command: "npm test", timeout: 30 }), true);
  for (const command of ["npm test && echo hi", "npm test\n", "npm test > output", "npm test -- --updateSnapshot", undefined]) {
    assert.equal(call("review", "bash", { command }), false);
  }
  assert.equal(call("review", "bash", { command: "npm test", cwd: ".." }), false);
  const tools = [{ name: "read" }, { name: "edit" }];
  const msg = { role: "system", toolsAdded: tools, toolsRemoved: tools };
  const [view] = projectTools([msg], "plan");
  assert.deepEqual(view.toolsAdded, [tools[0]]);
  assert.deepEqual(view.toolsRemoved, [tools[0]]);
  assert.equal(msg.toolsAdded.length, 2);
});

test("new instructions override a queued completion and progress queries keep the executor", () => {
  const classify = (...texts) => guideKind(texts.map(content => ({ role: "user", content })));
  assert.equal(classify("继续"), "continue");
  assert.equal(classify("进度如何？"), "progress");
  assert.equal(classify("continue", [{ type: "text", text: "不要改数据库" }]), "replan");
  const w = createWorkflow();
  w.start();
  w.handoffToExecutor({ plan: "old plan" });
  w.finishTurn(batch);
  w.finishTurn({ ...batch, guide: "progress" });
  assert.equal(w.phase, "execute");
  w.handoffToPlanner({ reason: "completed" });
  w.finishTurn({ ...batch, guide: "replan" });
  assert.equal(w.phase, "plan");
  assert.equal(w.pending, null);
  assert.equal(w.checkpoint.revisions, 0);
});

test("verification uses current results, rejects stale and invented references and tracks repeated failures", () => {
  const e = createEvidence();
  const step = (name, command, isError = false) => e.ingest(
    { content: [{ type: "toolCall", name, id: "x", arguments: { command } }] },
    [{ toolCallId: "x", isError }]);
  const pass = id => e.record({ status: "passed", summary: "checked", evidenceIds: [id] });
  assert.equal(pass("E1"), false);
  assert.equal(step("bash", "npm test", true), false);
  step("read");
  step("edit");
  assert.equal(step("bash", "npm test", true), true);
  assert.equal(pass("E2"), false);
  assert.equal(pass("E3"), false);
  step("bash", "npm test");
  assert.equal(pass("E4"), true);
  step("write");
  assert.equal(e.verdict, undefined);
  assert.equal(pass("E4"), false);
  assert.equal(e.record({ status: "unverified", summary: "missing dependency", evidenceIds: [] }), true);
  assert.equal(e.verdict.status, "unverified");
});

test("repeated verification overrides completion and consumes limited rework budget", () => {
  const w = createWorkflow({ maxRevisions: 1 });
  w.start();
  for (const target of ["plan", "blocked"]) {
    w.handoffToExecutor();
    w.finishTurn(batch);
    w.handoffToPlanner({ reason: "completed" });
    w.finishTurn({ ...batch, repeatedVerification: true });
    assert.equal(w.phase, target);
  }
});

test("identical model and effort can skip handoffs but changes require a verdict", () => {
  const single = { ...config, executor: { ...planner, reasoningLevel: "medium" } };
  assert.equal(sameRoles(single), true);
  assert.equal(sameRoles({ ...single, alwaysOrchestrate: true }), false);
  assert.equal(sameRoles({ ...single, review: { ...planner, reasoningLevel: "high" } }), false);
  const w = createWorkflow({ solo: true });
  w.start();
  assert.equal(w.phase, "execute");
  w.finishTurn({ ...batch, dirty: true });
  assert.equal(w.finishTurn({ ...final, dirty: true }).suppressResponse, true);
  w.finishTurn({ ...final, dirty: true, verdict: { status: "passed" } });
  w.settle();
  assert.equal(w.phase, "done");
});

test("resume is branch, workspace, session and configuration scoped and refuses a completed run", () => {
  const branch = [];
  const ctx = { cwd: "/project", sessionManager: { getBranch: () => branch, getSessionId: () => "abc" } };
  const w = createWorkflow();
  w.start();
  w.handoffToExecutor({ plan: "restore me" });
  w.finishTurn(batch);
  branch.push({ type: "custom", customType: CHECKPOINT, data: snapshot(ctx, config, w) });
  const resume = resumePoint(ctx, config);
  assert.match(resume.lastPlan, /restore me/);
  assert.equal(resumePoint({ ...ctx, cwd: "/other" }, config), null);
  assert.equal(resumePoint(ctx, { ...config, executor: planner }), null);
  w.stop();
  w.start(resume);
  assert.equal(w.phase, "plan");
  assert.equal(w.checkpoint.startedWork, true);
  branch.push({ type: "message", message: { role: "assistant", stopReason: "stop" } });
  assert.equal(resumePoint(ctx, config), null);
});

test("headless extension uses the shared configuration and ignores session copies", () => {
  const handlers = {}, active = new Set(), notices = [], signal = new AbortController().signal;
  const big = { provider: "demo", id: "big", thinkingLevelMap: { high: "high" } };
  const small = { provider: "demo", id: "small", thinkingLevelMap: { low: "low" } };
  const modelRegistry = {
    find: (provider, id) => [big, small].find(model => model.provider === provider && model.id === id),
    getAvailable: () => [big, small],
  };
  const model = { provider: "picode-orchestrator", id: "orchestrator" };
  const shared = { version: 1, planner: { providerId: "demo", modelId: "big", reasoningLevel: "high" },
    executor: { providerId: "demo", modelId: "small", reasoningLevel: "low" },
    review: { providerId: "demo", modelId: "big", reasoningLevel: "high" } };
  clearConfiguration();
  writeConfiguration(shared);
  const other = { ...shared, planner: { providerId: "demo", modelId: "small", reasoningLevel: "low" } };
  const ctx = { signal, model, modelRegistry, sessionManager: { getBranch: () => [
    { type: "custom", customType: "picode.model-configuration", data: { providerId: model.provider, modelId: model.id, configuration: JSON.stringify(other) } },
  ] } };
  let route;
  register({
    on: (name, handler) => { handlers[name] = handler; },
    registerTool() {}, registerVirtualModel: m => { route = m.route; },
    sendMessage: ({ content }) => notices.push(content),
    getActiveTools: () => [...active], setActiveTools: names => { active.clear(); names.forEach(t => active.add(t)); },
  });
  handlers.before_agent_start({}, ctx);
  handlers.agent_start({}, ctx);
  assert.deepEqual(route({ signal, reason: "initial" }, ctx), { model: big, thinkingLevel: "high" });
  assert.equal(active.has("handoff_to_executor"), true);
  assert.throws(() => resolveRole(modelRegistry, { ...shared, planner: { providerId: "demo", modelId: "missing" } }, "planner"));
  assert.deepEqual(resolveRole(modelRegistry, { ...shared, planner: { providerId: "demo", modelId: "missing" },
    fallback: { providerId: "demo", modelId: "small", reasoningLevel: "low" } }, "planner", true).model, small);
  assert.deepEqual(configurationIssues(modelRegistry, { ...shared, executor: { providerId: "demo", modelId: "missing" } }),
    [{ role: "executor", providerId: "demo", modelId: "missing", reason: "missing" }]);
  assert.deepEqual(configurationIssues(modelRegistry, { ...shared, review: { providerId: "demo", modelId: "missing" } }),
    [{ role: "review", providerId: "demo", modelId: "missing", reason: "missing" }]);
  assert.deepEqual(configurationIssues(modelRegistry, { ...shared, planner: { providerId: "demo", modelId: "small", reasoningLevel: "max" } }),
    [{ role: "planner", providerId: "demo", modelId: "small", reasoningLevel: "max", reason: "level" }]);
  assert.deepEqual(configurationIssues(modelRegistry, { ...shared, fallback: { providerId: "demo", modelId: "missing" } }),
    [{ role: "fallback", providerId: "demo", modelId: "missing", reason: "missing" }]);
  assert.match(configurationProblem([{ role: "planner", providerId: "demo", modelId: "small", reasoningLevel: "max", reason: "level" }]),
    /Planner 模型 demo\/small 不支持思考等级 max/);
  handlers.agent_settled({ aborted: true }, ctx);
  assert.equal(active.size, 0);

  writeConfiguration({ ...shared, fallback: { providerId: "demo", modelId: "missing" } });
  handlers.before_agent_start({}, ctx);
  assert.match(notices.at(-1), /备用模型.*demo\/missing 不在当前可用目录中/);
  assert.throws(() => route({ signal, reason: "initial" }, ctx), /没有活动的编排/);
  assert.equal(active.size, 0);
  assert.deepEqual(readConfiguration(), { ...shared, fallback: { providerId: "demo", modelId: "missing" } });
});

test("resume cannot create a checkpoint from nothing and repeated stats keep the same branch", async () => {
  const handlers = {}, commands = {}, notices = [], signal = new AbortController().signal;
  const model = { provider: "picode-orchestrator", id: "orchestrator" };
  const big = { provider: "demo", id: "big" };
  const small = { provider: "demo", id: "small" };
  const modelRegistry = {
    find: (provider, id) => [big, small].find(candidate => candidate.provider === provider && candidate.id === id),
    getAvailable: () => [big, small],
  };
  clearConfiguration();
  writeConfiguration(config);
  const branch = [{ id: "selection", type: "custom", customType: "picode.model-configuration",
    data: { providerId: model.provider, modelId: model.id, configuration: JSON.stringify({ ...config, executor: big }) } }];
  const ctx = { signal, model, modelRegistry, sessionManager: { getBranch: () => branch, getLeafId: () => branch.at(-1).id } };
  let route;
  register({
    on: (name, handler) => { handlers[name] = handler; },
    registerCommand: (name, command) => { commands[name] = command.handler; },
    registerTool() {}, registerVirtualModel: m => { route = m.route; },
    sendMessage: ({ content }) => {
      notices.push(content);
      branch.push({ id: "notice-" + notices.length, type: "custom_message" });
    },
  });
  handlers.before_agent_start({ prompt: "恢复编排" }, ctx);
  handlers.agent_start({}, ctx);
  assert.throws(() => route({ signal, reason: "initial" }, ctx), /未完成编排/);
  assert.ok(handlers.tool_call({ toolName: "read" }, ctx).block);
  const event = { outcome: "completed", entries: [], toolResults: [], context: { pendingMessages: [] },
    message: { stopReason: "stop", content: [{ type: "text", text: "Hello" }] } };
  const missing = handlers.turn_end({ ...event, toolResults: [{ isError: true }] }, ctx);
  assert.ok(!missing.entries.some(e => e.customType === CHECKPOINT));
  handlers.agent_settled({ aborted: true }, ctx);
  handlers.before_agent_start({ prompt: "Explain" }, ctx);
  handlers.agent_start({}, ctx);
  handlers.turn_end(event, ctx);
  branch.push({ id: "answer", type: "message", message: { ...event.message, role: "assistant" } });
  handlers.agent_settled({ aborted: false }, ctx);
  const stats = commands["orchestrator-stats"];
  await stats("", ctx);
  await stats("", ctx);
  assert.match(notices.at(-1), /planner · 1/);
  assert.equal(notices.at(-1), notices.at(-2));
  branch.splice(1);
  await stats("", ctx);
  assert.match(notices.at(-1), /没有编排统计/);
});

test("review usage includes tool cost and tracks unknown fees separately", () => {
  const stats = newMetrics();
  account(stats.review, { message: { usage: { input: 30, output: 12, reasoning: 5, cacheRead: 8, cost: { total: 0.5 } } },
    toolResults: [{ usage: { input: 4, reasoning: 2, cost: { total: 1 } } }], outcome: "completed" }, 140);
  account(stats.review, { message: {}, toolResults: [], outcome: "error" }, 10);
  assert.equal(stats.planner.requests, 0);
  assert.deepEqual(stats.review, { requests: 2, errors: 1, elapsedMs: 150, input: 34, output: 12,
    reasoning: 7, missingReasoning: 1, cacheRead: 8, cacheWrite: 0, cost: 1.5, missingCost: 1 });
  assert.ok(formatMetrics(stats).includes("输入/输出 34/12 · 推理 7（部分未知）"));
});

test("reasoning distinguishes zero from missing and invalid usage per role", () => {
  const stats = newMetrics();
  account(stats.planner, { message: { usage: { reasoning: 0 } }, toolResults: [{}] }, 1);
  account(stats.executor, { message: {}, toolResults: [] }, 1);
  for (const reasoning of [undefined, null, -1, NaN, Infinity, "3"]) {
    account(stats.review, { message: { usage: { reasoning } }, toolResults: [] }, 1);
  }
  const display = formatMetrics(stats);
  assert.match(display, /planner .*推理 0 ·/);
  assert.match(display, /executor .*推理 未知/);
  assert.match(display, /review .*推理 未知/);
  for (const reasoning of [3, 4]) {
    account(stats.review, { message: { usage: { reasoning } }, toolResults: [] }, 1);
  }
  assert.equal(stats.review.reasoning, 7);
  assert.match(formatMetrics(stats), /review .*推理 7（部分未知）/);
});

test("snapshot updates, concurrent reads and mixed validation calls do not certify modifications", () => {
  const e = createEvidence();
  const command = "npm test -- --updateSnapshot";
  e.ingest({ content: [
    { type: "toolCall", name: "bash", id: "a", arguments: { command } },
    { type: "toolCall", name: "read", id: "b", arguments: {} },
  ] }, [{ toolCallId: "a" }, { toolCallId: "b" }]);
  assert.equal(e.dirty, true);
  assert.equal(e.describe(), "");
  e.ingest({ content: [] }, [{ toolCallId: "c", toolName: "read" }]);
  assert.equal(e.record({ status: "passed", evidenceIds: ["E2"], summary: "read back" }), true);
  e.ingest({ content: [] }, [{ toolName: "record_verification" }, { toolName: "handoff_to_planner" }]);
  assert.equal(e.verdict, undefined);
});

test("restoring an interrupted task preserves unresolved test failures but not old passing evidence", () => {
  const e = createEvidence();
  const testMessage = { content: [{ type: "toolCall", name: "bash", id: "x", arguments: { command: "npm test" } }] };
  e.ingest(testMessage, [{ toolCallId: "x", isError: true }]);
  const branch = [];
  const ctx = { cwd: "/demo", sessionManager: { getBranch: () => branch, getSessionId: () => "session" } };
  const w = createWorkflow();
  w.start();
  w.handoffToExecutor();
  w.finishTurn(batch);
  const data = snapshot(ctx, config, w, e);
  assert.doesNotMatch(JSON.stringify(data), /npm test/);
  branch.push({ type: "custom", customType: CHECKPOINT, data });
  const restored = createEvidence(resumePoint(ctx, config));
  restored.ingest({ content: [] }, [{ toolCallId: "r", toolName: "read" }]);
  assert.equal(restored.record({ status: "passed", evidenceIds: ["E1"], summary: "read" }), false);
  restored.ingest(testMessage, [{ toolCallId: "x", isError: false }]);
  assert.equal(restored.record({ status: "passed", evidenceIds: ["E2"], summary: "tests passed" }), true);
  data.failedChecks = [["garbage", 1]];
  assert.equal(resumePoint(ctx, config), null);
});

test("failed or blocked milestones consume revisions and restoring does not refill limits", () => {
  const w = createWorkflow({ maxRevisions: 1 });
  w.start();
  w.handoffToExecutor();
  w.finishTurn(batch);
  w.handoffToPlanner({ reason: "progress", blockers: ["stuck"] });
  w.finishTurn(batch);
  assert.equal(w.checkpoint.revisions, 1);
  const saved = w.checkpoint;
  w.stop();
  w.start(saved);
  assert.equal(w.checkpoint.handoffs, 2);
  w.handoffToExecutor();
  w.finishTurn(batch);
  w.handoffToPlanner({ reason: "progress" });
  w.finishTurn({ ...batch, failedTools: 1 });
  assert.equal(w.phase, "blocked");
  assert.equal(w.records.at(-1).reason, "revision-limit");
});

test("both unsupported claims of success are suppressed", () => {
  const w = createWorkflow();
  w.start();
  w.handoffToExecutor();
  w.finishTurn(batch);
  w.finishTurn(final);
  assert.equal(w.finishTurn(final).suppressResponse, true);
  assert.equal(w.finishTurn(final).suppressResponse, true);
  assert.equal(w.phase, "blocked");
});
