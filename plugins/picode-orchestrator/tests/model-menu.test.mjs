import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runModelMenuAction } from "../runner/model-menu.mjs";
import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, parseConfiguration } from "../src/config.mjs";

const physical = (modelId, thoughtLevels) => ({ providerId: "test", modelId, label: modelId, thoughtLevels });
const virtual = { providerId: ORCHESTRATOR_PROVIDER, modelId: ORCHESTRATOR_MODEL, label: "Orchestrator" };
const models = [virtual, physical("plan", ["high", "max"]), physical("build", ["off", "low"]), physical("review", ["medium"]), physical("plain", []), physical("unknown")];
const model = (modelId, reasoningLevel) => ({ providerId: "test", modelId, ...(reasoningLevel ? { reasoningLevel } : {}) });
const configured = (configuration) => ({ ...virtual, options: { pluginConfiguration: JSON.stringify(configuration) } });
const open = (selected) => runModelMenuAction("read-orchestrator-config", { frozenContext: { modelMenu: { models, selected } } });
const confirm = (selected, params) => runModelMenuAction("confirm-orchestrator", { frozenContext: { modelMenu: { models, selected } }, params });

const manifest = JSON.parse(await readFile(new URL("../.picode-plugin/plugin.json", import.meta.url), "utf8"));
const fields = manifest.contributions.entries.find((entry) => entry.surfaceId === "orchestrator-config")
  .view.children.find((node) => node.type === "form").fields;

function defaults(state) {
  const params = {};
  for (const field of fields) {
    const binding = (key) => state[field[key].$bind.replace(/^\$state\./, "")];
    const options = field.optionsBy ? binding("options")[params[field.optionsBy]] : binding("options");
    const value = binding("defaultValue");
    if (options?.some((option) => option.value === value)) params[field.id] = value;
  }
  return params;
}

test("opens the localized three-role form with per-model thought options and current physical Planner", () => {
  const state = open({ ...models[1], options: { reasoningLevel: "max" } });
  assert.deepEqual(fields.map(({ id, optionsBy }) => [id, optionsBy]), [
    ["plannerIndex", undefined], ["plannerThought", "plannerIndex"],
    ["executorIndex", undefined], ["executorThought", "executorIndex"],
    ["reviewIndex", undefined], ["reviewThought", "reviewIndex"],
  ]);
  for (const field of fields) {
    assert.ok(field.title.$i18n["zh-CN"]);
    assert.ok(field.title.$i18n["en-US"]);
  }
  assert.deepEqual(defaults(state), { plannerIndex: "0", plannerThought: "max" });
  assert.deepEqual(defaults(open(physical("gone"))), {});
  assert.deepEqual(defaults(open({ ...models[1], options: { reasoningLevel: "low" } })), { plannerIndex: "0" });
  assert.deepEqual(state.modelOptions.map(({ label }) => label), ["plan · test", "build · test", "review · test", "plain · test", "unknown · test"]);
  assert.deepEqual(Object.values(state.thoughtOptions).map((options) => options.map(({ value }) => value)), [
    ["default", "high", "max"], ["default", "off", "low"], ["default", "medium"], [], [],
  ]);
});

test("confirms all three roles independently and fills the same values when reopened", () => {
  const params = { plannerIndex: "0", plannerThought: "max", executorIndex: "1", executorThought: "low", reviewIndex: "2", reviewThought: "medium" };
  const receipt = confirm(null, params);
  assert.deepEqual(receipt, {
    kind: "selectModel", providerId: virtual.providerId, modelId: virtual.modelId,
    configuration: JSON.stringify({ version: 1, planner: model("plan", "max"), executor: model("build", "low"), review: model("review", "medium") }),
  });
  const selected = configured(JSON.parse(receipt.configuration));
  assert.deepEqual(defaults(open(selected)), params);
  assert.deepEqual(defaults(open(selected)), params, "reopening after a discarded form draft stays on the confirmed values");
  assert.deepEqual(defaults(open(configured({ version: 1, planner: model("plan", "low"), executor: model("gone"), review: model("review", "medium") }))), {
    plannerIndex: "0", reviewIndex: "2", reviewThought: "medium",
  });
});

test("first confirmation inherits the submitted Planner for an unselected Review and does not invent levels", () => {
  const receipt = confirm(models[1], { plannerIndex: "1", plannerThought: "low", executorIndex: "3" });
  assert.deepEqual(JSON.parse(receipt.configuration), {
    version: 1, planner: model("build", "low"), executor: model("plain"), review: model("build", "low"),
  });
  const explicit = confirm(null, { plannerIndex: "0", plannerThought: "default", executorIndex: "1", reviewIndex: "1", reviewThought: "low" });
  assert.deepEqual(JSON.parse(explicit.configuration), {
    version: 1, planner: model("plan"), executor: model("build"), review: model("build", "low"),
  });
});

test("saves and reopens three roles using the only available model with independent thought levels", () => {
  const params = { plannerIndex: "0", plannerThought: "max", executorIndex: "0", executorThought: "default", reviewIndex: "0", reviewThought: "high" };
  const modelMenu = { models: [virtual, models[1]] };
  const run = (action, selected) => runModelMenuAction(action, { frozenContext: { modelMenu: { ...modelMenu, selected } }, params });
  const receipt = run("confirm-orchestrator", null);
  const configuration = JSON.parse(receipt.configuration);
  assert.deepEqual(configuration, {
    version: 1, planner: model("plan", "max"), executor: model("plan"), review: model("plan", "high"),
  });
  const state = run("read-orchestrator-config", configured(configuration));
  assert.equal(state.insufficientModels, false);
  assert.deepEqual(defaults(state), { plannerIndex: "0", plannerThought: "max", executorIndex: "0", reviewIndex: "0", reviewThought: "high" });
});

test("rejects missing or forged models and levels invalidated by a model change", () => {
  const params = { plannerIndex: "0", executorIndex: "1", reviewIndex: "2" };
  for (const patch of [
    { plannerIndex: undefined }, { plannerIndex: "00" }, { executorIndex: 1 },
    { executorIndex: "5" }, { reviewIndex: "5" }, { reviewIndex: undefined, reviewThought: "high" },
    { plannerIndex: "2", plannerThought: "max" }, { executorIndex: "3", executorThought: "off" },
    { reviewIndex: "4", reviewThought: "high" }, { reviewThought: "unknown" },
  ]) {
    assert.throws(() => confirm(null, { ...params, ...patch }), Error, JSON.stringify(patch));
  }
});

test("legacy v1 Review follows Planner and supported legacy defaults prefill on reopen", () => {
  const legacy = { version: 1, planner: model("plan"), executor: model("build") };
  assert.deepEqual(parseConfiguration(legacy), {
    version: 1, planner: model("plan", "high"), executor: model("build", "off"), review: model("plan", "high"),
  });
  assert.deepEqual(defaults(open(configured(legacy))), {
    plannerIndex: "0", plannerThought: "high", executorIndex: "1", executorThought: "off", reviewIndex: "0", reviewThought: "high",
  });
  const explicit = { ...legacy, planner: model("plan", "max"), executor: model("build", "low") };
  assert.deepEqual(parseConfiguration(explicit).review, model("plan", "max"));
  assert.equal(parseConfiguration({ ...legacy, review: null }), null);
});
