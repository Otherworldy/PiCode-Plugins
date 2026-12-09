import {
  isMemoryItemFileName,
  MEMORY_CATEGORIES,
  MEMORY_DIR,
  MEMORY_MAX_ITEM_BYTES,
  MEMORY_SOURCES,
  MEMORY_TYPES,
  parseMemoryFrontmatter,
} from "./memory-format.mjs";
import { modelVisibility } from "./memory-plan.mjs";

export const EXTRACTION_MIN_TURNS = 3;
export const EXTRACTION_MIN_INTERVAL_MS = 10 * 60_000;
export const TRANSCRIPT_MAX_CHARS = 24_000;
const TRANSCRIPT_JSON_BUDGET = 40 * 1024; // leave room for instructions and a bounded index
export const MANIFEST_MAX_BYTES = 48 * 1024;
export const PREVIEW_LINES = 30;
export const MANIFEST_MAX_FILES = 200;
/** Host cap on one `hostWrite` payload; larger payloads are answered with `denied`. */
export const HOST_WRITE_INPUT_MAX_BYTES = 64 * 1024;
/** Budget we keep for one model-completion / batch-write payload, leaving headroom under the host cap. */
export const HOST_REQUEST_BUDGET_BYTES = 60 * 1024;
export const CONSOLIDATION_INDEX_BUDGET_BYTES = 16 * 1024;
export const CONSOLIDATION_SYSTEM_PROMPT =
  "You consolidate persistent workspace memory. Return only the requested JSON.";
/** Host `maxHostWritesPerCall` for runner action calls. */
export const HOST_MAX_WRITES_PER_CALL = 8;
const MIN_USER_WORDS = 3;

function utf8Bytes(text) {
  return Buffer.byteLength(text ?? "", "utf8");
}

function budgetError(code, message) {
  return Object.assign(new Error(message), { code });
}

function truncateUtf8(text, maxBytes) {
  if (text === null || text === undefined) return text;
  if (utf8Bytes(text) <= maxBytes) return text;
  const marker = "\n… (index truncated)";
  const budget = Math.max(0, maxBytes - utf8Bytes(marker));
  let out = "";
  let used = 0;
  for (const char of text) {
    const size = utf8Bytes(char);
    if (used + size > budget) break;
    out += char;
    used += size;
  }
  const lastNewline = out.lastIndexOf("\n");
  return `${lastNewline > 0 ? out.slice(0, lastNewline) : out}${marker}`;
}

export function shouldRunExtraction({ turnsSinceLast, elapsedMs }) {
  return turnsSinceLast >= EXTRACTION_MIN_TURNS || elapsedMs >= EXTRACTION_MIN_INTERVAL_MS;
}

function countProseWords(text) {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return 0;
  const cjk = trimmed.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/gu)?.length ?? 0;
  const latin = trimmed
    .replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/gu, " ")
    .split(/\s+/u)
    .filter(Boolean).length;
  return cjk + latin;
}

function extractTextFromMessageContent(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n");
}

function normalizeSlashPath(p) {
  return typeof p === "string" ? p.trim().replaceAll("\\", "/") : "";
}

function targetsMemoryDir(targetPath, workspacePath) {
  const normalized = normalizeSlashPath(targetPath);
  if (!normalized) return false;
  if (normalized === MEMORY_DIR || normalized.startsWith(`${MEMORY_DIR}/`)) return true;
  if (workspacePath) {
    const ws = normalizeSlashPath(workspacePath).replace(/\/+$/, "");
    const memAbs = `${ws}/${MEMORY_DIR}`;
    const cmpTarget = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    const cmpRoot = process.platform === "win32" ? memAbs.toLowerCase() : memAbs;
    return cmpTarget === cmpRoot || cmpTarget.startsWith(`${cmpRoot}/`);
  }
  return false;
}

