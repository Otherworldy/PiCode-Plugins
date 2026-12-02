import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  buildReconciledIndexText,
  isMemoryItemFileName,
  MEMORY_DEFAULT_EXPIRY_DAYS,
  MEMORY_DIR,
  MEMORY_INDEX_FILE,
  MEMORY_INDEX_PATH,
  normalizeMemoryFileName,
  normalizeMemoryItem,
  parseMemoryFrontmatter,
  resolveMemoryExpiry,
  sha256Hex,
  splitModelIdentifier,
} from "../src/memory-format.mjs";
import {
  buildConsolidationPreview,
  buildConsolidationRequest,
  buildManifestFromFiles,
  chunkApplyWriteOps,
  HOST_WRITE_INPUT_MAX_BYTES,
  parseMemoryPatch,
} from "../src/memory-extraction.mjs";
import {
  LEGACY_CONFIG_SENTINEL_KEY,
  planLegacyConfigImport,
} from "../src/legacy-config.mjs";

const PROTOCOL_VERSION = 1;
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

function makeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function createHostBridge() {
  const sequences = new Map();
  const pendingReads = new Map();
  const pendingWrites = new Map();
  const cancelledCalls = new Set();

  function nextSeq(callId) {
    const seq = (sequences.get(callId) ?? 0) + 1;
    sequences.set(callId, seq);
    return seq;
  }

  function hostRequest(kind, callId, capability, input) {
    if (cancelledCalls.has(callId)) {
      return Promise.reject(makeError("aborted", "Call was cancelled"));
    }
    // The host answers `denied` to oversized frames, which looks like a missing grant.
    if (input !== undefined && Buffer.byteLength(JSON.stringify(input), "utf8") > HOST_WRITE_INPUT_MAX_BYTES) {
      return Promise.reject(
        makeError("payload_too_large", `${capability} payload exceeds the host ${HOST_WRITE_INPUT_MAX_BYTES}-byte frame limit`),
      );
    }
    const sequence = nextSeq(callId);
    const key = `${callId}\u0000${sequence}`;
    const map = kind === "hostRead" ? pendingReads : pendingWrites;
    return new Promise((resolve, reject) => {
      map.set(key, { resolve, reject });
      send({
        type: kind,
        version: PROTOCOL_VERSION,
        id: callId,
        sequence,
        capability,
        ...(input !== undefined ? { input } : {}),
      });
    });
  }

  function settleHostResult(kind, frame) {
    const key = `${frame.id}\u0000${frame.sequence}`;
    const map = kind === "hostReadResult" ? pendingReads : pendingWrites;
    const waiter = map.get(key);
    if (!waiter) return;
    map.delete(key);
    waiter.resolve({ status: frame.status, output: frame.output });
  }

  function cancelCall(callId) {
    cancelledCalls.add(callId);
    for (const map of [pendingReads, pendingWrites]) {
      for (const [key, waiter] of map.entries()) {
        if (key.startsWith(`${callId}\u0000`)) {
          map.delete(key);
          waiter.reject(makeError("aborted", "Call was cancelled"));
        }
      }
    }
  }

  return {
    hostRead: (callId, cap, input) => hostRequest("hostRead", callId, cap, input),
    hostWrite: (callId, cap, input) => hostRequest("hostWrite", callId, cap, input),
    settleHostResult,
    cancelCall,
  };
}

