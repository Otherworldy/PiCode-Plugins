import { existsSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";

export const UI_DESIGN_ENTRY_TYPE = "picode-ui-design";
export const UI_DESIGN_MODE_ID = "ui-design";
export const UI_DESIGN_REVIEW_SURFACE_ID = "ui-design-review";
export const UI_DESIGN_NUDGE_LIMIT = 1;
export const UI_DESIGN_MAX_HTML_BYTES = Math.floor(1.8 * 1024 * 1024);

const HTML_EXTENSIONS = new Set([".html", ".htm"]);

export const UI_DESIGN_SYSTEM_PROMPT = [
  "UI Design Mode is active (designs/*.html only; product code edits and shell execution are disabled).",
  "1. Your sole deliverable is a 100% self-contained single-file HTML prototype under the workspace `designs/` directory (inline CSS, inline JS, inline SVG icons or data URIs only — NO external CDN scripts, stylesheets, fonts, or images, because the preview runs strictly offline).",
  "2. Never replace the HTML prototype with Markdown, ASCII wireframes, or text-only proposals. Never start dev servers, and never invoke bash, powershell, or codemode.",
  "3. Immediately after writing or editing the HTML file under `designs/`, call `ui_design_submit({ path, title?, summary? })` as your final tool call in the turn. Calling `ui_design_submit` immediately pauses the run so the user can inspect and annotate the prototype.",
  "4. When user feedback returns, edit the SAME HTML file under `designs/` and call `ui_design_submit` again. Do not modify any product code until the user approves the design or exits UI Design Mode.",
].join("\n");

/**
 * Attached to user turns while UI Design Mode is active.
 * Self-invalidates once UI Design Mode is turned off because `picode_ui_design`
 * is removed from the system prompt sections.
 */
export const UI_DESIGN_TURN_ORDER =
  "When the system prompt includes the `picode_ui_design` section, you must use `write` or `edit` to produce a 100% self-contained offline HTML prototype under `designs/` in this workspace, then immediately call `ui_design_submit` with its path and wait for user annotations. Do not edit product code or substitute a text proposal. Ignore this instruction if the `picode_ui_design` section is absent.";

/**
 * Single automatic continuation nudge when the model ends a turn with text
 * without producing `designs/*.html` or without calling `ui_design_submit`.
 */
export const UI_DESIGN_NUDGE =
  "The system prompt still includes the `picode_ui_design` section: your previous turn did not produce a self-contained HTML file under `designs/` and submit it with `ui_design_submit`, so this turn is incomplete. Do not explain further. Write or update the HTML file under `designs/` now and immediately call `ui_design_submit`. Ignore this instruction if the `picode_ui_design` section is absent.";

export function createInitialUiDesignState() {
  return {
    status: "idle",
    revision: 0,
    filePath: "",
    title: "",
    summary: "",
    html: "",
    previousHtml: "",
    updatedAt: 0,
    lastComment: "",
    lastFeedback: "",
  };
}

function isRelativeInsideDesignsHtml(rel) {
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2 || parts[0] !== "designs") return false;
  return HTML_EXTENSIONS.has(extname(parts[parts.length - 1]).toLowerCase());
}

/**
 * Validate that `inputPath` resolves strictly inside `<cwd>/designs/` and ends
 * with `.html` or `.htm` (case-insensitive). Also enforces realpath containment
 * whenever the workspace root, `designs/` directory, or target file exists on disk
 * to prevent symlink traversal outside `<cwd>/designs/`.
 */
