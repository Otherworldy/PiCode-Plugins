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
      "session.capsule.badge",
      "workspace.sidePane.tab",
    ]);
    assert.equal(slots.includes("session.row.badge"), false);

    const sectionEntry = manifest.contributions.entries.find((e) => e.id === "capsule-section");
    assert.equal(sectionEntry.view.type, "collapsible");
    assert.equal(sectionEntry.view.variant, "section");
    // 胶囊同时展示运行中与最近终态的进程，用户停止/失败可在此看到
    assert.equal(sectionEntry.view.when?.$bind, "hasProcesses");
    assert.equal(sectionEntry.view.body?.type, "list");
    assert.equal(sectionEntry.view.body?.each?.$bind, "processes");
    const statusText = JSON.stringify(sectionEntry.view.body);
    assert.ok(statusText.includes("$item.displayStatus"));
    assert.ok(statusText.includes("$item.displayElapsed"));
    assert.ok(statusText.includes("$item.running"));

    const capsuleBadge = manifest.contributions.entries.find((e) => e.id === "capsule-badge");
    assert.equal(capsuleBadge.badge?.$bind, "badge");
    assert.equal(capsuleBadge.view?.type, "badge");
    assert.equal(capsuleBadge.targetSurfaceId, "process-logs");

    const logsEntry = manifest.contributions.entries.find((e) => e.id === "process-logs");
    assert.ok(logsEntry);
    assert.equal(logsEntry.view.children[0]?.when?.$bind, "hasMultiple");
    assert.equal(logsEntry.view.children[0]?.children?.[0]?.template?.active?.$bind, "$item.selected");
    assert.equal(logsEntry.view.children[1]?.when?.$bind, "hasProcesses");
    assert.equal(logsEntry.view.children[2]?.type, "log");

    const serialized = JSON.stringify(manifest);
    assert.equal(serialized.includes("backgroundProcessSnapshot"), false);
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
  });
});
