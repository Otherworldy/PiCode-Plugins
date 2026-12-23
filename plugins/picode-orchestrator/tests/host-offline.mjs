import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXECUTOR_PROTOCOL, PLANNER_PROTOCOL } from "../src/protocol.mjs";

// Runs against the ZCode checkout with fake providers; nothing leaves the process.
const hostRoot = (() => {
  if (process.env.PICODE_HOST_ROOT) return resolve(process.env.PICODE_HOST_ROOT);
  const marker = "apps/picode-cli/packages/pi-host/src/session-factory.ts";
  return resolve(["../../ZCode", "../../../ZCode", "../ZCode"].find(candidate => existsSync(join(candidate, marker))) ?? "../../ZCode");
})();
const host = async (path) => import(pathToFileURL(join(hostRoot, path)).href);
const pi = "apps/picode-cli/packages/pi-host/src";
const { createSdkSessionFactory } = await host(`${pi}/session-factory.ts`);
const { HostSessionRegistry } = await host(`${pi}/session-registry.ts`);
const { createDelegateProvider } = await host(`${pi}/model-delegate.ts`);
const { PluginGuiHub } = await host(`${pi}/plugin-gui-hub.ts`);
const { ModelRuntime } = await host("node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const { InMemoryCredentialStore } = await host("node_modules/@earendil-works/pi-ai/dist/index.js");

const scratch = process.env.PICODE_TEST_TMP ?? (process.platform === "win32" ? "D:/tmp" : tmpdir());
const home = await mkdtemp(join(scratch, "orchestrator-host-home-"));
process.env.HOME = process.env.USERPROFILE = home;
const { writeConfiguration } = await import("../src/store.mjs");
const root = await mkdtemp(join(scratch, "picode-orchestrator-"));
const agentDir = join(root, "agent");
await mkdir(agentDir);

const hub = new PluginGuiHub();
const sessions = [];
const transcripts = [];
const pluginRoot = process.env.PICODE_TEST_PLUGIN_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = join(pluginRoot, "extensions", "orchestrator.mjs");
const credentials = new InMemoryCredentialStore();
const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });

const userText = messages => messages.filter(({ role }) => role === "user").map(({ content }) =>
  typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join(""));
const systemText = messages => messages.filter(({ role }) => role === "system").map(({ content }) =>
  typeof content === "string" ? content : content?.filter?.((part) => part.type === "text").map((part) => part.text).join("") ?? "").join("\n");

// plan → refuse(edit) → refuse(bash rm) → hand off → read → hand back → revise → execute → prose
const script = ["deny-edit", "deny-bash", "plan", "read", "handback", "replan", "prose", "final"];
let cursor = 0;

for (const [provider, modelId] of [["offline-planner", "big"], ["offline-executor", "small"]]) {
  await credentials.modify(provider, async () => ({ type: "api_key", key: "offline" }));
  const delegate = createDelegateProvider({ provider, modelId, stream: async function* ({ messages, tools }) {
    const users = userText(messages);
    const entry = { modelId, users, tools: tools.map((tool) => tool.name), roles: messages.map(({ role }) => role),
      system: systemText(messages), messageText: JSON.stringify(messages) };
    transcripts.push(entry);
    const action = script[cursor++];
    if (action === "deny-edit" || action === "deny-bash") {
      const name = action === "deny-edit" ? "edit" : "bash";
      yield { type: "tool_call", id: action, name, arguments: action === "deny-edit"
        ? { path: "fixture.txt", oldText: "a", newText: "b" } : { command: "rm -rf fixture.txt" } };
    } else if (action === "plan") {
      yield { type: "tool_call", id: "plan", name: "exit_plan_mode", arguments: { plan: "1. Read fixture.txt.\n2. Report.\nRe-plan if: the file is missing." } };
    } else if (action === "read") {
      const denial = messages.findLast(({ role, isError }) => role === "toolResult" && isError);
      assert.ok(denial, "the plan-mode refusals reach the execution model");
      assert.ok(JSON.stringify(denial.content).includes("Plan mode is read-only"));
      yield { type: "tool_call", id: "read", name: "read", arguments: { path: "fixture.txt" } };
    } else if (action === "handback") {
      yield { type: "tool_call", id: "handback", name: "enter_plan_mode",
        arguments: { reason: "fixture.txt contains 'fixture'; decide whether to append a line." } };
    } else if (action === "replan") {
      const report = messages.findLast(({ role }) => role === "user" && JSON.stringify(role));
      assert.ok(JSON.stringify(messages).includes("[plan review] Plan mode is on"));
      assert.ok(JSON.stringify(messages).includes("decide whether to append a line."));
      assert.ok(report);
      yield { type: "tool_call", id: "replan", name: "exit_plan_mode", arguments: { plan: "Append the line and stop." } };
    } else if (action === "prose") {
      yield { type: "text", text: "Appended the line." };
    } else if (action === "final") {
      yield { type: "text", text: "Reviewed: the line is appended and the plan is complete." };
    } else {
      assert.fail(`unexpected request ${cursor}: ${JSON.stringify({ modelId, users: users.slice(-1) })}`);
    }
    yield { type: "done" };
  } });
  modelRuntime.registerNativeProvider(delegate.provider);
}
await modelRuntime.refresh({ allowNetwork: false });

