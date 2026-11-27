import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getPluginGui } from "@picode/plugin-sdk";
import {
  buildReconciledIndexText,
  formatIndexForPrompt,
  isMemoryFileName,
  isMemoryItemFileName,
  MEMORY_DEFAULT_EXPIRY_DAYS,
  MEMORY_DIR,
  MEMORY_INDEX_FILE,
  MEMORY_INDEX_MAX_CHARS,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_MAX_INDEX_BYTES,
  MEMORY_MAX_ITEM_BYTES,
  normalizeMemoryItem,
  resolveMemoryExpiry,
  splitModelIdentifier,
} from "../src/memory-format.mjs";
import {
  buildExtractionPrompt,
  buildManifestFromFiles,
  EXTRACTION_MIN_INTERVAL_MS,
  EXTRACTION_MIN_TURNS,
  extractTurnsFromSessionBranch,
  parseMemoryPatch,
  shouldRunExtraction,
} from "../src/memory-extraction.mjs";

const MEMORY_CAPSULE_SURFACE = "memory-capsule";
const MEMORY_CURSOR_CUSTOM_TYPE = "picode-memory-cursor";
const EXTRACTION_CHAIN_LIMIT = 3;
const INDEX_READ_MAX_BYTES = 1024 * 1024;

const MEMORY_USAGE_RULES = [
  "This is your persistent workspace memory. Each memory is one Markdown file holding one fact.",
  "Write memories with the Write tool directly into this directory; it already exists.",
  "After writing a file, add one pointer line to `MEMORY.md`: `- [Title](file.md) — hook`.",
  "`MEMORY.md` is an index only. Keep one line per memory and never put memory content there.",
  "Check existing files before adding a duplicate; update or delete memories that turn out to be wrong.",
  "Do not save what the repository already records (code structure, past fixes, git history, AGENTS.md).",
].join("\n");

function normalizeCompare(p: string): string {
  const res = resolve(p);
  return process.platform === "win32" ? res.toLowerCase() : res;
}

async function assertMemoryRootTrusted(memoryRoot: string): Promise<void> {
  const st = await lstat(memoryRoot);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`Untrusted memory root: ${memoryRoot}`);
  }
  const realRoot = await realpath(memoryRoot);
  if (normalizeCompare(realRoot) !== normalizeCompare(memoryRoot)) {
    throw new Error(`Memory root escapes workspace: ${memoryRoot}`);
  }
}

async function atomicWriteUtf8(filePath: string, content: string): Promise<void> {
  const parent = dirname(filePath);
  await mkdir(parent, { recursive: true });
  const tempPath = join(parent, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readTrustedIndex(memoryRoot: string): Promise<string | null> {
  try {
    await assertMemoryRootTrusted(memoryRoot);
    const indexPath = join(memoryRoot, MEMORY_INDEX_FILE);
    const st = await lstat(indexPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > INDEX_READ_MAX_BYTES) return null;
    return await readFile(indexPath, "utf8");
  } catch {
    return null;
  }
}

async function readTrustedMemoryItems(
  memoryRoot: string,
): Promise<Array<{ fileName: string; path: string; content: string; bytes: number; mtimeMs: number }>> {
  let entries;
  try {
    await assertMemoryRootTrusted(memoryRoot);
    entries = await readdir(memoryRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !isMemoryItemFileName(entry.name)) continue;
    const full = join(memoryRoot, entry.name);
    const st = await lstat(full).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size > MEMORY_MAX_ITEM_BYTES) continue;
    const content = await readFile(full, "utf8").catch(() => null);
    if (content === null) continue;
    items.push({
      fileName: entry.name,
      path: `${MEMORY_DIR}/${entry.name}`,
      content,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
    });
  }
  return items;
}

async function reconcileIndexOnDisk(memoryRoot: string): Promise<string | null> {
  const indexPath = join(memoryRoot, MEMORY_INDEX_FILE);
  const existing = await lstat(indexPath).catch(() => null);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) return null;
  const currentIndex = existing ? await readFile(indexPath, "utf8").catch(() => null) : null;
  const items = await readTrustedMemoryItems(memoryRoot);
  const res = buildReconciledIndexText({ currentIndex, items });
  if (res.indexText === null) return null;
  if (res.changed) await atomicWriteUtf8(indexPath, res.indexText);
  return res.indexText;
}

