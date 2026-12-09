import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, ".picode-plugin/plugin.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

describe("picode-process manifest", () => {
  it("declares standard piExtensions and unified GUI slots without host backdoors", () => {
    assert.equal(manifest.name, "picode-process");
    assert.equal(manifest.version, pkg.version);
    assert.deepEqual(manifest.piExtensions, ["extensions/processes.ts"]);
    assert.ok(existsSync(join(ROOT, manifest.piExtensions[0])));
    assert.equal(manifest.contributions.schemaVersion, 1);

    const slots = manifest.contributions.entries.map((entry) => entry.slot);
    assert.deepEqual(slots, [
      "session.composer.toolbar",
      "session.capsule.section",
      "workspace.sidePane.tab",
    ]);
    assert.equal(slots.includes("session.row.badge"), false);

    const sectionEntry = manifest.contributions.entries.find((e) => e.id === "capsule-section");
    // Only a session-scoped root collapsible gets PiCode's persisted, local toggle.
    assert.equal(sectionEntry.scope, "session");
    assert.equal(sectionEntry.view.type, "collapsible");
    assert.equal(sectionEntry.view.variant, "section");
    assert.equal(sectionEntry.view.persistKey, "picode-process-capsule");
    assert.equal(sectionEntry.view.defaultOpen, true);
    assert.deepEqual(sectionEntry.view.when, { $bind: "hasRunning", fallback: false });
    const { header, body: runningList } = sectionEntry.view;
    assert.equal(header.type, "row");
    assert.ok(header.children.some((child) => child.text?.$bind === "runningLabel"));
    assert.doesNotMatch(JSON.stringify(header), /"action":|"openSurface":|"type":"(?:button|form|collapsible)"/);
    assert.equal(sectionEntry.surfaceId, "capsule");
    assert.equal(runningList?.type, "list");
    assert.equal(runningList?.each?.$bind, "processes");
    assert.equal(runningList?.template?.action, "openProcess");
    assert.equal(runningList?.template?.openSurface, undefined);
    assert.equal(runningList?.template?.children?.some((c) => c.type === "stepGlyph"), true);
    assert.ok(JSON.stringify(runningList).includes("$item.canStop"));
    assert.ok(JSON.stringify(runningList).includes("elapsedSince"));
    // 打开 side pane 一律走扩展的 openSurface，宿主页面才会带上当前会话。
    assert.equal(JSON.stringify(manifest).includes('"openSurface"'), false);

    // Only the composer has a count trigger, never the collapsed top-right capsule.
    assert.ok(!slots.includes("session.capsule.badge"));
    const composer = manifest.contributions.entries.find((e) => e.id === "composer-processes");
    assert.equal(composer.badge?.$bind, "badge");
    assert.equal(composer.targetSurfaceId, undefined);
    assert.equal(composer.actions[0].id, "openList");

    // Both views must share a document: concurrent page frames can close each other's ports.
    assert.deepEqual(manifest.contributions.entries.filter((e) => e.renderer === "page").map((e) => e.id), ["process-logs"]);
    const logsEntry = manifest.contributions.entries.find((e) => e.id === "process-logs");
    assert.ok(logsEntry);
    assert.equal(logsEntry.renderer, "page");
    assert.equal(logsEntry.view, undefined);
    assert.equal(logsEntry.page?.entry, "ui/index.html");
    assert.ok(existsSync(join(ROOT, logsEntry.page.entry)));
    assert.deepEqual(
      logsEntry.actions.map((a) => a.id).sort(),
      ["backToList", "clearAll", "clearFinished", "refresh", "selectProcess", "stop"],
    );
    const pageJs = readFileSync(join(ROOT, "ui/app.js"), "utf8");
    for (const id of ["selectProcess", "stop", "clearFinished", "clearAll", "refresh"]) {
      assert.ok(pageJs.includes(`"${id}"`), `ui/app.js never calls ${id}`);
    }
    assert.equal(pageJs.includes("requestClearAll"), false);
    assert.ok(existsSync(join(ROOT, "ui/style.css")));

    const html = readFileSync(join(ROOT, logsEntry.page.entry), "utf8");
    assert.match(html, /id="history"/);
    assert.match(html, /id="detail"/);
    assert.doesNotMatch(html, /<iframe/i);
    const detailJs = readFileSync(join(ROOT, "ui/detail.js"), "utf8");
    assert.doesNotMatch(detailJs, /MessageChannel|postMessage|guiSubscribe|location\.href/);
    assert.match(pageJs, /guiStream/);
    assert.ok(existsSync(join(ROOT, "ui/detail.css")));

    const serialized = JSON.stringify(manifest);
    assert.equal(serialized.includes("backgroundProcessSnapshot"), false);
    assert.equal(serialized.includes("detailOpen"), false);
    assert.equal(serialized.includes("local-ipc-v1"), false);
    assert.equal(serialized.includes("mcpServers"), false);
    assert.ok(manifest.displayNameI18n?.["zh-CN"]);
    assert.ok(manifest.descriptionI18n?.["zh-CN"]);
    assert.deepEqual(Object.keys(manifest.toolLabels ?? {}), ["process"]);
    assert.equal(manifest.toolLabels?.process?.titleI18n?.["zh-CN"], "进程");
    assert.equal(manifest.toolLabels?.process?.titleI18n?.["en-US"], "Process");
    for (const entry of manifest.contributions.entries) {
      assert.ok(entry.titleI18n?.["zh-CN"], `${entry.id} missing zh-CN titleI18n`);
    }

    // 每个视图里引用的 action 都必须在同一 contribution 中声明，否则按钮会被宿主拦截。
    const usedActions = (node, out = new Set()) => {
      if (!node || typeof node !== "object") return out;
      if (Array.isArray(node)) {
        for (const item of node) usedActions(item, out);
        return out;
      }
      if (typeof node.action === "string") out.add(node.action);
      for (const [key, value] of Object.entries(node)) {
        if (key === "action") continue;
        if (value && typeof value === "object") usedActions(value, out);
      }
      return out;
    };
    for (const entry of manifest.contributions.entries) {
      const declared = new Set((entry.actions ?? []).map((a) => a.id));
      for (const id of usedActions(entry.view)) {
        assert.ok(declared.has(id), `${entry.id} uses undeclared action ${id}`);
      }
    }

    // Host validator: icon names use camelCase, and icon tone cannot be a $bind.
    const ICONS = new Set([
      "terminal",
      "cpu",
      "activity",
      "stop",
      "play",
      "logs",
      "refresh",
      "trash",
      "clock",
      "check",
      "alert",
      "chevronRight",
      "lightbulb",
      "layout",
      "target",
      "listChecks",
    ]);
    const ICON_TONES = new Set([
      "default",
      "subtle",
      "subtlest",
      "neutral",
      "info",
      "warning",
      "danger",
      "success",
    ]);
    const visitIcons = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visitIcons(item);
        return;
      }
      if (node.type === "icon") {
        if (typeof node.name === "string") {
          assert.ok(ICONS.has(node.name), `unknown icon name ${node.name}`);
        }
        assert.equal(
          node.tone && typeof node.tone === "object",
          false,
          `icon tone must be a literal, not ${JSON.stringify(node.tone)}`,
        );
        if (node.tone !== undefined) assert.ok(ICON_TONES.has(node.tone), `unknown icon tone ${node.tone}`);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "view" || key === "header" || key === "body" || key === "children" || key === "template") {
          visitIcons(value);
        }
      }
    };
    for (const entry of manifest.contributions.entries) visitIcons(entry.view);
  });
});
