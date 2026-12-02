import {
  buildReconciledIndexText,
  isMemoryItemFileName,
  MEMORY_CATEGORIES,
  MEMORY_DIR,
  MEMORY_INDEX_MAX_CHARS,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_INDEX_PATH,
  MEMORY_MAX_INDEX_BYTES,
  MEMORY_MAX_ITEM_BYTES,
  MEMORY_SOURCES,
  MEMORY_TYPES,
  normalizeMemoryItem,
  parseMemoryFrontmatter,
  resolveMemoryExpiry,
  sha256Hex,
} from "./memory-format.mjs";

export const EXTRACTION_MIN_TURNS = 3;
export const EXTRACTION_MIN_INTERVAL_MS = 10 * 60_000;
export const TRANSCRIPT_MAX_CHARS = 24_000;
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
export function extractTurnsFromSessionBranch(branchEntries, { afterEntryId, workspacePath } = {}) {
  const list = Array.isArray(branchEntries) ? branchEntries : [];
  let startIndex = 0;
  if (afterEntryId) {
    const idx = list.findIndex((entry) => entry?.id === afterEntryId);
    if (idx >= 0) startIndex = idx + 1;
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

  let used = 0;
  const keptBlocks = [];
  let coveredUntilEntryId;
  let truncated = false;
  let hasEligibleUserProse = false;

  for (const turn of turns) {
    if (countProseWords(turn.userText) >= MIN_USER_WORDS) hasEligibleUserProse = true;
    const block = turn.lines.join("\n\n");
    if (!block) {
      if (!truncated) coveredUntilEntryId = turn.lastEntryId;
      continue;
    }
    if (keptBlocks.length > 0 && used + block.length + 2 > TRANSCRIPT_MAX_CHARS) {
      truncated = true;
      break;
    }
    if (keptBlocks.length === 0 && block.length > TRANSCRIPT_MAX_CHARS) {
      keptBlocks.push(block.slice(0, TRANSCRIPT_MAX_CHARS));
      coveredUntilEntryId = turn.lastEntryId;
      truncated = true;
      break;
    }
    keptBlocks.push(block);
    used += block.length + 2;
    coveredUntilEntryId = turn.lastEntryId;
  }

  const lastTurn = turns.at(-1);
  return {
    transcript: keptBlocks.join("\n\n"),
    coveredUntilEntryId,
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
    '{"writes":[{"file":"kebab-case.md","content":"---\\nname: ...\\ndescription: ...\\ncategory: project\\ntype: constraint\\nsource: user\\nconfirmed: true\\nlastConfirmed: 2026-02-14\\n---\\n..."}],"appends":[{"file":"existing.md","content":"..."}],"deletes":["old.md"],"index":"- [Title](file.md) — hook\\n"}',
    "Rules:",
    "- Omit keys you do not need. An empty update is fine.",
    "- `file` must be a lowercase .md filename, never MEMORY.md, no directories.",
    "- `writes` replaces a whole file. Only use it for new files, or for existing files shown without `truncated`.",
    "- `appends` adds text to the end of an existing file. Use it for files marked `truncated`, which you cannot see in full.",
    "- `deletes` is for memories that are wrong, obsolete, or merged into another file.",
    "- Never delete a file only because it is missing from `<current_index>`: the index is rebuilt from the files.",
    "- `index` is the complete new MEMORY.md body; one pointer line per memory, no content.",
    "- Keep each file under 64 KiB and the index under 200 lines.",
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
      const content = typeof item.content === "string" ? item.content : "";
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
      const content = typeof item.content === "string" ? item.content : "";
      if (!isMemoryItemFileName(file)) return null;
      if (Buffer.byteLength(content, "utf8") > MEMORY_MAX_ITEM_BYTES) return null;
      appends.push({ file, content });
    }
  }

  let index;
  if (parsed.index !== undefined) {
    if (typeof parsed.index !== "string") return null;
    if (Buffer.byteLength(parsed.index, "utf8") > MEMORY_MAX_INDEX_BYTES) return null;
    index = parsed.index;
  }

  return { writes, appends, deletes, ...(index !== undefined ? { index } : {}) };
}

