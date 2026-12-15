import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, booleanSettings, isThoughtLevel, numericSettings, parseConfiguration, sameModel } from "../src/config.mjs";
import { readConfiguration, writeConfiguration } from "../src/store.mjs";

const orchestrator = { providerId: ORCHESTRATOR_PROVIDER, modelId: ORCHESTRATOR_MODEL };
const roles = ["planner", "executor", "review", "fallback"];
const roleNames = { planner: "Planner", executor: "Executor", review: "Review", fallback: "备用模型" };
const defaultThought = "default";

function modelChoices(frozenModels) {
  const choices = new Map();
  if (!Array.isArray(frozenModels)) return choices;
  for (const model of frozenModels) {
    if (model.providerId === ORCHESTRATOR_PROVIDER) continue;
    const levels = new Set(Array.isArray(model.thoughtLevels) ? model.thoughtLevels.filter(isThoughtLevel) : []);
    choices.set(String(choices.size), { model, levels });
  }
  return choices;
}

function readForm(choices, saved, selected) {
  const modelOptions = [];
  const thoughtOptions = {};
  for (const [value, { model, levels }] of choices) {
    modelOptions.push({ value, label: `${model.label} · ${model.providerId}` });
    thoughtOptions[value] = levels.size ? [
      { value: defaultThought, label: "默认 · Default" },
      ...[...levels].map((level) => ({ value: level, label: level })),
    ] : [];
  }
  const defaults = {
    fallbackIndex: "none",
    fallbackOptions: [{ value: "none", label: "无 · None" }, ...modelOptions],
    alwaysOrchestrateOptions: [
      { value: "false", label: "单模型直接执行并自验 · Single model with self-check" },
      { value: "true", label: "始终分阶段 · Always separate stages" },
    ],
    dynamicThinkingOptions: [
      { value: "false", label: "保持角色思考等级 · Keep role thought levels" },
      { value: "true", label: "仅在检查点和汇报时降低思考等级 · Lighter thinking for checkpoints and reports only" },
    ],
  };
  for (const key of booleanSettings) defaults[key] = String(saved?.[key] ?? false);
  for (const [key, { min, max, defaultValue }] of Object.entries(numericSettings)) {
    defaults[key] = String(saved?.[key] ?? defaultValue);
    defaults[key + "Options"] = Array.from({ length: max - min + 1 }, (_, i) => {
      const value = String(min + i);
      return { value, label: value };
    });
  }

  const issues = [];
  const current = selected && selected.providerId !== ORCHESTRATOR_PROVIDER && selected.providerId && selected.modelId
    ? { ...selected, reasoningLevel: selected.options?.reasoningLevel }
    : undefined;
  for (const role of roles) {
    const configured = saved?.[role];
    const selection = configured ?? (role === "planner" ? current : undefined);
    if (!selection) continue;
    let found;
    for (const [index, { model, levels }] of choices) {
      if (!sameModel(model, selection)) continue;
      found = { index, levels };
      break;
    }
    if (!found) {
      if (configured) {
        issues.push({ role, providerId: selection.providerId, modelId: selection.modelId, reason: "missing" });
        if (role === "fallback") defaults.fallbackIndex = undefined;
      }
      continue;
    }
    defaults[`${role}Index`] = found.index;
    if (found.levels.size === 0) {
      if (configured && selection.reasoningLevel !== undefined) {
        issues.push({ role, providerId: selection.providerId, modelId: selection.modelId,
          reasoningLevel: selection.reasoningLevel, reason: "level" });
      }
    } else if (selection.reasoningLevel !== undefined) {
      if (found.levels.has(selection.reasoningLevel)) defaults[`${role}Thought`] = selection.reasoningLevel;
      else if (configured) {
        issues.push({ role, providerId: selection.providerId, modelId: selection.modelId,
          reasoningLevel: selection.reasoningLevel, reason: "level" });
      }
    }
  }
  const notice = issues.map(({ role, providerId, modelId, reasoningLevel, reason }) =>
    `${roleNames[role]} ${providerId}/${modelId}` +
    (reason === "level" ? ` 不支持思考等级 ${reasoningLevel}` : " 不在当前可用目录中")).join("；");
  return {
    modelOptions, thoughtOptions, insufficientModels: choices.size === 0,
    hasIssue: issues.length > 0,
    notice: issues.length ? `以下配置模型当前不可用：${notice}。原配置在保存前保持不变，请重新选择。` : "",
    issues,
    ...defaults,
  };
}

function readRole(choices, params, role) {
  const index = params?.[`${role}Index`];
  const requestedThought = params?.[`${role}Thought`];
  const thought = requestedThought === defaultThought ? undefined : requestedThought;
  if (role === "review" && index === undefined && requestedThought === undefined) return undefined;
  if (role === "fallback" && (index === undefined || index === "none") && requestedThought === undefined) return undefined;
  const choice = choices.get(index);
  if (!choice || (requestedThought === defaultThought && choice.levels.size === 0) ||
      (thought !== undefined && !choice.levels.has(thought))) {
    throw Error(`请为 ${roleNames[role]} 选择可用的模型和思考等级。`);
  }
  const { providerId, modelId } = choice.model;
  return { providerId, modelId, ...(thought !== undefined ? { reasoningLevel: thought } : {}) };
}

