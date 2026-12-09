import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { checkHostBoundaries } from "./host-boundaries.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

// Run through the ZCode checkout's tsx loader; only the fake providers are ever contacted.
const hostRoot = resolve(process.env.PICODE_HOST_ROOT ?? "../ZCode");
const host = async (path) => import(pathToFileURL(join(hostRoot, path)).href);
const pi = "apps/picode-cli/packages/pi-host/src";
const { createSdkSessionFactory } = await host(`${pi}/session-factory.ts`);
const { HostSessionRegistry } = await host(`${pi}/session-registry.ts`);
const { createDelegateProvider } = await host(`${pi}/model-delegate.ts`);
const { PluginGuiHub } = await host(`${pi}/plugin-gui-hub.ts`);
const { ModelRuntime } = await host("node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const { InMemoryCredentialStore } = await host("node_modules/@earendil-works/pi-ai/dist/index.js");
const root = await mkdtemp(join(process.env.PICODE_TEST_TMP ?? (process.platform === "win32" ? "D:/tmp" : tmpdir()), "picode-orchestrator-"));
const agentDir = join(root, "agent");
await mkdir(agentDir);
const hub = new PluginGuiHub();
const sessions = [];
const transcripts = new Map();
const thinkingByModel = new Map();
const scenarios = new Map();
const pluginRoot = process.env.PICODE_TEST_PLUGIN_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = join(pluginRoot, "extensions", "orchestrator.mjs");
const { parsePluginUiContribution } = await host("apps/picode-cli/packages/plugin-sdk/src/native-ui/parse.ts");
const manifest = JSON.parse(await readFile(join(pluginRoot, ".picode-plugin/plugin.json"), "utf8"));
const capsule = manifest.contributions.entries.find(e => e.slot === "session.capsule.section");
assert.equal(capsule?.surfaceId, "orchestrator-activity");
const parsed = parsePluginUiContribution({ raw: capsule, declaredVersion: 1, hostVersion: 1 });
assert.ok(parsed.contribution, JSON.stringify(parsed.issues));
const isolationCases = new Set(["task-a", "task-b", "task-same-model", "task-after-rewind"]);
const readState = session => hub.readSurfaceSnapshot({ pluginId: "picode-orchestrator@offline", surfaceId: "orchestrator-activity",
  workspaceKey: session.cwd, sessionId: session.sessionId }).state;
const credentials = new InMemoryCredentialStore();
const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });

