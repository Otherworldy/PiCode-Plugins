import { createHash, randomUUID } from "node:crypto";

export const PLAN_ENTRY_TYPE = "picode-plan";
export const PLAN_MODE_ID = "plan";
export const PLAN_REVIEW_SURFACE_ID = "plan-review";
export const PLAN_PROGRESS_SURFACE_ID = "plan-progress";
export const PLAN_TODO_DRAWER_SURFACE_ID = "plan-todo-drawer";

export const VALID_STEP_STATUSES = new Set(["pending", "in_progress", "completed"]);

export function createInitialPlanState(sessionId = "") {
  return {
    sessionId,
    planId: "",
    status: "idle",
    revision: 0,
    title: "",
    markdown: "",
    previousMarkdown: "",
    steps: [],
    updatedAt: 0,
    lastNotes: "",
    lastFeedbackMarkdown: "",
  };
}

export function normalizeStepStatus(raw) {
  if (typeof raw === "string" && VALID_STEP_STATUSES.has(raw)) {
    return raw;
  }
  return "pending";
}

/**
 * Strip surrounding Markdown emphasis markers (`**...**` / `__...__`) that models
 * often emit on checklist items, while leaving glob patterns (`*.ts`) and
 * dunder identifiers (`__init__`) intact.
 */
export function stripStepEmphasis(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/\*\*([^*]+?)\*\*/g, "$1")
    .replace(/(^|\W)__(?![A-Za-z0-9]+__)([^_]+)__(?=\W|$)/g, "$1$2")
    .trim();
}

export function normalizeSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const normalized = [];
  const seenIds = new Set();
  for (let i = 0; i < rawSteps.length; i += 1) {
    const item = rawSteps[i];
    if (!item || typeof item !== "object") continue;
    const rawTitle = typeof item.title === "string" ? item.title.trim() : "";
    const title = stripStepEmphasis(rawTitle) || rawTitle;
    if (!title) continue;
    let id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `step-${i + 1}`;
    if (seenIds.has(id)) {
      id = `${id}-${i + 1}`;
    }
    seenIds.add(id);
    normalized.push({
      id,
      title,
      status: normalizeStepStatus(item.status),
    });
  }
  return normalized;
}

export function submitPlan(state, input, now = Date.now()) {
  const title = typeof input?.title === "string" && input.title.trim() ? input.title.trim() : "Implementation Plan";
  const markdown = typeof input?.markdown === "string" ? input.markdown : "";
  const steps = Array.isArray(input?.steps) ? normalizeSteps(input.steps) : state.steps;
  return {
    ...state,
    status: "pending",
    planId: randomUUID(),
    revision: state.revision + 1,
    title,
    previousMarkdown: state.revision > 0 ? state.markdown : "",
    markdown,
    steps,
    updatedAt: now,
  };
}

export function updatePlanProgress(state, rawSteps, now = Date.now()) {
  const steps = normalizeSteps(rawSteps);
  return {
    ...state,
    steps,
    updatedAt: now,
  };
}

export function canApprovePlan(state, expectedRevision = null) {
  if (!state || state.revision <= 0 || state.status !== "pending") return false;
  if (expectedRevision !== null && expectedRevision !== undefined && expectedRevision !== state.revision) {
    return false;
  }
  return true;
}

export function canRequestPlanChanges(state, expectedRevision = null) {
  if (!state || state.revision <= 0) return false;
  if (state.status !== "pending" && state.status !== "dismissed") return false;
  if (expectedRevision !== null && expectedRevision !== undefined && expectedRevision !== state.revision) {
    return false;
  }
  return true;
}

export function canDismissPlan(state, expectedRevision = null) {
  if (!state || state.revision <= 0 || state.status !== "pending") return false;
  if (expectedRevision !== null && expectedRevision !== undefined && expectedRevision !== state.revision) {
    return false;
  }
  return true;
}