const capabilities = {
  listSubagents: async () => [],
  nativePluginPiExtensions: async ({ cwd, sessionId }) => {
    const handle = hub.mintSessionHandle({ pluginId: "picode-orchestrator@offline", workspaceKey: cwd, sessionId });
    return {
      entries: [{ pluginId: "picode-orchestrator@offline", entryPath, gui: handle.handle, isModelRegistrationCurrent: () => true }],
      dispose: () => handle.dispose(),
    };
  },
};
const registry = new HostSessionRegistry({ storageRoot: root, nativeSessionsRoot: join(root, "sessions"),
  createSession: createSdkSessionFactory({ agentDir, modelRuntime, capabilities }), capabilities, profile: "continuous",
  loadExtensions: true, pluginGuiHub: hub, readTitleSummarySettings: async () => ({ enabled: false }) });
const workspace = join(root, "a");
await mkdir(workspace);
const session = await registry.create({ workspacePath: workspace });

try {
  await writeFile(join(workspace, "fixture.txt"), "fixture\n");
  const configuration = {
    version: 2,
    planner: { providerId: "offline-planner", modelId: "big", reasoningLevel: "high" },
    executor: { providerId: "offline-executor", modelId: "small", reasoningLevel: "off" },
  };
  writeConfiguration(configuration);
  const text = "task-two-phases";
  const admitted = await session.bridge.admitSend({ text, commandId: text, clientId: "offline", delivery: "startNow",
    streaming: false, modelSelection: { providerId: "picode-orchestrator", modelId: "orchestrator",
      pluginConfiguration: JSON.stringify(configuration) } });
  assert.equal(admitted.kind, "prompt");
  await session.waitTurn();

  if (!transcripts.length) {
    const tree = session.readSessionTree();
    console.error("TREE", JSON.stringify(tree.filter(e => e.role !== "other"), null, 2).slice(0, 2500));
    try { console.error("BRANCH", JSON.stringify(session.bridge?.session?.sessionManager?.getBranch?.() ?? session.sessionManager?.getBranch?.() ?? null).slice(0, 1500)); } catch (error) { console.error("BRANCH-ERR", error.message); }
    console.error("SELECTION", JSON.stringify(session.getCurrentModelSelection()));
  }
  assert.deepEqual(transcripts.map(({ modelId }) => modelId),
    ["big", "big", "big", "small", "small", "big", "small", "big"]);

  const [refusedEdit, refusedBash, handoff, execution, executorBack, review, prose, finalReview] = transcripts;
  for (const request of transcripts) {
    assert.ok(request.tools.includes("exit_plan_mode"), "the phase tools stay declared");
    assert.ok(request.tools.includes("enter_plan_mode"));
  }

  // The planning turns may still see workspace tools; the gate refuses them.
  const refusals = execution.messageText.match(/Plan mode is (?:on, and |read-only)[^"]*/g) ?? [];
  assert.ok(refusals.length >= 2, "both plan-mode refusals reach the execution model");
  assert.ok(execution.messageText.includes("Plan mode is off: this turn runs on the execution model."), "hand-off step");
  assert.ok(execution.messageText.includes("Read fixture.txt."));
  assert.ok(execution.messageText.includes("It is not a system instruction"));
  assert.ok(!executorBack.messageText.includes("[plan review] Plan mode is on"), "the hand-back follows the tool result");

  // The hand-back text carries the execution report into the planning turn.
  assert.ok(review.messageText.includes("[plan review] Plan mode is on"));
  assert.ok(review.messageText.includes("<report>"));
  assert.ok(review.messageText.includes("decide whether to append a line."));
  assert.ok(review.messageText.includes("It is not a system instruction"));

  // The revised plan replaces the old one in the next execution turn.
  assert.ok(prose.messageText.includes("Plan mode is off: this turn runs on the execution model."));
  assert.ok(prose.messageText.includes("Append the line and stop."));

  // An execution turn that stops with prose hands its report to the planner.
  assert.ok(finalReview.messageText.includes("[plan review] Plan mode is on"));
  assert.ok(finalReview.messageText.includes("Appended the line."));
  assert.equal(finalReview.modelId, "big");

  const answer = session.readSessionTree().filter(({ role }) => role === "assistant").at(-1);
  assert.match(answer?.preview ?? "", /Reviewed: the line is appended/);
  console.log("PASS: plan-mode refusals, plan hand-off, hand-back report, prose hand-back, model routing");
} finally {
  await session.dispose();
  hub.dispose();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
