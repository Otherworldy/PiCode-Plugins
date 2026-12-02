export const ORCHESTRATOR_PROVIDER = "picode-orchestrator";
export const ORCHESTRATOR_MODEL = "orchestrator";
export const CONFIG_ENTRY = "picode.model-configuration";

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

export function parseConfiguration(value) {
  if (!value || value.version !== 1) return null;
  const planner = readModel(value.planner);
  const executor = readModel(value.executor);
  if (!planner || !executor) return null;

  if (value.review === undefined) {
    // 旧 v1 不保存验收及其默认档位，读取时还原原来的规划 high / 实施 off 语义。
    planner.reasoningLevel ??= "high";
    executor.reasoningLevel ??= "off";
    return { version: 1, planner, executor, review: { ...planner } };
  }
  const review = readModel(value.review);
  return review ? { version: 1, planner, executor, review } : null;
}

export function resolvePhysicalModel(registry, selection) {
  const model = registry.find(selection.providerId, selection.modelId);
  if (!model || model.api === "pi-virtual" ||
      !registry.getAvailable().some((candidate) => candidate.provider === model.provider && candidate.id === model.id)) {
    throw new Error(`Orchestrator 模型不可用：${selection.providerId}/${selection.modelId}`);
  }
  return model;
}
