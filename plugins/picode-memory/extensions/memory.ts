import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getPluginGui } from "@picode/plugin-sdk";
import {
  formatIndexForPrompt,
  isMemoryFileName,
  isMemoryItemFileName,
  MEMORY_DEFAULT_EXPIRY_DAYS,
  MEMORY_DIR,
  MEMORY_INDEX_FILE,
  MEMORY_MAX_INDEX_BYTES,
  MEMORY_MAX_ITEM_BYTES,
  normalizeMemoryItem,
  sha256Hex,
  splitModelIdentifier,
} from "../src/memory-format.mjs";
import {
  buildExtractionRequest,
  buildManifestFromFiles,
  extractTurnsFromSessionBranch,
  parseMemoryPatch,
  shouldRunExtraction,
} from "../src/memory-extraction.mjs";

import { buildMemoryPlan, matchesVersion, memorySnapshot, planOps } from "../src/memory-plan.mjs";

const MEMORY_CAPSULE_SURFACE = "memory-capsule";
const MEMORY_CURSOR_CUSTOM_TYPE = "picode-memory-cursor";
const EXTRACTION_CHAIN_LIMIT = 3;
const MEMORY_REVIEW_ENTRY = "picode-memory-review";

const MEMORY_USAGE_RULES = [
  "This is your persistent workspace memory. Each memory is one Markdown file holding one fact.",
  "Write memories with the Write tool directly into this directory; it already exists.",
  "The plugin maintains MEMORY.md pointers. Do not edit the index or files in internal directories.",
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

async function atomicWriteUtf8(filePath: string, content: string, createOnly = false): Promise<void> {
  const tempPath = join(dirname(filePath), ".tmp-" + randomUUID());
  try {
    await writeFile(tempPath, content, { encoding: "utf8", flag: "wx" });
    if (createOnly) await link(tempPath, filePath);
    else await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function readVersion(path: string, maxBytes = MEMORY_MAX_ITEM_BYTES) {
  const st = await lstat(path).catch((err) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!st) return null;
  if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) throw new Error("Unreadable memory file: " + path);
  const raw = await readFile(path);
  const content = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(raw);
  if (raw.length > maxBytes || raw.includes(0)) throw new Error("Invalid memory file: " + path);
  return { content, bytes: raw.length, mtimeMs: st.mtimeMs, sha256: sha256Hex(content) };
}

async function diskSnapshot(root: string) {
  await assertMemoryRootTrusted(root); // failure is not an empty directory
  const entries = await readdir(root, { withFileTypes: true });
  const files = [], skipped = [], missing = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!isMemoryFileName(name)) continue;
    const path = MEMORY_DIR + "/" + name;
    try {
      const f = await readVersion(join(root, name), name === MEMORY_INDEX_FILE ? MEMORY_MAX_INDEX_BYTES : MEMORY_MAX_ITEM_BYTES);
      if (f) files.push({ ...f, path });
      else missing.push(path);
    } catch { skipped.push({ path, reason: "unreadable" }); }
  }
  return memorySnapshot({ files, skipped, missing });
}

// Called under the workspace lock, using the snapshot taken BEFORE model completion.
async function commitOnDisk(root: string, plan: ReturnType<typeof buildMemoryPlan>) {
  const ops = planOps(plan);
  await assertMemoryRootTrusted(root);
  if (ops.some(op => op.path.startsWith(MEMORY_DIR + "/.expired/"))) {
    const dir = join(root, ".expired");
    await mkdir(dir, { recursive: true });
    await assertMemoryRootTrusted(dir);
  }
  const diskPath = (p: string) => join(root, p.slice(MEMORY_DIR.length + 1));
  const existingArchives = new Set<string>();
  for (const op of ops) {
    const current = await readVersion(diskPath(op.path));
    if (op.path.startsWith(MEMORY_DIR + "/.expired/") && current?.sha256 === sha256Hex(op.content)) {
      existingArchives.add(op.path);
    } else if (!matchesVersion(op, current?.sha256 ?? null)) {
      throw Object.assign(new Error("Changed during extraction: " + op.path), { code: "conflict" });
    }
  }
  for (const op of ops) {
    if (existingArchives.has(op.path)) continue;
    if (op.op === "write") await atomicWriteUtf8(diskPath(op.path), op.content, op.expectedMissing === true);
    else await rm(diskPath(op.path));
  }
  return plan.changes.length;
}