function summarizeMemorySnapshot(files, expiryDays = 0, now = Date.now()) {
  let indexFile = null;
  const itemEntries = [];
  for (const file of files) {
    if (file.path === MEMORY_INDEX_PATH) {
      indexFile = file;
      continue;
    }
    if (!file.path.startsWith(`${MEMORY_DIR}/`)) continue;
    const fileName = file.path.slice(MEMORY_DIR.length + 1);
    if (!isMemoryItemFileName(fileName)) continue;
    itemEntries.push({
      fileName,
      path: file.path,
      content: file.content,
      sha256: file.sha256 ?? sha256Hex(file.content),
      bytes: file.bytes ?? Buffer.byteLength(file.content, "utf8"),
      mtimeMs: file.mtimeMs ?? now,
    });
  }

  const reconciled = buildReconciledIndexText({
    currentIndex: indexFile?.content ?? null,
    items: itemEntries,
  });

  const items = itemEntries
    .map((entry) => ({
      fileName: entry.fileName,
      path: entry.path,
      content: entry.content,
      sha256: entry.sha256,
      bytes: entry.bytes,
      mtimeMs: entry.mtimeMs,
      frontmatter: parseMemoryFrontmatter(entry.content),
      expiry: resolveMemoryExpiry({
        content: entry.content,
        mtimeMs: entry.mtimeMs,
        now,
        expiryDays,
      }),
    }))
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.fileName.localeCompare(b.fileName, "en"));

  return {
    index: indexFile?.content ?? null,
    indexSha256: indexFile?.sha256 ?? null,
    indexNeedsReconcile: reconciled.changed,
    items,
  };
}

async function readMemoryBatch(bridge, callId) {
  const res = await bridge.hostRead(callId, "workspace.files.read", {
    op: "readBatch",
    prefix: MEMORY_DIR,
    recursive: false,
  });
  if (res.status === "denied") throw makeError("capability_denied", "workspace.files.read is not granted");
  if (res.status !== "ok" || !res.output || res.output.status !== "ok") {
    throw makeError("workspace_unavailable", "Unable to read .pi/memory directory");
  }
  return res.output.files ?? [];
}

function validateApplyOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw makeError("invalid_params", "Expected non-empty ops array");
  }
  const validated = [];
  for (const op of ops) {
    if (!op || typeof op !== "object") throw makeError("invalid_params", "Invalid batch op");
    if (typeof op.path !== "string" || !op.path.startsWith(`${MEMORY_DIR}/`)) {
      throw makeError("invalid_params", "Batch op path must reside under .pi/memory/");
    }
    const fileName = op.path.slice(MEMORY_DIR.length + 1);
    if (fileName !== MEMORY_INDEX_FILE && !isMemoryItemFileName(fileName)) {
      throw makeError("invalid_params", `Invalid memory filename: ${fileName}`);
    }
    if (op.op === "write") {
      if (typeof op.content !== "string") throw makeError("invalid_params", "Write op needs content");
      validated.push({
        op: "write",
        path: op.path,
        content: op.content,
        ...(op.expectedSha256 ? { expectedSha256: op.expectedSha256 } : {}),
        ...(op.expectedMissing ? { expectedMissing: true } : {}),
      });
    } else if (op.op === "delete") {
      validated.push({
        op: "delete",
        path: op.path,
        ...(op.expectedSha256 ? { expectedSha256: op.expectedSha256 } : {}),
      });
    } else {
      throw makeError("invalid_params", "Unsupported op type");
    }
  }
  return validated;
}

