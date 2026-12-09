import { createHash } from "node:crypto";

export const MEMORY_DIR = ".pi/memory";
export const MEMORY_INDEX_FILE = "MEMORY.md";
export const MEMORY_INDEX_PATH = `${MEMORY_DIR}/${MEMORY_INDEX_FILE}`;
export const MEMORY_ITEM_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\.md$/;
export const MEMORY_MAX_ITEM_BYTES = 64 * 1024;
export const MEMORY_MAX_INDEX_BYTES = 32 * 1024;
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_CHARS = 25_000;
export const MEMORY_DEFAULT_EXPIRY_DAYS = 90;

export const MEMORY_CATEGORIES = ["project", "todo", "extension", "ui", "protocol"];
export const MEMORY_TYPES = ["preference", "constraint", "decision", "fact"];
export const MEMORY_SOURCES = ["user", "assistant", "code"];
export const MEMORY_DEFAULT_CATEGORY = "project";
export const MEMORY_DEFAULT_TYPE = "fact";
export const MEMORY_DEFAULT_SOURCE = "assistant";

const ITEM_KEYS = [
  "name",
  "description",
  "category",
  "type",
  "source",
  "confirmed",
  "lastConfirmed",
  "expires",
];

const WINDOWS_RESERVED_STEMS = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

const FRONTMATTER_BLOCK = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const FIELD_LINE = /^([A-Za-z][\w-]*):\s*(.*)$/u;
const STANDARD_POINTER = /^- \[(?:\\.|[^\]\\])*\]\((?:\.\/)?([a-z0-9][a-z0-9._-]{0,63}\.md)\)(?: — [^\r\n]*)?\r?$/u;
const DAY_MS = 24 * 60 * 60 * 1000;

export function sha256Hex(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

export function isMemoryItemFileName(fileName) {
  if (typeof fileName !== "string" || fileName.toUpperCase() === MEMORY_INDEX_FILE.toUpperCase()) return false;
  if (!MEMORY_ITEM_FILE_PATTERN.test(fileName)) return false;
  const stem = fileName.slice(0, -".md".length);
  return !WINDOWS_RESERVED_STEMS.has(stem.split(".")[0].toLowerCase());
}

export function isMemoryFileName(fileName) {
  return fileName === MEMORY_INDEX_FILE || isMemoryItemFileName(fileName);
}

export function normalizeMemoryFileName(rawName) {
  if (typeof rawName !== "string") return null;
  let name = rawName.trim().toLowerCase();
  if (!name) return null;
  if (!name.endsWith(".md")) name = `${name}.md`;
  return isMemoryItemFileName(name) ? name : null;
}

export function parseDateOnly(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) return null;
  if (date.getUTCDate() !== day) return null;
  return date.getTime();
}

function unquote(value) {
  const text = (value ?? "").trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text).trim(); } catch { return text.slice(1, -1).trim(); }
  }
  return text.startsWith("'") && text.endsWith("'") ? text.slice(1, -1).trim() : text;
}

function pickEnum(value, allowed, fallback) {
  const normalized = unquote(value).toLowerCase();
  return allowed.find((item) => item === normalized) ?? fallback;
}

export function parseMemoryFrontmatter(content) {
  const block = FRONTMATTER_BLOCK.exec(content.replace(/^\uFEFF/u, ""))?.[1] ?? "";
  const fields = new Map();
  for (const line of block.split(/\r?\n/u)) {
    const m = FIELD_LINE.exec(line);
    if (m) fields.set(m[1], unquote(m[2]));
  }
  const field = key => fields.get(key) || undefined;
  const name = field("name");
  const description = field("description");
  const lastConfirmed = field("lastConfirmed");
  const expires = field("expires");
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    category: pickEnum(field("category"), MEMORY_CATEGORIES, MEMORY_DEFAULT_CATEGORY),
    type: pickEnum(field("type"), MEMORY_TYPES, MEMORY_DEFAULT_TYPE),
    source: pickEnum(field("source"), MEMORY_SOURCES, MEMORY_DEFAULT_SOURCE),
    confirmed: field("confirmed")?.toLowerCase() === "true",
    ...(lastConfirmed && parseDateOnly(lastConfirmed) !== null ? { lastConfirmed } : {}),
    ...(expires && parseDateOnly(expires) !== null ? { expires } : {}),
  };
}

