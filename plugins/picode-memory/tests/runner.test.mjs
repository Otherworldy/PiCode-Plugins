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
        if (input.op === "list") {
          const prefix = input.prefix + "/";
          return { status: "ok", output: { status: "ok", truncated: input.prefix === ".pi/memory" && state.truncated === true,
            entries: Object.entries(state.files).filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
              .map(([path, content]) => ({ path, name: path.slice(prefix.length), type: "file", sizeBytes: Buffer.byteLength(content), mtimeMs: 1000 })) } };
        }
        const files = [], missing = [], skipped = [];
        for (const p of input.paths) {
          if (state.unreadable?.includes(p)) { skipped.push({ path: p, reason: "unreadable" }); continue; }
          if (!(p in state.files)) { missing.push(p); continue; }
          const content = state.files[p];
          files.push({ path: p, content, sha256: sha256Hex(content), bytes: Buffer.byteLength(content), mtimeMs: 1000 });
        }
        return { status: "ok", output: { status: "ok", files, missing, skipped, truncated: false } };
      }
      return { status: "unavailable" };
    },
    async hostWrite(_callId, capability, input) {
      state.hostWrites.push({ capability, bytes: Buffer.byteLength(JSON.stringify(input), "utf8"), input });
      // The host denies any hostWrite frame whose input exceeds its byte cap.
      if (Buffer.byteLength(JSON.stringify(input), "utf8") > HOST_WRITE_INPUT_MAX_BYTES) return { status: "denied" };
      if (state.denied?.has(capability)) return { status: "denied" };
      if (capability === "plugin.settings.write") {
        for (const k of input.clear ?? []) delete state.privateStorage[k];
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
        state.beforeBatch?.(ops);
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
      params: { fileName: "rules", content: "Use pnpm", expectedMissing: true },
    });
    assert.equal(saved1.status, "ok");
    assert.ok(state.files[".pi/memory/rules.md"]);
    assert.ok(state.files[".pi/memory/MEMORY.md"].includes("rules.md"));

    await handleAction(bridge, "c2", "saveMemory", {
      params: { fileName: "extra", content: "Duplicate rule", expectedMissing: true },
    });

    const preview = await handleAction(bridge, "c3", "consolidatePreview", {
      params: { model: "glm/glm-4.5-air", expiryDays: 90 },
    });
    assert.equal(preview.status, "preview");
    assert.equal(preview.summary.updates, 2); // rules.md + MEMORY.md
    assert.equal(preview.summary.deletions, 1); // extra.md
    // Only internal staging files may be written during preview.
    assert.ok(state.files[".pi/memory/extra.md"]);

    // Concurrent modification triggers conflict without partial apply
    const snapshotExtra = state.files[".pi/memory/extra.md"];
    state.files[".pi/memory/extra.md"] = "Externally modified!";
    const conflictApply = await handleAction(bridge, "c4", "consolidateApply", {
      params: { previewId: preview.previewId },
    });
    assert.equal(conflictApply.status, "review");
    assert.ok(conflictApply.outcomes.some(o => o.path.endsWith("/extra.md") && o.state === "conflict"));
    assert.equal(state.files[".pi/memory/extra.md"], "Externally modified!");

    // Re-preview after restoring clean state and confirm apply succeeds
    state.files[".pi/memory/extra.md"] = snapshotExtra;
    const preview2 = await handleAction(bridge, "c5", "consolidatePreview", {
      params: { model: "glm/glm-4.5-air", expiryDays: 90 },
    });
    const applied = await handleAction(bridge, "c6", "consolidateApply", {
      params: { previewId: preview2.previewId },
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

    const applied = await handleAction(bridge, "c2", "consolidateApply", { params: { previewId: preview.previewId } });
    assert.equal(applied.status, "ok");
    assert.equal(applied.appliedCount, preview.changes.length);
    const applyWrites = state.hostWrites.filter((w) => w.capability === "workspace.files.write" && w.input.ops.some(o => !o.path.includes("/.pending/")));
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

    const applied = await handleAction(bridge, "c2", "consolidateApply", { params: { previewId: preview.previewId } });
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
      params: { fileName: "existing", content: "First note", expectedMissing: true },
    });
    const duplicateCreate = await handleAction(bridge, "c4", "saveMemory", {
      params: { fileName: "existing", content: "Overwrite attempt", expectedMissing: true },
    });
    assert.equal(duplicateCreate.status, "conflict");
    assert.ok(state.files[".pi/memory/existing.md"].includes("First note"));
  });
});

