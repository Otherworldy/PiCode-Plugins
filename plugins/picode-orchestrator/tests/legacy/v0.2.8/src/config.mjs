export const ORCHESTRATOR_PROVIDER = "picode-orchestrator";
export const ORCHESTRATOR_MODEL = "orchestrator";
export const CONFIG_ENTRY = "picode.model-configuration";

export const booleanSettings = ["alwaysOrchestrate", "dynamicThinking"];
export const numericSettings = {
  checkpointInterval: { min: 4, max: 40, defaultValue: 12 },
  maxRevisions: { min: 1, max: 12, defaultValue: 3 },
};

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
  }
  const review = value.review === undefined ? { ...planner } : readModel(value.review);
  if (!review) return null;
  const config = { version: 1, planner, executor, review };
  if (value.fallback !== undefined) {
    config.fallback = readModel(value.fallback);
    if (!config.fallback) return null;
  }
  for (const [key, { min, max, defaultValue }] of Object.entries(numericSettings)) {
    const number = value[key];
    if (number === undefined) continue;
    if (!Number.isInteger(number) || number < min || number > max) return null;
    if (number !== defaultValue) config[key] = number;
  }
  for (const key of booleanSettings) {
    const flag = value[key];
    if (flag !== undefined && typeof flag !== "boolean") return null;
    if (flag) config[key] = true;
  }
  return config;
}

export function resolvePhysicalModel(registry, selection) {
  const model = registry.find(selection.providerId, selection.modelId);
  if (!model || model.api === "pi-virtual" ||
      !registry.getAvailable().some((candidate) => candidate.provider === model.provider && candidate.id === model.id)) {
    throw new Error(`Orchestrator 模型不可用：${selection.providerId}/${selection.modelId}`);
  }
  return model;
}