function isIndexOverBudget(content) {
  const trimmed = (content ?? "").trim();
  if (!trimmed) return false;
  return trimmed.split("\n").length > MEMORY_INDEX_MAX_LINES || trimmed.length > MEMORY_INDEX_MAX_CHARS;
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
    "Goals: merge duplicate/overlapping memories into canonical topic files, delete superseded or contradictory memories, normalize frontmatter, and tighten MEMORY.md to one concise pointer line per file.",
    "Do NOT invent new facts. Preserve confirmed user decisions and constraints.",
    "Return ONLY a JSON object with this shape (omit keys with no changes):",
    '{"writes":[{"file":"kebab-case.md","content":"..."}],"deletes":["duplicate.md"],"index":"- [Title](file.md) — hook\\n"}',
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
export function buildConsolidationRequest({
  providerId,
  modelId,
  index,
  manifest,
  system = CONSOLIDATION_SYSTEM_PROMPT,
  maxInputBytes = HOST_REQUEST_BUDGET_BYTES,
}) {
  const measure = (indexText, entries) =>
    utf8Bytes(
      JSON.stringify({
        providerId,
        modelId,
        system,
        prompt: buildConsolidationPrompt({ index: indexText, manifest: entries }),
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
  if (measure(indexText, entries) > maxInputBytes) {
    throw budgetError("prompt_too_large", "Consolidation prompt exceeds the host write budget");
  }

  return {
    request: {
      providerId,
      modelId,
      system,
      prompt: buildConsolidationPrompt({ index: indexText, manifest: entries }),
    },
    omittedFiles,
  };
}

/**
 * Split apply ops into `applyBatch` payloads that each stay inside the host write budget
 * (the host also caps the number of host writes per action call).
 */
export function chunkApplyWriteOps(
  ops,
  { maxInputBytes = HOST_REQUEST_BUDGET_BYTES, maxBatches = HOST_MAX_WRITES_PER_CALL } = {},
) {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw budgetError("invalid_params", "Expected non-empty ops array");
  }
  const baseBytes = utf8Bytes(JSON.stringify({ op: "applyBatch", ops: [] }));
  const opBytes = ops.map((op) => utf8Bytes(JSON.stringify(op)));
  const batches = [];
  let current = [];
  let used = baseBytes;
  for (let i = 0; i < ops.length; i += 1) {
    const extra = opBytes[i] + (current.length > 0 ? 1 : 0);
    if (baseBytes + opBytes[i] > maxInputBytes) {
      throw budgetError(
        "apply_too_large",
        `Memory item is too large to write in one request (${opBytes[i]} bytes)`,
      );
    }
    if (current.length > 0 && used + extra > maxInputBytes) {
      batches.push(current);
      current = [ops[i]];
      used = baseBytes + opBytes[i];
      continue;
    }
    current.push(ops[i]);
    used += extra;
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

/**
 * 纯函数构建整理变更预览：结合过期清理、模型合并提议与索引对账，生成结构化 diff 与
 * 带 `expectedSha256` / `expectedMissing` 乐观并发令牌的原子批写计划。零磁盘写入。
 */
export function buildConsolidationPreview({
  currentIndex,
  currentIndexSha256,
  currentFiles,
  expiryDays = 0,
  now = Date.now(),
  modelPatch = null,
  truncatedFiles = [],
  today,
}) {
  const todayStr = today ?? new Date(now).toISOString().slice(0, 10);
  const truncatedSet = new Set(truncatedFiles);
  const fileMap = new Map();
  for (const f of currentFiles) {
    const fileName = f.path.startsWith(`${MEMORY_DIR}/`) ? f.path.slice(MEMORY_DIR.length + 1) : f.path;
    if (!isMemoryItemFileName(fileName)) continue;
    fileMap.set(fileName, {
      fileName,
      path: `${MEMORY_DIR}/${fileName}`,
      content: f.content,
      sha256: f.sha256 ?? sha256Hex(f.content),
      mtimeMs: f.mtimeMs ?? now,
    });
  }

  const nextFiles = new Map([...fileMap.entries()].map(([k, v]) => [k, v.content]));
  const reasonByFile = new Map();

  for (const [fileName, entry] of fileMap.entries()) {
    const verdict = resolveMemoryExpiry({
      content: entry.content,
      mtimeMs: entry.mtimeMs,
      now,
      expiryDays,
    });
    if (verdict.expired) {
      nextFiles.delete(fileName);
      reasonByFile.set(fileName, verdict.reason === "expires" ? "expired" : "idle");
    }
  }

  if (modelPatch) {
    for (const del of modelPatch.deletes) {
      if (fileMap.has(del)) {
        nextFiles.delete(del);
        if (!reasonByFile.has(del)) reasonByFile.set(del, "merge");
      }
    }
    for (const write of modelPatch.writes) {
      if (truncatedSet.has(write.file)) continue;
      const normalized = normalizeMemoryItem(write.content, { fileName: write.file, today: todayStr });
      if (normalized.content !== fileMap.get(write.file)?.content) {
        nextFiles.set(write.file, normalized.content);
        reasonByFile.set(write.file, "merge");
      }
    }
    for (const append of modelPatch.appends) {
      const base = nextFiles.get(append.file) ?? "";
      const sep = base && !base.endsWith("\n") ? "\n" : "";
      const combined = `${base}${sep}${append.content}`;
      if (Buffer.byteLength(combined, "utf8") <= MEMORY_MAX_ITEM_BYTES) {
        nextFiles.set(append.file, combined);
        reasonByFile.set(append.file, "merge");
      }
    }
  }

  const allItemEntries = [...nextFiles.entries()].map(([fileName, content]) => ({ fileName, content }));
  const proposedBaseIndex =
    modelPatch?.index !== undefined && !isIndexOverBudget(modelPatch.index)
      ? modelPatch.index
      : currentIndex;
  const reconciled = buildReconciledIndexText({
    currentIndex: proposedBaseIndex ?? null,
    items: allItemEntries,
  });

  const changes = [];
  const ops = [];

  for (const fileName of new Set([...fileMap.keys(), ...nextFiles.keys()])) {
    const prev = fileMap.get(fileName);
    const next = nextFiles.get(fileName);
    const path = `${MEMORY_DIR}/${fileName}`;
    if (!prev && next !== undefined) {
      const op = { op: "write", path, content: next, expectedMissing: true };
      ops.push(op);
      changes.push({ kind: "add", path, fileName, reason: reasonByFile.get(fileName) ?? "merge", before: "", after: next, op });
    } else if (prev && next === undefined) {
      const op = { op: "delete", path, expectedSha256: prev.sha256 };
      ops.push(op);
      changes.push({ kind: "delete", path, fileName, reason: reasonByFile.get(fileName) ?? "expired", before: prev.content, after: "", op });
    } else if (prev && next !== undefined && prev.content !== next) {
      const op = { op: "write", path, content: next, expectedSha256: prev.sha256 };
      ops.push(op);
      changes.push({ kind: "update", path, fileName, reason: reasonByFile.get(fileName) ?? "normalize", before: prev.content, after: next, op });
    }
  }

  if (reconciled.indexText !== null && reconciled.indexText !== (currentIndex ?? null)) {
    const op =
      currentIndex !== null && currentIndex !== undefined && currentIndexSha256
        ? { op: "write", path: MEMORY_INDEX_PATH, content: reconciled.indexText, expectedSha256: currentIndexSha256 }
        : { op: "write", path: MEMORY_INDEX_PATH, content: reconciled.indexText, expectedMissing: true };
    ops.push(op);
    changes.push({
      kind: currentIndex !== null && currentIndex !== undefined ? "update" : "add",
      path: MEMORY_INDEX_PATH,
      fileName: "MEMORY.md",
      reason: "reconcile",
      before: currentIndex ?? "",
      after: reconciled.indexText,
      op,
    });
  }

  const summary = {
    additions: changes.filter((c) => c.kind === "add").length,
    updates: changes.filter((c) => c.kind === "update").length,
    deletions: changes.filter((c) => c.kind === "delete").length,
  };

  return {
    summary,
    changes,
    ops,
    generatedAt: now,
  };
}