it("keeps an incomplete listing read-only for global planning but permits one versioned edit", async () => {
  const state = { files: { ".pi/memory/a.md": "old", ".pi/memory/MEMORY.md": "- [A](a.md)\n- [Unknown](unknown.md)\n" }, truncated: true };
  const bridge = createMockBridge(state);
  assert.equal((await handleAction(bridge, "a", "listMemories", {})).complete, false);
  await assert.rejects(handleAction(bridge, "b", "consolidatePreview", {}), { code: "incomplete_snapshot" });
  assert.equal(state.hostWrites.length, 0);
  assert.equal((await handleAction(bridge, "c", "saveMemory", { params: { fileName: "a", content: "next", expectedSha256: sha256Hex("old") }})).status, "ok");
  assert.ok(state.files[".pi/memory/MEMORY.md"].includes("unknown.md"));
});

it("recovers paged review after runner restart; a later batch conflict reports partial state and cannot be replayed", async () => {
  const files = { ".pi/memory/anchor.md": "anchor" };
  const state = { files, privateStorage: {}, modelReply: JSON.stringify({ writes: ["aa", "bb", "cc"].map(file => ({ file: file + ".md", content: "note\n" + "课".repeat(11500) })) }) };
  const bridge = createMockBridge(state);
  const preview = await handleAction(bridge, "p", "consolidatePreview", { params: { model: "test/only", expiryDays: 0 } });
  assert.ok(preview.previewId);
  assert.equal(preview.ops, undefined);
  assert.equal(preview.changes[0].after, undefined);
  const parts = Object.keys(files).filter(p => p.endsWith(".part"));
  assert.ok(parts.length > 1);
  assert.ok(!JSON.stringify(state.privateStorage).includes("课"));
  const id = { previewId: preview.previewId };
  const fresh = createMockBridge(state);
  assert.equal((await handleAction(fresh, "r", "consolidateStatus", {})).preview.previewId, id.previewId);
  const detail = await handleAction(fresh, "d", "consolidateDetail", { params: { ...id, index: 0, page: 1 }});
  assert.ok(detail.pages > 1 && detail.after.includes("课"));
  await assert.rejects(handleAction(fresh, "old", "consolidateApply", { params: { ...id, ops: [] } }), { code: "invalid_params" });
  state.beforeBatch = ops => { if (ops.some(o => o.path === ".pi/memory/bb.md")) files[".pi/memory/bb.md"] = "manual"; };
  const result = await handleAction(fresh, "a", "consolidateApply", { params: id });
  assert.equal(result.status, "review");
  assert.deepEqual(result.outcomes.map(o => o.state), ["target", "conflict", "original", "original"]);
  const writeCount = state.hostWrites.length;
  assert.equal((await handleAction(fresh, "a2", "consolidateApply", { params: id })).status, "review");
  assert.equal(state.hostWrites.length, writeCount);
  await handleAction(fresh, "clean", "consolidateDiscard", { params: id });
  assert.equal(parts.some(p => p in files), false);
});

it("does not publish or apply incomplete, expired, tampered or wrong-workspace drafts", async () => {
  const state = { files: { ".pi/memory/n.md": "note" }, privateStorage: {} };
  const bridge = createMockBridge(state), params = { model: "test/only", expiryDays: 0 };
  state.denied = new Set(["plugin.settings.write"]);
  await assert.rejects(handleAction(bridge, "p", "consolidatePreview", { params }), { code: "capability_denied" });
  assert.deepEqual(state.privateStorage, {});
  state.denied.clear();
  const p = await handleAction(bridge, "p2", "consolidatePreview", { params });
  const id = { previewId: p.previewId };
  const foreign = createMockBridge({ files: state.files, privateStorage: {} });
  await assert.rejects(handleAction(foreign, "a", "consolidateApply", { params: id }), { code: "invalid_preview" });
  state.files[".pi/memory/.pending/" + p.previewId + ".0.part"] = "dGFtcGVy";
  await assert.rejects(handleAction(bridge, "b", "consolidateApply", { params: id }), { code: "invalid_preview" });
  const key = "memoryPreview." + p.previewId;
  state.privateStorage[key] = JSON.stringify({ ...JSON.parse(state.privateStorage[key]), expiresAt: Date.now() - 200000 });
  await assert.rejects(handleAction(bridge, "c", "consolidateApply", { params: id }), { code: "preview_expired" });
  await handleAction(bridge, "collect", "consolidatePreview", { params });
  assert.equal(state.privateStorage[key], undefined);
  assert.ok(!Object.keys(state.files).some(path => path.includes(p.previewId)));
  assert.equal(state.files[".pi/memory/n.md"], "note");
});

