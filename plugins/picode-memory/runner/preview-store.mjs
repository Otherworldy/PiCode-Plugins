import { randomUUID } from "node:crypto";
import { MEMORY_DIR, sha256Hex } from "../src/memory-format.mjs";
import { fail, matchesVersion, planOps } from "../src/memory-plan.mjs";
import { chunkApplyWriteOps, HOST_REQUEST_BUDGET_BYTES } from "../src/memory-extraction.mjs";
import { budgetGroups, jsonBytes } from "./workspace-io.mjs";

const ROOT = MEMORY_DIR + "/.pending", TTL = 30 * 60_000;
const PREFIX = "memoryPreview.", PART_BYTES = 44 * 1024, PAGE = 3000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const part = (id, i) => ROOT + "/" + id + "." + i + ".part";
const flag = id => ROOT + "/" + id + ".state";
const stateText = (state, r) => state + ":" + r.digest;
const stateOp = (r, from, to) => ({ op: "write", path: flag(r.id), content: stateText(to, r),
  ...(from ? { expectedSha256: sha256Hex(stateText(from, r)) } : { expectedMissing: true }) });
const invalid = () => fail("invalid_preview", "Preview is missing, changed or belongs to another workspace. Generate a new preview.");

async function receipts(io) {
  const out = await io.read("plugin.settings.read", {});
  if (!out.values || typeof out.values !== "object") throw invalid();
  const list = [];
  for (const [key, value] of Object.entries(out.values)) {
    if (!key.startsWith(PREFIX) || typeof value !== "string") continue;
    let r;
    try { r = JSON.parse(value); } catch { continue; }
    if (r?.v === 1 && UUID.test(r.id) && key === PREFIX + r.id && /^[0-9a-f]{64}$/.test(r.digest) &&
        Number.isFinite(r.expiresAt) && Number.isInteger(r.count) && r.count >= 1 && r.count <= 7) list.push(r);
  }
  return list;
}
async function saveReceipts(io, patch) {
  const out = await io.write("plugin.settings.write", patch);
  if (out.status !== "ok") throw fail("receipt_failed", "Preview receipt could not be committed");
}
function header(plan, r) {
  const summary = { additions: 0, updates: 0, deletions: 0, archives: 0 };
  const changes = plan.changes.map(({ kind, reason, fileName, path, archivePath }) => {
    summary[{ add: "additions", update: "updates", delete: "deletions", archive: "archives" }[kind]]++;
    return { kind, reason, fileName, path, ...(archivePath ? { archivePath } : {}) };
  });
  return { status: "preview", previewId: r?.id ?? null, expiresAt: r?.expiresAt, generatedAt: plan.generatedAt,
    summary, changes, skipped: plan.skipped };
}

// Archive copy and source removal stay in one batch. Host checks BOTH versions
// before starting, and executes the copy first. A mid-batch I/O error is not a rollback.
function execution(plan) {
  const ops = planOps(plan);
  const archive = new Map(plan.changes.filter(c => c.kind === "archive").map(c => [c.path, c.archivePath]));
  const copies = new Map(ops.filter(o => o.path.startsWith(MEMORY_DIR + "/.expired/")).map(o => [o.path, o]));
  const groups = ops.filter(o => !copies.has(o.path)).map(o => archive.has(o.path) ? [copies.get(archive.get(o.path)), o] : [o]);
  // Reserve the larger of the two copy preconditions (missing, or already
  // archived identically). The actual write still checks its observed version.
  const sized = groups.map(group => group.map(o => copies.has(o.path)
    ? { op: "write", path: o.path, content: o.content, expectedSha256: sha256Hex(o.content) } : o));
  const batches = chunkApplyWriteOps(sized.flat(), { groups: sized, maxBatches: 5 })
    .map(batch => batch.map(o => copies.get(o.path) ?? o));
  const sizes = new Map(plan.changes.map(c => [c.path, Buffer.byteLength(c.before ?? "")]));
  const reads = budgetGroups(ops.map(o => ({ path: o.path, sizeBytes: Math.max(sizes.get(o.path) ?? 0, Buffer.byteLength(o.content ?? "")) })));
  if (2 + 2 * reads.length > 16) throw fail("apply_too_large", "Not enough host reads to verify the plan after an interruption");
  return { ops, batches, reads, copies };
}

