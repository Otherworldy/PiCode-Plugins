import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildReconciledIndexText,
  formatIndexForPrompt,
  isMemoryItemFileName,
  normalizeMemoryItem,
  parseMemoryFrontmatter,
  resolveMemoryExpiry,
  sha256Hex,
  splitModelIdentifier,
} from "../src/memory-format.mjs";
import {
  buildConsolidationPreview,
  buildConsolidationRequest,
  buildExtractionPrompt,
  buildManifestFromFiles,
  chunkApplyWriteOps,
  extractTurnsFromSessionBranch,
  HOST_REQUEST_BUDGET_BYTES,
  HOST_WRITE_INPUT_MAX_BYTES,
  parseMemoryPatch,
} from "../src/memory-extraction.mjs";
import {
  LEGACY_CONFIG_SENTINEL_KEY,
  planLegacyConfigImport,
} from "../src/legacy-config.mjs";

describe("picode-memory domain format, index, expiry, extraction, consolidation & legacy import", () => {
  it("normalizes frontmatter and preserves body/unknown fields while guarding Windows reserved names", () => {
    assert.equal(isMemoryItemFileName("MEMORY.md"), false);
    assert.equal(isMemoryItemFileName("nul.md"), false);
    assert.equal(isMemoryItemFileName("con.md"), false);
    assert.equal(isMemoryItemFileName("build-rules.md"), true);

    const raw = "---\nname: Build Rules\ntype: invalid\ncustomNote: keep\n---\nAlways run typecheck.\n";
    const norm = normalizeMemoryItem(raw, { fileName: "build-rules.md", today: "2026-11-26" });
    assert.equal(norm.changed, true);
    const fm = parseMemoryFrontmatter(norm.content);
    assert.equal(fm.name, "Build Rules");
    assert.equal(fm.category, "project");
    assert.equal(fm.type, "fact");
    assert.equal(fm.source, "assistant");
    assert.equal(fm.confirmed, false);
    assert.equal(fm.lastConfirmed, "2026-11-26");
    assert.ok(norm.content.includes("customNote: keep"));
    assert.ok(norm.content.includes("Always run typecheck."));
  });

  it("reconciles MEMORY.md dead links & orphan files and truncates oversized index with warning", () => {
    const rec = buildReconciledIndexText({
      currentIndex: "- [Gone](gone.md) — missing\n- [Keep](keep.md) — stays\n",
      items: [
        { fileName: "keep.md", content: "---\nname: Keep\ndescription: stays\n---\n" },
        { fileName: "added.md", content: "---\nname: Added\ndescription: orphan\n---\n" },
      ],
    });
    assert.equal(rec.changed, true);
    assert.equal(rec.indexText?.includes("gone.md"), false);
    assert.ok(rec.indexText?.includes("- [Keep](keep.md) — stays"));
    assert.ok(rec.indexText?.includes("- [Added](added.md) — orphan"));

    const longIndex = Array.from({ length: 250 }, (_, i) => `- [Item ${i}](item-${i}.md)`).join("\n");
    const formatted = formatIndexForPrompt(longIndex);
    assert.ok(formatted.includes("WARNING: MEMORY.md is 250 lines"));
  });

  it("evaluates expiry via explicit expires and idle days", () => {
    const now = Date.UTC(2026, 10, 26);
    assert.equal(
      resolveMemoryExpiry({
        content: "---\nexpires: 2026-11-26\n---\n",
        mtimeMs: now,
        now,
        expiryDays: 90,
      }).expired,
      true,
    );
    assert.equal(
      resolveMemoryExpiry({
        content: "---\nlastConfirmed: 2026-01-01\n---\n",
        mtimeMs: Date.UTC(2026, 0, 1),
        now,
        expiryDays: 90,
      }).expired,
      true,
    );
    assert.equal(
      resolveMemoryExpiry({
        content: "---\nlastConfirmed: 2026-11-20\n---\n",
        mtimeMs: now,
        now,
        expiryDays: 90,
      }).expired,
      false,
    );
  });

  it("extracts branch turns strictly after cursor, detects direct memory writes, and parses fenced JSON patch", () => {
    const branch = [
      { id: "e1", type: "message", message: { role: "user", content: "Old turn before cursor" } },
      { id: "e2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Old reply" }] } },
      { id: "c1", type: "custom", customType: "picode-memory-cursor", data: { lastEntryId: "e2" } },
      { id: "e3", type: "message", message: { role: "user", content: "Always use pnpm typecheck before commit" } },
      {
        id: "e4",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Understood, I will use pnpm typecheck." }],
        },
      },
    ];
    const turns = extractTurnsFromSessionBranch(branch, { afterEntryId: "e2", workspacePath: "/repo" });
    assert.equal(turns.turnCount, 1);
    assert.equal(turns.coveredUntilEntryId, "e4");
    assert.equal(turns.directWriteInLastTurn, false);
    assert.equal(turns.hasEligibleUserProse, true);
    assert.equal(turns.transcript.includes("Old turn"), false);
    assert.ok(turns.transcript.includes("pnpm typecheck"));

    const prompt = buildExtractionPrompt({ transcript: turns.transcript, index: null, manifest: [], today: "2026-11-26" });
    assert.ok(prompt.includes("Today is 2026-11-26"));

    const patch = parseMemoryPatch('```json\n{"writes":[{"file":"checks.md","content":"# Checks"}]}\n```');
    assert.equal(patch?.writes.length, 1);
    assert.deepEqual(splitModelIdentifier("openrouter/gpt-4o"), { providerId: "openrouter", modelId: "gpt-4o" });
  });

  it("builds stateless consolidation preview with expectedSha256 preconditions and zero side effects", () => {
    const stale = "---\nname: Stale\nlastConfirmed: 2025-01-01\n---\nOld fact\n";
    const dupA = "---\nname: Rule A\nlastConfirmed: 2026-11-20\n---\nUse pnpm\n";
    const dupB = "---\nname: Rule B\nlastConfirmed: 2026-11-20\n---\nUse pnpm v10\n";
    const index = "- [Stale](stale.md)\n- [Rule A](rule-a.md)\n- [Rule B](rule-b.md)\n";
    const now = Date.UTC(2026, 10, 26);

    const preview = buildConsolidationPreview({
      currentIndex: index,
      currentIndexSha256: sha256Hex(index),
      currentFiles: [
        { path: ".pi/memory/stale.md", content: stale, mtimeMs: Date.UTC(2025, 0, 1) },
        { path: ".pi/memory/rule-a.md", content: dupA, mtimeMs: now },
        { path: ".pi/memory/rule-b.md", content: dupB, mtimeMs: now },
      ],
      expiryDays: 90,
      now,
      modelPatch: {
        writes: [{ file: "rule-a.md", content: "---\nname: Rule A\ndescription: Use pnpm v10\n---\nUse pnpm v10\n" }],
        appends: [],
        deletes: ["rule-b.md"],
      },
      today: "2026-11-26",
    });

    assert.deepEqual(preview.summary, { additions: 0, updates: 2, deletions: 2 });
    const deleteStale = preview.changes.find((c) => c.fileName === "stale.md");
    assert.equal(deleteStale?.kind, "delete");
    assert.equal(deleteStale?.reason, "idle");
    assert.equal(deleteStale?.op.expectedSha256, sha256Hex(stale));
    const idxUpdate = preview.changes.find((c) => c.fileName === "MEMORY.md");
    assert.equal(idxUpdate?.kind, "update");
    assert.equal(idxUpdate?.op.expectedSha256, sha256Hex(index));
    assert.equal(idxUpdate?.after.includes("stale.md"), false);
    assert.equal(idxUpdate?.after.includes("rule-b.md"), false);
    assert.ok(idxUpdate?.after.includes("rule-a.md"));
  });

  it("budgets the consolidation completion request and reports files the model never saw", () => {
    const preview = "x".repeat(900);
    const manifest = Array.from({ length: 20 }, (_, i) => ({
      name: `topic-${i}.md`,
      category: "project",
      preview,
      truncated: false,
      bytes: preview.length,
      updatedAt: 1000 + i,
    }));
    const index = manifest.map((entry) => `- [${entry.name}](${entry.name})`).join("\n");

    const { request, omittedFiles } = buildConsolidationRequest({
      providerId: "glm",
      modelId: "glm-4.6",
      index,
      manifest,
      maxInputBytes: 6 * 1024,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(request), "utf8") <= 6 * 1024);
    assert.ok(omittedFiles.length > 0);
    // Oldest entries are dropped first, and they are absent from the prompt.
    assert.deepEqual(omittedFiles, omittedFiles.slice().sort((a, b) => Number(a.slice(6, -3)) - Number(b.slice(6, -3))));
    for (const name of omittedFiles) assert.equal(request.prompt.includes(`### ${name} `), false);
    assert.ok(request.prompt.includes("### topic-0.md"));

    const tight = buildConsolidationRequest({
      providerId: "glm",
      modelId: "glm-4.6",
      index,
      manifest: [],
    });
    assert.equal(tight.omittedFiles.length, 0);

    const truncatedIndex = buildConsolidationRequest({
      providerId: "glm",
      modelId: "glm-4.6",
      index: "笔记。".repeat(12_000),
      manifest: [],
      maxInputBytes: 18 * 1024,
    });
    assert.ok(truncatedIndex.request.prompt.includes("(index truncated)"));
    assert.ok(Buffer.byteLength(JSON.stringify(truncatedIndex.request), "utf8") <= 18 * 1024);

    assert.throws(
      () => buildConsolidationRequest({ providerId: "glm", modelId: "glm-4.6", index, manifest, maxInputBytes: 512 }),
      (error) => error.code === "prompt_too_large",
    );
  });

  it("chunks apply ops under the host write budget", () => {
    const ops = [0, 1, 2, 3].map((i) => ({
      op: "write",
      path: `.pi/memory/topic-${i}.md`,
      content: `${i}`.repeat(20_000),
      expectedSha256: sha256Hex(`old-${i}`),
    }));

    const batches = chunkApplyWriteOps(ops);
    assert.ok(batches.length > 1);
    assert.deepEqual(batches.flat().map((op) => op.path), ops.map((op) => op.path));
    for (const batch of batches) {
      assert.ok(Buffer.byteLength(JSON.stringify({ op: "applyBatch", ops: batch }), "utf8") <= HOST_REQUEST_BUDGET_BYTES);
      assert.ok(Buffer.byteLength(JSON.stringify({ op: "applyBatch", ops: batch }), "utf8") <= HOST_WRITE_INPUT_MAX_BYTES);
    }

    assert.throws(
      () => chunkApplyWriteOps(ops, { maxBatches: 1 }),
      (error) => error.code === "apply_too_large",
    );
    assert.throws(
      () => chunkApplyWriteOps([{ op: "write", path: ".pi/memory/huge.md", content: "x".repeat(70_000) }]),
      (error) => error.code === "apply_too_large",
    );
    assert.throws(
      () => chunkApplyWriteOps([]),
      (error) => error.code === "invalid_params",
    );
  });

  it("counts the manifest byte budget in UTF-8 bytes", () => {
    const files = Array.from({ length: 40 }, (_, i) => ({
      path: `.pi/memory/cjk-${i}.md`,
      content: `---\nname: CJK ${i}\ncategory: project\n---\n${"记忆。".repeat(2000)}\n`,
      mtimeMs: 1000 + i,
    }));
    const manifest = buildManifestFromFiles(files);
    const previewBytes = manifest.reduce((total, entry) => total + Buffer.byteLength(entry.preview, "utf8"), 0);
    assert.ok(previewBytes <= 48 * 1024);
    assert.ok(manifest.length > 0 && manifest.length < files.length);
  });

  it("imports legacy .pi/picode.json once and never resurrects after sentinel is written", () => {
    const legacy = JSON.stringify({
      features: { memory: true, memoryExpiryDays: 30, memoryModel: { model: "glm-4.5-air", provider: "glm" } },
    });

    const first = planLegacyConfigImport({
      privateStorageValues: {},
      configSources: { enabled: "default" },
      picodeJsonText: legacy,
      zcodeJsonText: null,
      now: "2026-11-26T00:00:00.000Z",
    });
    assert.equal(first.shouldImport, true);
    assert.equal(first.shouldWriteSentinel, true);
    assert.deepEqual(first.set, {
      enabled: true,
      expiryDays: 30,
      extractModel: "glm/glm-4.5-air",
    });

    // Even if user later disables enabled / clears workspace override, sentinel blocks re-import!
    const second = planLegacyConfigImport({
      privateStorageValues: { [LEGACY_CONFIG_SENTINEL_KEY]: "2026-11-26T00:00:00.000Z" },
      configSources: { enabled: "default" },
      picodeJsonText: legacy,
      zcodeJsonText: null,
    });
    assert.equal(second.shouldImport, false);
    assert.equal(second.shouldWriteSentinel, false);
  });
});
