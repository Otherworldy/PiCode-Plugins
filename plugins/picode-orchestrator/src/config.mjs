export const ORCHESTRATOR_PROVIDER = "picode-orchestrator";
export const ORCHESTRATOR_MODEL = "orchestrator";
export const CONFIG_ENTRY = "picode.model-configuration";

export const CONFIGURATION_VERSION = 2;

const THOUGHT_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function isThoughtLevel(value) {
  return THOUGHT_LEVELS.has(value);
}

export function sameModel(left, right) {
  return left?.providerId === right?.providerId && left?.modelId === right?.modelId;
}

export function isOrchestratorModel(model) {
  return model?.provider === ORCHESTRATOR_PROVIDER && model?.id === ORCHESTRATOR_MODEL;
}

function readModel(value) {
  if (!value || typeof value !== "object") return null;
  const { providerId, modelId, reasoningLevel } = value;
  if (typeof providerId !== "string" || !providerId.trim() || providerId.length > 200 ||
      typeof modelId !== "string" || !modelId.trim() || modelId.length > 500 ||
      providerId === ORCHESTRATOR_PROVIDER ||
      (reasoningLevel !== undefined && !isThoughtLevel(reasoningLevel))) {
    return null;
  }
  return { providerId, modelId, ...(reasoningLevel ? { reasoningLevel } : {}) };
}

// Version 2 configures the two-role planner/executor workflow. A version 1
// payload may still reach us from an older build or preset store: only its
// planner and executor selections survive, and the old defaults (planner
// high, executor off) are restored when a level was not saved. Review,
// fallback and the removed orchestration settings are dropped.
export function parseConfiguration(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const legacy = value.version === 1;
  if (!legacy && value.version !== CONFIGURATION_VERSION) return null;
  const planner = readModel(value.planner);
  const executor = readModel(value.executor);
  if (!planner || !executor) return null;
  if (legacy) {
    planner.reasoningLevel ??= "high";
    executor.reasoningLevel ??= "off";
  }
  return { version: CONFIGURATION_VERSION, planner, executor };
}

export function resolvePhysicalModel(registry, selection) {
  const model = registry.find(selection.providerId, selection.modelId);
  if (!model || model.api === "pi-virtual" ||
      !registry.getAvailable().some((candidate) => candidate.provider === model.provider && candidate.id === model.id)) {
    throw new Error(`Orchestrator 模型不可用：${selection.providerId}/${selection.modelId}`);
  }
  return model;
}

// Hosts expose a synchronous catalogue; the SDK's ModelRegistry returns a promise.
// Accept both so the same route works in the desktop host and the headless CLI.
async function listedModels(registry) {
  try {
    const value = registry?.getAvailable?.();
    return value && typeof value.then === "function" ? await value : value;
  } catch {
    return null;
  }
}

export async function resolvePhysicalModelAsync(registry, selection) {
  const model = registry?.find?.(selection.providerId, selection.modelId);
  if (!model || model.api === "pi-virtual") {
    throw new Error(`Orchestrator 模型不可用：${selection.providerId}/${selection.modelId}`);
  }
  const listed = await listedModels(registry);
  if (Array.isArray(listed) &&
      !listed.some(candidate => candidate.provider === model.provider && candidate.id === model.id)) {
    throw new Error(`Orchestrator 模型不可用：${selection.providerId}/${selection.modelId}`);
  }
  return model;
}
