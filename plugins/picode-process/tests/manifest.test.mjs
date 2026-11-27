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
      "session.row.badge",
      "session.composer.toolbar",
      "session.capsule.section",
      "workspace.sidePane.tab",
    ]);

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
    assert.equal(manifest.toolLabels?.process_start?.titleI18n?.["zh-CN"], "启动进程");
    for (const entry of manifest.contributions.entries) {
      assert.ok(entry.titleI18n?.["zh-CN"], `${entry.id} missing zh-CN titleI18n`);
    }
  });
});
