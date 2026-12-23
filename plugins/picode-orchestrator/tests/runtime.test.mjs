import assert from "node:assert/strict";
import test from "node:test";
import { CHECKPOINT, account, configurationIssues, configurationProblem, formatMetrics, newMetrics, resumePoint, roleOf, snapshot } from "../src/runtime.mjs";
import { createWorkflow, EXECUTION, PLANNING } from "../src/workflow.mjs";

const registry = (models) => ({
  find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
  getAvailable: () => models,
});
const physical = { provider: "acme", id: "big", api: "openai-responses", reasoning: true, thinkingLevelMap: { xhigh: "high" } };

test("roles map onto the two phases", () => {
  assert.equal(roleOf(PLANNING), "planner");
  assert.equal(roleOf(EXECUTION), "executor");
  assert.deepEqual(Object.keys(newMetrics()), ["planner", "executor"]);
});

test("configuration issues cover both roles and both failure kinds", () => {
  const config = {
    planner: { providerId: "acme", modelId: "big", reasoningLevel: "max" },
    executor: { providerId: "acme", modelId: "gone" },
  };
  const issues = configurationIssues(registry([physical]), config);
  assert.deepEqual(issues, [
    { role: "planner", providerId: "acme", modelId: "big", reasoningLevel: "max", reason: "level" },
    { role: "executor", providerId: "acme", modelId: "gone", reason: "missing" },
  ]);
  const message = configurationProblem(issues);
  assert.ok(message.startsWith("Orchestrator 配置不可用："));
  assert.ok(message.includes("Planner 模型 acme/big 不支持思考等级 max"));
  assert.ok(message.includes("Executor 模型 acme/gone 不在当前可用目录中"));
  assert.deepEqual(configurationIssues(registry([physical]), { planner: { providerId: "acme", modelId: "big" }, executor: { providerId: "acme", modelId: "big" } }), []);
  assert.equal(configurationIssues(undefined, undefined).length, 0);
});

test("metrics accumulate usage and flag what providers omit", () => {
  const stats = newMetrics().planner;
  account(stats, {
    outcome: "completed",
    message: { usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2, reasoning: 3, cost: { total: 0.25 } } },
    toolResults: [{ usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } }],
  }, 1500);
  assert.equal(stats.requests, 1);
  assert.equal(stats.input, 11);
  assert.equal(stats.output, 6);
  assert.equal(stats.cacheRead, 100);
  assert.equal(stats.reasoning, 3);
  assert.equal(stats.cost.toFixed(2), "0.26");
  assert.equal(stats.elapsedMs, 1500);
  account(stats, { outcome: "error", message: {}, toolResults: [] }, 500);
  assert.equal(stats.errors, 1);
  assert.equal(stats.missingCost, 1);
  assert.ok(formatMetrics(newMetrics()).includes("planner · 0 次"));
  assert.equal(formatMetrics(null), "当前分支没有编排统计。");
});

function context(branch, session = "s1", cwd = "/w") {
  return {
    cwd,
    sessionManager: { getSessionId: () => session, getBranch: () => branch },
  };
}

const checkpoint = (data) => ({ type: "custom", customType: CHECKPOINT, id: "c1", data });
const config = { version: 2, planner: { providerId: "acme", modelId: "big" }, executor: { providerId: "acme", modelId: "small" } };

test("snapshot carries the workflow state needed to resume", () => {
  const flow = createWorkflow();
  flow.start();
  flow.exitPlan("Plan.");
  flow.finishExecutionTurn({ pendingUser: true });
  const data = snapshot(context([]), config, flow);
  assert.equal(data.session, "s1");
  assert.equal(data.cwd, "/w");
  assert.equal(data.config, JSON.stringify(config));
  assert.deepEqual({ phase: data.phase, plan: data.plan, since: data.since, forced: data.forced }, {
    phase: EXECUTION, plan: "Plan.", since: 1, forced: "interruption",
  });
});

test("resume accepts only a matching, still-open checkpoint", () => {
  const flow = createWorkflow();
  flow.start();
  flow.exitPlan("Plan.");
  const data = snapshot(context([]), config, flow);
  assert.deepEqual(resumePoint(context([checkpoint(data)]), config), data);

  assert.equal(resumePoint(context([checkpoint({ ...data, session: "s2" })]), config), null);
  assert.equal(resumePoint(context([checkpoint({ ...data, cwd: "/other" })]), config), null);
  assert.equal(resumePoint(context([checkpoint({ ...data, config: "{}" })]), config), null);
  assert.equal(resumePoint(context([checkpoint({ ...data, phase: "review" })]), config), null);
  assert.equal(resumePoint(context([checkpoint({ ...data, since: -1 })]), config), null);
  assert.equal(resumePoint(context([checkpoint({ ...data, forced: "other" })]), config), null);
  assert.equal(resumePoint(context([checkpoint({ ...data, plan: 7 })]), config), null);
});

test("a later user message or final answer closes the checkpoint", () => {
  const flow = createWorkflow();
  flow.start();
  flow.exitPlan("Plan.");
  const data = snapshot(context([]), config, flow);
  const userAfter = [{ type: "message", message: { role: "user", content: "next task" } }];
  const answerAfter = [{ type: "message", message: { role: "assistant", content: [], stopReason: "stop" } }];
  assert.equal(resumePoint(context([checkpoint(data), ...userAfter]), config), null);
  assert.equal(resumePoint(context([checkpoint(data), ...answerAfter]), config), null);
  assert.deepEqual(resumePoint(context([checkpoint(data), { type: "message", message: { role: "assistant", content: [], stopReason: "toolUse" } }]), config), data);
  assert.equal(resumePoint(context([{ type: "message", message: { role: "user", content: "x" } }]), config), null);
});

test("a resumed workflow keeps its plan, counter and pending hand-back", () => {
  const flow = createWorkflow();
  flow.start();
  flow.exitPlan("Plan.");
  for (let turn = 0; turn < 30; turn++) flow.finishExecutionTurn({});
  const data = snapshot(context([]), config, flow);
  const restored = createWorkflow();
  restored.restore(resumePoint(context([checkpoint(data)]), config));
  assert.equal(restored.phase, EXECUTION);
  assert.equal(restored.since, 30);
  assert.equal(restored.forced, "review");
  assert.ok(restored.pendingStep().startsWith("[plan review due] 30 invocations"));
});
