import { formatModelIdentifier } from "./memory-format.mjs";

export const LEGACY_CONFIG_SENTINEL_KEY = "legacyConfigImportedAt";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析旧 `.pi/picode.json` / `.pi/zcode.json` 中的 `features.memory*`（及最早 `memory.use`）。
 */
export function parseLegacyWorkspaceMemoryConfig(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return { hasAny: false, set: {} };
  let parsed;
  try {
    parsed = JSON.parse(rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText);
  } catch {
    return { hasAny: false, set: {} };
  }
  if (!isRecord(parsed)) return { hasAny: false, set: {} };

  const set = {};
  let hasAny = false;
  const features = isRecord(parsed.features) ? parsed.features : null;
  const legacyMemory = isRecord(parsed.memory) ? parsed.memory : null;

  if (features && typeof features.memory === "boolean") {
    set.enabled = features.memory;
    hasAny = true;
  } else if (legacyMemory && typeof legacyMemory.use === "boolean") {
    set.enabled = legacyMemory.use;
    hasAny = true;
  }

  if (features && isRecord(features.memoryModel)) {
    const providerId = typeof features.memoryModel.provider === "string" ? features.memoryModel.provider.trim() : "";
    const modelId = typeof features.memoryModel.model === "string" ? features.memoryModel.model.trim() : "";
    if (providerId && modelId) {
      set.extractModel = formatModelIdentifier({ providerId, modelId });
      hasAny = true;
    }
  }

  if (
    features &&
    typeof features.memoryExpiryDays === "number" &&
    Number.isFinite(features.memoryExpiryDays) &&
    features.memoryExpiryDays >= 0
  ) {
    set.expiryDays = Math.floor(features.memoryExpiryDays);
    hasAny = true;
  }

  return { hasAny, set };
}

/**
 * 一次性旧配置导入计划（纯函数）：
 * - 私有存储已有 `legacyConfigImportedAt` 哨兵：绝不再导入（防关闭记忆后复活）；
 * - 工作区覆盖层已存在任意配置键：记下哨兵但不覆盖当前配置；
 * - 否则读取 `.pi/picode.json`（优先）或 `.pi/zcode.json`，有旧配置则写入 Workspace 层并落哨兵。
 */
export function planLegacyConfigImport({
  privateStorageValues,
  configSources,
  picodeJsonText,
  zcodeJsonText,
  now = new Date().toISOString(),
}) {
  if (privateStorageValues && privateStorageValues[LEGACY_CONFIG_SENTINEL_KEY]) {
    return { shouldImport: false, shouldWriteSentinel: false, set: {} };
  }

  const sources = configSources && typeof configSources === "object" ? configSources : {};
  const hasWorkspaceOverride = ["enabled", "autoExtract", "extractModel", "expiryDays"].some(
    (key) => sources[key] === "workspace",
  );
  if (hasWorkspaceOverride) {
    return {
      shouldImport: false,
      shouldWriteSentinel: true,
      sentinelValue: now,
      set: {},
    };
  }

  const parsedPicode = parseLegacyWorkspaceMemoryConfig(picodeJsonText);
  const parsed = parsedPicode.hasAny ? parsedPicode : parseLegacyWorkspaceMemoryConfig(zcodeJsonText);
  if (parsed.hasAny) {
    return {
      shouldImport: true,
      shouldWriteSentinel: true,
      sentinelValue: now,
      set: parsed.set,
    };
  }

  return {
    shouldImport: false,
    shouldWriteSentinel: true,
    sentinelValue: now,
    set: {},
  };
}