/** 从 Pi `ctx.sessionManager.getBranch()` 提取游标之后的可抽取对话轮次与门禁标记。 */
export function extractTurnsFromSessionBranch(branchEntries, { afterEntryId, afterOffset = 0, workspacePath } = {}) {
  const list = Array.isArray(branchEntries) ? branchEntries : [];
  let startIndex = 0;
  if (afterEntryId) {
    const idx = list.findIndex((entry) => entry?.id === afterEntryId);
    if (idx >= 0) startIndex = afterOffset > 0 ? idx : idx + 1;
  }

  const turns = [];
  let currentTurn = null;
  for (const entry of list.slice(startIndex)) {
    if (!entry || entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    if (msg.role === "user") {
      const userText = extractTextFromMessageContent(msg.content);
      currentTurn = {
        turnEntryId: entry.id,
        lastEntryId: entry.id,
        lines: userText ? [`User: ${userText}`] : [],
        userText,
        directMemoryWrite: false,
      };
      turns.push(currentTurn);
    } else if (msg.role === "assistant") {
      if (!currentTurn) {
        currentTurn = {
          turnEntryId: entry.id,
          lastEntryId: entry.id,
          lines: [],
          userText: "",
          directMemoryWrite: false,
        };
        turns.push(currentTurn);
      }
      currentTurn.lastEntryId = entry.id;
      const assistantText = extractTextFromMessageContent(msg.content);
      if (assistantText) currentTurn.lines.push(`Assistant: ${assistantText}`);
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part?.type !== "toolCall") continue;
          const toolName = typeof part.name === "string" ? part.name.toLowerCase() : "";
          if (toolName !== "write" && toolName !== "edit") continue;
          const args = part.arguments && typeof part.arguments === "object" ? part.arguments : {};
          const target = args.path ?? args.file_path ?? "";
          if (targetsMemoryDir(target, workspacePath)) {
            currentTurn.directMemoryWrite = true;
          }
        }
      }
    }
  }

  let usedChars = 0, usedBytes = 0;
  const keptBlocks = [];
  let coveredUntilEntryId, nextOffset;
  let truncated = false;
  let hasEligibleUserProse = false;

  for (const turn of turns) {
    const offset = turn.turnEntryId === afterEntryId ? afterOffset : 0;
    const block = turn.lines.join("\n\n").slice(offset);
    if (!block) { coveredUntilEntryId = turn.lastEntryId; continue; }
    const bytes = utf8Bytes(JSON.stringify(block)) - 2;
    const needsSplit = usedChars + block.length > TRANSCRIPT_MAX_CHARS || usedBytes + bytes > TRANSCRIPT_JSON_BUDGET;
    if (needsSplit && keptBlocks.length) { truncated = true; break; }
    if (countProseWords(turn.userText) >= MIN_USER_WORDS) hasEligibleUserProse = true;
    if (needsSplit) {
      // A cursor on the last entry would discard the unseen tail of this turn.
      // Record a UTF-16 offset, cutting only at complete Unicode characters.
      let chars = 0, size = 0;
      for (const ch of block) {
        const n = utf8Bytes(JSON.stringify(ch)) - 2;
        if (chars + ch.length > TRANSCRIPT_MAX_CHARS || size + n > TRANSCRIPT_JSON_BUDGET) break;
        chars += ch.length; size += n;
      }
      keptBlocks.push(block.slice(0, chars));
      coveredUntilEntryId = turn.turnEntryId;
      nextOffset = offset + chars;
      truncated = true;
      break;
    }
    keptBlocks.push(block);
    usedChars += block.length + 2;
    usedBytes += bytes + 4;
    coveredUntilEntryId = turn.lastEntryId;
  }

  const lastTurn = turns.at(-1);
  return {
    transcript: keptBlocks.join("\n\n"),
    coveredUntilEntryId,
    nextOffset,
    truncated,
    turnCount: turns.length,
    directWriteInLastTurn: Boolean(lastTurn?.directMemoryWrite),
    hasEligibleUserProse,
  };
}

export function buildManifestFromFiles(files) {
  const sorted = [...files].sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
  const manifest = [];
  let totalBytes = 0;
  for (const file of sorted.slice(0, MANIFEST_MAX_FILES)) {
    const fileName = file.path.startsWith(`${MEMORY_DIR}/`) ? file.path.slice(MEMORY_DIR.length + 1) : file.path;
    if (!isMemoryItemFileName(fileName)) continue;
    const lines = file.content.split("\n");
    const truncated = lines.length > PREVIEW_LINES;
    const preview = truncated ? lines.slice(0, PREVIEW_LINES).join("\n") : file.content;
    const previewBytes = utf8Bytes(preview);
    if (totalBytes + previewBytes > MANIFEST_MAX_BYTES) break;
    totalBytes += previewBytes;
    const { description, category } = parseMemoryFrontmatter(file.content);
    manifest.push({
      name: fileName,
      ...(description ? { description } : {}),
      category,
      preview,
      truncated,
      bytes: file.bytes ?? Buffer.byteLength(file.content, "utf8"),
      updatedAt: file.mtimeMs ?? 0,
    });
  }
  return manifest;
}

