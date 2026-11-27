import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleAction } from "../runner/index.mjs";
import { sha256Hex } from "../src/memory-format.mjs";

function createMockBridge(state) {
  return {
    async hostRead(_callId, capability, input) {
      if (state.denied?.has(capability)) return { status: "denied" };
      if (capability === "plugin.settings.read") {
        return { status: "ok", output: { values: { ...state.privateStorage } } };
      }
      if (capability === "plugin.config.read") {
        return {
          status: "ok",
          output: { values: { ...state.configValues }, sources: { ...state.configSources } },
        };
      }
      if (capability === "app.models.read") {
        return { status: "ok", output: { models: state.models ?? [], truncated: false } };
      }
      if (capability === "workspace.files.read") {
        if (input.op === "readBatch" && Array.isArray(input.paths)) {
          const files = [];
          for (const p of input.paths) {
            if (p in state.files) {
              files.push({ path: p, content: state.files[p], sha256: sha256Hex(state.files[p]), bytes: state.files[p].length, mtimeMs: 1000 });
            }
          }
          return { status: "ok", output: { status: "ok", files } };
        }
        const prefix = input.prefix;
        const files = Object.entries(state.files)
          .filter(([p]) => p.startsWith(`${prefix}/`))
          .map(([path, content]) => ({
            path,
            content,
            sha256: sha256Hex(content),
            bytes: Buffer.byteLength(content, "utf8"),
            mtimeMs: 1000,
          }));
        return { status: "ok", output: { status: "ok", files } };
      }
      return { status: "unavailable" };
    },
    async hostWrite(_callId, capability, input) {
      if (state.denied?.has(capability)) return { status: "denied" };
      if (capability === "plugin.settings.write") {
        Object.assign(state.privateStorage, input.set ?? {});
        return { status: "ok", output: { status: "ok" } };
      }
      if (capability === "plugin.config.write") {
        for (const [k, v] of Object.entries(input.set ?? {})) {
          state.configValues[k] = v;
          state.configSources[k] = "workspace";
        }
        for (const k of input.clear ?? []) {
          delete state.configValues[k];
          state.configSources[k] = "default";
        }
        return { status: "ok", output: { status: "ok", appliedKeys: Object.keys(input.set ?? {}) } };
      }
      if (capability === "app.models.complete") {
        return { status: "ok", output: { status: "ok", text: state.modelReply ?? "{}" } };
      }
      if (capability === "workspace.files.write") {
        const ops = input.ops ?? [];
        const conflicts = [];
        for (const op of ops) {
          const cur = state.files[op.path];
          if (op.expectedMissing && cur !== undefined) conflicts.push({ path: op.path, reason: "expected_missing_but_exists" });
          if (op.expectedSha256 && (cur === undefined || sha256Hex(cur) !== op.expectedSha256)) {
            conflicts.push({ path: op.path, reason: "sha256_mismatch" });
          }
        }
        if (conflicts.length > 0) return { status: "ok", output: { status: "conflict", conflicts } };
        const applied = [];
        for (const op of ops) {
          if (op.op === "write") {
            state.files[op.path] = op.content;
            applied.push({ op: "write", path: op.path });
          } else {
            delete state.files[op.path];
            applied.push({ op: "delete", path: op.path });
          }
        }
        return { status: "ok", output: { status: "ok", applied } };
      }
      return { status: "unavailable" };
    },
  };
}

