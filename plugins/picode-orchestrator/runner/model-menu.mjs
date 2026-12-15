import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, booleanSettings, isThoughtLevel, numericSettings, parseConfiguration, sameModel } from "../src/config.mjs";
import { loadProfiles } from "../src/profiles.mjs";

const orchestrator = { providerId: ORCHESTRATOR_PROVIDER, modelId: ORCHESTRATOR_MODEL };
const roles = ["planner", "executor", "review", "fallback"];
const defaultThought = "default";

function readSavedConfiguration(selected) {
  if (!sameModel(selected, orchestrator)) return null;
  try { return parseConfiguration(JSON.parse(selected.options?.pluginConfiguration ?? "null")); }
  catch { return null; }
}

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

function availableProfiles(choices) {
  const { presets, defaultName } = loadProfiles();
  const catalog = [...choices.values()];
  for (const [name, config] of presets) {
    const supported = roles.every((role) => {
      const selection = config[role];
      return !selection || catalog.some(({ model, levels }) => sameModel(model, selection) &&
        (!selection.reasoningLevel || levels.has(selection.reasoningLevel)));
    });
    if (!supported) presets.delete(name);
  }
  return { presets, defaultName };
}

function readForm(choices, saved, selected, presets) {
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
    preset: "*",
    presetOptions: [
      { value: "*", label: "使用表单 · Use form" },
      ...[...presets.keys()].map((name) => ({ value: name, label: name })),
    ],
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
  for (const role of roles) {
    const selection = saved?.[role] ?? (role === "planner" && selected && {
      ...selected, reasoningLevel: selected.options?.reasoningLevel,
    });
    for (const [index, { model, levels }] of choices) {
      if (!sameModel(model, selection)) continue;
      defaults[`${role}Index`] = index;
      if (levels.has(selection.reasoningLevel)) defaults[`${role}Thought`] = selection.reasoningLevel;
      break;
    }
  }
  return { modelOptions, thoughtOptions, insufficientModels: choices.size === 0, ...defaults };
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
    throw Error(`请为 ${role} 选择可用的模型和思考等级。`);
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

function readConfiguration(choices, saved, params) {
  if (params?.preset !== undefined && params.preset !== "*") {
    const config = availableProfiles(choices).presets.get(params.preset);
    if (!config) throw Error("预设不存在或包含不可用的模型或思考等级。");
    return config;
  }
  const planner = readRole(choices, params, "planner");
  const executor = readRole(choices, params, "executor");
  const review = readRole(choices, params, "review");
  const fallback = readRole(choices, params, "fallback");
  if (!review && saved) throw Error("请选择可用的验收模型。");
  return parseConfiguration({ version: 1, planner, executor, review: review ?? planner, fallback, ...readSettings(params) });
}

export function runModelMenuAction(action, input) {
  const { selected, models } = input?.frozenContext?.modelMenu ?? {};
  const choices = modelChoices(models);
  const saved = readSavedConfiguration(selected);
  if (action === "read-orchestrator-config") {
    const { presets, defaultName } = availableProfiles(choices);
    return readForm(choices, saved ?? presets.get(defaultName), selected, presets);
  }
  if (action !== "confirm-orchestrator") throw Error("未知的 Orchestrator 操作。");

  const configuration = readConfiguration(choices, saved, input?.params);
  if (!configuration) throw Error("Orchestrator 模型配置无效。");
  const serialized = JSON.stringify(configuration);
  if (serialized.length > 4096) throw Error("配置超出宿主 4096 字符限制，请缩短模型标识或移除备用模型。");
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