export function approvePlan(state, notes = "", now = Date.now()) {
  if (!canApprovePlan(state)) return state;
  const cleanedNotes = typeof notes === "string" ? notes.trim() : "";
  return {
    ...state,
    status: "approved",
    lastNotes: cleanedNotes,
    updatedAt: now,
  };
}

export function requestPlanChanges(state, feedbackMarkdown = "", now = Date.now()) {
  if (!canRequestPlanChanges(state)) return state;
  const cleaned = typeof feedbackMarkdown === "string" ? feedbackMarkdown.trim() : "";
  return {
    ...state,
    status: "changes_requested",
    lastFeedbackMarkdown: cleaned,
    updatedAt: now,
  };
}

export function dismissPlan(state, now = Date.now()) {
  if (!canDismissPlan(state)) return state;
  return {
    ...state,
    status: "dismissed",
    updatedAt: now,
  };
}

export function serializePlanEntry(state) {
  return {
    schemaVersion: 2,
    sessionId: state.sessionId,
    planId: state.planId,
    status: state.status,
    revision: state.revision,
    title: state.title,
    markdown: state.markdown,
    previousMarkdown: state.previousMarkdown,
    steps: state.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
    updatedAt: state.updatedAt,
    ...(state.lastNotes ? { lastNotes: state.lastNotes } : {}),
    ...(state.lastFeedbackMarkdown ? { lastFeedbackMarkdown: state.lastFeedbackMarkdown } : {}),
  };
}

export function restorePlanStateFromBranch(entries, expectedSessionId = "", { allowLegacy = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  let latest = null;
  let hasTaggedEntry = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.customType !== PLAN_ENTRY_TYPE) continue;
    const data = entry.data && typeof entry.data === "object" ? entry.data : null;
    if (!data) continue;
    const entrySessionId = typeof data.sessionId === "string" ? data.sessionId : "";
    // A copied branch with tagged history must not fall back to an older unowned plan.
    if (entrySessionId && expectedSessionId) {
      if (!hasTaggedEntry) latest = null;
      hasTaggedEntry = true;
      if (entrySessionId !== expectedSessionId) continue;
    } else if (!entrySessionId && (!allowLegacy || hasTaggedEntry)) {
      continue;
    }
    latest = {
      sessionId: entrySessionId || expectedSessionId,
      planId: typeof data.planId === "string" && data.planId ? data.planId :
        data.revision > 0 ? createHash("sha256")
          .update(JSON.stringify([expectedSessionId, data.revision, data.title, data.markdown, data.previousMarkdown]))
          .digest("hex") : "",
      status: typeof data.status === "string" ? data.status : "idle",
      revision: typeof data.revision === "number" && Number.isFinite(data.revision) ? data.revision : 0,
      title: typeof data.title === "string" ? data.title : "",
      markdown: typeof data.markdown === "string" ? data.markdown : "",
      previousMarkdown: typeof data.previousMarkdown === "string" ? data.previousMarkdown : "",
      steps: normalizeSteps(data.steps),
      updatedAt: typeof data.updatedAt === "number" && Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
      lastNotes: typeof data.lastNotes === "string" ? data.lastNotes : "",
      lastFeedbackMarkdown: typeof data.lastFeedbackMarkdown === "string" ? data.lastFeedbackMarkdown : "",
    };
  }
  return latest;
}

export function buildPlanReviewState(state, { modeActive = false } = {}) {
  const badge = state.status === "pending" && state.markdown.trim() ? "1" : "";
  return {
    status: state.status,
    revision: state.revision,
    planId: state.planId,
    title: state.title,
    markdown: state.markdown,
    previousMarkdown: state.previousMarkdown,
    steps: state.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
    badge,
    modeActive: Boolean(modeActive),
    updatedAt: state.updatedAt,
  };
}

