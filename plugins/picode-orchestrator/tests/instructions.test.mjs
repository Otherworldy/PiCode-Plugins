import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ENTER_DESCRIPTION, ENTER_TOOL, EXECUTOR_PROTOCOL, EXIT_TOOL, handbackNotice, planHandoff, reviewRequest } from "../src/protocol.mjs";
import { boundaryPlan, instructionPlan, pluginRuntime, runtimeSupport } from "../src/runtime-api.mjs";

// ---------------------------------------------------------------------------
// Pure plan builder

const put = (view, index = 0) => instructionPlan(view)[index];

test("a phase opener is a system instruction scoped to the phase", () => {
  const ops = instructionPlan({ phase: "execution", phaseStep: { step: "plan_mode_handoff", content: "Plan mode is off." } });
  assert.deepEqual(ops, [{
    op: "put", id: "phase-step", role: "system", content: "Plan mode is off.", scope: "phase", fallback: "user",
  }]);
});

test("a scheduled review is one-shot and clearing is explicit", () => {
  assert.deepEqual(instructionPlan({ phase: "execution", reviewStep: "[plan review due] …" }), [{
    op: "put", id: "review-step", role: "system", content: "[plan review due] …", scope: "nextRequest", fallback: "user",
  }]);
  assert.deepEqual(instructionPlan({ phase: "execution", reviewDue: false }), [{ op: "clear", id: "review-step" }]);
  assert.deepEqual(instructionPlan({ phase: "execution", reviewDue: null }), []);
  assert.equal(instructionPlan({ phase: "planning" }).length, 0);
});

test("a boundary plan carries the phase, the instructions and the concurrency tokens", () => {
  const context = { kind: "turn_end", boundaryId: "b7", runId: "r2", branch: "br", revision: "r1", phase: null };
  const plan = boundaryPlan(context, { phase: "execution", phaseStep: { content: "step" } });
  assert.deepEqual(plan, {
    kind: "turn_end", boundaryId: "b7", runId: "r2", expectedBranch: "br", expectedRevision: "r1",
    commitId: "orchestrator-b7", phase: "execute",
    instructions: [{ op: "put", id: "phase-step", role: "system", content: "step", scope: "phase", fallback: "user" }],
  });
  assert.equal(boundaryPlan(context, { phase: undefined }), undefined);
});

test("runtime detection follows the published shape, not a version", () => {
  assert.equal(pluginRuntime({}), undefined);
  assert.equal(pluginRuntime({ runtime: {} }), undefined);
  assert.equal(pluginRuntime(null), undefined);
  assert.equal(pluginRuntime({ runtime: { get runtime() { throw Error("x"); } } }), undefined);
  const shape = Object.fromEntries(["capabilities", "getModelCapabilities", "on", "onBoundary", "registerVirtualModel", "readCheckpoint"]
    .map(name => [name, () => {}]));
  assert.equal(pluginRuntime({ runtime: shape }), shape);
  assert.deepEqual(runtimeSupport(undefined), {
    instructions: false, checkpoints: false, inputs: false, toolPolicy: false, modelCapabilities: false, hostVersion: null,
  });
  const support = runtimeSupport({
    capabilities: () => ({ hostVersion: "5.1.0", capabilities: {
      "runtime.instructions": { version: 1, status: "available" },
      "runtime.checkpoints": { version: 1, status: "unsupported" },
      "runtime.consumedInputEvents": { version: 1, status: "unknown" },
      "runtime.requestToolPolicy": { version: 1, status: "available" },
      "runtime.capabilities": { version: 1, status: "available" },
    } }),
  });
  assert.deepEqual(support, { instructions: true, checkpoints: false, inputs: false, toolPolicy: true, modelCapabilities: true, hostVersion: "5.1.0" });
});

// ---------------------------------------------------------------------------
// The extension against a stub host that speaks the runtime protocol

const home = mkdtempSync(join(process.env.PICODE_TEST_TMP ?? (process.platform === "win32" ? "D:/tmp" : tmpdir()), "orch-rt-"));
process.env.HOME = process.env.USERPROFILE = home;
const { writeConfiguration } = await import("../src/store.mjs");
const { default: orchestrator } = await import("../extensions/orchestrator.mjs");

const model = { provider: "acme", id: "big", api: "openai-responses", reasoning: true };
const configuration = {
  version: 2,
  planner: { providerId: "acme", modelId: "big", reasoningLevel: "high" },
  executor: { providerId: "acme", modelId: "small" },
};
writeConfiguration(configuration);

