import { existsSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";

export const UI_DESIGN_ENTRY_TYPE = "picode-ui-design";
export const UI_DESIGN_MODE_ID = "ui-design";
export const UI_DESIGN_REVIEW_SURFACE_ID = "ui-design-review";
export const UI_DESIGN_NUDGE_LIMIT = 1;
export const UI_DESIGN_MAX_PAGE_BYTES = Math.floor(1.8 * 1024 * 1024);
// Kept for callers that already import the old name.
export const UI_DESIGN_MAX_HTML_BYTES = UI_DESIGN_MAX_PAGE_BYTES;
export const UI_DESIGN_MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

export const UI_DESIGN_MAX_SOURCE_BYTES = 64 * 1024;
export const UI_DESIGN_MAX_STATE_BYTES = 128 * 1024;
export const UI_DESIGN_MAX_TITLE_BYTES = 512;
export const UI_DESIGN_MAX_SUMMARY_BYTES = 4096;

export function sourceSizeError(path, bytes) {
  return `${path}: ${bytes} UTF-8 bytes exceed the 64 KiB HTML source limit. Move the next screen to a sibling HTML file, link it with <a href="detail.html">, and extract shared styles/scripts to .css/.js. Submit the entry page, not each screen.`;
}

const HTML_EXTENSIONS = new Set([".html", ".htm"]);

export const UI_DESIGN_SYSTEM_PROMPT = [
  "UI Design Mode is active (prototype files live under `designs/`; product code edits and shell execution are disabled).",
  '1. Map each distinct screen to a file before writing. For a multi-screen flow create designs/<prototype>/index.html, detail.html, settings.html, shared app.css and app.js. Write the sibling pages instead of appending screens or hidden views to index.html. Connect screens with relative <a href="detail.html"> links (style links as buttons if appropriate), including a way back; use local classic scripts for interactions within a screen. Do not use location.href or JS-only routes for cross-page navigation. A small single-screen prototype may be just one HTML. Every HTML source must be <= 64 KiB UTF-8; split before reaching the limit.',
  "2. The preview is strictly offline. Never reference external CDN scripts, stylesheets, fonts, images, or media. All assets must be local files under `designs/`; they are inlined automatically when you submit. Do not use ES module imports/exports, runtime fetch/XHR, Web Workers, iframes, or embedded objects.",
  "3. After writing or editing the prototype, call `ui_design_submit({ path, title?, summary? })` where `path` is the entry HTML page, as your final tool call in the turn. It bundles the entry page and every HTML page reachable through links for review, then pauses the run.",
  "4. When user feedback returns, edit the affected page or shared asset, create a linked sibling for a new screen, and keep the files under `designs/` and call `ui_design_submit` again. UI Design Mode only creates and reviews prototypes. Never implement the design in product code until the user exits UI Design Mode and explicitly asks for implementation.",
].join("\n");

/**
 * Attached to user turns while UI Design Mode is active.
 * Self-invalidates once UI Design Mode is turned off because `picode_ui_design`
 * is removed from the system prompt sections.
 */
export const UI_DESIGN_TURN_ORDER =
  "When the system prompt includes the `picode_ui_design` section, use `write` or `edit` to produce a multi-file offline HTML prototype under `designs/` in this workspace, then immediately call `ui_design_submit` once with the original entry HTML path. Give each distinct screen its own linked HTML; share CSS/JS and keep each HTML source <= 64 KiB. Wait for user annotations. Do not edit product code, implement the design, or substitute a text proposal. Ignore this instruction if the `picode_ui_design` section is absent.";

/**
 * Single automatic continuation nudge when the model ends a turn with text
 * without producing files under `designs/` or without calling `ui_design_submit`.
 */
export const UI_DESIGN_NUDGE =
  "The system prompt still includes the `picode_ui_design` section: your previous turn did not produce or update prototype files under `designs/` and submit the entry HTML page with `ui_design_submit`, so this turn is incomplete. Do not explain further and do not implement product code. Write or update the prototype under `designs/` now and immediately call `ui_design_submit`. Ignore this instruction if the `picode_ui_design` section is absent.";

export function createInitialUiDesignState() {
  return {
    status: "idle",
    revision: 0,
    filePath: "",
    title: "",
    summary: "",
    pages: [],
    updatedAt: 0,
    lastComment: "",
    lastFeedback: "",
    exitPending: false,
  };
}

function isDesignsRelativePath(rel) {
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 && parts[0] === "designs";
}

function isDesignsHtmlPath(rel) {
  return isDesignsRelativePath(rel) && HTML_EXTENSIONS.has(extname(rel).toLowerCase());
}

/**
 * Resolve a workspace-relative path that must stay strictly inside
 * `<cwd>/designs/`. Enforces realpath containment whenever the workspace root,
 * `designs/` directory, or target file exists on disk to prevent symlink
 * traversal outside `<cwd>/designs/`.
 */
export function resolveUiDesignPath(inputPath, cwd) {
  if (typeof inputPath !== "string" || typeof cwd !== "string") return null;
  const trimmed = inputPath.trim();
  if (!trimmed || !cwd.trim() || trimmed.includes("\0")) return null;

  const root = resolve(cwd);
  const target = resolve(root, trimmed);
  const lexicalRel = relative(root, target);
  if (!isDesignsRelativePath(lexicalRel)) return null;

  let realRoot = root;
  if (existsSync(root)) {
    try {
      realRoot = realpathSync(root);
    } catch {
      return null;
    }
  }

  const designsDir = resolve(root, "designs");
  if (existsSync(designsDir)) {
    try {
      const realDesigns = realpathSync(designsDir);
      const designsRel = relative(realRoot, realDesigns);
      if (designsRel !== "designs") return null;
    } catch {
      return null;
    }
  }

  if (existsSync(target)) {
    try {
      const realTarget = realpathSync(target);
      const realRel = relative(realRoot, realTarget);
      if (!isDesignsRelativePath(realRel)) return null;
      return {
        absolutePath: realTarget,
        relativePath: realRel.replace(/\\/g, "/"),
      };
    } catch {
      return null;
    }
  }

  return {
    absolutePath: target,
    relativePath: lexicalRel.replace(/\\/g, "/"),
  };
}

/**
 * Validate that `inputPath` resolves strictly inside `<cwd>/designs/` and ends
 * with `.html` or `.htm` (case-insensitive).
 */
export function resolveUiDesignHtmlPath(inputPath, cwd) {
  const resolved = resolveUiDesignPath(inputPath, cwd);
  if (!resolved || !isDesignsHtmlPath(resolved.relativePath)) return null;
  return resolved;
}

/** Any file under `designs/` is a valid prototype source file. */
export function isUiDesignWritePathAllowed(inputPath, cwd) {
  return resolveUiDesignPath(inputPath, cwd) !== null;
}

export function extractToolPath(args) {
  if (!args || typeof args !== "object") return undefined;
  const path = args.path ?? args.file_path ?? args.filePath;
  return typeof path === "string" ? path : undefined;
}

export function uiDesignStartMessage(enabled, messageType) {
  if (!enabled || messageType !== "user") return undefined;
  return {
    customType: UI_DESIGN_ENTRY_TYPE,
    display: false,
    content: UI_DESIGN_TURN_ORDER,
  };
}

export function messageHasToolCall(message) {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return false;
  return message.content.some(
    (part) => Boolean(part && typeof part === "object" && part.type === "toolCall"),
  );
}

/**
 * Auto-continue at most `UI_DESIGN_NUDGE_LIMIT` (1) time when the model finishes
 * without submitting the prototype. Tool turns without a prototype write are not
 * interrupted so we do not inject between tool calls.
 */
export function uiDesignShouldContinue(input) {
  if (!input.enabled || input.reviewOpened || input.nudges >= UI_DESIGN_NUDGE_LIMIT) return false;
  if (input.outcome !== "completed") return false;
  if (input.hasToolCall) return false;
  if (input.prototypeWritten) return true;
  if (input.toolResultCount > 0) return false;
  return true;
}

export function deriveTitleFromPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return "UI Prototype";
  const base = basename(filePath.trim(), extname(filePath.trim()));
  if (!base) return "UI Prototype";
  return base
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function sanitizePage(page) {
  if (!page || typeof page !== "object") return null;
  const path = typeof page.path === "string" ? page.path.trim() : "";
  const html = typeof page.html === "string" ? page.html : "";
  if (!path || !html.trim()) return null;
  const title =
    typeof page.title === "string" && page.title.trim()
      ? page.title.trim()
      : deriveTitleFromPath(path);
  return { path, title, html };
}

export function submitUiDesign(state, input, now = Date.now()) {
  const filePath = typeof input?.filePath === "string" ? input.filePath.trim() : "";
  const pages = Array.isArray(input?.pages)
    ? input.pages.map(sanitizePage).filter(Boolean)
    : [];
  if (!filePath || pages.length === 0) return state;
  const entryPage = pages.find((page) => page.path === filePath) ?? pages[0];
  const title =
    typeof input?.title === "string" && input.title.trim()
      ? input.title.trim()
      : entryPage.title || deriveTitleFromPath(filePath);
  const summary = typeof input?.summary === "string" ? input.summary.trim() : "";
  return {
    ...state,
    status: "pending",
    revision: state.revision + 1,
    filePath,
    title,
    summary,
    pages,
    lastFeedback: "",
    lastComment: "",
    exitPending: false,
    updatedAt: now,
  };
}

function matchesExpectedRevision(state, expectedRevision) {
  if (expectedRevision === null || expectedRevision === undefined) return true;
  return expectedRevision === state.revision;
}

export function canApproveUiDesign(state, expectedRevision = null) {
  if (!state || state.revision <= 0 || state.status !== "pending") return false;
  return matchesExpectedRevision(state, expectedRevision);
}

export function canRequestUiDesignChanges(state, expectedRevision = null) {
  if (!state || state.revision <= 0 || state.status !== "pending") return false;
  return matchesExpectedRevision(state, expectedRevision);
}

export function canDismissUiDesign(state, expectedRevision = null) {
  if (!state || state.revision <= 0 || state.status !== "pending") return false;
  return matchesExpectedRevision(state, expectedRevision);
}

export function approveUiDesign(state, comment = "", now = Date.now()) {
  if (!canApproveUiDesign(state)) return state;
  const cleaned = typeof comment === "string" ? comment.trim() : "";
  return {
    ...state,
    status: "approved",
    exitPending: true,
    lastComment: cleaned,
    updatedAt: now,
  };
}

export function requestUiDesignChanges(state, feedback = "", now = Date.now()) {
  if (!canRequestUiDesignChanges(state)) return state;
  const cleaned = typeof feedback === "string" ? feedback.trim() : "";
  return {
    ...state,
    status: "changes_requested",
    lastFeedback: cleaned,
    updatedAt: now,
  };
}

export function dismissUiDesign(state, now = Date.now()) {
  if (!canDismissUiDesign(state)) return state;
  return {
    ...state,
    status: "dismissed",
    updatedAt: now,
  };
}

export function serializeUiDesignEntry(state, snapshot = true) {
  return {
    schemaVersion: 3,
    kind: snapshot ? "prototype" : "decision",
    status: state.status,
    revision: state.revision,
    exitPending: state.exitPending,
    ...(snapshot ? {
      filePath: state.filePath, title: state.title, summary: state.summary, pages: state.pages,
    } : {}),
    updatedAt: state.updatedAt,
    ...(state.lastComment ? { lastComment: state.lastComment } : {}),
    ...(state.lastFeedback ? { lastFeedback: state.lastFeedback } : {}),
  };
}

function restorePages(data) {
  if (Array.isArray(data?.pages)) {
    const pages = data.pages.map(sanitizePage).filter(Boolean);
    if (pages.length > 0) return pages;
  }
  // Sessions created before multi-file prototypes stored a single bundled HTML.
  if (typeof data?.html === "string" && data.html.trim()) {
    const path = typeof data.filePath === "string" ? data.filePath : "";
    if (path) {
      const page = sanitizePage({ path, title: data.title, html: data.html });
      if (page) return [page];
    }
  }
  return [];
}

export function restoreUiDesignStateFromBranch(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const decisions = new Map();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.customType !== UI_DESIGN_ENTRY_TYPE) continue;
    const data = entry.data;
    if (!data || ![1, 2, 3].includes(data.schemaVersion) ||
        !Number.isSafeInteger(data.revision) || data.revision < 1 ||
        !["pending", "approved", "changes_requested", "dismissed"].includes(data.status)) continue;
    if (data.schemaVersion === 3 && data.kind === "decision") {
      if (!decisions.has(data.revision)) decisions.set(data.revision, data);
      continue;
    }
    if (data.schemaVersion === 3 && data.kind !== "prototype") continue;
    const pages = restorePages(data);
    if (!pages.length) continue;
    const decision = decisions.get(data.revision) ?? data;
    return {
      status: decision.status, revision: data.revision,
      filePath: data.filePath || pages[0].path,
      title: boundedText(data.title, UI_DESIGN_MAX_TITLE_BYTES),
      summary: boundedText(data.summary, UI_DESIGN_MAX_SUMMARY_BYTES),
      pages,
      updatedAt: decision.updatedAt ?? 0,
      lastComment: decision.lastComment ?? "",
      lastFeedback: decision.lastFeedback ?? "",
      exitPending: decision.status === "approved" && decision.exitPending === true,
    };
  }
  return null;
}

