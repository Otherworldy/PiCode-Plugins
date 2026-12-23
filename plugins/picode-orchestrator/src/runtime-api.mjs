// Adapter over the host's plugin session runtime (`pi.runtime`, v1).
//
// The handle is optional: inline workspaces, marketplace scans and older hosts do
// not provide one, so every entry point degrades to the previous behaviour. The
// shape check is a copy of the host's own `getPluginRuntime` so this package keeps
// zero runtime dependencies.

const METHODS = ["capabilities", "getModelCapabilities", "on", "onBoundary", "registerVirtualModel", "readCheckpoint"];

export function pluginRuntime(pi) {
  if (!pi || (typeof pi !== "object" && typeof pi !== "function")) return undefined;
  try {
    const runtime = pi.runtime;
    if (!runtime || typeof runtime !== "object") return undefined;
    if (!METHODS.every(key => typeof runtime[key] === "function")) return undefined;
    return runtime;
  } catch {
    return undefined;
  }
}

// Tri-state, never a version guess: `unsupported` is a refusal, `unknown` is no
// evidence. Only `available` switches a feature on.
export function runtimeSupport(runtime) {
  const none = { instructions: false, checkpoints: false, inputs: false, toolPolicy: false, modelCapabilities: false, hostVersion: null };
  if (!runtime) return none;
  try {
    const { capabilities, hostVersion } = runtime.capabilities();
    const available = id => capabilities?.[id]?.status === "available";
    return {
      instructions: available("runtime.instructions"),
      checkpoints: available("runtime.checkpoints"),
      inputs: available("runtime.consumedInputEvents"),
      toolPolicy: available("runtime.requestToolPolicy"),
      modelCapabilities: available("runtime.capabilities"),
      hostVersion: hostVersion ?? null,
    };
  } catch {
    return none;
  }
}

// What this model does with a mid-conversation system message. `unknown` keeps the
// host's own fallback decision, so the plugin never claims support it cannot see.
export function systemMessageSupport(runtime, support, selection) {
  if (!runtime || !support.modelCapabilities || !selection) return "unknown";
  try {
    const capabilities = runtime.getModelCapabilities({ providerId: selection.providerId, modelId: selection.modelId });
    if (capabilities?.status !== "resolved") return "unknown";
    return capabilities.midConversationSystemMessages?.status ?? "unknown";
  } catch {
    return "unknown";
  }
}

export const INSTRUCTION_LIMIT = 32;
export const INSTRUCTION_BYTES = 32768;

// Instructions describe the current phase, so they are addressed by slot rather
// than accumulated: one for the phase opener, one for the forced hand-back.
export const SLOTS = Object.freeze({ phase: "phase-step", review: "review-step" });

export function instructionId(name) {
  return name === "phase" ? SLOTS.phase : SLOTS.review;
}

// Builds the instruction operations for one boundary. Pure: the caller supplies
// the workflow view so it can be tested without a host.
export function instructionPlan(view) {
  const operations = [];
  if (view.phaseStep) {
    operations.push({ op: "put", id: SLOTS.phase, role: "system", content: view.phaseStep.content,
      scope: "phase", fallback: "user" });
  }
  if (view.reviewStep) {
    operations.push({ op: "put", id: SLOTS.review, role: "system", content: view.reviewStep,
      scope: "nextRequest", fallback: "user" });
  } else if (view.reviewDue === false) {
    operations.push({ op: "clear", id: SLOTS.review });
  }
  return operations;
}

export function phaseName(phase) {
  return phase === "execution" ? "execute" : "plan";
}

// A boundary plan is a single private record; only the fields the host accepts.
export function boundaryPlan(context, view) {
  const instructions = instructionPlan(view);
  if (!instructions.length && !view.phase) return undefined;
  return {
    kind: context.kind,
    boundaryId: context.boundaryId,
    runId: context.runId,
    expectedBranch: context.branch,
    expectedRevision: context.revision,
    commitId: `orchestrator-${context.boundaryId}`,
    ...(view.phase ? { phase: phaseName(view.phase) } : {}),
    ...(instructions.length ? { instructions } : {}),
  };
}

// Delivery receipts are the only evidence that the role survived. Kept small and
// surfaced as one notice so a silently degraded host is visible to the user.
export function deliverySummary(event) {
  if (!event?.delivery) return null;
  const { id, status, requestedRole, actualRole, reason } = event.delivery;
  if (status === "delivered" || status === "unavailable") return null;
  return `隐藏指令 ${id} 已降级：请求 ${requestedRole}，实际 ${actualRole ?? "未知"}${reason ? "（" + reason + "）" : ""}`;
}