export function buildPlanProgressState(state) {
  const rawSteps = Array.isArray(state?.steps) ? state.steps : [];
  const steps = rawSteps.map((step) => {
    const status = normalizeStepStatus(step.status);
    const title = stripStepEmphasis(step.title) || (typeof step.title === "string" ? step.title.trim() : "");
    return {
      id: step.id,
      title,
      status,
      isCompleted: status === "completed",
    };
  });
  const totalCount = steps.length;
  const completedCount = steps.filter((s) => s.status === "completed").length;
  const inProgressCount = steps.filter((s) => s.status === "in_progress").length;
  const pendingCount = steps.filter((s) => s.status === "pending").length;
  const progressText = `${completedCount}/${totalCount}`;
  return {
    hasSteps: totalCount > 0,
    completedCount,
    inProgressCount,
    pendingCount,
    totalCount,
    progressText,
    summaryCount: progressText,
    steps,
  };
}

export function buildPlanTodoDrawerState(state) {
  const progress = buildPlanProgressState(state);
  const implementationActive =
    state?.status === "approved" || progress.inProgressCount > 0 || progress.completedCount > 0;
  const hasActiveTodo =
    implementationActive && progress.totalCount > 0 && progress.completedCount < progress.totalCount;
  const activeStep =
    progress.steps.find((s) => s.status === "in_progress") ??
    progress.steps.find((s) => s.status === "pending") ??
    null;
  return {
    hasActiveTodo,
    activeStepTitle: activeStep?.title ?? "",
    activeStepStatus: activeStep?.status ?? "pending",
    progressText: progress.progressText,
    completedCount: progress.completedCount,
    totalCount: progress.totalCount,
    steps: progress.steps,
  };
}

export function buildApprovalMessage(state, notes = "") {
  const cleanedNotes = typeof notes === "string" ? notes.trim() : "";
  const heading = state.title ? `Plan approved (${state.title}, revision ${state.revision}).` : "Plan approved.";
  const lines = [
    `${heading} Proceed with implementing the approved plan.`,
    "Use `plan_progress` to keep step statuses updated as you work.",
  ];
  if (cleanedNotes) {
    lines.push("", "Additional notes from user:", cleanedNotes);
  }
  return lines.join("\n");
}

export function buildChangesRequestedMessage(state, feedbackMarkdown, annotationCount = 0) {
  const cleaned = typeof feedbackMarkdown === "string" ? feedbackMarkdown.trim() : "";
  const countSuffix =
    typeof annotationCount === "number" && annotationCount > 0 ? ` (${annotationCount} annotation${annotationCount === 1 ? "" : "s"})` : "";
  const lines = [
    `Changes requested on plan${state.title ? ` "${state.title}"` : ""}${countSuffix}.`,
    "Stay in Plan Mode (read-only), revise the plan based on the feedback below, and submit the updated plan with `plan_submit`.",
    "",
    cleaned || "Please revise the plan.",
  ];
  return lines.join("\n");
}

export const PLAN_MODE_SYSTEM_PROMPT = [
  "Plan Mode is active. Nothing may change in this workspace: file writes/edits are blocked, and you must not change code, config, or dependencies in any other way.",
  "1. Inspect the codebase with read-only tools and with the terminal. Terminal commands are allowed for investigation only: `git status`/`diff`/`log`/`show`, `ls`, `rg`/`grep`, `find`, `cat`, `jq`, package manifests, type or test listing. Never run anything that writes files, installs packages, changes git state, or starts long-running servers (no `rm`, `mv`, `cp`, `> file`, `sed -i`, `git add`/`commit`/`checkout`/`stash`, `git push`, `npm/pnpm install`, `curl -o`, dev servers).",
  "2. Write a clear, concrete Markdown implementation plan with concise ordered steps, covering context, approach, files to change, existing code to reuse, and how to verify.",
  "3. Call `plan_submit({ title, markdown, steps })` as your final tool call (do not batch other tool calls with it); execution pauses immediately for user review.",
  "4. If the user requests changes, revise the plan and call `plan_submit` again. Do not edit code until the plan is approved and Plan Mode exits.",
].join("\n");