export function getUiDesignPage(state, path, expectedRevision = null) {
  if (!state || state.revision <= 0 || !Array.isArray(state.pages) || state.pages.length === 0) {
    return null;
  }
  if (!matchesExpectedRevision(state, expectedRevision)) return null;
  const requested = typeof path === "string" ? path.trim() : "";
  return (
    state.pages.find((page) => page.path === requested) ??
    state.pages.find((page) => page.path === state.filePath) ??
    state.pages[0] ??
    null
  );
}

function boundedText(value, bytes) {
  if (typeof value !== "string") return "";
  if (Buffer.byteLength(value) <= bytes) return value;
  return Buffer.from(value).subarray(0, bytes - 3).toString("utf8").replace(/\uFFFD$/u, "") + "…";
}

// Directory pages are also used by older snapshots with unbounded titles.
export function pageDirectoryChunk(pages, offset = 0) {
  const items = [];
  let bytes = 0;
  for (let i = offset; i < pages.length && items.length < 64; i++) {
    const { path, title } = pages[i];
    const item = { path, title: boundedText(title, UI_DESIGN_MAX_TITLE_BYTES) };
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes + size > UI_DESIGN_MAX_STATE_BYTES / 2) {
      if (!items.length) throw new Error("Prototype page path is too long for the review directory.");
      break;
    }
    items.push(item);
    bytes += size;
  }
  return items;
}

