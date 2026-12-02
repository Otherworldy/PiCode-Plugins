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

describe("picode-plan manifest", () => {
  it("declares standard piExtensions, mode, toolPolicy, and localized GUI surfaces", () => {
    assert.equal(manifest.name, "picode-plan");
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.displayName, "Plan Mode");
    assert.equal(manifest.displayNameI18n?.["en-US"], "Plan Mode");
    assert.equal(manifest.displayNameI18n?.["zh-CN"], "计划模式");
    assert.ok(manifest.descriptionI18n?.["en-US"]);
    assert.ok(manifest.descriptionI18n?.["zh-CN"]);

    assert.deepEqual(manifest.piExtensions, ["extensions/plan.ts"]);
    assert.ok(existsSync(join(ROOT, manifest.piExtensions[0])));
    assert.equal(manifest.toolLabels?.plan_submit?.titleI18n?.["zh-CN"], "提交计划");
    assert.equal(manifest.toolLabels?.plan_progress?.titleI18n?.["zh-CN"], "更新计划进度");

    assert.equal(manifest.contributions.schemaVersion, 1);
    const entries = manifest.contributions.entries;
    assert.equal(entries.length, 6);

    const mode = entries.find((e) => e.id === "plan-mode");
    assert.equal(mode?.kind, "mode");
    assert.equal(mode?.modeId, "plan");
    assert.equal(mode?.exclusive, true);
    assert.equal(mode?.exclusiveGroup, "session-mode");
    assert.equal(mode?.slashCommand, "plan");
    assert.equal(mode?.icon, "lightbulb");

    const policy = entries.find((e) => e.id === "plan-readonly");
    assert.equal(policy?.kind, "toolPolicy");
    assert.equal(policy?.whenMode, "plan");
    assert.equal(policy?.readOnly, true);
    // 计划模式只拦文件写入：终端保留给只读调研，供模型自证上下文。
    assert.equal(policy?.allowShell, true);
    assert.equal(policy?.denyShell, false);
    assert.deepEqual(policy?.tools, ["plan_submit", "plan_progress"]);

    const review = entries.find((e) => e.id === "plan-review");
    assert.equal(review?.kind, "ui");
    assert.equal(review?.slot, "workspace.sidePane.tab");
    assert.equal(review?.scope, "session");
    assert.equal(review?.surfaceId, "plan-review");
    assert.equal(review?.renderer, "page");
    assert.equal(review?.page?.entry, "ui/index.html");
    assert.deepEqual(review?.capabilities, []);
    assert.deepEqual(
      review?.actions?.map((a) => ({ id: a.id, access: a.access, gesture: a.gesture })),
      [
        { id: "approve", access: "write", gesture: true },
        { id: "requestChanges", access: "write", gesture: true },
        { id: "dismiss", access: "write", gesture: true },
      ],
    );
    assert.ok(existsSync(join(ROOT, review.page.entry)));

    const trigger = entries.find((e) => e.id === "plan-review-trigger");
    assert.equal(trigger?.slot, "session.composer.toolbar");
    assert.equal(trigger?.surfaceId, "plan-review");
    assert.equal(trigger?.targetSurfaceId, "plan-review");
    assert.equal(trigger?.renderer, "native");

    const progress = entries.find((e) => e.id === "plan-progress");
    assert.equal(progress?.slot, "session.capsule.section");
    assert.equal(progress?.surfaceId, "plan-progress");
    assert.equal(progress?.renderer, "native");
    assert.equal(progress?.view?.type, "collapsible");
    assert.equal(progress?.view?.variant, "section");
    assert.equal(progress?.view?.defaultOpen, true);
    assert.equal(progress?.view?.persistKey, "plan-progress");
    assert.equal(progress?.view?.when?.$bind, "hasSteps");
    assert.equal(progress?.view?.body?.template?.children?.[0]?.type, "stepGlyph");
    assert.equal(progress?.view?.body?.template?.children?.[1]?.strikethrough?.$bind, "$item.isCompleted");

    const todoDrawer = entries.find((e) => e.id === "plan-todo-drawer");
    assert.equal(todoDrawer?.slot, "session.composer.above");
    assert.equal(todoDrawer?.scope, "session");
    assert.equal(todoDrawer?.surfaceId, "plan-todo-drawer");
    assert.equal(todoDrawer?.renderer, "native");
    assert.deepEqual(todoDrawer?.capabilities, []);
    assert.equal(todoDrawer?.view?.type, "collapsible");
    assert.equal(todoDrawer?.view?.variant, "composerDrawer");
    assert.equal(todoDrawer?.view?.defaultOpen, false);
    assert.equal(todoDrawer?.view?.when?.$bind, "hasActiveTodo");
    assert.equal(todoDrawer?.view?.header?.children?.[0]?.type, "stepGlyph");
    assert.equal(todoDrawer?.view?.body?.template?.children?.[0]?.type, "stepGlyph");
    assert.equal(todoDrawer?.view?.body?.template?.children?.[1]?.strikethrough?.$bind, "$item.isCompleted");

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
    assert.deepEqual(result.piExtensions, ["extensions/plan.ts"]);
    assert.equal(result.contributions.length, 6);
    assert.deepEqual(Object.keys(result.toolLabels ?? {}).sort(), ["plan_progress", "plan_submit"]);
  });

  it("ships a review bundle that carries the planId decision protocol", () => {
    // The review extension rejects decisions without a matching planId, so a stale bundle that only
    // sends { revision } would silently fail every approve/requestChanges/dismiss decision.
    const html = readFileSync(join(ROOT, "ui/index.html"), "utf8");
    const assets = [...html.matchAll(/assets\/[^"']+/g)].map((match) => match[0]);
    assert.ok(assets.length > 0, "ui/index.html must reference built assets");
    for (const asset of assets) {
      assert.equal(existsSync(join(ROOT, "ui", asset)), true, `missing built UI asset ${asset}`);
    }
    const bundle = readFileSync(join(ROOT, "ui/assets/plan-review.js"), "utf8");
    assert.ok(bundle.includes("planId"), "ui/assets/plan-review.js must send planId with review decisions");
  });
});
