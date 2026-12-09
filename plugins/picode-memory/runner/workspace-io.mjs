import { isMemoryFileName, MEMORY_DIR, MEMORY_INDEX_PATH, MEMORY_MAX_INDEX_BYTES, MEMORY_MAX_ITEM_BYTES, sha256Hex } from "../src/memory-format.mjs";
import { fail, memorySnapshot } from "../src/memory-plan.mjs";
import { HOST_REQUEST_BUDGET_BYTES, HOST_WRITE_INPUT_MAX_BYTES } from "../src/memory-extraction.mjs";

export const FRAME_BUDGET = 900 * 1024; // also leave room for the protocol envelope
export const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value));

export function budgetGroups(entries) {
  const groups = [];
  let bytes = 0;
  for (const e of entries) {
    const estimate = 6 * e.sizeBytes + 512; // JSON escaping (including control characters)
    if (!groups.length || bytes + estimate > FRAME_BUDGET || groups.at(-1).length === 256) {
      groups.push([]);
      bytes = 0;
    }
    groups.at(-1).push(e.path);
    bytes += estimate;
  }
  return groups;
}

export function workspaceIO(bridge, callId) {
  let reads = 0, writes = 0;
  async function request(write, cap, input) {
    if (jsonBytes(input) > HOST_WRITE_INPUT_MAX_BYTES) throw fail("payload_too_large", cap + " request exceeds the host input budget");
    if (write ? ++writes > 8 : ++reads > 16) throw fail("quota_exceeded", "Host call quota exceeded");
    const res = await bridge[write ? "hostWrite" : "hostRead"](callId, cap, input);
    if (res.status === "denied") throw fail("capability_denied", cap + " was denied");
    if (res.status !== "ok" || !res.output) throw fail("host_unavailable", cap + " unavailable; a write may already have committed");
    return res.output;
  }
  async function readFiles(input) {
    const out = await request(false, "workspace.files.read", input);
    if (out.status !== "ok") throw fail("workspace_unavailable", "Unable to read workspace files");
    return out;
  }
  return {
    get readsLeft() { return 16 - reads; },
    get writesLeft() { return 8 - writes; },
    read: (cap, input) => request(false, cap, input),
    write: (cap, input) => request(true, cap, input),
    list: (prefix) => readFiles({ op: "list", prefix, recursive: false, limit: 256 }),
    async paths(paths) {
      const out = await readFiles({ op: "readBatch", paths });
      if (!Array.isArray(out.files)) throw fail("invalid_response", "Missing files in host snapshot");
      const files = out.files.map((f) => {
        let content = f.content;
        // Some hosts decode away a UTF-8 BOM but hash the actual file bytes.
        if (f.sha256 && f.sha256 !== sha256Hex(content)) {
          if (sha256Hex("\uFEFF" + content) !== f.sha256) throw fail("invalid_snapshot", "Inconsistent file digest: " + f.path);
          content = "\uFEFF" + content;
        }
        return { ...f, content, sha256: f.sha256 ?? sha256Hex(content) };
      });
      const missing = out.missing ?? [];
      const skipped = [...(out.skipped ?? [])];
      const accounted = new Set([...files.map(f => f.path), ...missing, ...skipped.map(s => s.path)]);
      for (const path of paths) if (!accounted.has(path)) skipped.push({ path, reason: "not_returned" });
      return { files, missing, skipped, truncated: out.truncated === true };
    },
    async batch(ops) {
      const input = { op: "applyBatch", ops };
      if (jsonBytes(input) > HOST_REQUEST_BUDGET_BYTES || ops.length > 64) throw fail("apply_too_large", "Workspace write exceeds the batch budget");
      const out = await request(true, "workspace.files.write", input);
      if (out.status === "conflict") throw Object.assign(fail("conflict", "Workspace files changed"), { conflicts: out.conflicts });
      if (out.status !== "ok" || !Array.isArray(out.applied) || out.applied.length !== ops.length) {
        throw fail("write_unknown", "Incomplete host write receipt");
      }
    },
  };
}

export async function readDirectory(io, maxGroups = 10) {
  const listing = await io.list(MEMORY_DIR);
  if (!Array.isArray(listing.entries)) throw fail("invalid_response", "Missing memory directory listing");
  const result = { files: [], skipped: [], missing: [], truncated: listing.truncated === true };
  const entries = [];
  for (const entry of listing.entries) {
    if (!isMemoryFileName(entry.name) || entry.path !== MEMORY_DIR + "/" + entry.name) continue;
    if (entry.type !== "file") { result.skipped.push({ path: entry.path, reason: "not_file" }); continue; }
    const limit = entry.path === MEMORY_INDEX_PATH ? MEMORY_MAX_INDEX_BYTES : MEMORY_MAX_ITEM_BYTES;
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0 || entry.sizeBytes > limit) {
      result.skipped.push({ path: entry.path, reason: "file_size" });
    } else entries.push(entry);
  }
  for (const paths of budgetGroups(entries)) {
    if (maxGroups-- <= 0) { result.truncated = true; break; }
    const page = await io.paths(paths);
    for (const file of page.files) {
      const limit = file.path === MEMORY_INDEX_PATH ? MEMORY_MAX_INDEX_BYTES : MEMORY_MAX_ITEM_BYTES;
      if (Buffer.byteLength(file.content) > limit) result.skipped.push({ path: file.path, reason: "file_size" });
      else result.files.push(file);
    }
    result.missing.push(...page.missing);
    result.skipped.push(...page.skipped);
    result.truncated ||= page.truncated;
  }
  return memorySnapshot(result);
}