function isIndexOverBudget(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  return trimmed.split("\n").length > MEMORY_INDEX_MAX_LINES || trimmed.length > MEMORY_INDEX_MAX_CHARS;
}

async function applyExtractionPatchOnDisk(
  memoryRoot: string,
  patch: ReturnType<typeof parseMemoryPatch>,
  options: { expectedIndex?: string | null; truncatedFiles?: readonly string[] } = {},
): Promise<{ applied: number; skipped: string[] }> {
  if (!patch) return { applied: 0, skipped: [] };
  await mkdir(memoryRoot, { recursive: true });
  await assertMemoryRootTrusted(memoryRoot);
  const skipped: string[] = [];
  let applied = 0;
  const truncated = new Set(options.truncatedFiles ?? []);

  for (const w of patch.writes) {
    if (truncated.has(w.file)) {
      skipped.push(`write:${w.file}`);
      continue;
    }
    const normalized = normalizeMemoryItem(w.content, { fileName: w.file });
    await atomicWriteUtf8(join(memoryRoot, w.file), normalized.content);
    applied += 1;
  }

  for (const a of patch.appends) {
    const filePath = join(memoryRoot, a.file);
    const st = await lstat(filePath).catch(() => null);
    if (st && (st.isSymbolicLink() || !st.isFile())) {
      skipped.push(`append:${a.file}`);
      continue;
    }
    const existing = st ? await readFile(filePath, "utf8").catch(() => "") : "";
    const sepChar = existing && !existing.endsWith("\n") ? "\n" : "";
    const next = `${existing}${sepChar}${a.content}`;
    if (Buffer.byteLength(next, "utf8") > MEMORY_MAX_ITEM_BYTES) {
      skipped.push(`append:${a.file}`);
      continue;
    }
    await atomicWriteUtf8(filePath, next);
    applied += 1;
  }

  for (const d of patch.deletes) {
    const filePath = join(memoryRoot, d);
    const st = await lstat(filePath).catch(() => null);
    if (st && st.isFile() && !st.isSymbolicLink()) {
      await rm(filePath, { force: true });
      applied += 1;
    }
  }

  const proposedIndex =
    patch.index !== undefined &&
    !isIndexOverBudget(patch.index) &&
    Buffer.byteLength(patch.index, "utf8") <= MEMORY_MAX_INDEX_BYTES
      ? patch.index
      : undefined;

  if (proposedIndex !== undefined) {
    if (options.expectedIndex !== undefined) {
      const current = await readTrustedIndex(memoryRoot);
      if (current !== options.expectedIndex) {
        await reconcileIndexOnDisk(memoryRoot);
        return { applied, skipped };
      }
    }
    await atomicWriteUtf8(join(memoryRoot, MEMORY_INDEX_FILE), proposedIndex);
    applied += 1;
  }

  await reconcileIndexOnDisk(memoryRoot);
  return { applied, skipped };
}

async function pruneExpiredOnDisk(
  memoryRoot: string,
  expiryDays: number,
  now = Date.now(),
): Promise<string[]> {
  const items = await readTrustedMemoryItems(memoryRoot);
  if (items.length === 0) return [];
  const removed: string[] = [];
  for (const item of items) {
    const verdict = resolveMemoryExpiry({
      content: item.content,
      mtimeMs: item.mtimeMs,
      now,
      expiryDays,
    });
    if (!verdict.expired) continue;
    const expiredDir = join(memoryRoot, ".expired");
    await mkdir(expiredDir, { recursive: true });
    let dest = join(expiredDir, item.fileName);
    const exists = await lstat(dest).then(
      () => true,
      () => false,
    );
    if (exists) dest = join(expiredDir, `${item.fileName.slice(0, -3)}-${now}.md`);
    await rename(join(memoryRoot, item.fileName), dest).catch(() => undefined);
    removed.push(item.fileName);
  }
  if (removed.length > 0) await reconcileIndexOnDisk(memoryRoot);
  return removed;
}

