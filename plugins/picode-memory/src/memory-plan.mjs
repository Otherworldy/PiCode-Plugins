import {
  buildReconciledIndexText, isMemoryItemFileName, MEMORY_DIR, MEMORY_INDEX_PATH, MEMORY_MAX_ITEM_BYTES,
  normalizeMemoryItem, parseMemoryFrontmatter, resolveMemoryExpiry, sha256Hex,
} from "./memory-format.mjs";

export function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

export function originalVersion(file) {
  return file ? { expectedSha256: file.sha256 } : { expectedMissing: true };
}

export function matchesVersion(op, hash) {
  return op.expectedMissing === true ? hash === null : typeof hash === "string" && hash === op.expectedSha256;
}

export function memorySnapshot({ files, truncated = false, skipped = [], missing = [] }) {
  const items = [];
  let index = null;
  for (const file of files) {
    if (!file.path.startsWith(MEMORY_DIR + "/")) continue;
    const fileName = file.path.slice(MEMORY_DIR.length + 1);
    const entry = { ...file, fileName, sha256: file.sha256 ?? sha256Hex(file.content) };
    if (file.path === MEMORY_INDEX_PATH) index = entry;
    else if (isMemoryItemFileName(fileName)) items.push(entry);
  }
  return { items, index, truncated, skipped, missing, complete: !truncated && !skipped.length && !missing.length };
}

// This map is built from the entries actually serialized to the model, not the
// directory listing. Absence from it means "unseen", not "new file".
export function modelVisibility(entries) {
  return new Map(entries.map((e) => [e.name, e.truncated ? "partial" : "full"]));
}

export function archivePath(file) {
  return MEMORY_DIR + "/.expired/" + file.sha256 + "-" + file.fileName;
}

export function buildMemoryPlan({ snapshot, patch, visibility = new Map(), archiveExpired = false, expiryDays = 0, now = Date.now(), automatic = false }) {
  if (!snapshot.complete) throw fail("incomplete_snapshot", "Cannot plan a directory change from an incomplete snapshot");
  const files = new Map(snapshot.items.map((e) => [e.fileName, e]));
  const after = new Map(snapshot.items.map((e) => [e.fileName, e.content]));
  const changes = [];
  const skipped = [];
  const expired = new Set();
  const today = new Date(now).toISOString().slice(0, 10);
  function add(fileName, next, reason, archive = false) {
    const f = files.get(fileName);
    if (next === (f?.content ?? null)) return;
    const kind = archive ? "archive" : next === null ? "delete" : f ? "update" : "add";
    changes.push({ kind, fileName, path: MEMORY_DIR + "/" + fileName, reason, before: f?.content ?? null, after: next,
      ...originalVersion(f), ...(archive ? { archivePath: archivePath(f) } : {}) });
    if (next === null) after.delete(fileName);
    else after.set(fileName, next);
  }
  if (archiveExpired) {
    for (const f of files.values()) {
      const verdict = resolveMemoryExpiry({ ...f, now, expiryDays });
      if (verdict.expired) {
        expired.add(f.fileName);
        add(f.fileName, null, verdict.reason === "expires" ? "expired" : "idle", true);
      }
    }
  }
  if (patch) {
    const touched = new Set();
    for (const file of [...patch.writes.map((w) => w.file), ...patch.appends.map((a) => a.file), ...patch.deletes]) {
      if (touched.has(file)) throw fail("invalid_model_output", "More than one model operation targets " + file);
      touched.add(file);
    }
    const protectedFile = (f) => automatic && f && parseMemoryFrontmatter(f.content).confirmed;
    for (const [kind, entries] of [["write", patch.writes], ["append", patch.appends]]) {
      for (const { file, content } of entries) {
        const f = files.get(file);
        const seen = visibility.get(file);
        if (expired.has(file) || protectedFile(f) || (f && !seen) ||
            (kind === "write" && seen === "partial") || (kind === "append" && !f)) {
          skipped.push(kind + ":" + file);
          continue;
        }
        const next = kind === "write"
          ? normalizeMemoryItem(content, { fileName: file, today, confirmed: f ? parseMemoryFrontmatter(f.content).confirmed : false }).content
          : f.content + (f.content && !f.content.endsWith("\n") ? "\n" : "") + content;
        if (Buffer.byteLength(next) > MEMORY_MAX_ITEM_BYTES) { skipped.push(kind + ":" + file); continue; }
        add(file, next, "merge");
      }
    }
    // The model does not specify dependencies: conservatively keep all sources
    // if any proposed merge output could not be produced.
    const rejectedOutput = skipped.length > 0;
    for (const file of patch.deletes) {
      if (expired.has(file)) continue;
      if (rejectedOutput || visibility.get(file) !== "full" || protectedFile(files.get(file))) skipped.push("delete:" + file);
      else add(file, null, "merge");
    }
  }
  const { indexText, changed } = buildReconciledIndexText({
    currentIndex: snapshot.index?.content ?? null,
    items: [...after].map(([fileName, content]) => ({ fileName, content })),
  });
  if (changed) {
    changes.push({ kind: snapshot.index ? "update" : "add", reason: "reconcile", fileName: "MEMORY.md", path: MEMORY_INDEX_PATH,
      before: snapshot.index?.content ?? null, after: indexText, ...originalVersion(snapshot.index) });
  }
  return { changes, skipped, generatedAt: now };
}

export function planOps(plan) {
  const writes = [], deletes = [], index = [];
  for (const c of plan.changes) {
    const version = c.expectedMissing ? { expectedMissing: true } : { expectedSha256: c.expectedSha256 };
    if (c.kind === "archive") writes.push({ op: "write", path: c.archivePath, content: c.before, expectedMissing: true });
    if (c.after === null) deletes.push({ op: "delete", path: c.path, ...version });
    else (c.path === MEMORY_INDEX_PATH ? index : writes).push({ op: "write", path: c.path, content: c.after, ...version });
  }
  return [...writes, ...deletes, ...index];
}