function firstBodyLine(body) {
  for (const line of body.split("\n")) {
    const text = line.replace(/^[#>\-*\s]+/u, "").trim();
    if (!text) continue;
    return text.length > 120 ? `${text.slice(0, 119)}…` : text;
  }
  return undefined;
}

function formatFrontmatterValue(value) {
  return /[:#]/u.test(value) ? JSON.stringify(value) : value;
}

export function normalizeMemoryItem(content, { fileName, today, confirmed } = {}) {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = content.slice(bom.length);
  const match = FRONTMATTER_BLOCK.exec(source);
  const body = match ? source.slice(match[0].length) : source;
  const blockLines = match ? (match[1] ?? "").split(/\r?\n/u) : [];
  const raw = new Map();
  for (const line of blockLines) {
    const parsed = FIELD_LINE.exec(line);
    if (parsed?.[1] !== undefined) raw.set(parsed[1], parsed[2] ?? "");
  }
  const todayStr = today ?? new Date().toISOString().slice(0, 10);
  const name = unquote(raw.get("name")) || (fileName ? fileName.replace(/\.md$/iu, "") : "memory");
  const description = unquote(raw.get("description")) || firstBodyLine(body);
  const expires = unquote(raw.get("expires"));
  const lastConfirmed = unquote(raw.get("lastConfirmed"));
  const values = {
    name,
    ...(description ? { description } : {}),
    category: pickEnum(raw.get("category"), MEMORY_CATEGORIES, MEMORY_DEFAULT_CATEGORY),
    type: pickEnum(raw.get("type"), MEMORY_TYPES, MEMORY_DEFAULT_TYPE),
    source: pickEnum(raw.get("source"), MEMORY_SOURCES, MEMORY_DEFAULT_SOURCE),
    confirmed: String(confirmed ?? (unquote(raw.get("confirmed")).toLowerCase() === "true")),
    lastConfirmed: parseDateOnly(lastConfirmed) !== null ? lastConfirmed : todayStr,
    ...(expires && parseDateOnly(expires) !== null ? { expires } : {}),
  };

  const seen = new Set();
  const lines = [];
  for (const line of blockLines) {
    const key = FIELD_LINE.exec(line)?.[1];
    if (key === undefined || !ITEM_KEYS.includes(key)) {
      if (line.trim()) lines.push(line);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const val = values[key];
    if (val !== undefined) lines.push(`${key}: ${formatFrontmatterValue(val)}`);
  }
  for (const key of ITEM_KEYS) {
    if (seen.has(key)) continue;
    const val = values[key];
    if (val !== undefined) lines.push(`${key}: ${formatFrontmatterValue(val)}`);
  }
  const next = `${bom}---\n${lines.join("\n")}\n---\n${body}`;
  return { content: next, changed: next !== content };
}

export function formatPointerLine({ fileName, title, description }) {
  const hook = description?.replace(/\s+/g, " ").trim();
  const label = title.replace(/[\\[\]]/gu, "\\$&").replace(/\s+/gu, " ").trim();
  return `- [${label}](${fileName})${hook ? ` — ${hook}` : ""}`;
}

// A scoped edit owns only the named pointers. Never use absence from a partial
// snapshot as evidence that an unrelated file disappeared.
export function buildReconciledIndexText({ currentIndex, items, complete = true, removed = [] }) {
  const pointers = new Map(items.map(({ fileName, content }) => {
    const { name, description } = parseMemoryFrontmatter(content);
    return [fileName, formatPointerLine({ fileName, title: name || fileName.slice(0, -3), description })];
  }));
  const deleted = new Set(removed);
  const seen = new Set();
  const text = currentIndex ?? "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text ? text.split(/\r?\n/u) : [];
  const trailing = lines.at(-1) === "";
  if (trailing) lines.pop();
  let fence = null, inComment = false, openBlock = -1;
  const fmEnd = /^\uFEFF?---$/u.test(lines[0] ?? "") ? lines.findIndex((l,i) => i > 0 && l === "---") : -1;
  const kept = [];
  for (const [i, line] of lines.entries()) {
    if (i <= fmEnd) { kept.push(line); continue; }
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || (!inComment && marker)) {
      if (!fence) { fence = marker; openBlock = kept.length; }
      else if (marker?.startsWith(fence) && line.trim() === marker) { fence = null; openBlock = -1; }
      kept.push(line);
      continue;
    }
    if (inComment || line.includes("<!--")) {
      if (!inComment) openBlock = kept.length;
      const tokens = line.match(/<!--|-->/gu) ?? [];
      for (const token of tokens) inComment = token === "<!--";
      if (!inComment) openBlock = -1;
      kept.push(line);
      continue;
    }
    const file = STANDARD_POINTER.exec(line)?.[1];
    if (!file || !isMemoryItemFileName(file) || (!complete && !pointers.has(file) && !deleted.has(file))) {
      kept.push(line);
    } else if (pointers.has(file) && !seen.has(file)) {
      seen.add(file);
      kept.push(pointers.get(file));
    }
  }
  const added = [...pointers.keys()].filter((file) => !seen.has(file)).sort();
  kept.splice(openBlock >= 0 ? openBlock : kept.length, 0, ...added.map((file) => pointers.get(file)));
  if (kept.length && (trailing || added.length)) kept.push("");
  const indexText = kept.join(eol);
  if (indexText !== text && Buffer.byteLength(indexText) > MEMORY_MAX_INDEX_BYTES) {
    throw Object.assign(new Error("Updated MEMORY.md exceeds the index budget; shorten it first"), { code: "index_too_large" });
  }
  return { indexText: currentIndex == null && !indexText ? null : indexText, changed: indexText !== text };
}

function stripIndexFrontmatter(content) {
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  return end < 0 ? content : content.slice(end + 4);
}

export function formatIndexForPrompt(content) {
  if (typeof content !== "string") return "";
  const trimmed = stripIndexFrontmatter(content).trim();
  if (!trimmed) return "";
  const lines = trimmed.split("\n");
  const lineTruncated = lines.length > MEMORY_INDEX_MAX_LINES;
  const charTruncated = trimmed.length > MEMORY_INDEX_MAX_CHARS;
  if (!lineTruncated && !charTruncated) return trimmed;
  let truncated = lineTruncated
    ? lines.slice(0, MEMORY_INDEX_MAX_LINES).join("\n")
    : trimmed;
  if (truncated.length > MEMORY_INDEX_MAX_CHARS) {
    const lastNewline = truncated.lastIndexOf("\n", MEMORY_INDEX_MAX_CHARS);
    truncated = truncated.slice(0, lastNewline > 0 ? lastNewline : MEMORY_INDEX_MAX_CHARS);
  }
  const size = lineTruncated
    ? `${lines.length} lines (limit ${MEMORY_INDEX_MAX_LINES})`
    : `${trimmed.length} chars (limit ${MEMORY_INDEX_MAX_CHARS})`;
  return `${truncated}\n\n> WARNING: MEMORY.md is ${size}; only part of it was loaded. Merge or delete stale entries and keep one line per memory.`;
}

function startOfUtcDay(ms) {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

export function resolveMemoryExpiry({ content, mtimeMs, now = Date.now(), expiryDays = 0 }) {
  const fm = parseMemoryFrontmatter(content);
  const today = startOfUtcDay(now);
  if (fm.expires !== undefined) {
    const expiresAt = parseDateOnly(fm.expires);
    if (expiresAt !== null && expiresAt <= today) {
      return { expired: true, reason: "expires", anchorMs: expiresAt, daysIdle: 0 };
    }
  }
  const lastConfirmed = fm.lastConfirmed ? (parseDateOnly(fm.lastConfirmed) ?? 0) : 0;
  const anchorMs = Math.max(lastConfirmed, mtimeMs || 0);
  const daysIdle = anchorMs > 0 ? Math.max(0, Math.floor((today - startOfUtcDay(anchorMs)) / DAY_MS)) : 0;
  if (!fm.confirmed && expiryDays > 0 && anchorMs > 0 && daysIdle >= expiryDays) {
    return { expired: true, reason: "idle", anchorMs, daysIdle };
  }
  return { expired: false, anchorMs, daysIdle };
}

export function splitModelIdentifier(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const providerId = trimmed.slice(0, slash).trim();
  const modelId = trimmed.slice(slash + 1).trim();
  return providerId && modelId ? { providerId, modelId } : null;
}

export function formatModelIdentifier(model) {
  if (!model?.providerId || !model?.modelId) return "";
  return `${model.providerId}/${model.modelId}`;
}