function buildMemorySection(memoryRoot: string, indexContent: string | null): string {
  const formatted = indexContent ? formatIndexForPrompt(indexContent) : "";
  return [
    `You have a persistent file-based workspace memory at \`${memoryRoot}/\`.`,
    MEMORY_USAGE_RULES,
    formatted
      ? `Contents of MEMORY.md (loaded every session):\n${formatted}`
      : "MEMORY.md is empty, unreadable, or too large. New memories will appear here.",
  ].join("\n\n");
}

function readRestoredCursor(branch: unknown[]): string | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i] as Record<string, unknown> | undefined;
    if (entry?.type === "custom" && entry.customType === MEMORY_CURSOR_CUSTOM_TYPE) {
      const data = entry.data as Record<string, unknown> | undefined;
      if (typeof data?.lastEntryId === "string" && data.lastEntryId) {
        return data.lastEntryId;
      }
    }
  }
  return undefined;
}

export default function registerMemoryExtension(pi: {
  on: (event: string, handler: (...args: any[]) => any) => void;
  registerCommand?: (name: string, def: { description: string; handler: (args: string, ctx: any) => any }) => void;
  appendEntry: (customType: string, data?: unknown) => void;
}) {
  const gui = getPluginGui(pi);
  if (!gui) return;

  let cursorEntryId: string | undefined;
  let turnsSinceExtraction = 0;
  let lastExtractionAt = 0;
  let extracting = false;
  let extractionChain = 0;
  let latestCtx: any = null;
  let badge = "";
  let badgeTone: "neutral" | "info" | "success" = "neutral";
  let summaryText: unknown = "";

  const publishCapsule = () => {
    gui.publishState(MEMORY_CAPSULE_SURFACE, {
      hasCapsuleInfo: Boolean(extracting || summaryText),
      badge: extracting ? "..." : badge,
      badgeText: extracting ? "..." : badge,
      badgeTone: extracting ? "info" : badgeTone,
      summaryText,
      extracting,
    });
  };

  async function runExtraction(ctx: any, { force = false }: { force?: boolean } = {}) {
    if (!ctx?.cwd || extracting) return { ok: false, applied: 0 };
    const cfg = await gui.readConfig().catch(() => null);
    if (cfg?.values?.enabled !== true) return { ok: false, applied: 0 };
    if (!force && cfg?.values?.autoExtract === false) return { ok: false, applied: 0 };

    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    if (cursorEntryId === undefined) {
      cursorEntryId = readRestoredCursor(branch);
    }

    const extracted = extractTurnsFromSessionBranch(branch, {
      afterEntryId: cursorEntryId,
      workspacePath: ctx.cwd,
    });
    if (!extracted.transcript.trim()) return { ok: true, applied: 0 };
    if (!force && extracted.directWriteInLastTurn) return { ok: true, applied: 0 };
    if (!extracted.hasEligibleUserProse) return { ok: true, applied: 0 };

    if (
      !force &&
      !shouldRunExtraction({
        turnsSinceLast: turnsSinceExtraction,
        elapsedMs: Date.now() - lastExtractionAt,
      })
    ) {
      return { ok: true, applied: 0 };
    }

    const modelSpec = splitModelIdentifier(String(cfg.values.extractModel ?? ""));
    const sessionModel = ctx.model;
    const availableModels = ctx.modelRegistry?.getAvailable?.() ?? [];
    const usableOverride =
      modelSpec &&
      (availableModels.length === 0 ||
        availableModels.some(
          (m: any) => m.provider === modelSpec.providerId && m.id === modelSpec.modelId,
        ))
        ? modelSpec
        : null;
    const providerId = usableOverride?.providerId ?? sessionModel?.provider;
    const modelId = usableOverride?.modelId ?? sessionModel?.id;
    if (!providerId || !modelId) return { ok: false, applied: 0 };

    if (!force) extractionChain = 0;
    turnsSinceExtraction = 0;
    lastExtractionAt = Date.now();
    extracting = true;
    summaryText = { $i18n: { "en-US": "Extracting memories…", "zh-CN": "正在抽取项目记忆…" } };
    publishCapsule();

    const memoryRoot = join(ctx.cwd, MEMORY_DIR);
    let continueChain = false;
    let totalApplied = 0;

    try {
      await gui.withWorkspaceFileLock(async () => {
        await mkdir(memoryRoot, { recursive: true });
        await reconcileIndexOnDisk(memoryRoot).catch(() => null);
      });
      const [index, items] = await Promise.all([
        readTrustedIndex(memoryRoot),
        readTrustedMemoryItems(memoryRoot),
      ]);
      const manifest = buildManifestFromFiles(items);
      const prompt = buildExtractionPrompt({
        transcript: extracted.transcript,
        index,
        manifest,
      });

      const response = await gui.completeModel({
        providerId,
        modelId,
        system: "You maintain persistent workspace memory. Return only the requested JSON.",
        prompt,
      });
      const patch = parseMemoryPatch(response.text);
      if (!patch) return { ok: false, applied: 0 };

      let patchResult = { applied: 0, skipped: [] as string[] };
      await gui.withWorkspaceFileLock(async () => {
        patchResult = await applyExtractionPatchOnDisk(memoryRoot, patch, {
          expectedIndex: index,
          truncatedFiles: manifest.filter((m) => m.truncated).map((m) => m.name),
        });
        const expiryDays =
          typeof cfg.values.expiryDays === "number" && Number.isFinite(cfg.values.expiryDays)
            ? Math.max(0, Math.floor(cfg.values.expiryDays))
            : MEMORY_DEFAULT_EXPIRY_DAYS;
        await pruneExpiredOnDisk(memoryRoot, expiryDays);
      });

      totalApplied = patchResult.applied;
      if (patchResult.applied > 0 || patchResult.skipped.length === 0) {
        if (extracted.coveredUntilEntryId && extracted.coveredUntilEntryId !== cursorEntryId) {
          cursorEntryId = extracted.coveredUntilEntryId;
          pi.appendEntry(MEMORY_CURSOR_CUSTOM_TYPE, { lastEntryId: cursorEntryId });
          if (extracted.truncated && extractionChain < EXTRACTION_CHAIN_LIMIT) {
            continueChain = true;
          }
        }
      }

      if (patchResult.applied > 0) {
        badge = `+${patchResult.applied}`;
        badgeTone = "success";
        summaryText = {
          $i18n: {
            "en-US": "Updated {count} memory changes",
            "zh-CN": "已更新 {count} 项记忆变更",
          },
          params: { count: patchResult.applied },
        };
        gui.invalidateWorkspace();
      } else {
        badge = "";
        badgeTone = "neutral";
        summaryText = {
          $i18n: {
            "en-US": "No new durable facts found",
            "zh-CN": "本轮没有新的持久记忆",
          },
        };
      }
      return { ok: true, applied: totalApplied };
    } catch {
      summaryText = {
        $i18n: {
          "en-US": "Memory extraction skipped",
          "zh-CN": "记忆抽取未完成",
        },
      };
      return { ok: false, applied: 0 };
    } finally {
      extracting = false;
      publishCapsule();
      if (continueChain) {
        extractionChain += 1;
        void runExtraction(ctx, { force: true });
      } else {
        extractionChain = 0;
      }
    }
  }

  pi.on("session_start", (_event, ctx) => {
    latestCtx = ctx;
    cursorEntryId = readRestoredCursor(ctx?.sessionManager?.getBranch?.() ?? []);
    turnsSinceExtraction = 0;
    lastExtractionAt = Date.now();
    publishCapsule();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    latestCtx = ctx;
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;
    const cfg = await gui.readConfig().catch(() => null);
    if (cfg?.values?.enabled !== true) {
      delete sections.workspace_memory;
      return;
    }
    const memoryRoot = join(ctx.cwd, MEMORY_DIR);
    await gui.withWorkspaceFileLock(async () => {
      await mkdir(memoryRoot, { recursive: true });
    }).catch(() => undefined);
    const indexContent = await readTrustedIndex(memoryRoot);
    sections.workspace_memory = buildMemorySection(memoryRoot, indexContent);
  });

  pi.on("tool_result", (event, ctx) => {
    latestCtx = ctx;
    if (event.isError || !ctx?.cwd) return;
    const tool = typeof event.toolName === "string" ? event.toolName.toLowerCase() : "";
    if (tool !== "write" && tool !== "edit") return;
    const input = event.input && typeof event.input === "object" ? event.input : {};
    const rawTarget = String(input.path ?? input.file_path ?? "").trim();
    if (!rawTarget) return;

    const absTarget = isAbsolute(rawTarget) ? rawTarget : resolve(ctx.cwd, rawTarget);
    const memoryRoot = join(ctx.cwd, MEMORY_DIR);
    const rel = relative(memoryRoot, absTarget);
    if (!rel || rel.startsWith("..") || rel.includes(sep) || isAbsolute(rel)) return;
    const fileName = basename(absTarget);
    if (!isMemoryFileName(fileName)) return;

    void gui
      .readConfig()
      .then(async (cfg) => {
        if (cfg?.values?.enabled !== true) return;
        let updated = false;
        await gui.withWorkspaceFileLock(async () => {
          await assertMemoryRootTrusted(memoryRoot);
          if (isMemoryItemFileName(fileName)) {
            const st = await lstat(absTarget).catch(() => null);
            if (st && st.isFile() && !st.isSymbolicLink()) {
              const raw = await readFile(absTarget, "utf8");
              const normalized = normalizeMemoryItem(raw, { fileName });
              if (normalized.changed) {
                await atomicWriteUtf8(absTarget, normalized.content);
                updated = true;
              }
            }
          }
          await reconcileIndexOnDisk(memoryRoot);
        });
        badge = updated ? "+1" : badge;
        if (updated) badgeTone = "success";
        summaryText = {
          $i18n: { "en-US": "Updated {file}", "zh-CN": "已更新 {file}" },
          params: { file: fileName },
        };
        publishCapsule();
        gui.invalidateWorkspace();
      })
      .catch(() => undefined);
  });

  pi.on("agent_end", (_event, ctx) => {
    latestCtx = ctx;
    turnsSinceExtraction += 1;
    void runExtraction(ctx, { force: false });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    latestCtx = ctx;
    if (!ctx?.cwd) return;
    const cfg = await gui.readConfig().catch(() => null);
    if (cfg?.values?.enabled !== true) return;
    const memoryRoot = join(ctx.cwd, MEMORY_DIR);
    const expiryDays =
      typeof cfg.values.expiryDays === "number" && Number.isFinite(cfg.values.expiryDays)
        ? Math.max(0, Math.floor(cfg.values.expiryDays))
        : MEMORY_DEFAULT_EXPIRY_DAYS;
    await gui.withWorkspaceFileLock(async () => {
      const removed = await pruneExpiredOnDisk(memoryRoot, expiryDays).catch(() => []);
      if (removed.length > 0) gui.invalidateWorkspace();
    }).catch(() => undefined);
  });

  pi.registerCommand?.("memory", {
    description: "Extract durable facts from the current session into workspace memory",
    handler: async (_args, ctx) => {
      latestCtx = ctx;
      const res = await runExtraction(ctx, { force: true });
      if (ctx?.ui?.notify) {
        ctx.ui.notify(
          res.applied > 0
            ? `Extracted ${res.applied} memory update(s).`
            : "No new durable memories extracted from recent turns.",
          "info",
        );
      }
    },
  });

  gui.onCall("extractNow", async () => {
    if (!latestCtx) return { ok: false, applied: 0 };
    return runExtraction(latestCtx, { force: true });
  });
}