export function buildUiDesignReviewState(state, { modeActive = false, reviewKey } = {}) {
  const pages = Array.isArray(state.pages) ? state.pages : [];
  const hasPrototype = Boolean(state.revision > 0 && pages.length > 0);
  const badge = state.status === "pending" && hasPrototype ? "1" : "";
  const payload = {
    ...(reviewKey ? { reviewKey } : {}),
    status: state.status,
    revision: state.revision,
    filePath: state.filePath,
    title: boundedText(state.title, UI_DESIGN_MAX_TITLE_BYTES),
    summary: boundedText(state.summary, UI_DESIGN_MAX_SUMMARY_BYTES),
    pages: pageDirectoryChunk(pages),
    pageCount: pages.length,
    hasPrototype,
    badge,
    modeActive: Boolean(modeActive),
    exitPending: state.exitPending === true,
    updatedAt: state.updatedAt,
  };
  if (Buffer.byteLength(JSON.stringify(payload)) > UI_DESIGN_MAX_STATE_BYTES) {
    throw new Error("Prototype metadata exceeds the 128 KiB review state limit. Shorten the entry path or summary.");
  }
  return payload;
}

export function buildUiDesignChangesMessage(state, feedback, annotationCount = 0) {
  const cleaned = typeof feedback === "string" ? feedback.trim() : "";
  const countSuffix =
    typeof annotationCount === "number" && annotationCount > 0
      ? ` (${annotationCount} annotation${annotationCount === 1 ? "" : "s"})`
      : "";
  const target = state.filePath ? `\`${state.filePath}\`` : "the prototype entry page under `designs/`";
  const lines = [
    `Changes requested on UI design${state.title ? ` "${state.title}"` : ""}${countSuffix}.`,
    `Stay in UI Design Mode and update the prototype files under \`designs/\` (entry: ${target}), keeping every asset local and offline. Do not implement product code. Call \`ui_design_submit\` when the revision is ready for the next review.`,
    "",
    cleaned || "Please revise the UI prototype.",
  ];
  return lines.join("\n");
}