export function buildExtractionPrompt({ transcript, index, manifest, today }) {
  const todayStr = today ?? new Date().toISOString().slice(0, 10);
  const existing = manifest
    .map((entry) => {
      const meta = `${entry.bytes} bytes, ${entry.category}, updated ${new Date(entry.updatedAt || Date.now()).toISOString()}`;
      const head = entry.truncated
        ? `### ${entry.name} (truncated, ${meta})`
        : `### ${entry.name} (${meta})`;
      const desc = entry.description ? `\ndescription: ${entry.description}` : "";
      return `${head}${desc}\n${entry.preview}`;
    })
    .join("\n\n");

  return [
    "You maintain the persistent workspace memory for this project.",
    `Today is ${todayStr} (UTC).`,
    "Only use the conversation below. Do not investigate the repository, run tools, or verify code.",
    "Update existing memories instead of duplicating them. Delete memories that are now wrong.",
    "Return ONLY a JSON object with this shape:",
    '{"writes":[{"file":"kebab-case.md","content":"---\\nname: ...\\ndescription: ...\\ncategory: project\\ntype: constraint\\nsource: user\\nconfirmed: false\\nlastConfirmed: 2026-02-14\\n---\\n..."}],"appends":[{"file":"existing.md","content":"..."}],"deletes":["old.md"]}',
    "Rules:",
    "- Omit keys you do not need. An empty update is fine.",
    "- `file` must be a lowercase .md filename, never MEMORY.md, no directories.",
    "- `writes` replaces a whole file. Only use it for new files, or for existing files shown without `truncated`.",
    "- `appends` adds text to the end of an existing file. Use it for files marked `truncated`, which you cannot see in full.",
    "- `deletes` is for memories that are wrong, obsolete, or merged into another file.",
    "- Never delete a file only because it is missing from `<current_index>`: the index is rebuilt from the files.",
    "- MEMORY.md is maintained by the plugin. Never write its body or set confirmed to true.",
    "- Keep each file under 64 KiB. Never change a confirmed memory during automatic extraction.",
    "- Every `writes` frontmatter must carry: name, description, category, type, source, confirmed, lastConfirmed.",
    `- category: one of ${MEMORY_CATEGORIES.join(" | ")}`,
    `- type: one of ${MEMORY_TYPES.join(" | ")}`,
    `- source: one of ${MEMORY_SOURCES.join(" | ")}`,
    "",
    `<current_index>\n${index ?? "(empty)"}\n</current_index>`,
    existing ? `<current_files>\n${existing}\n</current_files>` : "<current_files>(none)</current_files>",
    "",
    "<conversation>",
    transcript,
    "</conversation>",
  ].join("\n");
}