describe("picode-memory runner", () => {
  it("performs one-time legacy .pi/picode.json import and respects sentinel on disable", async () => {
    const state = {
      configValues: { enabled: false, autoExtract: true, extractModel: "", expiryDays: 90 },
      configSources: { enabled: "default", autoExtract: "default", extractModel: "default", expiryDays: "default" },
      privateStorage: {},
      files: {
        ".pi/picode.json": JSON.stringify({
          features: { memory: true, memoryExpiryDays: 30, memoryModel: { provider: "glm", model: "glm-4.5-air" } },
        }),
      },
    };
    const bridge = createMockBridge(state);

    const first = await handleAction(bridge, "c1", "importLegacyConfig", {});
    assert.equal(first.imported, true);
    assert.equal(state.configValues.enabled, true);
    assert.equal(state.configValues.expiryDays, 30);
    assert.equal(state.configValues.extractModel, "glm/glm-4.5-air");
    assert.ok(state.privateStorage.legacyConfigImportedAt);

    // User clears/disables workspace override -> second check must NOT resurrect legacy value
    await handleAction(bridge, "c2", "saveConfig", { params: { clear: ["enabled"] } });
    assert.equal(state.configValues.enabled, undefined);
    const second = await handleAction(bridge, "c3", "importLegacyConfig", {});
    assert.equal(second.imported, false);
    assert.equal(second.alreadyChecked, true);
  });

  it("creates, edits, deletes memories with MEMORY.md reconciliation, and detects consolidate conflicts", async () => {
    const state = {
      configValues: { enabled: true, expiryDays: 90 },
      configSources: { enabled: "workspace", expiryDays: "default" },
      privateStorage: { legacyConfigImportedAt: "2026-01-01" },
      files: {},
      modelReply: JSON.stringify({
        writes: [{ file: "rules.md", content: "---\nname: Rules\ndescription: Merged rules\n---\nMerged rules\n" }],
        deletes: ["extra.md"],
      }),
    };
    const bridge = createMockBridge(state);

    const saved1 = await handleAction(bridge, "c1", "saveMemory", {
      params: { fileName: "rules", content: "Use pnpm" },
    });
    assert.equal(saved1.status, "ok");
    assert.ok(state.files[".pi/memory/rules.md"]);
    assert.ok(state.files[".pi/memory/MEMORY.md"].includes("rules.md"));

    await handleAction(bridge, "c2", "saveMemory", {
      params: { fileName: "extra", content: "Duplicate rule" },
    });

    const preview = await handleAction(bridge, "c3", "consolidatePreview", {
      params: { model: "glm/glm-4.5-air", expiryDays: 90 },
    });
    assert.equal(preview.status, "preview");
    assert.equal(preview.summary.updates, 2); // rules.md + MEMORY.md
    assert.equal(preview.summary.deletions, 1); // extra.md
    // Zero disk mutations during preview!
    assert.ok(state.files[".pi/memory/extra.md"]);

    // Concurrent modification triggers conflict without partial apply
    const snapshotExtra = state.files[".pi/memory/extra.md"];
    state.files[".pi/memory/extra.md"] = "Externally modified!";
    const conflictApply = await handleAction(bridge, "c4", "consolidateApply", {
      params: { ops: preview.ops },
    });
    assert.equal(conflictApply.status, "conflict");
    assert.equal(state.files[".pi/memory/extra.md"], "Externally modified!");

    // Re-preview after restoring clean state and confirm apply succeeds
    state.files[".pi/memory/extra.md"] = snapshotExtra;
    const preview2 = await handleAction(bridge, "c5", "consolidatePreview", {
      params: { model: "glm/glm-4.5-air", expiryDays: 90 },
    });
    const applied = await handleAction(bridge, "c6", "consolidateApply", {
      params: { ops: preview2.ops },
    });
    assert.equal(applied.status, "ok");
    assert.equal(state.files[".pi/memory/extra.md"], undefined);
    assert.ok(state.files[".pi/memory/rules.md"].includes("Merged rules"));
  });

  it("does not write legacy sentinel when read capabilities are denied and rejects create-mode overwrites", async () => {
    const state = {
      configValues: { enabled: false },
      configSources: { enabled: "default" },
      privateStorage: {},
      denied: new Set(["workspace.files.read"]),
      files: {
        ".pi/picode.json": JSON.stringify({ features: { memory: true } }),
      },
    };
    const bridge = createMockBridge(state);

    await assert.rejects(
      handleAction(bridge, "c1", "importLegacyConfig", {}),
      /workspace\.files\.read is not granted/,
    );
    assert.equal(state.privateStorage.legacyConfigImportedAt, undefined);

    state.denied.clear();
    const afterGrant = await handleAction(bridge, "c2", "importLegacyConfig", {});
    assert.equal(afterGrant.imported, true);
    assert.ok(state.privateStorage.legacyConfigImportedAt);

    await handleAction(bridge, "c3", "saveMemory", {
      params: { fileName: "existing", content: "First note" },
    });
    const duplicateCreate = await handleAction(bridge, "c4", "saveMemory", {
      params: { fileName: "existing", content: "Overwrite attempt", expectedMissing: true },
    });
    assert.equal(duplicateCreate.status, "conflict");
    assert.ok(state.files[".pi/memory/existing.md"].includes("First note"));
  });
});
