import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, ".picode-plugin/plugin.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

const ZCODE_SDK_DIST = [
  process.env.PICODE_REPO_ROOT
    ? resolve(process.env.PICODE_REPO_ROOT, "apps/picode-cli/packages/plugin-sdk/dist/index.js")
    : "",
  resolve(ROOT, "../../../ZCode/apps/picode-cli/packages/plugin-sdk/dist/index.js"),
  resolve(ROOT, "../../ZCode/apps/picode-cli/packages/plugin-sdk/dist/index.js"),
].find((candidate) => candidate && existsSync(candidate)) ??
  resolve(ROOT, "../../../ZCode/apps/picode-cli/packages/plugin-sdk/dist/index.js");

describe("picode-memory manifest", () => {
  it("declares standard piExtensions, userConfig, path-constrained file access, model completion, and GUI surfaces", () => {
    assert.equal(manifest.name, "picode-memory");
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.displayNameI18n?.["en-US"], "Project Memory");
    assert.equal(manifest.displayNameI18n?.["zh-CN"], "项目记忆");
    assert.deepEqual(manifest.piExtensions, ["extensions/memory.ts"]);

    assert.equal(manifest.userConfig?.enabled?.default, false);
    assert.equal(manifest.userConfig?.autoExtract?.default, true);
    assert.equal(manifest.userConfig?.extractModel?.default, "");
    assert.equal(manifest.userConfig?.expiryDays?.default, 90);

    for (const [key, field] of Object.entries(manifest.userConfig ?? {})) {
      assert.ok(field.titleI18n?.["en-US"], `userConfig.${key} missing en-US titleI18n`);
      assert.ok(field.titleI18n?.["zh-CN"], `userConfig.${key} missing zh-CN titleI18n`);
      assert.ok(field.descriptionI18n?.["en-US"], `userConfig.${key} missing en-US descriptionI18n`);
      assert.ok(field.descriptionI18n?.["zh-CN"], `userConfig.${key} missing zh-CN descriptionI18n`);
    }

    const entries = manifest.contributions.entries;
    assert.equal(entries.length, 5);

    const pane = entries.find((e) => e.id === "memory-pane");
    assert.equal(pane?.slot, "workspace.sidePane.tab");
    assert.equal(pane?.scope, "workspace");
    assert.equal(pane?.renderer, "page");
    assert.equal(pane?.runner, "runner/index.mjs");
    assert.deepEqual(pane?.capabilities, [
      { id: "workspace.files.read", pathPrefixes: [".pi/memory", ".pi/picode.json", ".pi/zcode.json"] },
      { id: "workspace.files.write", pathPrefixes: [".pi/memory"] },
      "plugin.config.read",
      "plugin.config.write",
      "plugin.settings.read",
      "plugin.settings.write",
      "app.models.read",
      "app.models.complete",
    ]);
    const consolidate = pane?.actions?.find((a) => a.id === "consolidatePreview");
    assert.equal(consolidate?.execution, "job");
    assert.deepEqual(
      pane?.actions?.find((a) => a.id === "saveMemory")?.requires,
      ["workspace.files.read", "workspace.files.write"],
    );
    assert.deepEqual(
      pane?.actions?.find((a) => a.id === "deleteMemory")?.requires,
      ["workspace.files.read", "workspace.files.write"],
    );
    assert.deepEqual(
      pane?.actions?.find((a) => a.id === "importLegacyConfig")?.requires,
      [
        "workspace.files.read",
        "plugin.config.read",
        "plugin.config.write",
        "plugin.settings.read",
        "plugin.settings.write",
      ],
    );

    const capsuleSection = entries.find((e) => e.id === "memory-capsule-section");
    assert.equal(capsuleSection?.slot, "session.capsule.section");
    assert.equal(capsuleSection?.scope, "session");
    assert.equal(capsuleSection?.actions, undefined);
    assert.equal(capsuleSection?.view?.body?.children?.length, 1);

    for (const entry of entries) {
      assert.ok(entry.titleI18n?.["en-US"], `${entry.id} missing en-US titleI18n`);
      assert.ok(entry.titleI18n?.["zh-CN"], `${entry.id} missing zh-CN titleI18n`);
    }
  });

  it("passes ZCode @picode/plugin-sdk validatePluginManifest with 0 errors and 0 warnings", async (t) => {
    if (!existsSync(ZCODE_SDK_DIST)) {
      t.skip(`ZCode plugin-sdk dist not found at ${ZCODE_SDK_DIST}`);
      return;
    }
    const { validatePluginManifest } = await import(pathToFileURL(ZCODE_SDK_DIST).href);
    const result = validatePluginManifest(manifest);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.piExtensions, ["extensions/memory.ts"]);
    assert.equal(result.contributions.length, 5);
  });
});
