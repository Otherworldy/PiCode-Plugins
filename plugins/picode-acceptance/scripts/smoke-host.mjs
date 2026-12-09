// Optional integration test against a built PiCode checkout. No credentials or live model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { verifyPageCalls } from "./smoke-page.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";

const [hostRoot, tempRoot] = process.argv.slice(2);
if (!hostRoot || !tempRoot)
  throw Error("Usage: node scripts/smoke-host.mjs <built PiCode checkout> <temp directory>");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The checkout publishes some @picode/shared entrypoints as TS with .js relative specifiers.
const hostRequire = createRequire(resolve(hostRoot, "package.json"));
hostRequire("tsx/esm/api").register();
const dependency = (name) =>
  import(pathToFileURL(resolve(hostRoot, "node_modules", name, "dist/index.js")).href);
const api = (file) =>
  import(pathToFileURL(resolve(hostRoot, "apps/picode-cli/packages", file)).href);
const [
  { installLocalPlugin },
  { PluginGuiHub },
  { HostSessionRegistry },
  { createSdkSessionFactory },
  { validatePluginManifest },
  { resolveHostPluginStorageRoot },
] = await Promise.all([
  api("adapters/dist/plugins/local-install.js"),
  api("pi-host/dist/plugin-gui-hub.js"),
  api("pi-host/dist/session-registry.js"),
  api("pi-host/dist/session-factory.js"),
  api("plugin-sdk/dist/index.js"),
  api("bootstrap/dist/picode-protocol/native-plugin-runtime-authority.js"),
]);
await mkdir(tempRoot, { recursive: true });
const tmp = await mkdtemp(join(tempRoot, "acceptance-smoke-"));
const cwd = join(tmp, "workspace"),
  agentDir = join(tmp, "agent"),
  home = join(tmp, "home");
