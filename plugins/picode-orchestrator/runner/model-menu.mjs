import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { CONFIGURATION_VERSION, ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, isThoughtLevel, parseConfiguration, sameModel } from "../src/config.mjs";
import { readConfiguration, writeConfiguration } from "../src/store.mjs";

const orchestrator = { providerId: ORCHESTRATOR_PROVIDER, modelId: ORCHESTRATOR_MODEL };
const roles = ["planner", "executor"];
const roleNames = { planner: "Planner", executor: "Executor" };
const defaultThought = "default";
const thoughtLabels = {
  [defaultThought]: "默认 · Default",
  off: "关闭 · Off",
  minimal: "最低 · Minimal",
  low: "低 · Low",
  medium: "中 · Medium",
  high: "高 · High",
  xhigh: "极高 · Extra high",
  max: "最高 · Max",
};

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

function findChoice(choices, selection) {
  for (const [index, choice] of choices) {
    if (sameModel(choice.model, selection)) return { index, ...choice };
  }
  return undefined;
}

function selectionSummary(selection) {
  return `${selection.providerId}/${selection.modelId}` +
    (selection.reasoningLevel ? ` (${selection.reasoningLevel})` : "");
}

function configurationSummary(configuration) {
  if (!configuration) return "";
  return [
    `Planner ${selectionSummary(configuration.planner)}`,
    `Executor ${selectionSummary(configuration.executor)}`,
  ].join(" → ");
}

function readForm(choices, saved, selected) {
  const modelOptions = [];
  const thoughtOptions = {};
  for (const [value, { model, levels }] of choices) {
    const label = typeof model.label === "string" && model.label.trim() ? model.label.trim() : model.modelId;
    modelOptions.push({ value, label: `${label} · ${model.providerId}`, providerId: model.providerId, modelId: model.modelId });
    thoughtOptions[value] = levels.size ? [
      { value: defaultThought, label: thoughtLabels[defaultThought] },
      ...[...levels].map((level) => ({ value: level, label: thoughtLabels[level] ?? level })),
    ] : [];
  }
  const defaults = {};

  const issues = [];
  const current = selected && selected.providerId !== ORCHESTRATOR_PROVIDER && selected.providerId && selected.modelId
    ? { ...selected, reasoningLevel: selected.options?.reasoningLevel }
    : undefined;
  for (const role of roles) {
    const configured = saved?.[role];
    const selection = configured ?? (role === "planner" ? current : undefined);
    if (!selection) continue;
    const found = findChoice(choices, selection);
    if (!found) {
      if (configured) {
        issues.push({ role, providerId: selection.providerId, modelId: selection.modelId, reason: "missing" });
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
    summary: configurationSummary(saved),
    hasSummary: Boolean(saved),
    ...defaults,
  };
}

function readRole(choices, params, role) {
  const index = params?.[`${role}Index`];
  const requestedThought = params?.[`${role}Thought`];
  const thought = requestedThought === defaultThought ? undefined : requestedThought;
  const choice = choices.get(index);
  if (!choice || (requestedThought === defaultThought && choice.levels.size === 0) ||
      (thought !== undefined && !choice.levels.has(thought))) {
    throw Error(`请为 ${roleNames[role]} 选择可用的模型和思考等级。`);
  }
  const { providerId, modelId } = choice.model;
  return { providerId, modelId, ...(thought !== undefined ? { reasoningLevel: thought } : {}) };
}

// A saved role whose model or level disappeared must be chosen again. A
// different model or an explicit level resolves the issue; inherited defaults
// do not silently rewrite the shared configuration.
function requireReselection(choices, saved, params) {
  if (!saved) return;
  for (const role of roles) {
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
    const choice = choices.get(index);
    if (!choice || !sameModel(choice.model, selection) || !selection.reasoningLevel) continue;
    next[`${role}Thought`] = selection.reasoningLevel;
  }
  return next;
}

function buildConfiguration(choices, saved, params) {
  requireReselection(choices, saved, params);
  const merged = withSavedLevels(choices, saved, params);
  const configuration = parseConfiguration({
    version: CONFIGURATION_VERSION,
    planner: readRole(choices, merged, "planner"),
    executor: readRole(choices, merged, "executor"),
  });
  if (!configuration) throw Error("Orchestrator 模型配置无效。");
  return configuration;
}

function configurationIssues(choices, configuration) {
  const issues = [];
  for (const role of roles) {
    const selection = configuration[role];
    if (!selection) continue;
    const found = findChoice(choices, selection);
    if (!found) {
      issues.push(`${roleNames[role]} ${selection.providerId}/${selection.modelId} 不在当前可用目录中`);
      continue;
    }
    if (selection.reasoningLevel !== undefined && !found.levels.has(selection.reasoningLevel)) {
      issues.push(`${roleNames[role]} ${selection.providerId}/${selection.modelId} 不支持思考等级 ${selection.reasoningLevel}`);
    }
  }
  return issues;
}

function serializeConfiguration(configuration) {
  const serialized = JSON.stringify(configuration);
  if (serialized.length > 4096) throw Error("配置超出宿主 4096 字符限制，请缩短模型标识。");
  return serialized;
}

function enableConfiguration(choices) {
  const configuration = readConfiguration();
  if (!configuration) throw Error("尚未配置 Orchestrator，请先在模型弹窗中配置并保存。");
  const issues = configurationIssues(choices, configuration);
  if (issues.length) throw Error(`Orchestrator 配置不可用：${issues.join("；")}。请重新配置后再启用。`);
  return { kind: "selectModel", ...orchestrator, configuration: serializeConfiguration(configuration) };
}

export function runModelMenuAction(action, input) {
  const { selected, models } = input?.frozenContext?.modelMenu ?? {};
  const choices = modelChoices(models);
  if (action === "read-orchestrator-config") {
    return readForm(choices, readConfiguration(), selected);
  }
  if (action === "enable-orchestrator") {
    return enableConfiguration(choices);
  }
  if (action !== "confirm-orchestrator") throw Error("未知的 Orchestrator 操作。");

  const configuration = buildConfiguration(choices, readConfiguration(), input?.params);
  const serialized = serializeConfiguration(configuration);
  writeConfiguration(configuration);
  return { kind: "selectModel", ...orchestrator, configuration: serialized, saved: true };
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
