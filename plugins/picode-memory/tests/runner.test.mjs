import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleAction } from "../runner/index.mjs";
import { HOST_WRITE_INPUT_MAX_BYTES } from "../src/memory-extraction.mjs";
import { sha256Hex } from "../src/memory-format.mjs";

function createMockBridge(state) {
  state.hostWrites = [];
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
      state.hostWrites.push({ capability, bytes: Buffer.byteLength(JSON.stringify(input), "utf8"), input });
      // The host denies any hostWrite frame whose input exceeds its byte cap.
      if (Buffer.byteLength(JSON.stringify(input), "utf8") > HOST_WRITE_INPUT_MAX_BYTES) return { status: "denied" };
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

  it("keeps a CJK-heavy memory set inside the host write cap and chunks oversized applies", async () => {
    const body = (i) =>
      Array.from({ length: 20 }, (_, line) => `第 ${i} 条记忆的第 ${line} 行内容，记录需要长期保留的项目约束、决策与实现细节。`).join("\n");
    const memoryFile = (i) =>
      `---\nname: Topic ${i}\ndescription: 第 ${i} 条项目约束\ncategory: project\ntype: fact\nsource: user\nconfirmed: true\nlastConfirmed: 2026-11-20\n---\n${body(i)}\n`;
    const files = {};
    const indexLines = [];
    for (let i = 0; i < 60; i += 1) {
      files[`.pi/memory/topic-${i}.md`] = memoryFile(i);
      indexLines.push(`- [Topic ${i}](topic-${i}.md) — 第 ${i} 条约束`);
    }
    files[".pi/memory/MEMORY.md"] = `${indexLines.join("\n")}\n`;

    const state = {
      configValues: { enabled: true, expiryDays: 0 },
      configSources: { enabled: "workspace", expiryDays: "workspace" },
      privateStorage: { legacyConfigImportedAt: "2026-01-01" },
      files,
      // Rewriting four visible files pushes the apply payload past the host cap.
      modelReply: JSON.stringify({
        writes: [0, 1, 2, 3].map((i) => ({
          file: `topic-${i}.md`,
          content: `---\nname: Topic ${i}\ndescription: 第 ${i} 条项目约束\ncategory: project\ntype: fact\nsource: user\nconfirmed: true\nlastConfirmed: 2026-11-20\n---\n${body(i).repeat(10)}\n`,
        })),
      }),
    };
    const bridge = createMockBridge(state);

    const preview = await handleAction(bridge, "c1", "consolidatePreview", {
      params: { model: "glm/glm-4.6", expiryDays: 0 },
    });
    assert.equal(preview.status, "preview");

    const completionWrite = state.hostWrites.find((w) => w.capability === "app.models.complete");
    assert.ok(completionWrite, "expected a model completion hostWrite");
    assert.ok(completionWrite.bytes <= HOST_WRITE_INPUT_MAX_BYTES, `completion input was ${completionWrite.bytes} bytes`);
    assert.ok(completionWrite.input.prompt.includes("Consolidate the workspace memory directory below."));

    const applied = await handleAction(bridge, "c2", "consolidateApply", { params: { ops: preview.ops } });
    assert.equal(applied.status, "ok");
    assert.equal(applied.appliedCount, preview.ops.length);
    const applyWrites = state.hostWrites.filter((w) => w.capability === "workspace.files.write");
    assert.ok(applyWrites.length > 1, `expected chunked applies, got ${applyWrites.length}`);
    for (const write of applyWrites) {
      assert.ok(write.bytes <= HOST_WRITE_INPUT_MAX_BYTES, `apply input was ${write.bytes} bytes`);
    }
    assert.ok(state.files[".pi/memory/topic-0.md"].includes("第 0 条记忆的第 19 行内容"));
  });

  it("refuses model writes to memories dropped by the manifest cap", async () => {
    const longFile = (name, lines, bytesPerLine) =>
      `---\nname: ${name}\ncategory: project\ntype: fact\nsource: user\nconfirmed: true\nlastConfirmed: 2026-11-20\n---\n${Array.from(
        { length: lines },
        (_, i) => `${name} 第 ${i} 行${"详".repeat(bytesPerLine)}`,
      ).join("\n")}\n`;
    const state = {
      configValues: { enabled: true, expiryDays: 0 },
      configSources: { enabled: "workspace", expiryDays: "workspace" },
      privateStorage: { legacyConfigImportedAt: "2026-01-01" },
      files: {
        // Inserted first, so it wins the manifest cap and pushes the rest out.
        ".pi/memory/a-big.md": longFile("a-big", 20, 800),
        ".pi/memory/b-mid.md": longFile("b-mid", 20, 120),
        ".pi/memory/MEMORY.md": "- [a-big](a-big.md) — big\n- [b-mid](b-mid.md) — mid\n",
      },
      modelReply: JSON.stringify({
        writes: [{ file: "b-mid.md", content: "---\nname: b-mid\n---\nblind overwrite\n" }],
        index: "- [a-big](a-big.md) — big\n",
      }),
    };
    const bridge = createMockBridge(state);
    const before = state.files[".pi/memory/b-mid.md"];

    const preview = await handleAction(bridge, "c1", "consolidatePreview", {
      params: { model: "glm/glm-4.6", expiryDays: 0 },
    });
    assert.equal(preview.status, "preview");
    const completion = state.hostWrites.find((w) => w.capability === "app.models.complete");
    assert.ok(completion.input.prompt.includes("### a-big.md"));
    assert.equal(completion.input.prompt.includes("### b-mid.md"), false);
    assert.equal(preview.changes.some((change) => change.fileName === "b-mid.md"), false);

    const applied = await handleAction(bridge, "c2", "consolidateApply", { params: { ops: preview.ops } });
    assert.equal(applied.status, "ok");
    // Index reconciliation re-adds the untouched file instead of dropping its pointer.
    assert.ok(state.files[".pi/memory/MEMORY.md"].includes("b-mid.md"));
    assert.equal(state.files[".pi/memory/b-mid.md"], before);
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