function stubHost({ runtimeAvailable }) {
  const handlers = new Map();
  const tools = new Map();
  const boundaries = [];
  const registrations = {};
  const runtime = runtimeAvailable ? {
    capabilities: () => ({ hostVersion: "5.1.0", capabilities: Object.fromEntries([
      "runtime.capabilities", "runtime.instructions", "runtime.requestToolPolicy",
      "runtime.consumedInputEvents", "runtime.checkpoints",
    ].map(id => [id, { version: 1, status: "available" }])) }),
    getModelCapabilities: () => ({ status: "resolved", model: { providerId: "acme", modelId: "big" },
      midConversationSystemMessages: { status: "available", evidence: [] } }),
    on: (name, fn) => { (registrations[name] ??= []).push(fn); return () => {}; },
    onBoundary: (kind, fn) => { boundaries.push({ kind, fn }); return () => {}; },
    registerVirtualModel: () => {},
    readCheckpoint: () => ({ status: "empty" }),
  } : undefined;
  const pi = {
    ...(runtime ? { runtime } : {}),
    sendMessage: () => {},
    getActiveTools: () => ["read", "edit"],
    setActiveTools: () => {},
    registerTool: tool => tools.set(tool.name, tool),
    registerVirtualModel: () => {},
    registerCommand: () => {},
    on: (name, fn) => { (handlers.get(name) ?? handlers.set(name, []).get(name)).push(fn); return () => {}; },
  };
  orchestrator(pi);
  return { handlers, tools, boundaries, registrations };
}

const fire = (host, name, event, ctx) => Promise.all((host.handlers.get(name) ?? []).map(fn => fn(event, ctx)));
const ctx = {
  model: { provider: "picode-orchestrator", id: "orchestrator" },
  modelRegistry: { find: () => model, getAvailable: () => [model, { ...model, id: "small" }] },
  sessionManager: { getSessionId: () => "s1", getBranch: () => [] },
  cwd: "/w",
};
const boundaryContext = (kind, id) => ({
  kind, boundaryId: id, runId: "run-1", branch: "br-1", revision: null, phase: null, timestamp: 0,
  binding: { pluginId: "picode-orchestrator" }, signal: new AbortController().signal,
});
const commit = host => host.boundaries.at(-1).fn(boundaryContext(host.boundaries.at(-1).kind, "b1"));
const assistant = (stopReason, extra = {}) => ({ role: "assistant", stopReason, content: [{ type: "text", text: "x" }], ...extra });
const turn = (host, event = {}) => fire(host, "turn_end", {
  outcome: "completed", message: assistant("stop"), toolResults: [], entries: [], context: { pendingMessages: [] }, ...event,
}, ctx);

test("with the runtime the hand-off becomes a system instruction in the execute phase", async () => {
  const host = stubHost({ runtimeAvailable: true });
  assert.equal(host.boundaries.length, 1);
  await fire(host, "before_agent_start", { prompt: "task" }, ctx);
  await fire(host, "turn_start", {}, ctx);
  const exit = host.tools.get(EXIT_TOOL);
  const accepted = await exit.execute("c1", { plan: "1. Read a.mjs\nRe-plan if: missing." });
  assert.equal(accepted.details.accepted, true);
  assert.equal(accepted.content[0].text, "Plan mode is off.");

  const plan = await commit(host);
  assert.equal(plan.phase, "execute");
  assert.deepEqual(plan.instructions, [{
    op: "put", id: "phase-step", role: "system",
    content: planHandoff("1. Read a.mjs\nRe-plan if: missing."), scope: "phase", fallback: "user",
  }]);
  assert.equal(plan.continue, undefined, "continuation stays with the Pi hook");

  // The hand-off no longer rides in the request as a user message.
  const request = await fire(host, "context_with_system", { messages: [{ role: "system", content: "base" }] }, ctx);
  assert.deepEqual(request[0].messages.map(message => message.role), ["system"]);
  assert.equal(request[0].messages[0].sections, undefined);
  assert.ok(request[0].messages[0].content.endsWith(EXECUTOR_PROTOCOL));
  assert.ok(request[0].messages[0].content.startsWith("base"));
});