async function reconcileIndexOnDisk(root: string) {
  const snapshot = await diskSnapshot(root);
  if (!snapshot.complete) return;
  const plan = buildMemoryPlan({ snapshot });
  await commitOnDisk(root, plan);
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

function readRestoredCursor(branch: unknown[]): { lastEntryId: string; offset?: number } | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i] as Record<string, unknown> | undefined;
    if (entry?.type === "custom" && entry.customType === MEMORY_CURSOR_CUSTOM_TYPE) {
      const data = entry.data as Record<string, unknown> | undefined;
      if (typeof data?.lastEntryId === "string" && data.lastEntryId) {
        const offset = data.offset;
        return { lastEntryId: data.lastEntryId, ...(typeof offset === "number" && Number.isSafeInteger(offset) && offset > 0 ? { offset } : {}) };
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

  let cursor: ReturnType<typeof readRestoredCursor>;
  let sessionGeneration = 0;
  let turnsSinceExtraction = 0;
  let lastExtractionAt = 0;
  let extracting = false;
  let extractionChain = 0;
  let reviewRequired = false;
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
    const generation = sessionGeneration;
    const cfg = await gui.readConfig().catch(() => null);
    if (generation !== sessionGeneration || extracting || (!force && reviewRequired) || cfg?.values?.enabled !== true) return { ok: false, applied: 0 };
    if (!force && cfg?.values?.autoExtract === false) return { ok: false, applied: 0 };

    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    cursor ??= readRestoredCursor(branch);

    const extracted = extractTurnsFromSessionBranch(branch, {
      afterEntryId: cursor?.lastEntryId,
      afterOffset: cursor?.offset,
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
      const snapshot = await gui.withWorkspaceFileLock(async () => {
        await mkdir(memoryRoot, { recursive: true });
        return diskSnapshot(memoryRoot);
      });
      if (!snapshot.complete) throw new Error("Incomplete memory snapshot");
      const { request, visibility } = buildExtractionRequest({
        providerId, modelId, transcript: extracted.transcript, index: snapshot.index?.content ?? null,
        manifest: buildManifestFromFiles(snapshot.items),
      });
      const response = await gui.completeModel(request);
      const live = await gui.readConfig().catch(() => null);
      if (generation !== sessionGeneration || live?.values?.enabled !== true || (!force && live.values.autoExtract === false)) return { ok: false, applied: 0 };
      const patch = parseMemoryPatch(response.text);
      if (!patch) throw new Error("Invalid extraction output");
      const plan = buildMemoryPlan({
        snapshot, patch, visibility, automatic: true, archiveExpired: true,
        expiryDays: live.values.expiryDays ?? MEMORY_DEFAULT_EXPIRY_DAYS,
      });
      if (plan.skipped.length) throw new Error("Model proposed changes outside its input");
      if (plan.changes.length) {
        // If the process dies between a write and the cursor commit, the next
        // session must not replay an append from this transcript automatically.
        reviewRequired = true;
        pi.appendEntry(MEMORY_REVIEW_ENTRY, { through: extracted.coveredUntilEntryId });
        totalApplied = await gui.withWorkspaceFileLock(() => {
          if (generation !== sessionGeneration) throw new Error("Session closed");
          return commitOnDisk(memoryRoot, plan);
        });
      }
      if (generation !== sessionGeneration) return { ok: false, applied: 0 };
      if (extracted.coveredUntilEntryId) {
        const next = { lastEntryId: extracted.coveredUntilEntryId, ...(extracted.nextOffset ? { offset: extracted.nextOffset } : {}) };
        pi.appendEntry(MEMORY_CURSOR_CUSTOM_TYPE, next);
        cursor = next;
        reviewRequired = false;
        continueChain = extracted.truncated && extractionChain < EXTRACTION_CHAIN_LIMIT;
      }

      if (totalApplied > 0) {
        badge = `+${totalApplied}`;
        badgeTone = "success";
        summaryText = {
          $i18n: {
            "en-US": "Updated {count} memory changes",
            "zh-CN": "已更新 {count} 项记忆变更",
          },
          params: { count: totalApplied },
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
    } catch (error) {
      badge = "";
      badgeTone = "neutral";
      const conflict = (error as { code?: string })?.code === "conflict";
      if (reviewRequired) gui.invalidateWorkspace();
      summaryText = {
        $i18n: {
          "en-US": conflict ? "Memory changed; review it before retrying /memory." : reviewRequired ? "Write result uncertain. Review files before retrying /memory." : "Memory extraction not completed.",
          "zh-CN": conflict ? "记忆发生冲突，请检查后再运行 /memory。" : reviewRequired ? "写入结果待核对，请检查后再运行 /memory。" : "记忆抽取未完成。",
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
    const branch = ctx?.sessionManager?.getBranch?.() ?? [];
    sessionGeneration++;
    cursor = readRestoredCursor(branch);
    reviewRequired = branch.findLast((e: any) => e.type === "custom" && [MEMORY_REVIEW_ENTRY, MEMORY_CURSOR_CUSTOM_TYPE].includes(e.customType))?.customType === MEMORY_REVIEW_ENTRY;
    turnsSinceExtraction = 0;
    lastExtractionAt = Date.now();
    publishCapsule();
  });

  pi.on("before_agent_start", async (event, ctx) => {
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
    const indexContent = await assertMemoryRootTrusted(memoryRoot)
      .then(() => readVersion(join(memoryRoot, MEMORY_INDEX_FILE), MEMORY_MAX_INDEX_BYTES)).then(f => f?.content ?? null).catch(() => null);
    sections.workspace_memory = buildMemorySection(memoryRoot, indexContent);
  });

  pi.on("tool_result", (event, ctx) => {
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

    return gui
      .readConfig()
      .then(async (cfg) => {
        if (cfg?.values?.enabled !== true) return;
        let updated = false;
        await gui.withWorkspaceFileLock(async () => {
          await assertMemoryRootTrusted(memoryRoot);
          if (isMemoryItemFileName(fileName)) {
            const file = await readVersion(absTarget);
            if (file) {
              const raw = file.content;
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
    turnsSinceExtraction += 1;
    void runExtraction(ctx, { force: false });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    sessionGeneration++;
    if (!ctx?.cwd) return;
    const cfg = await gui.readConfig().catch(() => null);
    if (cfg?.values?.enabled !== true) return;
    const memoryRoot = join(ctx.cwd, MEMORY_DIR);
    const expiryDays =
      typeof cfg.values.expiryDays === "number" && Number.isFinite(cfg.values.expiryDays)
        ? Math.max(0, Math.floor(cfg.values.expiryDays))
        : MEMORY_DEFAULT_EXPIRY_DAYS;
    await gui.withWorkspaceFileLock(async () => {
      const snapshot = await diskSnapshot(memoryRoot);
      const plan = buildMemoryPlan({ snapshot, expiryDays, archiveExpired: true });
      if (await commitOnDisk(memoryRoot, plan)) gui.invalidateWorkspace();
    }).catch(() => undefined);
  });

  pi.registerCommand?.("memory", {
    description: "Extract durable facts from the current session into workspace memory",
    handler: async (_args, ctx) => {
      const res = await runExtraction(ctx, { force: true });
      if (ctx?.ui?.notify) {
        ctx.ui.notify(
          !res.ok ? "Extraction not completed. Review the project memory before retrying." : res.applied > 0
            ? `Extracted ${res.applied} memory update(s).`
            : "No new durable memories extracted from recent turns.",
          res.ok ? "info" : "warning",
        );
      }
    },
  });
}