// Delete only our own expired artifacts. A killed preview may leave parts but
// no receipt. Give active calls a grace period; bound cleanup per invocation.
async function collect(io, all, reservedWrites) {
  const cutoff = Date.now() - 120_000;
  const old = all.filter(r => r.expiresAt < cutoff);
  if (io.readsLeft < 2 || io.writesLeft <= reservedWrites) return old.map(r => PREFIX + r.id);
  const listing = await io.list(ROOT);
  const paths = (listing.entries ?? []).filter(e => {
    const [id, ...suffix] = e.name.split(".");
    if (e.type !== "file" || !UUID.test(id) || e.path !== ROOT + "/" + e.name ||
        !/^(state|[0-6]\.part)$/.test(suffix.join("."))) return false;
    const r = all.find(item => item.id === id);
    return r ? r.expiresAt < cutoff : e.mtimeMs + TTL < cutoff;
  }).slice(0, 10).map(e => e.path);
  if (paths.length) {
    const { files } = await io.paths(paths);
    if (files.length) await io.batch(files.map(f => ({ op: "delete", path: f.path, expectedSha256: f.sha256 })));
  }
  return old.map(r => PREFIX + r.id);
}

export async function stagePreview(io, plan) {
  const view = header(plan);
  const all = await receipts(io);
  if (!plan.changes.length) {
    const clear = await collect(io, all, 1);
    if (clear.length) await saveReceipts(io, { clear });
    return view;
  }
  const { ops } = execution(plan); // fail before publication or any business write
  if (jsonBytes({ ...view, outcomes: ops.map(o => ({ path: o.path, state: "conflict" })) }) > HOST_REQUEST_BUDGET_BYTES - 1024) {
    throw fail("apply_too_large", "Review summary exceeds the host response budget");
  }
  const bytes = Buffer.from(JSON.stringify(plan), "utf8");
  const r = { v: 1, id: randomUUID(), digest: sha256Hex(bytes), count: Math.ceil(bytes.length / PART_BYTES), expiresAt: Date.now() + TTL };
  if (r.count + 1 > io.writesLeft || r.count > 7) throw fail("apply_too_large", "Not enough host writes to stage the complete review");
  const clear = await collect(io, all, r.count + 1);
  if (all.length - clear.length >= 24) throw fail("too_many_previews", "Discard older previews first");
  for (let i = 0; i < r.count; i++) {
    const op = { op: "write", path: part(r.id, i), content: bytes.subarray(i * PART_BYTES, (i + 1) * PART_BYTES).toString("base64"), expectedMissing: true };
    await io.batch(i === r.count - 1 ? [op, stateOp(r, null, "ready")] : [op]);
  }
  await saveReceipts(io, { set: { [PREFIX + r.id]: JSON.stringify(r) }, ...(clear.length ? { clear } : {}) });
  return header(plan, r);
}

async function load(io, id, latest = false) {
  if (!(latest && id === undefined) && !UUID.test(id)) throw invalid();
  const all = await receipts(io);
  const r = latest && id === undefined ? all.filter(r => r.expiresAt > Date.now()).sort((a,b) => b.expiresAt - a.expiresAt)[0] : all.find(r => r.id === id);
  if (!r) { if (latest && id === undefined) return null; throw invalid(); }
  if (Date.now() >= r.expiresAt) throw fail("preview_expired", "Preview expired; generate a new one");
  const paths = Array.from({ length: r.count }, (_, i) => part(r.id, i));
  const result = await io.paths([...paths, flag(r.id)]);
  const byPath = new Map(result.files.map(f => [f.path, f]));
  const parts = paths.map(path => {
    const f = byPath.get(path);
    if (!f || f.content.length > Math.ceil(PART_BYTES / 3) * 4) throw invalid();
    const buf = Buffer.from(f.content, "base64");
    if (buf.toString("base64") !== f.content) throw invalid();
    return buf;
  });
  const bytes = Buffer.concat(parts);
  if (sha256Hex(bytes) !== r.digest) throw invalid();
  const marker = byPath.get(flag(r.id));
  const state = ["ready", "running", "finished", "discarded"].find(s => marker?.content === stateText(s, r));
  // A spent private receipt can NEVER authorize another write, even if the
  // workspace copy of the execution marker is changed back to 'ready'.
  if (!state && !r.spent) throw invalid();
  return { r, plan: JSON.parse(bytes.toString("utf8")), state, files: result.files };
}