test("the scheduled review is a one-shot instruction and repeat handbacks replace the phase slot", async () => {
  const host = stubHost({ runtimeAvailable: true });
  await fire(host, "before_agent_start", { prompt: "task" }, ctx);
  await fire(host, "turn_start", {}, ctx);
  await host.tools.get(EXIT_TOOL).execute("c1", { plan: "Do it." });
  await commit(host);

  // Thirty execution requests: the counter lives on message_end.
  for (let index = 1; index <= 30; index++) {
    await fire(host, "turn_start", {}, ctx);
    await fire(host, "message_end", { message: { role: "assistant", stopReason: "toolUse", content: [] } }, ctx);
    await turn(host);
    if (index < 30) continue;
    const plan = await commit(host);
    assert.deepEqual(plan.instructions, [{
      op: "put", id: "review-step", role: "system", content: reviewRequest(30), scope: "nextRequest", fallback: "user",
    }]);
    assert.equal(plan.phase, "execute");
  }

  // The executor hands back: the phase slot is replaced, not appended.
  await fire(host, "turn_start", {}, ctx);
  const back = await host.tools.get(ENTER_TOOL).execute("c2", { reason: "Step 2 failed twice." });
  assert.equal(back.content[0].text, "Plan mode is on.");
  const plan = await commit(host);
  assert.equal(plan.phase, "plan");
  assert.equal(plan.instructions[0].id, "phase-step");
  assert.equal(plan.instructions[0].content, handbackNotice("Step 2 failed twice."));
  assert.deepEqual(plan.instructions[1], { op: "clear", id: "review-step" });
});

test("a gate refusal names the tool and the way out in both phases", async () => {
  const host = stubHost({ runtimeAvailable: true });
  await fire(host, "before_agent_start", { prompt: "task" }, ctx);
  const planning = host.handlers.get("tool_call")[0]({ toolName: "edit", input: {} }, ctx);
  assert.equal(planning.block, true);
  assert.match(planning.reason, /Plan mode is on, and edit changes the workspace\./);
  await host.tools.get(EXIT_TOOL).execute("c1", { plan: "P" });
  assert.equal(host.handlers.get("tool_call")[0]({ toolName: "edit", input: {} }, ctx), undefined);
});

test("without the runtime the hidden step is persisted and the legacy interruption path stays", async () => {
  const host = stubHost({ runtimeAvailable: false });
  assert.equal(host.boundaries.length, 0);
  await fire(host, "before_agent_start", { prompt: "task" }, ctx);
  await fire(host, "turn_start", {}, ctx);
  await host.tools.get(EXIT_TOOL).execute("c1", { plan: "Do it." });
  const result = await turn(host);
  assert.equal(result[0].entries[0].customType, "picode-orchestrator.hidden-step");
  assert.equal(result[0].continue, true);
  const request = await fire(host, "context_with_system", { messages: [{ role: "system", content: "base" }] }, ctx);
  assert.deepEqual(request[0].messages.map(message => message.role), ["system"]);
  // A user message during execution is still turned into a forced hand-back.
  await fire(host, "turn_start", {}, ctx);
  const interrupted = await turn(host, { context: { pendingMessages: [{ role: "user", content: "stop" }] } });
  assert.equal(interrupted[0].continue, true);
  const next = await fire(host, "context_with_system", { messages: [{ role: "system", content: "base" }] }, ctx);
  assert.equal(next[0].messages.at(-1).content[0].text.startsWith("[plan review due] The user sent the message above"), true);
});

test("an empty plan is refused with the tool result text and never switches phase", async () => {
  const host = stubHost({ runtimeAvailable: true });
  await fire(host, "before_agent_start", { prompt: "task" }, ctx);
  const result = await host.tools.get(EXIT_TOOL).execute("c1", { plan: "  " });
  assert.equal(result.details.accepted, false);
  assert.match(result.content[0].text, /^plan must not be empty/);
  assert.equal((await commit(host)).phase, "plan");
});

test("the tool descriptions and schemas reach the model unchanged", async () => {
  const host = stubHost({ runtimeAvailable: true });
  assert.equal(host.tools.get(ENTER_TOOL).description, ENTER_DESCRIPTION);
  assert.deepEqual(host.tools.get(EXIT_TOOL).parameters.required, ["plan"]);
  assert.deepEqual(host.tools.get(ENTER_TOOL).parameters.required, ["reason"]);
  assert.equal(host.tools.get(EXIT_TOOL).defaultActive, false);
});

test.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
