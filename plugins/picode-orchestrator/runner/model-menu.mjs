import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, isThoughtLevel, parseConfiguration, sameModel } from "../src/config.mjs";

const orchestrator = { providerId: ORCHESTRATOR_PROVIDER, modelId: ORCHESTRATOR_MODEL };
const roles = ["planner", "executor", "review"];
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
  const defaults = {};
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
  const choice = choices.get(index);
  if (!choice || (requestedThought === defaultThought && choice.levels.size === 0) ||
      (thought !== undefined && !choice.levels.has(thought))) {
    throw Error(`请为 ${role} 选择可用的模型和思考等级。`);
  }
  const { providerId, modelId } = choice.model;
  return { providerId, modelId, ...(thought !== undefined ? { reasoningLevel: thought } : {}) };
}

export function runModelMenuAction(action, input) {
  const { selected, models } = input?.frozenContext?.modelMenu ?? {};
  const choices = modelChoices(models);
  const saved = readSavedConfiguration(selected);
  if (action === "read-orchestrator-config") return readForm(choices, saved, selected);
  if (action !== "confirm-orchestrator") throw Error("未知的 Orchestrator 操作。");

  const planner = readRole(choices, input?.params, "planner");
  const executor = readRole(choices, input?.params, "executor");
  const review = readRole(choices, input?.params, "review");
  if (!review && saved) throw Error("请选择可用的验收模型。");
  const configuration = parseConfiguration({ version: 1, planner, executor, review: review ?? planner });
  if (!configuration) throw Error("Orchestrator 模型配置无效。");
  return { kind: "selectModel", ...orchestrator, configuration: JSON.stringify(configuration) };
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