function readSettings(params) {
  const settings = {};
  for (const key of Object.keys(numericSettings)) {
    const value = params?.[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !/^[1-9][0-9]?$/.test(value)) throw Error("无效的数值选项。");
    settings[key] = Number(value);
  }
  for (const key of booleanSettings) {
    const value = params?.[key];
    if (value !== undefined && value !== "true" && value !== "false") throw Error("无效的编排选项。");
    settings[key] = value === "true";
  }
  return settings;
}

// A saved role whose model or level disappeared must be chosen again. A
// different model or an explicit level resolves the issue; inherited defaults
// do not silently rewrite the shared configuration.
function requireReselection(choices, saved, params) {
  if (!saved) return;
  for (const role of ["planner", "executor", "review"]) {
    const selection = saved[role];
    if (!selection) continue;
    const choice = choices.get(params?.[`${role}Index`]);
    if (!choice) {
      throw Error(`${roleNames[role]} 原模型 ${selection.providerId}/${selection.modelId} 已不可用，请重新选择。`);
    }
    if (!sameModel(choice.model, selection)) continue;
    const requested = params?.[`${role}Thought`];
    if (selection.reasoningLevel && !choice.levels.has(selection.reasoningLevel) &&
        (requested === undefined || requested === defaultThought)) {
      throw Error(`${roleNames[role]} 模型 ${selection.providerId}/${selection.modelId} 不支持原思考等级 ${selection.reasoningLevel}，请重新选择思考等级。`);
    }
  }
  const fallback = saved.fallback;
  if (!fallback) return;
  const index = params?.fallbackIndex;
  if (index === undefined || index === "none") return;
  const choice = choices.get(index);
  if (!choice) {
    throw Error(`备用模型原模型 ${fallback.providerId}/${fallback.modelId} 已不可用，请重新选择。`);
  }
  const requested = params?.fallbackThought;
  if (sameModel(choice.model, fallback) && fallback.reasoningLevel && !choice.levels.has(fallback.reasoningLevel) &&
      (requested === undefined || requested === defaultThought)) {
    throw Error(`备用模型 ${fallback.providerId}/${fallback.modelId} 不支持原思考等级 ${fallback.reasoningLevel}，请重新选择思考等级。`);
  }
}

// The form sends every default, but callers may omit an unchanged thought
// level. Keep the saved level for a role whose model did not change.
function withSavedLevels(choices, saved, params) {
  if (!saved) return params;
  const next = { ...params };
  for (const role of roles) {
    const selection = saved[role];
    if (!selection || next[`${role}Thought`] !== undefined) continue;
    const index = next[`${role}Index`];
    if (index === undefined || index === "none") continue;
    const choice = choices.get(index);
    if (!choice || !sameModel(choice.model, selection) || !selection.reasoningLevel) continue;
    next[`${role}Thought`] = selection.reasoningLevel;
  }
  return next;
}

function buildConfiguration(choices, saved, params) {
  requireReselection(choices, saved, params);
  const merged = withSavedLevels(choices, saved, params);
  const planner = readRole(choices, merged, "planner");
  const executor = readRole(choices, merged, "executor");
  const review = readRole(choices, merged, "review");
  const fallback = readRole(choices, merged, "fallback");
  if (!review && saved) throw Error("请选择可用的验收模型。");
  const configuration = parseConfiguration({
    version: 1, planner, executor, review: review ?? planner, fallback, ...readSettings(merged),
  });
  if (!configuration) throw Error("Orchestrator 模型配置无效。");
  return configuration;
}

export function runModelMenuAction(action, input) {
  const { selected, models } = input?.frozenContext?.modelMenu ?? {};
  const choices = modelChoices(models);
  if (action === "read-orchestrator-config") {
    return readForm(choices, readConfiguration(), selected);
  }
  if (action !== "confirm-orchestrator") throw Error("未知的 Orchestrator 操作。");

  const configuration = buildConfiguration(choices, readConfiguration(), input?.params);
  const serialized = JSON.stringify(configuration);
  if (serialized.length > 4096) throw Error("配置超出宿主 4096 字符限制，请缩短模型标识或移除备用模型。");
  writeConfiguration(configuration);
  return { kind: "selectModel", ...orchestrator, configuration: serialized };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const send = (frame) => process.stdout.write(`${JSON.stringify({ ...frame, version: 1 })}\n`);
  send({ type: "ready" });
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.type === "shutdown") break;
    if (request.type !== "call") continue;
    try {
      send({ type: "result", id: request.id, output: runModelMenuAction(request.action, request.input) });
    } catch (error) {
      send({ type: "error", id: request.id, code: "invalid_configuration", message: error.message });
    }
  }
}