function extractJsonObject(text) {
  const trimmed = (text ?? "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function parseMemoryPatch(text) {
  const parsed = extractJsonObject(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const writes = [];
  if (parsed.writes !== undefined) {
    if (!Array.isArray(parsed.writes)) return null;
    for (const item of parsed.writes) {
      if (!item || typeof item !== "object") return null;
      const file = typeof item.file === "string" ? item.file.trim() : "";
      if (typeof item.content !== "string" || !item.content.trim()) return null;
      const content = item.content;
      if (!isMemoryItemFileName(file)) return null;
      if (Buffer.byteLength(content, "utf8") > MEMORY_MAX_ITEM_BYTES) return null;
      writes.push({ file, content });
    }
  }

  const deletes = [];
  if (parsed.deletes !== undefined) {
    if (!Array.isArray(parsed.deletes)) return null;
    for (const item of parsed.deletes) {
      const file = typeof item === "string" ? item.trim() : "";
      if (!isMemoryItemFileName(file)) return null;
      deletes.push(file);
    }
  }

  const appends = [];
  if (parsed.appends !== undefined) {
    if (!Array.isArray(parsed.appends)) return null;
    for (const item of parsed.appends) {
      if (!item || typeof item !== "object") return null;
      const file = typeof item.file === "string" ? item.file.trim() : "";
      if (typeof item.content !== "string" || !item.content.trim()) return null;
      const content = item.content;
      if (!isMemoryItemFileName(file)) return null;
      if (Buffer.byteLength(content, "utf8") > MEMORY_MAX_ITEM_BYTES) return null;
      appends.push({ file, content });
    }
  }

  return { writes, appends, deletes };
}

export function buildConsolidationPrompt({ index, manifest, today }) {
  const todayStr = today ?? new Date().toISOString().slice(0, 10);
  const existing = manifest
    .map((entry) => {
      const meta = `${entry.bytes} bytes, ${entry.category}`;
      const head = entry.truncated
        ? `### ${entry.name} (truncated, ${meta})`
        : `### ${entry.name} (${meta})`;
      const desc = entry.description ? `\ndescription: ${entry.description}` : "";
      return `${head}${desc}\n${entry.preview}`;
    })
    .join("\n\n");

  return [
    "Consolidate the workspace memory directory below.",
    `Today is ${todayStr} (UTC).`,
    "Goals: merge duplicate/overlapping memories into canonical topic files, delete superseded or contradictory memories, and normalize frontmatter. The index is maintained by the plugin; never return it.",
    "Do NOT invent new facts. Preserve confirmed user decisions and constraints.",
    "Return ONLY a JSON object with this shape (omit keys with no changes):",
    '{"writes":[{"file":"kebab-case.md","content":"..."}],"deletes":["duplicate.md"]}',
    `- Only use \`writes\` on files NOT marked \`truncated\`.`,
    "- Large memory sets are trimmed: some files may be missing from <current_files> and the index may be truncated. Never delete or rewrite a file you were not shown, and do not treat the index as exhaustive.",
    `- Keep frontmatter fields: name, description, category (${MEMORY_CATEGORIES.join("|")}), type (${MEMORY_TYPES.join("|")}), source (${MEMORY_SOURCES.join("|")}), confirmed, lastConfirmed.`,
    "",
    `<current_index>\n${index ?? "(empty)"}\n</current_index>`,
    existing ? `<current_files>\n${existing}\n</current_files>` : "<current_files>(none)</current_files>",
  ].join("\n");
}

/**
 * Build the `app.models.complete` payload while keeping it inside the host write budget:
 * the host denies any `hostWrite` input above 64 KiB, so drop the oldest manifests (and
 * shrink an oversized index) until the serialized payload fits.
 */
function buildBudgetedRequest({
  providerId,
  modelId,
  index,
  manifest,
  system,
  render,
  maxInputBytes = HOST_REQUEST_BUDGET_BYTES,
}) {
  const measure = (indexText, entries) =>
    utf8Bytes(
      JSON.stringify({
        providerId,
        modelId,
        system,
        prompt: render({ index: indexText, manifest: entries }),
      }),
    );

  let indexText = index ?? null;
  if (measure(indexText, manifest) > maxInputBytes) {
    indexText = truncateUtf8(indexText, CONSOLIDATION_INDEX_BUDGET_BYTES);
  }

  const entries = [...manifest];
  const omittedFiles = [];
  while (entries.length > 0 && measure(indexText, entries) > maxInputBytes) {
    omittedFiles.unshift(entries.pop().name);
  }
  if (indexText && measure(indexText, entries) > maxInputBytes) indexText = "(index omitted)";
  if (measure(indexText, entries) > maxInputBytes) {
    throw budgetError("prompt_too_large", "Consolidation prompt exceeds the host write budget");
  }

  return {
    request: {
      providerId,
      modelId,
      system,
      prompt: render({ index: indexText, manifest: entries }),
    },
    omittedFiles,
    visibility: modelVisibility(entries),
  };
}

export function buildConsolidationRequest(options) {
  return buildBudgetedRequest({ system: CONSOLIDATION_SYSTEM_PROMPT, ...options, render: buildConsolidationPrompt });
}

export function buildExtractionRequest({ transcript, ...options }) {
  return buildBudgetedRequest({ ...options, system: "You maintain persistent workspace memory. Return only the requested JSON.",
    render: (args) => buildExtractionPrompt({ ...args, transcript }) });
}

/**
 * Split apply ops into `applyBatch` payloads that each stay inside the host write budget
 * (the host also caps the number of host writes per action call).
 */
export function chunkApplyWriteOps(
  ops,
  { maxInputBytes = HOST_REQUEST_BUDGET_BYTES, maxBatches = HOST_MAX_WRITES_PER_CALL, groups } = {},
) {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw budgetError("invalid_params", "Expected non-empty ops array");
  }
  const baseBytes = utf8Bytes(JSON.stringify({ op: "applyBatch", ops: [] }));
  const batches = [];
  let current = [];
  let used = baseBytes;
  for (const group of groups ?? ops.map(op => [op])) {
    const size = utf8Bytes(JSON.stringify(group)) - 2;
    if (group.length > 64 || baseBytes + size > maxInputBytes) {
      throw budgetError("apply_too_large", "A change group is too large for one host write");
    }
    if (current.length && (current.length + group.length > 64 || used + 1 + size > maxInputBytes)) {
      batches.push(current);
      current = [];
      used = baseBytes;
    }
    used += (current.length ? 1 : 0) + size;
    current.push(...group);
  }
  if (current.length > 0) batches.push(current);
  if (batches.length > maxBatches) {
    throw budgetError(
      "apply_too_large",
      `Consolidation needs ${batches.length} write requests but the host allows ${maxBatches} per action`,
    );
  }
  return batches;
}