const env = {
  HOME: home,
  USERPROFILE: home,
  ZCODE_DESKTOP_HOME_DIR: home,
  PI_CODING_AGENT_DIR: agentDir,
  ZCODE_STORAGE_DIR: join(tmp, "store"),
};
const hub = new PluginGuiHub();
let session, hosted;
let turn;
try {
  await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(home)]);
  const storageRoot = resolveHostPluginStorageRoot({ env, workingDirectory: cwd });
  const { name, version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const {
    installed: [plugin],
  } = await installLocalPlugin({
    path: join(root, "dist", name + "-" + version + ".zip"),
    storageRoot,
  });
  assert.equal(plugin.id, "picode-acceptance@picode-local");
  const manifest = JSON.parse(
    await readFile(join(plugin.installPath, ".picode-plugin/plugin.json"), "utf8"),
  );
  assert.deepEqual(validatePluginManifest(manifest).issues, []);
  console.log("ZIP imported into isolated inventory; native manifest accepted");
  const testBody = `import test from "node:test";import assert from "node:assert/strict";import {readFile} from "node:fs/promises";test("reload keeps accepted value",async()=>{assert.equal(await readFile("value.txt","utf8"),"ABC")});`;
  await writeFile(join(cwd, "case.test.mjs"), testBody);
  await writeFile(join(cwd, "value.txt"), "ABC");
  const exec = promisify(execFile);
  for (const args of [
    ["init", "-q"],
    ["add", "--", "case.test.mjs", "value.txt"],
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@localhost",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--no-verify",
      "-qm",
      "fixture",
    ],
  ])
    await exec("git", args, { cwd, timeout: 6000, windowsHide: true });
  const scope = { pluginId: plugin.id, workspaceKey: cwd, sessionId: randomUUID() };
  const mode = manifest.contributions.entries.find((e) => e.kind === "mode");
  const acceptance = { pluginId: plugin.id, modeId: mode.modeId };
  const plan = { pluginId: "plan-fixture", modeId: "plan" };
  const snap = () => hub.readSurfaceSnapshot({ ...scope, surfaceId: "acceptance-sheet" }).state;
  const [
    { createDelegateProvider },
    { ModelRuntime },
    { InMemoryCredentialStore, getCurrentSystemPrompt },
  ] = await Promise.all([
    api("pi-host/dist/model-delegate.js"),
    dependency("@earendil-works/pi-coding-agent"),
    dependency("@earendil-works/pi-ai"),
  ]);
  const requests = [];
  const provider = createDelegateProvider({
    stream: async function* ({ tools, messages }) {
      requests.push({
        names: tools
          .map((t) => t.name)
          .filter((n) => n === "acceptance" || n.startsWith("acceptance_")),
        prompt: getCurrentSystemPrompt(messages).includes(mode.promptSection),
        others: tools
          .filter((t) => t.name !== "acceptance")
          .map((t) => t.name)
          .sort(),
      });
      if (turn) {
        const c = turn;
        turn = null;
        yield { type: "tool_call", ...c };
      } else yield { type: "text", text: "Done." };
      yield { type: "done" };
    },
  });
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  runtime.registerNativeProvider(provider.provider);
  const capabilities = {
    listSubagents: async () => [],
    listPluginModes: async () => [
      { ...mode, ...acceptance },
      { ...plan, exclusive: true },
    ],
    nativePluginPiExtensions: async ({ sessionId, workspaceIdentity }) => {
      const h = hub.mintSessionHandle({
        pluginId: plugin.id,
        workspaceKey: workspaceIdentity,
        sessionId,
      });
      return {
        entries: [
          {
            pluginId: plugin.id,
            entryPath: join(plugin.installPath, manifest.piExtensions[0]),
            gui: h.handle,
          },
        ],
        dispose: h.dispose,
      };
    },
  };
  const factory = createSdkSessionFactory({ agentDir, modelRuntime: runtime, capabilities });
  const registry = new HostSessionRegistry({
    storageRoot: join(tmp, "host"),
    nativeSessionsRoot: join(tmp, "sessions"),
    pluginGuiHub: hub,
    capabilities,
    createSession: async (input) => (session = await factory(input)),
    createToolPermission: () => async () => "allow",
    readTitleSummarySettings: async () => ({ enabled: false }),
    completeTitlePrompt: async () => null,
  });
  const open = async () => {
    hosted = await registry.create({
      workspacePath: cwd,
      workspaceIdentity: scope.workspaceKey,
      sessionId: scope.sessionId,
    });
    await hosted.setModel(provider.model.provider, provider.model.id);
  };
  let seq = 0;
  const run = async (name, args, expectError = false) => {
    const id = "smoke-" + ++seq;
    const before = requests.length;
    turn = name ? { id, name, arguments: args } : null;
    let resolveEnd, rejectEnd;
    const done = new Promise((yes, no) => {
      resolveEnd = yes;
      rejectEnd = no;
    });
    const events = [];
    const cleanup = session.subscribe((e) => {
      events.push(e);
      if (e.type === "agent_end") resolveEnd();
    });
    const timer = setTimeout(
      () => rejectEnd(Error("No agent_end: " + events.map((e) => e.type).join(","))),
      20000,
    );
    try {
      assert.equal(await session.prompt("Run the scripted fixture step."), true);
      await done;
      await session.waitTurn?.();
      const active = hosted.getPluginSessionMode()?.pluginId === plugin.id;
      assert.ok(requests.length > before, "no actual provider request");
      for (const r of requests.slice(before)) {
        assert.deepEqual(
          r.names,
          active ? ["acceptance"] : [],
          "acceptance tool declarations in the provider request",
        );
        assert.equal(r.prompt, active, "effective mode instructions in the provider request");
      }
      if (!name) return;
      const e = events.find((e) => e.type === "tool_execution_end" && e.toolName === name);
      assert.ok(e, "missing tool result: " + name);
      assert.equal(Boolean(e.isError), expectError, JSON.stringify(e.result));
      return e;
    } finally {
      clearTimeout(timer);
      cleanup?.();
    }
  };
  const action = async (method, fields = {}) => {
    const sheet = snap(),
      row = sheet.rows[0];
    return hub.dispatchCall({
      ...scope,
      method,
      params: { viewId: sheet.viewId, id: row.id, rowRevision: row.token, ...fields },
    });
  };
  await open();
  await run();
  const originalTools = requests.at(-1).others;
  assert.equal(snap().badge, "");
  await hosted.setPluginSessionMode(plan);
  await run();
  assert.deepEqual(requests.at(-1).others, originalTools);
  await hosted.setPluginSessionMode(acceptance);
  await run("acceptance", {
    action: "propose",
    markdown: "### 核验说明\n\n1. 保存 **ABC**。\n2. 重新读取文件并核对值。",
    behavior: "Read back the saved value ABC",
    counterexample: "Only checks the save button",
    scenario: "Reload then read the actual file contents",
    target: process.platform,
    targetPlatform: process.platform,
  });
  const { id, token } = snap().rows[0];
  assert.equal(snap().rows[0].hasMarkdown, true);
  assert.equal("markdown" in snap().rows[0], false);
  const doc = await action("readDocument");
  assert.equal(doc.outcome, "ok");
  assert.match(doc.data.markdown, /保存 \*\*ABC\*\*/);
  const command = "node --test --test-reporter=tap case.test.mjs";
  await run("acceptance", {
    action: "link",
    id,
    token,
    kind: "shell",
    shell: "bash",
    platform: process.platform,
    command,
    assertions: "case.test.mjs:1 compares reloaded file content against ABC",
    testName: "reload keeps accepted value",
  });
  assert.deepEqual(requests.at(-1).others, originalTools);
  assert.equal((await action("confirm")).outcome, "ok");
  assert.equal(snap().rows[0].status, "untested");
  const staleView = {
    viewId: snap().viewId,
    id: snap().rows[0].id,
    rowRevision: snap().rows[0].token,
  };
  await hosted.setPluginSessionMode(null);
  assert.equal(snap().badge, "");
  assert.deepEqual(snap().rows, []);
  await run("bash", { command, timeout: 12 });
  assert.deepEqual(requests.at(-1).others, originalTools);
  await hosted.setPluginSessionMode(acceptance);
  await run("acceptance", { action: "list" });
  assert.equal(snap().rows[0].status, "untested", "the off-mode execution must not count");
  assert.notEqual((await action("revise", { ...staleView, feedback: "stale" })).outcome, "ok");
  console.log(
    "Actual requests: ordinary 0 → other mode 0 → acceptance 1 → off 0 → acceptance 1; other tools unchanged, off-mode test ignored",
  );
  await run("bash", { command, timeout: 12 });
  const receipt = snap().rows[0];
  assert.equal(receipt.status, "needs_review", JSON.stringify(receipt));
  assert.match(receipt.run.output, /reload keeps accepted value/);
  assert.match(receipt.run.build, /clean/);
  assert.equal(
    (
      await action("review", {
        verdict: "passed",
        observation: "File round-trip returned ABC",
        environment: process.platform,
        build: receipt.run.build,
        reference: "case.test.mjs and attached receipt",
      })
    ).outcome,
    "ok",
  );
  assert.equal(snap().rows[0].status, "passed");
  console.log("Real Agent loop: draft → human confirmation → actual Node test → reviewed pass");
  // Node 24 reports a passing file even when it contains no tests.
  await writeFile(join(cwd, "case.test.mjs"), "// no test cases\n");
  await run("bash", { command, timeout: 12 });
  const noCase = snap().rows[0];
  assert.match(noCase.run.output, /# pass 1/);
  assert.equal(noCase.status, "no_case_evidence");
  assert.notEqual(
    (
      await action("review", {
        verdict: "passed",
        observation: "only the file passed",
        environment: process.platform,
        build: "fixture",
      })
    ).outcome,
    "ok",
  );
  console.log("Real exit 0 and pass count 1, but no matching test: sign-off rejected");
  await writeFile(join(cwd, "case.test.mjs"), testBody);
  await writeFile(join(cwd, "value.txt"), "wrong");
  await run("bash", { command, timeout: 12 }, true);
  assert.equal(snap().rows[0].status, "run_failed");
  assert.match(snap().rows[0].run.build, /dirty/);
  assert.notEqual(
    (
      await action("review", {
        verdict: "passed",
        observation: "should not work",
        environment: "test",
        build: "test",
      })
    ).outcome,
    "ok",
  );
  await hosted.dispose();
  await open();
  await run();
  assert.deepEqual(snap().rows, []);
  await hosted.setPluginSessionMode(acceptance);
  await run("acceptance", { action: "list" });
  assert.equal(snap().rows[0].status, "run_failed");
  assert.deepEqual((await action("readDocument")).data, doc.data);
  console.log(
    "Wrong fixture fails, old pass revoked, persisted failure and Markdown restored after reopening",
  );
  await verifyPageCalls({ hostRoot, env, cwd, storageRoot, plugin, hub, scope, snap });
} finally {
  try {
    await hosted?.dispose();
  } finally {
    hub.dispose();
    await rm(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
