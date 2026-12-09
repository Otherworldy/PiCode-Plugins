import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const packages = resolve(process.env.PICODE_REPO_ROOT ?? resolve(root, "../../ZCode"), "apps/picode-cli/packages");
const host = join(packages, "pi-host/dist/native-plugin-ui-runner.js");
const imp = (path) => import(pathToFileURL(path).href);

// Uses the production runner process, frame limits, workspace file APIs and private
// settings store. No session, live profile, provider or Electron window is involved.
test("PiCode host runs a packed, single-confirmation workspace job across runner restarts", { timeout: 45000 }, async t => {
  if (!existsSync(host)) return t.skip("Set PICODE_REPO_ROOT to a built PiCode checkout for the host integration");
  // The checkout exports @picode/shared as TypeScript; use its own loader.
  const { register } = createRequire(join(packages, "pi-host/package.json"))("tsx/esm/api");
  t.after(register());
  const tmp = await mkdtemp(join(tmpdir(), "memory-host-"));
  const install = join(tmp, "installation"), ws = join(tmp, "workspace"), store = join(tmp, "private");
  const memory = join(ws, ".pi", "memory");
  let runner;
  try {
    await mkdir(memory, { recursive: true });
    await mkdir(store, { recursive: true });
    const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    execFileSync("python", [join(root, "scripts/pack.py"), "--out", tmp], { timeout: 10000 });
    execFileSync("python", ["-m", "zipfile", "-e", join(tmp, "picode-memory-" + version + ".zip"), install], { timeout: 10000 });
    const { validatePluginManifest } = await imp(join(packages, "plugin-sdk/dist/index.js"));
    const manifest = JSON.parse(await readFile(join(install, ".picode-plugin/plugin.json"), "utf8"));
    const { contributions, issues } = validatePluginManifest(manifest);
    assert.deepEqual(issues, []);
    const contribution = contributions.find(c => c.id === "memory-pane");
    const { NativePluginUiRunner } = await imp(host);
    const { executeScopedWorkspaceRead, executeScopedWorkspaceWrite } = await imp(join(packages, "pi-host/dist/scoped-workspace-files.js"));
    const { resolvePluginPrivateStorageLocation, readPluginPrivateStorageDocument, updatePluginPrivateStorageDocument } =
      await imp(join(packages, "adapters/dist/plugins/settings/storage.js"));
    const location = resolvePluginPrivateStorageLocation({ pluginId: manifest.name, scope: "workspace", workspaceKey: ws, storageRoot: store });
    const granted = manifest.contributions.entries[0].capabilities.map(c => c.id ?? c);
    const makeRunner = () => new NativePluginUiRunner({
      binding: { pluginId: manifest.name, contribution, scope: "workspace", scopeKey: ws, generation: 1, installViewId: "test-view", grantedCapabilities: granted },
      resources: { acquire: async ({ entry }) => ({ rootPath: install, entryPath: join(install, entry), installViewId: "test-view", release() {} }) },
      authority: { verify: (_binding, req) => assert.ok((req?.capabilities ?? []).every(c => granted.includes(c))) },
      options: { callTimeoutMs: 10000, startupTimeoutMs: 10000, idleStopMs: 10000 },
      hostRead: async (cap, request, signal) => {
        if (cap === "plugin.settings.read") return { values: await readPluginPrivateStorageDocument(location) };
        assert.equal(cap, "workspace.files.read");
        return executeScopedWorkspaceRead({ target: { workspacePath: ws }, allowedPrefixes: [".pi/memory"], request, signal });
      },
      hostWrite: async (cap, request, signal) => {
        if (cap === "plugin.settings.write") {
          await updatePluginPrivateStorageDocument(location, { set: {}, ...request }, () => signal.throwIfAborted());
          return { status: "ok" };
        }
        if (cap === "app.models.complete") return { status: "ok", text: "{}" };
        assert.equal(cap, "workspace.files.write");
        return executeScopedWorkspaceWrite({ storageRoot: store, target: { workspacePath: ws }, allowedPrefixes: [".pi/memory"], request, signal });
      },
    });

    // Exercise the same workspace-page job adapter and registry used by PiCode.
    const { createGuiBridgeJobsHelper } = await imp(resolve(packages, "../../../packages/ui/src/native-plugin-page/domain/guiBridgeJobs.ts"));
    const { NativePluginJobRegistry } = await imp(join(packages, "bootstrap/dist/picode-protocol/native-plugin-jobs.js"));
    const jobs = new NativePluginJobRegistry();
    const runJob = async (method, params) => {
      const done = Promise.withResolvers(), accepted = Promise.withResolvers();
      const helper = createGuiBridgeJobsHelper({
        binding: { pluginId: manifest.name }, isDisposed: () => false,
        config: { workspace: { workspacePath: ws }, frozenContext: { surfaceId: "memory-pane" },
          service: { request: async op => {
            assert.equal(op.kind, "startJob");
            assert.equal(op.sessionId, undefined);
            assert.equal(contribution.actions.find(a => a.id === op.method)?.execution, "job");
            const job = jobs.start({ pluginId: op.pluginId, workspaceKey: ws, method: op.method, commandKey: op.commandId,
              run: signal => runner.invoke(op.method, { params: op.params, frozenContext: op.frozenContext }, { signal }),
              onUpdate: update => { helper.trackJob(update); done.resolve(update); } });
            return { status: "jobState", job };
          } } },
        post: msg => accepted.resolve(msg.result),
      });
      helper.handleMessage({ type: "guiStartJob", requestId: "start-" + method, method, params });
      assert.equal((await accepted.promise).job.status, "running");
      const terminal = await done.promise;
      assert.equal(terminal.status, "completed", terminal.message);
      return terminal.data;
    };

    const old = "---\nexpires: 2020-01-01\n---\n" + "档".repeat(11500);
    for (const n of ["a", "b", "c"]) await writeFile(join(memory, n + ".md"), old);
    runner = makeRunner();
    await assert.rejects(runner.invoke("consolidateApply", { params: { ops: [{ content: old.repeat(3) }] } }), { code: "plugin_runner_invalid_input" });
    const list = await runner.invoke("listMemories", { params: { expiryDays: 0 } });
    assert.equal(list.items.length, 3);
    const p = await runJob("consolidatePreview", { model: "test/only", expiryDays: 0 });
    assert.equal(p.summary.archives, 3);
    assert.equal(await readFile(join(memory, "a.md"), "utf8"), old);
    assert.ok(!existsSync(join(memory, ".expired")));
    await runner.dispose(); runner = makeRunner();
    const params = { previewId: p.previewId };
    assert.equal((await runner.invoke("consolidateStatus", {})).preview.previewId, p.previewId);
    assert.ok((await runner.invoke("consolidateDetail", { params: { ...params, index: 0, page: 1 } })).before.includes("档"));
    assert.equal((await runJob("consolidateApply", params)).status, "ok");
    const copies = await readdir(join(memory, ".expired"));
    assert.equal(copies.length, 3);
    for (const file of copies) assert.equal(await readFile(join(memory, ".expired", file), "utf8"), old);
    assert.ok(!existsSync(join(memory, "a.md")));
    const repeated = await runner.invoke("consolidateApply", { params });
    assert.ok(repeated.outcomes.every(o => o.state === "target"));
  } finally {
    await runner?.dispose();
    await rm(tmp, { recursive: true, force: true });
  }
});