it("rejects blind replacement after the final serialized-request trim and retains its merge source", async () => {
  const state = { files: { ".pi/memory/first.md": '"'.repeat(23000), ".pi/memory/second.md": '"'.repeat(18000) },
    privateStorage: {}, modelReply: JSON.stringify({ writes: [{ file: "second.md", content: "replacement" }], deletes: ["first.md"] }) };
  const bridge = createMockBridge(state);
  const p = await handleAction(bridge, "p", "consolidatePreview", { params: { model: "test/m", expiryDays: 0 } });
  const prompt = state.hostWrites.find(w => w.capability === "app.models.complete").input.prompt;
  assert.ok(prompt.includes("### first.md") && !prompt.includes("### second.md"));
  assert.deepEqual(p.skipped, ["write:second.md", "delete:first.md"]);
  assert.ok(p.changes.every(c => c.fileName === "MEMORY.md"));
});

it("reuses a byte-identical archive but never deletes the source on a mismatched archive", async () => {
  const path = ".pi/memory/old.md", body = "---\nexpires: 2000-01-01\n---\nold";
  const state = { files: { [path]: body }, privateStorage: {} };
  const bridge = createMockBridge(state), params = { expiryDays: 0 };
  const p = await handleAction(bridge, "p", "consolidatePreview", { params });
  const dest = p.changes[0].archivePath;
  state.files[dest] = "different archive";
  const run = id => handleAction(bridge, "a-" + id, "consolidateApply", { params: { previewId: id } });
  assert.equal((await run(p.previewId)).reason, "conflict");
  assert.equal(state.files[path], body);
  state.files[dest] = body;
  const next = await handleAction(bridge, "p2", "consolidatePreview", { params });
  assert.equal((await run(next.previewId)).status, "ok");
  assert.equal(state.files[dest], body);
  assert.equal(state.files[path], undefined);
});

it("allows only one of two concurrent confirmations to write live files", async () => {
  const state = { files: { ".pi/memory/n.md": "note" }, privateStorage: {} };
  const bridge = createMockBridge(state);
  const p = await handleAction(bridge, "p", "consolidatePreview", { params: { model: "test/m", expiryDays: 0 } });
  const confirm = id => handleAction(bridge, id, "consolidateApply", { params: { previewId: p.previewId } });
  const both = await Promise.all([confirm("one"), confirm("two")]);
  assert.deepEqual(both.map(v => v.status).sort(), ["ok", "review"]);
  assert.equal(state.hostWrites.filter(w => w.input.ops?.some(o => o.path.endsWith("/MEMORY.md"))).length, 1);
});

it("reports unknown rather than assuming a missing file after loss of a write receipt", async () => {
  const state = { files: { ".pi/memory/n.md": "note" }, privateStorage: {} };
  const bridge = createMockBridge(state);
  const p = await handleAction(bridge, "p", "consolidatePreview", { params: { model: "test/m", expiryDays: 0 } });
  const original = bridge.hostWrite;
  bridge.hostWrite = async (...args) => {
    const res = await original(...args);
    if (args[2].ops?.some(o => o.path.endsWith("/MEMORY.md"))) {
      state.unreadable = [".pi/memory/MEMORY.md"];
      return { status: "unavailable" };
    }
    return res;
  };
  const result = await handleAction(bridge, "a", "consolidateApply", { params: { previewId: p.previewId } });
  assert.equal(result.status, "review");
  assert.equal(result.outcomes[0].state, "unknown");
  state.unreadable = [];
  const checked = await handleAction(bridge, "r", "consolidateStatus", { params: { previewId: p.previewId } });
  assert.equal(checked.outcomes[0].state, "target");
});
