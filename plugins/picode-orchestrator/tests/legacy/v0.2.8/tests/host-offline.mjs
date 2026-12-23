import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { checkHostBoundaries, unverified } from "./host-boundaries.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

// Run through the ZCode checkout's tsx loader; only the fake providers are ever contacted.
const hostRoot = resolve(process.env.PICODE_HOST_ROOT ?? "../../ZCode");
const host = async (path) => import(pathToFileURL(join(hostRoot, path)).href);
const pi = "apps/picode-cli/packages/pi-host/src";
const { createSdkSessionFactory } = await host(`${pi}/session-factory.ts`);
const { HostSessionRegistry } = await host(`${pi}/session-registry.ts`);
const { createDelegateProvider } = await host(`${pi}/model-delegate.ts`);
const { PluginGuiHub } = await host(`${pi}/plugin-gui-hub.ts`);
const { ModelRuntime } = await host("node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const { InMemoryCredentialStore } = await host("node_modules/@earendil-works/pi-ai/dist/index.js");
const home = await mkdtemp(join(process.env.PICODE_TEST_TMP ?? (process.platform === "win32" ? "D:/tmp" : tmpdir()), "orchestrator-host-home-"));
process.env.HOME = process.env.USERPROFILE = home;
const { writeConfiguration } = await import("../src/store.mjs");
const root = await mkdtemp(join(process.env.PICODE_TEST_TMP ?? (process.platform === "win32" ? "D:/tmp" : tmpdir()), "picode-orchestrator-"));
const agentDir = join(root, "agent");
await mkdir(agentDir);
const hub = new PluginGuiHub();
const sessions = [];
const transcripts = new Map();
const thinkingByModel = new Map();
const scenarios = new Map();
const handoffs = (tools) => tools.filter((name) => name.startsWith("handoff_to_"));
const ordinary = (tools) => tools.filter((name) => !name.startsWith("handoff_to_") && name !== "record_verification" && name !== "run_verification").sort();
const readOnly = new Set(["read", "grep", "find", "ls", "outline", "one_search", "get_search_content", "source_check", "ask_user_question"]);
const standard = ["plan", "complete", "verify", "final"];
const recoveryRun = ["plan", "fail", "fail", "wrong-direction", "replan", "verification-failed", "recheck", "complete", "verify", "final"];
const longRun = ["plan", ...Array(12).fill("read"), "resume-1", ...Array(12).fill("read"), "resume-2",
  ...Array(6).fill("read"), "complete", "verify", "final"];
const pluginRoot = process.env.PICODE_TEST_PLUGIN_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = join(pluginRoot, "extensions", "orchestrator.mjs");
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
      const script = key === "task-long-execution" ? longRun : key === "task-verification-failed" ? recoveryRun
        : key === "task-normal-model" ? ["normal"] : standard;
      const action = script[transcript.length - 1];
      if (action?.startsWith("resume-") && script === longRun) {
        assert.deepEqual(transcript.at(-1).tools, ["decide_progress"]);
        assert.ok(messages.some(m => JSON.stringify(m.content)?.includes("observedEdits")));
        assert.ok(!messages.some(m => m.role === "toolResult"), "no file output in the checkpoint request");
      } else if (script === longRun && script[transcript.length - 2] === "read") {
        const id = `step-${transcript.length - 1}`;
        assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === id && !m.isError), id);
      }
      if (scenarios.has(key)) {
        yield* await scenarios.get(key)({ modelId, thought: thoughtRequests.at(-1), messages, tools: transcript.at(-1).tools });
      } else if (action === "normal") {
        yield { type: "text", text: "Normal model response." };
      } else if (action?.startsWith("resume-")) {
        yield { type: "tool_call", id: action, name: "decide_progress", arguments: { action: "continue", summary: "Continue reading" } };
      } else if (action === "plan") {
        yield { type: "tool_call", id: action, name: "handoff_to_executor", arguments: { constraints: [], checks: [], goal: key, plan: "Implement fixture change", verification: "Run the fixture test", escalateWhen: "Fixture fails", requireReview: true } };
      } else if (action === "fail") {
        yield { type: "tool_call", id: `failed-${transcript.length}`, name: "read", arguments: { path: "missing-verification-fixture.txt" } };
      } else if (action === "wrong-direction") {
        const recovery = messages.find(({ content }) => JSON.stringify(content)?.includes("Control has already returned to you"));
        assert.match(JSON.stringify(recovery?.content) ?? "", /handoff_to_executor/);
        yield { type: "tool_call", id: "wrong-direction", name: "handoff_to_planner", arguments: {
          reason: "verification_failed", summary: "Already back with Planner", changedFiles: [],
        } };
      } else if (action === "replan") {
        assert.ok(messages.some(({ role, toolCallId, isError }) => role === "toolResult" && toolCallId === "wrong-direction" && isError));
        yield { type: "tool_call", id: "replan", name: "handoff_to_executor", arguments: {
          constraints: [], checks: [], goal: key, plan: "Recheck the verification assumptions", verification: "Confirm the fixture counts", escalateWhen: "Counts differ", requireReview: true,
        } };
      } else if (action === "verification-failed") {
        yield { type: "tool_call", id: "verification-failed", name: "handoff_to_planner", arguments: {
          reason: "verification_failed", changedFiles: ["portal/index.html"],
          summary: "The grid renders four people per box.", blockers: ["The test expects every person to appear as a chip."],
        } };
      } else if (action === "recheck") {
        assert.ok(messages.some(({ role, toolCallId, isError, content }) => role === "toolResult" &&
          toolCallId === "verification-failed" && !isError && JSON.stringify(content)?.includes("交接已登记")));
        assert.ok(messages.some(({ content }) => JSON.stringify(content)?.includes("Reason: verification_failed")));
        yield { type: "tool_call", id: "recheck", name: "handoff_to_executor", arguments: {
          constraints: [], checks: [], goal: key, plan: "Check that the remaining count appears as +N", verification: "Read fixture.txt", escalateWhen: "Count differs", requireReview: true,
        } };
      } else if (action === "read") {
        yield { type: "tool_call", id: `step-${transcript.length}`, name: "read", arguments: { path: "fixture.txt" } };
      } else if (action === "complete") {
        yield { type: "tool_call", id: "review", name: "handoff_to_planner", arguments: { reason: "completed", summary: "Fixture checked", changedFiles: [] } };
      } else if (action === "verify") {
        yield unverified;
      } else if (action === "final") {
        const verdict = messages.findLast((m) => m.role === "toolResult" && m.toolCallId === unverified.id);
        assert.ok(verdict && !verdict.isError, key);
        yield { type: "text", text: unverified.arguments.summary };
      } else {
        assert.fail(`${key} exceeded ${script.length} requests`);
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
    writeConfiguration(configuration);
    const result = await session.bridge.admitSend({ text, commandId: text, clientId: "offline", delivery: "startNow", streaming: false,
      modelSelection: { providerId: "picode-orchestrator", modelId: "orchestrator", pluginConfiguration: JSON.stringify(configuration) },
    });
    assert.equal(result.kind, "prompt");
    await session.waitTurn();
    assert.equal(session.getCurrentModelSelection()?.modelId, "orchestrator");
    assert.equal(session.readSessionTree().find(({ leaf }) => leaf)?.preview, unverified.arguments.summary);
    const requests = transcripts.get(text) ?? [];
    const reviewer = id === "b" ? planner.modelId : "review";
    assert.deepEqual(requests.map((request) => request.modelId), [planner.modelId, "executor", reviewer, reviewer]);
    assert.ok(requests.every((request) => request.users.includes(text)));
    assert.deepEqual(requests.map(({ tools }) => handoffs(tools)),
      [["handoff_to_executor"], ["handoff_to_planner"], ["handoff_to_executor"], ["handoff_to_executor"]]);
    assert.deepEqual(requests.map(({ tools }) => tools.includes("record_verification")), [false, false, true, true]);
    const executor = ordinary(requests[1].tools);
    for (const name of ["read", "write", "bash"]) assert.ok(executor.includes(name), name);
    assert.deepEqual(ordinary(requests[0].tools), executor.filter((name) => readOnly.has(name)));
    for (const { tools } of requests.slice(2)) {
      assert.deepEqual(ordinary(tools), executor.filter((name) => readOnly.has(name) || name === "bash" || name === "powershell"));
    }
  };
  await start(sessions[0], "a");
  await start(sessions[1], "b");
  assert.deepEqual(Object.fromEntries(thinkingByModel), {
    "planner-a": ["max"], "planner-b": ["high", "high", "high"], executor: ["low", "low"], review: ["medium", "medium"],
  });
  thinkingByModel.forEach((thoughts) => { thoughts.length = 0; });
  await start(sessions[2], "c");
  assert.deepEqual(Object.fromEntries(thinkingByModel), {
    "planner-a": ["medium"], "planner-b": [], executor: ["medium"], review: ["medium", "medium"],
  });
  const session = sessions[2];
  const oneModel = { providerId: "offline-planner-a", modelId: "planner-a" };
  const pluginConfiguration = JSON.stringify({
    version: 1,
    alwaysOrchestrate: true,
    planner: { ...oneModel, reasoningLevel: "high" },
    executor: { ...oneModel, reasoningLevel: "off" },
    review: { ...oneModel, reasoningLevel: "low" },
  });
  const send = async (text, modelSelection) => {
    if (modelSelection?.pluginConfiguration) writeConfiguration(JSON.parse(modelSelection.pluginConfiguration));
    assert.equal((await session.bridge.admitSend({
      text, commandId: text, clientId: "offline", delivery: "startNow", streaming: false, modelSelection,
    })).kind, "prompt");
    await session.waitTurn();
  };
  const selected = { providerId: "picode-orchestrator", modelId: "orchestrator", pluginConfiguration };
  const thoughts = thinkingByModel.get(oneModel.modelId);
  thoughts.length = 0;
  await send("task-same-model", selected);
  assert.deepEqual(thoughts, ["high", "off", "low", "low"]);

  const anchor = session.readSessionTree().findLast((entry) => entry.role === "user");
  assert.ok(anchor);
  await session.setModel(oneModel.providerId, oneModel.modelId);
  await session.navigateTree(anchor.id);
  const restored = session.getCurrentModelSelection();
  assert.equal(restored?.modelId, selected.modelId);
  assert.equal(restored.options?.pluginConfiguration, pluginConfiguration);
  thoughts.length = 0;
  await send("task-after-rewind", { ...selected, pluginConfiguration: restored.options.pluginConfiguration });
  assert.deepEqual(thoughts, ["high", "off", "low", "low"]);
  await writeFile(join(root, "c", "fixture.txt"), "fixture\n");
  thoughts.length = 0;
  await send("task-long-execution", selected);
  assert.deepEqual(thoughts, ["high", ...Array(12).fill("off"), "high", ...Array(12).fill("off"),
    "high", ...Array(7).fill("off"), "low", "low"]);
  assert.deepEqual(transcripts.get("task-long-execution").map(({ tools }) => handoffs(tools)),
    longRun.map((action) => action.startsWith("resume-") ? [] : [action === "read" || action === "complete" ? "handoff_to_planner" : "handoff_to_executor"]));
  const last = session.readSessionTree().find(({ leaf }) => leaf);
  assert.equal(last?.role, "assistant");
  assert.equal(last.preview, unverified.arguments.summary);

  await send("task-verification-failed", selected);
  const recovery = transcripts.get("task-verification-failed");
  const directions = ["executor", "planner", "planner", "executor", "executor", "planner", "executor", "planner", "executor", "executor"];
  assert.deepEqual(recovery.map(({ tools }) => handoffs(tools)),
    directions.map((target) => [`handoff_to_${target}`]));
  const recoveryLeaf = session.readSessionTree().find(({ leaf }) => leaf);
  assert.equal(recoveryLeaf?.role, "assistant");
  assert.equal(recoveryLeaf.preview, unverified.arguments.summary);

  await checkHostBoundaries({ session, send, scenarios, hub });
  await session.setModel(oneModel.providerId, oneModel.modelId);
  await send("task-normal-model", oneModel);
  assert.equal(session.readSessionTree().find(({ leaf }) => leaf)?.preview, "Normal model response.");
  assert.equal(transcripts.get("task-normal-model").length, 1);
  const normalTools = transcripts.get("task-normal-model")[0].tools;
  assert.ok(!normalTools.includes("handoff_to_executor"));
  assert.ok(!normalTools.includes("handoff_to_planner"));
  assert.ok(!normalTools.includes("record_verification"));
  assert.ok(!normalTools.includes("run_verification"));
  assert.ok(!normalTools.includes("decide_progress"));
  assert.deepEqual(ordinary(transcripts.get("task-c")[1].tools), ordinary(normalTools));
  console.log("PASS: stage tools, failure recovery, 30 reads with two progress checks, verification, normal mode, and rewind");
} finally {
  await Promise.all(sessions.map((session) => session.dispose()));
  hub.dispose();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