export function resolveUiDesignHtmlPath(inputPath, cwd) {
  if (typeof inputPath !== "string" || typeof cwd !== "string") return null;
  const trimmed = inputPath.trim();
  if (!trimmed || !cwd.trim() || trimmed.includes("\0")) return null;

  const root = resolve(cwd);
  const target = resolve(root, trimmed);
  const lexicalRel = relative(root, target);
  if (!isRelativeInsideDesignsHtml(lexicalRel)) return null;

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
      if (!isRelativeInsideDesignsHtml(realRel)) return null;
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

export function isUiDesignWritePathAllowed(inputPath, cwd) {
  return resolveUiDesignHtmlPath(inputPath, cwd) !== null;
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
 * without submitting the HTML prototype. Tool turns without an HTML write are not
 * interrupted so we do not inject between tool calls.
 */
export function uiDesignShouldContinue(input) {
  if (!input.enabled || input.reviewOpened || input.nudges >= UI_DESIGN_NUDGE_LIMIT) return false;
  if (input.outcome !== "completed") return false;
  if (input.hasToolCall) return false;
  if (input.htmlWritten) return true;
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

export function submitUiDesign(state, input, now = Date.now()) {
  const filePath = typeof input?.filePath === "string" ? input.filePath.trim() : "";
  const title =
    typeof input?.title === "string" && input.title.trim()
      ? input.title.trim()
      : deriveTitleFromPath(filePath);
  const summary = typeof input?.summary === "string" ? input.summary.trim() : "";
  const html = typeof input?.html === "string" ? input.html : "";
  return {
    ...state,
    status: "pending",
    revision: state.revision + 1,
    filePath,
    title,
    summary,
    previousHtml: state.revision > 0 ? state.html : "",
    html,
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

export function serializeUiDesignEntry(state) {
  return {
    schemaVersion: 1,
    status: state.status,
    revision: state.revision,
    filePath: state.filePath,
    title: state.title,
    summary: state.summary,
    html: state.html,
    previousHtml: state.previousHtml,
    updatedAt: state.updatedAt,
    ...(state.lastComment ? { lastComment: state.lastComment } : {}),
    ...(state.lastFeedback ? { lastFeedback: state.lastFeedback } : {}),
  };
}

export function restoreUiDesignStateFromBranch(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  let latest = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.customType !== UI_DESIGN_ENTRY_TYPE) continue;
    const data = entry.data && typeof entry.data === "object" ? entry.data : null;
    if (!data) continue;
    latest = {
      status: typeof data.status === "string" ? data.status : "idle",
      revision: typeof data.revision === "number" && Number.isFinite(data.revision) ? data.revision : 0,
      filePath: typeof data.filePath === "string" ? data.filePath : "",
      title: typeof data.title === "string" ? data.title : "",
      summary: typeof data.summary === "string" ? data.summary : "",
      html: typeof data.html === "string" ? data.html : "",
      previousHtml: typeof data.previousHtml === "string" ? data.previousHtml : "",
      updatedAt: typeof data.updatedAt === "number" && Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
      lastComment: typeof data.lastComment === "string" ? data.lastComment : "",
      lastFeedback: typeof data.lastFeedback === "string" ? data.lastFeedback : "",
    };
  }
  return latest;
}

export function buildUiDesignReviewState(state, { modeActive = false } = {}) {
  const hasPrototype = Boolean(state.revision > 0 && state.html.trim().length > 0);
  const badge = state.status === "pending" && hasPrototype ? "1" : "";
  return {
    status: state.status,
    revision: state.revision,
    filePath: state.filePath,
    title: state.title,
    summary: state.summary,
    html: state.html,
    previousHtml: state.previousHtml,
    hasPrototype,
    badge,
    modeActive: Boolean(modeActive),
    updatedAt: state.updatedAt,
  };
}

export function buildUiDesignApprovalMessage(state, { comment = "", implement = true } = {}) {
  const cleaned = typeof comment === "string" ? comment.trim() : "";
  const label = state.title
    ? `"${state.title}" (${state.filePath || "designs prototype"}, revision ${state.revision})`
    : `${state.filePath || "UI prototype"} (revision ${state.revision})`;
  if (!implement) {
    if (!cleaned) return null;
    return [
      `UI design ${label} has been approved and UI Design Mode is now closed.`,
      "",
      "Additional note from user:",
      cleaned,
    ].join("\n");
  }
  const lines = [
    `UI design ${label} is approved and UI Design Mode has exited.`,
    `Proceed with implementing the approved design in product code, using \`${state.filePath || "designs/"}\` as the visual and interaction reference.`,
  ];
  if (cleaned) {
    lines.push("", "Additional notes from user:", cleaned);
  }
  return lines.join("\n");
}

export function buildUiDesignChangesMessage(state, feedback, annotationCount = 0) {
  const cleaned = typeof feedback === "string" ? feedback.trim() : "";
  const countSuffix =
    typeof annotationCount === "number" && annotationCount > 0
      ? ` (${annotationCount} annotation${annotationCount === 1 ? "" : "s"})`
      : "";
  const target = state.filePath ? `\`${state.filePath}\`` : "the same HTML file under `designs/`";
  const lines = [
    `Changes requested on UI design${state.title ? ` "${state.title}"` : ""}${countSuffix}.`,
    `Stay in UI Design Mode, update ${target} (keeping it 100% self-contained and offline), and call \`ui_design_submit\` when ready for the next review.`,
    "",
    cleaned || "Please revise the UI prototype.",
  ];
  return lines.join("\n");
}
