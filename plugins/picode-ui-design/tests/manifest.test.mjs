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

describe("picode-ui-design manifest", () => {
  it("declares standard piExtensions, ui-design mode, designs/*.html toolPolicy, and untrusted-html-preview page", () => {
    assert.equal(manifest.name, "picode-ui-design");
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.displayName, "UI Design Mode");
    assert.equal(manifest.displayNameI18n?.["en-US"], "UI Design Mode");
    assert.equal(manifest.displayNameI18n?.["zh-CN"], "UI 设计模式");
    assert.ok(manifest.descriptionI18n?.["en-US"]);
    assert.ok(manifest.descriptionI18n?.["zh-CN"]);

    assert.deepEqual(manifest.piExtensions, ["extensions/ui-design.ts"]);
    assert.ok(existsSync(join(ROOT, manifest.piExtensions[0])));
    assert.equal(manifest.toolLabels?.ui_design_submit?.titleI18n?.["en-US"], "Submit UI Prototype");
    assert.equal(manifest.toolLabels?.ui_design_submit?.titleI18n?.["zh-CN"], "提交 UI 原型");

    assert.equal(manifest.contributions.schemaVersion, 1);
    const entries = manifest.contributions.entries;
    assert.equal(entries.length, 4);

    const mode = entries.find((e) => e.id === "ui-design-mode");
    assert.equal(mode?.kind, "mode");
    assert.equal(mode?.modeId, "ui-design");
    assert.equal(mode?.exclusive, true);
    assert.equal(mode?.exclusiveGroup, "session-mode");
    assert.equal(mode?.slashCommand, "ui-design");
    assert.equal(mode?.icon, "layout");

    const policy = entries.find((e) => e.id === "ui-design-html-only");
    assert.equal(policy?.kind, "toolPolicy");
    assert.equal(policy?.whenMode, "ui-design");
    assert.equal(policy?.readOnly, true);
    assert.equal(policy?.denyShell, true);
    assert.deepEqual(policy?.tools, ["write", "edit", "ui_design_submit"]);
    assert.deepEqual(policy?.pathPatterns, [
      "designs/**/*.html",
      "designs/**/*.htm",
      "designs/**/*.HTML",
      "designs/**/*.HTM",
    ]);

    const review = entries.find((e) => e.id === "ui-design-review");
    assert.equal(review?.kind, "ui");
    assert.equal(review?.slot, "workspace.sidePane.tab");
    assert.equal(review?.scope, "session");
    assert.equal(review?.surfaceId, "ui-design-review");
    assert.equal(review?.renderer, "page");
    assert.equal(review?.page?.entry, "ui/index.html");
    assert.equal(review?.page?.previewBridge, "ui/bridge-script.asset.js");
    assert.deepEqual(review?.capabilities, ["platform.untrusted-html-preview"]);
    assert.deepEqual(
      review?.actions?.map((a) => ({ id: a.id, access: a.access, gesture: a.gesture })),
      [
        { id: "approve", access: "write", gesture: true },
        { id: "requestChanges", access: "write", gesture: true },
        { id: "dismiss", access: "write", gesture: true },
      ],
    );
    assert.ok(existsSync(join(ROOT, review.page.entry)));
    assert.ok(existsSync(join(ROOT, review.page.previewBridge)));

    const trigger = entries.find((e) => e.id === "ui-design-review-trigger");
    assert.equal(trigger?.slot, "session.composer.toolbar");
    assert.equal(trigger?.surfaceId, "ui-design-review");
    assert.equal(trigger?.targetSurfaceId, "ui-design-review");
    assert.equal(trigger?.renderer, "native");
    assert.equal(trigger?.view?.when?.$bind, "hasPrototype");

    for (const entry of entries) {
      if (entry.kind !== "toolPolicy") {
        assert.ok(entry.titleI18n?.["en-US"], `${entry.id} missing en-US titleI18n`);
        assert.ok(entry.titleI18n?.["zh-CN"], `${entry.id} missing zh-CN titleI18n`);
      }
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
    assert.deepEqual(result.piExtensions, ["extensions/ui-design.ts"]);
    assert.equal(result.contributions.length, 4);
    assert.deepEqual(Object.keys(result.toolLabels ?? {}), ["ui_design_submit"]);
  });
});
