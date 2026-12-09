import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  buildReconciledIndexText,
  isMemoryItemFileName,
  MEMORY_DEFAULT_EXPIRY_DAYS,
  MEMORY_DIR,
  MEMORY_INDEX_PATH,
  normalizeMemoryFileName,
  normalizeMemoryItem,
  parseMemoryFrontmatter,
  resolveMemoryExpiry,
  MEMORY_MAX_ITEM_BYTES,
  splitModelIdentifier,
} from "../src/memory-format.mjs";
import {
  buildConsolidationRequest,
  buildManifestFromFiles,
  HOST_WRITE_INPUT_MAX_BYTES,
  parseMemoryPatch,
} from "../src/memory-extraction.mjs";
import {
  LEGACY_CONFIG_SENTINEL_KEY,
  planLegacyConfigImport,
} from "../src/legacy-config.mjs";

import { buildMemoryPlan, fail as makeError, matchesVersion, originalVersion } from "../src/memory-plan.mjs";
import { FRAME_BUDGET, jsonBytes, readDirectory, workspaceIO } from "./workspace-io.mjs";

import { stagePreview, applyPreview, readDetail, inspectPreview, discardPreview } from "./preview-store.mjs";

const PROTOCOL_VERSION = 1;
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

function createHostBridge() {
  const sequences = new Map();
  const pendingReads = new Map();
  const pendingWrites = new Map();
  const cancelledCalls = new Set();
  const lanes = { hostRead: Promise.resolve(), hostWrite: Promise.resolve() };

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
    if (!sequences.has(callId)) return;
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

  // Concurrent page actions share the same host slots. In particular a second
  // in-flight write is denied by the host even if the user granted permission.
  function enqueue(kind, ...args) {
    const result = lanes[kind].then(() => hostRequest(kind, ...args));
    lanes[kind] = result.catch(() => {});
    return result;
  }
  return {
    begin: id => sequences.set(id, 0),
    end: id => { sequences.delete(id); cancelledCalls.delete(id); },
    hostRead: (...args) => enqueue("hostRead", ...args),
    hostWrite: (...args) => enqueue("hostWrite", ...args),
    settleHostResult,
    cancelCall,
  };
}

function listView(snapshot, expiryDays) {
  const items = [];
  let bytes = 0;
  let truncated = snapshot.truncated;
  for (const entry of snapshot.items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.fileName.localeCompare(b.fileName))) {
    const item = { ...entry, frontmatter: parseMemoryFrontmatter(entry.content), expiry: resolveMemoryExpiry({ ...entry, expiryDays }) };
    bytes += jsonBytes(item) + 1;
    if (bytes > FRAME_BUDGET - 48 * 1024) { truncated = true; break; }
    items.push(item);
  }
  return { items, truncated, skipped: snapshot.skipped, missing: snapshot.missing, complete: snapshot.complete && !truncated };
}

async function editOne(io, params, deleting) {
  const name = normalizeMemoryFileName(params.fileName);
  if (!name || !isMemoryItemFileName(name)) throw makeError("invalid_filename", "Invalid memory filename");
  if (!deleting && typeof params.content !== "string") throw makeError("invalid_params", "Missing memory content");
  const create = !deleting && params.expectedMissing === true;
  if (create ? params.expectedSha256 !== undefined : !/^[0-9a-f]{64}$/.test(params.expectedSha256 ?? "")) {
    throw makeError("invalid_params", "Supply the version opened for editing, or expectedMissing for creation");
  }
  const path = MEMORY_DIR + "/" + name;
  const read = await io.paths([path, MEMORY_INDEX_PATH]);
  if (read.truncated || read.skipped.length) throw makeError("incomplete_snapshot", "Cannot verify the file and its index");
  const file = read.files.find(f => f.path === path);
  const index = read.files.find(f => f.path === MEMORY_INDEX_PATH);
  const version = create ? { expectedMissing: true } : { expectedSha256: params.expectedSha256 };
  if (!matchesVersion(version, file?.sha256 ?? null)) return { status: "conflict", conflicts: [{ path }] };
  const content = deleting ? null : normalizeMemoryItem(params.content, { fileName: name }).content;
  if (content !== null && Buffer.byteLength(content) > MEMORY_MAX_ITEM_BYTES) throw makeError("file_too_large", "Memory item is too large");
  const ops = [deleting ? { op: "delete", path, ...version } : { op: "write", path, content, ...version }];
  const rec = buildReconciledIndexText({ currentIndex: index?.content ?? null, complete: false,
    items: deleting ? [] : [{ fileName: name, content }], removed: deleting ? [name] : [] });
  if (rec.changed) ops.push({ op: "write", path: MEMORY_INDEX_PATH, content: rec.indexText, ...originalVersion(index) });
  try {
    await io.batch(ops);
    return { status: "ok", fileName: name, path };
  } catch (err) {
    if (err.code === "conflict") return { status: "conflict", conflicts: err.conflicts };
    throw err;
  }
}

export async function handleAction(bridge, callId, action, rawInput) {
  const params = rawInput && typeof rawInput === "object" && rawInput.params && typeof rawInput.params === "object"
    ? rawInput.params
    : {};

  const io = workspaceIO(bridge, callId);
  switch (action) {
    case "listMemories": {
      const snapshot = await readDirectory(io);
      const expiryDays =
        typeof params.expiryDays === "number" && Number.isFinite(params.expiryDays)
          ? Math.max(0, Math.floor(params.expiryDays))
          : 0;
      return listView(snapshot, expiryDays);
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

    case "saveMemory": return editOne(io, params, false);
    case "deleteMemory": return editOne(io, params, true);

    case "consolidatePreview": {
      const snapshot = await readDirectory(io);
      if (!snapshot.complete) throw makeError("incomplete_snapshot", "Some memory files could not be read. Global consolidation is disabled.");
      const expiryDays = Number.isFinite(params.expiryDays) ? Math.max(0, Math.floor(params.expiryDays)) : MEMORY_DEFAULT_EXPIRY_DAYS;
      const now = Date.now();
      const active = snapshot.items.filter(f => !resolveMemoryExpiry({ ...f, now, expiryDays }).expired);
      const manifest = buildManifestFromFiles(active);
      let patch = null, visibility = new Map();
      if (manifest.length) {
        const model = splitModelIdentifier(params.model);
        if (!model) throw makeError("no_model_selected", "Select a consolidation model");
        const built = buildConsolidationRequest({ ...model, index: snapshot.index?.content ?? null, manifest });
        visibility = built.visibility;
        const out = await io.write("app.models.complete", built.request);
        if (out.status !== "ok") throw makeError(out.code ?? "completion_failed", out.message ?? "Model request failed");
        patch = parseMemoryPatch(out.text);
        if (!patch) throw makeError("invalid_model_output", "Invalid model proposal");
      }
      const plan = buildMemoryPlan({ snapshot, now, expiryDays, archiveExpired: true, visibility, patch });
      return stagePreview(io, plan);
    }
    case "consolidateApply":
      if (Object.keys(params).some(k => k !== "previewId")) throw makeError("invalid_params", "Only a preview ID can be confirmed");
      return applyPreview(io, params.previewId);
    case "consolidateDetail": return readDetail(io, params);
    case "consolidateStatus": return inspectPreview(io, params.previewId);
    case "consolidateDiscard": return discardPreview(io, params.previewId);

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
      bridge.begin(frame.id);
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
      ).finally(() => bridge.end(frame.id));
    }
  }
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