export async function handleAction(bridge, callId, action, rawInput) {
  const params = rawInput && typeof rawInput === "object" && rawInput.params && typeof rawInput.params === "object"
    ? rawInput.params
    : {};

  switch (action) {
    case "listMemories": {
      const files = await readMemoryBatch(bridge, callId);
      const expiryDays =
        typeof params.expiryDays === "number" && Number.isFinite(params.expiryDays)
          ? Math.max(0, Math.floor(params.expiryDays))
          : 0;
      return summarizeMemorySnapshot(files, expiryDays);
    }

    case "loadConfig": {
      const res = await bridge.hostRead(callId, "plugin.config.read", {});
      if (res.status === "denied") throw makeError("capability_denied", "plugin.config.read is not granted");
      if (res.status !== "ok" || !res.output) throw makeError("config_unavailable", "Unable to read plugin configuration");
      return res.output;
    }

    case "importLegacyConfig": {
      const privRes = await bridge.hostRead(callId, "plugin.settings.read", {});
      if (privRes.status === "denied") throw makeError("capability_denied", "plugin.settings.read is not granted");
      const privateValues = privRes.status === "ok" ? privRes.output?.values : {};
      if (privateValues?.[LEGACY_CONFIG_SENTINEL_KEY]) {
        return { imported: false, importedKeys: [], alreadyChecked: true };
      }

      const cfgRes = await bridge.hostRead(callId, "plugin.config.read", {});
      if (cfgRes.status === "denied") throw makeError("capability_denied", "plugin.config.read is not granted");
      if (cfgRes.status !== "ok" || !cfgRes.output) {
        throw makeError("config_unavailable", "Unable to read plugin configuration");
      }
      const cfgSources = cfgRes.output.sources ?? {};
      const legacyFilesRes = await bridge.hostRead(callId, "workspace.files.read", {
        op: "readBatch",
        paths: [".pi/picode.json", ".pi/zcode.json"],
      });
      if (legacyFilesRes.status === "denied") {
        throw makeError("capability_denied", "workspace.files.read is not granted");
      }
      if (legacyFilesRes.status !== "ok" || !legacyFilesRes.output || legacyFilesRes.output.status !== "ok") {
        throw makeError("workspace_unavailable", "Unable to read legacy workspace config");
      }
      const legacyFiles = legacyFilesRes.output.files ?? [];
      const picodeJsonText = legacyFiles.find((f) => f.path === ".pi/picode.json")?.content ?? null;
      const zcodeJsonText = legacyFiles.find((f) => f.path === ".pi/zcode.json")?.content ?? null;

      const plan = planLegacyConfigImport({
        privateStorageValues: privateValues,
        configSources: cfgSources,
        picodeJsonText,
        zcodeJsonText,
      });
      if (plan.shouldImport && Object.keys(plan.set).length > 0) {
        const writeCfg = await bridge.hostWrite(callId, "plugin.config.write", { set: plan.set });
        if (writeCfg.status === "denied") throw makeError("capability_denied", "plugin.config.write is not granted");
        if (writeCfg.status !== "ok") throw makeError("config_write_failed", "Failed to write imported config");
      }
      if (plan.shouldWriteSentinel) {
        const sentinelRes = await bridge.hostWrite(callId, "plugin.settings.write", {
          set: { [LEGACY_CONFIG_SENTINEL_KEY]: plan.sentinelValue },
        });
        if (sentinelRes.status === "denied") throw makeError("capability_denied", "plugin.settings.write is not granted");
        if (sentinelRes.status !== "ok") throw makeError("settings_write_failed", "Failed to persist legacy import state");
      }
      return {
        imported: plan.shouldImport,
        importedKeys: Object.keys(plan.set),
      };
    }

    case "listModels": {
      const res = await bridge.hostRead(callId, "app.models.read", {});
      if (res.status === "denied") throw makeError("capability_denied", "app.models.read is not granted");
      if (res.status !== "ok" || !res.output) throw makeError("models_unavailable", "Unable to list models");
      return res.output;
    }

    case "saveConfig": {
      const payload = {};
      if (params.set && typeof params.set === "object") payload.set = params.set;
      if (Array.isArray(params.clear) && params.clear.length > 0) payload.clear = params.clear;
      const res = await bridge.hostWrite(callId, "plugin.config.write", payload);
      if (res.status === "denied") throw makeError("capability_denied", "plugin.config.write is not granted");
      if (res.status !== "ok") throw makeError("config_write_failed", "Unable to update workspace config");
      return res.output;
    }

    case "saveMemory": {
      const fileName = normalizeMemoryFileName(params.fileName);
      if (!fileName) throw makeError("invalid_filename", "Memory filename must be lowercase kebab/alphanumeric .md");
      if (typeof params.content !== "string") throw makeError("invalid_params", "Memory content must be a string");

      const files = await readMemoryBatch(bridge, callId);
      const existingSnapshot = summarizeMemorySnapshot(files);
      const existing = existingSnapshot.items.find((item) => item.fileName === fileName);
      const normalized = normalizeMemoryItem(params.content, { fileName });

      const nextItems = existingSnapshot.items.filter((item) => item.fileName !== fileName);
      nextItems.push({ fileName, content: normalized.content });
      const reconciled = buildReconciledIndexText({
        currentIndex: existingSnapshot.index,
        items: nextItems,
      });

      const targetPath = `${MEMORY_DIR}/${fileName}`;
      const ops = [
        {
          op: "write",
          path: targetPath,
          content: normalized.content,
          ...(params.expectedMissing === true
            ? { expectedMissing: true }
            : typeof params.expectedSha256 === "string"
              ? { expectedSha256: params.expectedSha256 }
              : existing
                ? { expectedSha256: existing.sha256 }
                : { expectedMissing: true }),
        },
      ];
      if (reconciled.changed && reconciled.indexText !== null) {
        ops.push({
          op: "write",
          path: MEMORY_INDEX_PATH,
          content: reconciled.indexText,
          ...(existingSnapshot.index !== null && existingSnapshot.indexSha256
            ? { expectedSha256: existingSnapshot.indexSha256 }
            : { expectedMissing: true }),
        });
      }

      const writeRes = await bridge.hostWrite(callId, "workspace.files.write", {
        op: "applyBatch",
        ops,
      });
      if (writeRes.status === "denied") throw makeError("capability_denied", "workspace.files.write is not granted");
      if (writeRes.status !== "ok") throw makeError("write_failed", "Failed to save memory file");
      if (writeRes.output?.status === "conflict") {
        return { status: "conflict", conflicts: writeRes.output.conflicts ?? [] };
      }
      return { status: "ok", fileName, path: targetPath };
    }

    case "deleteMemory": {
      const fileName = typeof params.fileName === "string" ? params.fileName.trim() : "";
      if (!isMemoryItemFileName(fileName)) throw makeError("invalid_filename", "Invalid memory filename");

      const files = await readMemoryBatch(bridge, callId);
      const existingSnapshot = summarizeMemorySnapshot(files);
      const existing = existingSnapshot.items.find((item) => item.fileName === fileName);
      if (!existing) return { status: "ok", alreadyMissing: true };

      const remaining = existingSnapshot.items.filter((item) => item.fileName !== fileName);
      const reconciled = buildReconciledIndexText({
        currentIndex: existingSnapshot.index,
        items: remaining,
      });
      const ops = [
        {
          op: "delete",
          path: existing.path,
          expectedSha256:
            typeof params.expectedSha256 === "string" ? params.expectedSha256 : existing.sha256,
        },
      ];
      if (reconciled.changed && reconciled.indexText !== null && existingSnapshot.indexSha256) {
        ops.push({
          op: "write",
          path: MEMORY_INDEX_PATH,
          content: reconciled.indexText,
          expectedSha256: existingSnapshot.indexSha256,
        });
      }

      const writeRes = await bridge.hostWrite(callId, "workspace.files.write", {
        op: "applyBatch",
        ops,
      });
      if (writeRes.status === "denied") throw makeError("capability_denied", "workspace.files.write is not granted");
      if (writeRes.status !== "ok") throw makeError("write_failed", "Failed to delete memory file");
      if (writeRes.output?.status === "conflict") {
        return { status: "conflict", conflicts: writeRes.output.conflicts ?? [] };
      }
      return { status: "ok", fileName };
    }

    case "consolidatePreview": {
      const files = await readMemoryBatch(bridge, callId);
      const expiryDays =
        typeof params.expiryDays === "number" && Number.isFinite(params.expiryDays)
          ? Math.max(0, Math.floor(params.expiryDays))
          : MEMORY_DEFAULT_EXPIRY_DAYS;
      const snapshot = summarizeMemorySnapshot(files, expiryDays);
      if (snapshot.items.length === 0) {
        return {
          status: "preview",
          summary: { additions: 0, updates: 0, deletions: 0 },
          changes: [],
          ops: [],
          generatedAt: Date.now(),
        };
      }

      const parsedModel = splitModelIdentifier(params.model);
      const providerId =
        typeof params.providerId === "string" && params.providerId.trim()
          ? params.providerId.trim()
          : parsedModel?.providerId;
      const modelId =
        typeof params.modelId === "string" && params.modelId.trim()
          ? params.modelId.trim()
          : parsedModel?.modelId;
      if (!providerId || !modelId) {
        throw makeError("no_model_selected", "Select an extraction model before consolidating memories");
      }

      const activeForModel = snapshot.items
        .filter((item) => !item.expiry.expired)
        .map((item) => ({
          path: item.path,
          content: item.content,
          bytes: item.bytes,
          mtimeMs: item.mtimeMs,
        }));
      const manifest = buildManifestFromFiles(activeForModel);

      let modelPatch = null;
      if (manifest.length > 0) {
        const { request } = buildConsolidationRequest({
          providerId,
          modelId,
          index: snapshot.index,
          manifest,
        });
        const compRes = await bridge.hostWrite(callId, "app.models.complete", request);
        if (compRes.status === "denied") {
          throw makeError("capability_denied", "app.models.complete is not granted");
        }
        if (compRes.status !== "ok" || !compRes.output) {
          throw makeError("completion_failed", "Background model completion failed");
        }
        if (compRes.output.status === "rejected") {
          throw makeError(compRes.output.code || "completion_rejected", compRes.output.message || "Model completion rejected");
        }
        modelPatch = parseMemoryPatch(compRes.output.text);
        if (!modelPatch) {
          throw makeError("invalid_model_output", "Model consolidation response was not valid JSON patch");
        }
      }

      // Anything the model did not see in full (preview-truncated, budget-omitted, or dropped by
      // the manifest cap) must not be overwritten blindly.
      const fullyShown = new Set(manifest.filter((entry) => !entry.truncated).map((entry) => entry.name));
      const truncatedFiles = activeForModel
        .map((file) => file.path.slice(MEMORY_DIR.length + 1))
        .filter((fileName) => !fullyShown.has(fileName));

      const preview = buildConsolidationPreview({
        currentIndex: snapshot.index,
        currentIndexSha256: snapshot.indexSha256,
        currentFiles: files,
        expiryDays,
        modelPatch,
        truncatedFiles,
      });
      return { status: "preview", ...preview };
    }

    case "consolidateApply": {
      const ops = validateApplyOps(params.ops);
      const batches = chunkApplyWriteOps(ops);
      let appliedCount = 0;
      for (const batch of batches) {
        const writeRes = await bridge.hostWrite(callId, "workspace.files.write", {
          op: "applyBatch",
          ops: batch,
        });
        if (writeRes.status === "denied") throw makeError("capability_denied", "workspace.files.write is not granted");
        if (writeRes.status !== "ok") throw makeError("write_failed", "Failed to apply consolidation");
        if (writeRes.output?.status === "conflict") {
          return { status: "conflict", conflicts: writeRes.output.conflicts ?? [], appliedCount };
        }
        appliedCount += Array.isArray(writeRes.output?.applied) ? writeRes.output.applied.length : batch.length;
      }
      return { status: "ok", appliedCount };
    }

    default:
      throw makeError("unknown_action", `Unsupported action: ${action}`);
  }
}

export async function main() {
  const bridge = createHostBridge();
  send({ type: "ready", version: PROTOCOL_VERSION });

  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (!frame || typeof frame !== "object") continue;
    if (frame.type === "shutdown") {
      process.exit(0);
    }
    if (frame.type === "cancel") {
      bridge.cancelCall(frame.id);
      continue;
    }
    if (frame.type === "hostReadResult" || frame.type === "hostWriteResult") {
      bridge.settleHostResult(frame.type, frame);
      continue;
    }
    if (frame.type === "call") {
      void handleAction(bridge, frame.id, frame.action, frame.input).then(
        (output) => {
          send({ type: "result", version: PROTOCOL_VERSION, id: frame.id, output });
        },
        (error) => {
          const code =
            typeof error?.code === "string" && /^[a-z0-9][a-z0-9_]{0,63}$/.test(error.code)
              ? error.code
              : "runner_error";
          send({
            type: "error",
            version: PROTOCOL_VERSION,
            id: frame.id,
            code,
            message: (error instanceof Error ? error.message : String(error)).slice(0, 1500) || "Runner error",
          });
        },
      );
    }
  }
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