export async function readDetail(io, { previewId, index, page = 0 }) {
  const { plan } = await load(io, previewId);
  const c = Number.isSafeInteger(index) && plan.changes[index];
  if (!c || !Number.isSafeInteger(page) || page < 0) throw fail("invalid_params", "Invalid preview page");
  const before = Array.from(c.before ?? ""), after = Array.from(c.after ?? "");
  const pages = Math.max(1, Math.ceil(Math.max(before.length, after.length) / PAGE));
  if (page >= pages) throw fail("invalid_params", "Invalid preview page");
  const slice = arr => arr.slice(page * PAGE, (page + 1) * PAGE).join("");
  return { previewId, index, page, pages, before: slice(before), after: slice(after) };
}

async function observe(io, ex) {
  const states = new Map();
  for (const paths of ex.reads) {
    try {
      const out = await io.paths(paths);
      for (const f of out.files) states.set(f.path, f.sha256);
      for (const p of out.missing) states.set(p, null);
    } catch { /* no evidence of either presence or absence */ }
  }
  return states;
}
function report(ex, states) {
  const outcomes = ex.ops.map(op => {
    const hash = states.get(op.path);
    const state = hash === undefined ? "unknown" : hash === (op.op === "delete" ? null : sha256Hex(op.content))
      ? "target" : matchesVersion(op, hash) ? "original" : "conflict";
    return { path: op.path, state };
  });
  return { outcomes, atTarget: outcomes.filter(o => o.state === "target").length };
}

export async function inspectPreview(io, id) {
  const draft = await load(io, id, true);
  if (!draft) return { status: "none" };
  const { r, plan, state } = draft;
  const preview = header(plan, r);
  if (state === "ready" && !r.spent) return { status: "ready", preview };
  const ex = execution(plan);
  return { status: "review", preview, ...report(ex, await observe(io, ex)) };
}

export async function applyPreview(io, id) {
  const { r, plan, state } = await load(io, id);
  const ex = execution(plan);
  if (state !== "ready" || r.spent) return { status: "review", ...report(ex, await observe(io, ex)) };
  if (Date.now() >= r.expiresAt) throw fail("preview_expired", "Preview expired; generate a new one");
  try { await io.batch([stateOp(r, "ready", "running")]); }
  catch (err) {
    if (err.code !== "conflict") throw err;
    return { status: "review", reason: "already_claimed", ...report(ex, await observe(io, ex)) };
  }
  await saveReceipts(io, { set: { [PREFIX + id]: JSON.stringify({ ...r, spent: true }) } });
  const initial = await observe(io, ex);
  let stopped = null;
  for (const op of ex.ops) {
    const hash = initial.get(op.path);
    if (ex.copies.has(op.path) && hash === sha256Hex(op.content)) {
      delete op.expectedMissing;
      op.expectedSha256 = hash; // interrupted identical archive; guard the copy as well as its source
    } else if (!matchesVersion(op, hash)) {
      stopped = hash === undefined ? "write_unknown" : "conflict";
      break;
    }
  }
  if (!stopped) {
    try { for (const batch of ex.batches) await io.batch(batch); }
    catch (err) { stopped = err.code ?? "write_unknown"; }
  }
  const result = stopped ? { status: "review", reason: stopped, ...report(ex, await observe(io, ex)) }
    : { status: "ok", appliedCount: ex.ops.length };
  try { await io.batch([stateOp(r, "running", "finished")]); }
  catch { /* the spent receipt prevents replay; status always re-reads disk */ }
  return result;
}

export async function discardPreview(io, id) {
  const { r, state, files } = await load(io, id);
  if (state !== "ready" && state !== "finished") throw fail("preview_busy", "Cannot discard an unresolved execution; inspect disk status first");
  // Competes with apply on the exact same state-file CAS.
  await io.batch([stateOp(r, state, "discarded")]);
  await saveReceipts(io, { clear: [PREFIX + id] });
  await io.batch(files.map(f => ({ op: "delete", path: f.path,
    expectedSha256: f.path === flag(id) ? sha256Hex(stateText("discarded", r)) : f.sha256 })));
  return { status: "discarded" };
}
