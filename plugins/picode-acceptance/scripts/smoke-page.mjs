import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { mountPanel } from "../tests/panel-page.mjs";

// The page, renderer adapter, wire schemas, CLI dispatch and session handler must agree.
// Calling PluginGuiHub directly skips the attachment's reserved-input checks.
export async function verifyPageCalls({
  hostRoot,
  env,
  cwd,
  storageRoot,
  plugin,
  hub,
  scope,
  snap,
}) {
  const load = (file) => import(pathToFileURL(resolve(hostRoot, file)).href);
  const [
    { createNativePluginPageChannel },
    { createNativePluginPageGuiBridge },
    shared,
    { NativePluginRuntimeAuthority },
    { createProtocolNativePluginGui },
  ] = await Promise.all([
    load("packages/ui/src/native-plugin-page/domain/channel.ts"),
    load("packages/ui/src/native-plugin-page/domain/guiBridge.ts"),
    load("packages/shared/src/index.ts"),
    load(
      "apps/picode-cli/packages/bootstrap/dist/picode-protocol/native-plugin-runtime-authority.js",
    ),
    load("apps/picode-cli/packages/bootstrap/dist/picode-protocol/native-plugin-gui.js"),
  ]);
  await mkdir(join(cwd, ".PiCode"), { recursive: true });
  await writeFile(
    join(cwd, ".PiCode", "config.json"),
    JSON.stringify({ plugins: { enabledPlugins: { [plugin.id]: true } } }),
  );
  const logger = { child: () => logger, debug() {}, info() {}, warn() {}, error() {} };
  const authority = new NativePluginRuntimeAuthority({
    storageRoot,
    logger,
    env,
  });
  const protocol = createProtocolNativePluginGui({
    getRuntime: () => authority,
    getHub: () => hub,
  });
  const attachmentId = "acceptance-page-smoke";
  const workspace = { workspacePath: cwd, workspaceIdentity: scope.workspaceKey };
  const surfaceId = "acceptance-sheet";
  const confirmedCalls = new Set(),
    errors = [];
  let page, bridge, release;
  try {
    authority.clientAttachments.attachClient({
      attachmentId: attachmentId + "#" + scope.workspaceKey,
      connectionGeneration: 1,
      kind: "desktop",
      profile: "desktop-continuous",
      workspaceKey: scope.workspaceKey,
    });
    release = authority.openSessionScope({
      reason: "open",
      sessionId: scope.sessionId,
      workspaceKey: scope.workspaceKey,
      workspacePath: cwd,
    });
    const service = {
      async request(raw) {
        try {
          const operation = shared.zcodeNativePluginGuiTargetSchema.parse(raw);
          const reply = await protocol.request({
            attachmentId,
            clientKind: "desktop",
            connectionGeneration: 1,
            workspace: { ...workspace, workspaceKey: scope.workspaceKey },
            operation,
          });
          assert.equal(reply.status, "ok", JSON.stringify(reply));
          const result = shared.zcodeNativePluginGuiResultSchema.parse(reply.result);
          if (operation.kind === "call") {
            assert.equal(result.outcome, "ok", JSON.stringify(result));
            assert.equal(result.commandId, operation.commandId);
            confirmedCalls.add(operation.method);
          }
          return result;
        } catch (e) {
          errors.push(raw.kind + "/" + (raw.method ?? "") + ": " + e.message);
          throw e;
        }
      },
      onGuiEvent: (key) => (cb) => ({
        dispose: hub.onEvent((sequence, workspaceKey, event) => {
          if (key === workspaceKey) cb({ sequence, event });
        }),
      }),
    };
    const directory = await service.request({
      kind: "listContributions",
      workspace,
      sessionId: scope.sessionId,
    });
    assert.ok(
      directory.contributions.some((c) => c.pluginId === plugin.id && c.surfaceId === surfaceId),
      "installed surface must be active",
    );
    const binding = {
      instanceId: "inst",
      pluginId: plugin.id,
      contributionId: surfaceId,
      scopeKey: scope.workspaceKey,
      installGeneration: 1,
    };
    page = await mountPanel(
      (msg, port, source) => {
        const channel = createNativePluginPageChannel({ binding, token: msg.channel });
        channel.accept({ expectedSource: source, event: { source, origin: "null", data: msg } });
        assert.ok(channel.guiBridge);
        bridge = createNativePluginPageGuiBridge({
          binding,
          channel,
          config: { workspace, sessionId: scope.sessionId, surfaceId, service },
        });
        bridge.pushAppearance({ theme: "light", locale: "zh-CN" });
        bridge.adoptPort(port);
      },
      pathToFileURL(join(plugin.installPath, "ui") + sep),
    );
    const { d, w, click, until, byText } = page;
    await until(() => d.querySelector("#rows button"));
    d.querySelector("#rows button").click();
    await until(() => d.querySelector("#doc-reading strong")?.textContent === "ABC");
    await click("退回修改");
    d.querySelector('textarea[name="feedback"]').value = "Please repeat the reload test";
    await click("提交意见");
    await until(() => !snap().rows[0].locked && byText("span", "已退回"));
    assert.equal(snap().rows[0].feedback, "Please repeat the reload test");
    await click("确认预期");
    await until(() => snap().rows[0].locked && byText("button", "登记核验"));
    await click("登记核验");
    const f = d.querySelector('form[data-kind="review"]');
    f.elements.verdict.value = "skipped";
    f.elements.verdict.dispatchEvent(new w.Event("change"));
    f.elements.observation.value = "Not rerun after revision";
    await click("保存核验");
    await until(
      () =>
        snap().rows[0].review?.verdict === "skipped" &&
        !d.querySelector("dialog").open &&
        confirmedCalls.has("review"),
    );
    assert.equal(snap().rows[0].review.observation, "Not rerun after revision");
    assert.deepEqual([...confirmedCalls].sort(), ["confirm", "readDocument", "review", "revise"]);
    assert.deepEqual(errors, []);
    console.log(
      "Installed UI → PiCode page bridge → validated desktop GUI protocol → session: readDocument, revise, confirm, review all acknowledged and reflected in the sheet",
    );
  } catch (e) {
    if (errors.length) throw new Error(errors.join("\n"), { cause: e });
    throw e;
  } finally {
    page?.close();
    bridge?.dispose();
    release?.();
    await protocol.dispose();
    await authority.dispose();
  }
}