try {
  for (const modelId of ["planner-a", "planner-b", "executor", "review"]) {
    const provider = `offline-${modelId}`;
    await credentials.modify(provider, async () => ({ type: "api_key", key: "offline" }));
    const delegate = createDelegateProvider({ provider, modelId, stream: async function* ({ messages, tools }) {
      const users = messages.filter((message) => message.role === "user").map(({ content }) =>
        typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join(""));
      const key = users.findLast((text) => /^task-/.test(text));
      const transcript = transcripts.get(key) ?? [];
      transcripts.set(key, transcript);
      transcript.push({ modelId, users, tools: tools.map((tool) => tool.name) });
      if (scenarios.has(key)) {
        yield* await scenarios.get(key)({ modelId, thought: thoughtRequests.at(-1), messages, tools: transcript.at(-1).tools });
      } else if (transcript.length === 1) {
        yield { type: "tool_call", id: "plan", name: "handoff_to_executor", arguments: { goal: key, plan: "Implement fixture change", verification: "Run the fixture test", escalateWhen: "Fixture fails", requireReview: true,
          ...((isolationCases.has(key) || key === "task-long-execution") && { checks: [{ id: "V1", expect: "Fixture contains the expected text", action: { tool: "read", arguments: { path: "fixture.txt" } } }] }) } };
      } else if (key === "task-verification-failed" && transcript.length <= 3) {
        yield { type: "tool_call", id: `failed-${transcript.length}`, name: "read", arguments: { path: "missing-verification-fixture.txt" } };
      } else if (key === "task-verification-failed" && transcript.length === 4) {
        const recovery = messages.find(({ content }) => JSON.stringify(content)?.includes("Control has already returned to you"));
        assert.match(JSON.stringify(recovery?.content) ?? "", /handoff_to_executor/);
        yield { type: "tool_call", id: "wrong-direction", name: "handoff_to_planner", arguments: {
          reason: "verification_failed", summary: "Already back with Planner", changedFiles: [],
        } };
      } else if (key === "task-verification-failed" && transcript.length === 5) {
        assert.ok(messages.some(({ role, toolCallId, isError }) => role === "toolResult" && toolCallId === "wrong-direction" && isError));
        yield { type: "tool_call", id: "replan", name: "handoff_to_executor", arguments: {
          goal: key, plan: "Recheck the verification assumptions", verification: "Confirm the fixture counts", escalateWhen: "Counts differ", requireReview: true,
        } };
      } else if (key === "task-verification-failed" && transcript.length === 6) {
        yield { type: "tool_call", id: "verification-failed", name: "handoff_to_planner", arguments: {
          reason: "verification_failed", changedFiles: ["portal/index.html"],
          summary: "The grid renders four people per box.", blockers: ["The test expects every person to appear as a chip."],
        } };
      } else if (key === "task-verification-failed" && transcript.length === 7) {
        assert.ok(messages.some(({ role, toolCallId, isError, content }) => role === "toolResult" &&
          toolCallId === "verification-failed" && !isError && JSON.stringify(content)?.includes("交接已登记")));
        assert.ok(messages.some(({ content }) => JSON.stringify(content)?.includes("Reason: verification_failed")));
        yield { type: "tool_call", id: "recheck", name: "handoff_to_executor", arguments: {
          goal: key, plan: "Check that the remaining count appears as +N", verification: "Read fixture.txt", escalateWhen: "Count differs", requireReview: true,
        } };
      } else if (key === "task-verification-failed" && transcript.length === 8) {
        yield { type: "tool_call", id: "verified", name: "handoff_to_planner", arguments: { reason: "completed", summary: "Fixture tests passed", changedFiles: [] } };
      } else if (key === "task-long-execution" && transcript.length <= 31) {
        yield { type: "tool_call", id: `step-${transcript.length}`, name: "read", arguments: { path: "fixture.txt" } };
      } else if (transcript.length === (key === "task-long-execution" ? 32 : 2)) {
        if (key === "task-a" || key === "task-same-model") yield { type: "tool_call", id: "scoped-proof", name: "read", arguments: { path: "fixture.txt" } };
        yield { type: "tool_call", id: "review", name: "handoff_to_planner", arguments: { reason: "completed", summary: "Fixture tests passed", changedFiles: [],
          ...((isolationCases.has(key) || key === "task-long-execution") && { results: [{ id: "V1", verdict: "supported", refs: [key === "task-long-execution" ? "step-31" : "scoped-proof"] }] }) } };
      } else {
        yield { type: "text", text: "Verified the fixture." };
      }
      yield { type: "done" };
    } });
    delegate.model.thinkingLevelMap = { max: "max" };
    const originalStream = delegate.provider.streamSimple.bind(delegate.provider);
    const thoughtRequests = thinkingByModel.get(modelId) ?? [];
    thinkingByModel.set(modelId, thoughtRequests);
    delegate.provider.streamSimple = (model, context, options) => {
      thoughtRequests.push(options?.reasoning ?? "off");
      return originalStream(model, context, options);
    };
    modelRuntime.registerNativeProvider(delegate.provider);
  }
  await modelRuntime.refresh({ allowNetwork: false });
  const capabilities = {
    listSubagents: async () => [],
    nativePluginPiExtensions: async ({ cwd, sessionId }) => {
      const sources = [["picode-orchestrator@offline", entryPath], ["picode-plan@offline", fileURLToPath(new URL("../../picode-plan/extensions/plan.ts", import.meta.url))]];
      const handles = sources.map(([pluginId]) => hub.mintSessionHandle({ pluginId, workspaceKey: cwd, sessionId }));
      return {
        entries: sources.map(([pluginId, entryPath], i) => ({ pluginId, entryPath, gui: handles[i].handle, isModelRegistrationCurrent: () => true })),
        dispose: () => handles.forEach((handle) => handle.dispose()),
      };
    },
  };
  const registry = new HostSessionRegistry({ storageRoot: root, nativeSessionsRoot: join(root, "sessions"), createSession: createSdkSessionFactory({ agentDir, modelRuntime, capabilities }), capabilities, profile: "continuous", loadExtensions: true, pluginGuiHub: hub, readTitleSummarySettings: async () => ({ enabled: false }) });
  for (const id of ["a", "b", "c"]) {
    const workspacePath = join(root, id);
    await mkdir(workspacePath);
    await writeFile(join(workspacePath, "fixture.txt"), "fixture\n");
    sessions.push(await registry.create({ workspacePath }));
  }
  const start = async (session, id) => {
    const model = (modelId) => ({ providerId: `offline-${modelId}`, modelId });
    const text = `task-${id}`;
    const planner = id === "c" ? model("planner-a") : model(`planner-${id}`);
    const configuration = id === "c"
      ? { version: 1, planner, executor: model("executor"), review: model("review") }
      : {
          version: 1,
          planner: { ...planner, reasoningLevel: id === "a" ? "max" : "high" },
          executor: { ...model("executor"), reasoningLevel: "low" },
          ...(id === "a" ? { review: { ...model("review"), reasoningLevel: "medium" } } : {}),
        };
    const result = await session.bridge.admitSend({ text, commandId: text, clientId: "offline", delivery: "startNow", streaming: false,
      modelSelection: { providerId: "picode-orchestrator", modelId: "orchestrator", pluginConfiguration: JSON.stringify(configuration) },
    });
    assert.equal(result.kind, "prompt");
    await session.waitTurn();
    assert.equal(session.getCurrentModelSelection()?.modelId, "orchestrator");
    const requests = transcripts.get(text) ?? [];
    assert.deepEqual(requests.map((request) => request.modelId), [planner.modelId, "executor", id === "b" ? planner.modelId : "review"]);
    assert.ok(requests.every((request) => request.users.includes(text)));
    assert.ok(requests[0].tools.includes("handoff_to_executor"));
    assert.ok(!requests[0].tools.includes("handoff_to_planner"));
    assert.ok(requests[0].tools.includes("write"));
    assert.ok(requests[1].tools.includes("handoff_to_planner"));
    assert.ok(!requests[1].tools.includes("handoff_to_executor"));
    assert.ok(requests[1].tools.includes("write"));
    assert.ok(requests[2].tools.includes("handoff_to_executor"));
    assert.ok(!requests[2].tools.includes("handoff_to_planner"));
    assert.ok(requests[2].tools.includes("write"));
    const ordinaryTools = requests.map(({ tools }) => tools.filter((name) => !name.startsWith("handoff_to_")));
    assert.deepEqual(ordinaryTools[1], ordinaryTools[0]);
    assert.deepEqual(ordinaryTools[2], ordinaryTools[0]);
  };
  await Promise.all([start(sessions[0], "a"), start(sessions[1], "b")]);
  assert.equal(readState(sessions[0]).verification.supported, 1);
  assert.deepEqual([readState(sessions[1]).verification.pending, readState(sessions[1]).verification.caveat], [1, "invalid-evidence"]);
  for (const s of sessions.slice(0,2)) assert.deepEqual(readState(s).roles.map(r => r.routes), [1,1,1]);
  assert.deepEqual(Object.fromEntries(thinkingByModel), {
    "planner-a": ["max"], "planner-b": ["high", "high"], executor: ["low", "low"], review: ["medium"],
  });
  thinkingByModel.forEach((thoughts) => { thoughts.length = 0; });
  await start(sessions[2], "c");
  assert.deepEqual(Object.fromEntries(thinkingByModel), {
    "planner-a": ["medium"], "planner-b": [], executor: ["medium"], review: ["medium"],
  });
  const session = sessions[2];
  const oneModel = { providerId: "offline-planner-a", modelId: "planner-a" };
  const pluginConfiguration = JSON.stringify({
    version: 1,
    planner: { ...oneModel, reasoningLevel: "high" },
    executor: { ...oneModel, reasoningLevel: "off" },
    review: { ...oneModel, reasoningLevel: "low" },
  });
  const send = async (text, modelSelection) => {
    assert.equal((await session.bridge.admitSend({
      text, commandId: text, clientId: "offline", delivery: "startNow", streaming: false, modelSelection,
    })).kind, "prompt");
    await session.waitTurn();
  };
  const selected = { providerId: "picode-orchestrator", modelId: "orchestrator", pluginConfiguration };
  const thoughts = thinkingByModel.get(oneModel.modelId);
  thoughts.length = 0;
  await send("task-same-model", selected);
  assert.deepEqual(thoughts, ["high", "off", "low"]);

  assert.equal(readState(session).verification.supported, 1);
  assert.deepEqual(readState(session).roles.map(r => r.routes), [1,1,1]);
  const anchor = session.readSessionTree().findLast((entry) => entry.role === "user");
  assert.ok(anchor);
  await session.setModel(oneModel.providerId, oneModel.modelId);
  await session.navigateTree(anchor.id);
  assert.equal(readState(session).visible, false);
  assert.deepEqual(readState(session).verification.checks, []);
  assert.deepEqual(readState(session).roles.map(r => r.routes), [0,0,0]);
  const restored = session.getCurrentModelSelection();
  assert.equal(restored?.modelId, selected.modelId);
  assert.equal(restored.options?.pluginConfiguration, pluginConfiguration);
  thoughts.length = 0;
  await send("task-after-rewind", { ...selected, pluginConfiguration: restored.options.pluginConfiguration });
  assert.deepEqual(thoughts, ["high", "off", "low"]);
  assert.deepEqual([readState(session).verification.supported, readState(session).verification.caveat], [0,"invalid-evidence"]);
  thoughts.length = 0;
  await send("task-long-execution", selected);
  assert.deepEqual(thoughts, ["high", ...Array(31).fill("off"), "low"]);
  assert.deepEqual(readState(session).roles.map(r => r.routes), [1,31,1]);
  assert.equal(readState(session).verification.supported, 1);
  const last = session.readSessionTree().find(({ leaf }) => leaf);
  assert.equal(last?.role, "assistant");
  assert.equal(last.preview, "Verified the fixture.");

  await send("task-verification-failed", selected);
  const recovery = transcripts.get("task-verification-failed");
  const directions = ["executor", "planner", "planner", "executor", "executor", "planner", "executor", "planner", "executor"];
  assert.deepEqual(recovery.map(({ tools }) => tools.filter((name) => name.startsWith("handoff_to_"))),
    directions.map((target) => [`handoff_to_${target}`]));
  const recoveryLeaf = session.readSessionTree().find(({ leaf }) => leaf);
  assert.equal(recoveryLeaf?.role, "assistant");
  assert.equal(recoveryLeaf.preview, "Verified the fixture.");

  await checkHostBoundaries({ session, send, scenarios, hub });
  await session.setModel(oneModel.providerId, oneModel.modelId);
  await send("task-normal-model", oneModel);
  const normalTools = transcripts.get("task-normal-model").at(-1).tools;
  assert.ok(!normalTools.includes("handoff_to_executor"));
  assert.ok(!normalTools.includes("handoff_to_planner"));
  console.log("PASS: phase-specific handoff tools, repeated failure recovery, 30 tool batches followed by review, unrestricted stage tools, normal mode, and rewind");
} finally {
  await Promise.all(sessions.map((session) => session.dispose()));
  hub.dispose();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
