import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { after, test } from "node:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, parseConfiguration } from "../src/config.mjs";

const home = await mkdtemp(join(process.platform === "win32" ? "D:/tmp" : tmpdir(), "orchestrator-menu-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(homedir(), home);
after(() => rm(home, { recursive: true, force: true }));
const { runModelMenuAction } = await import("../runner/model-menu.mjs");
const settings = { preset: "*", fallbackIndex: "none", checkpointInterval: "12", maxRevisions: "3", alwaysOrchestrate: "false", dynamicThinking: "false" };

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
    ["preset", undefined],
    ["plannerIndex", undefined], ["plannerThought", "plannerIndex"],
    ["executorIndex", undefined], ["executorThought", "executorIndex"],
    ["reviewIndex", undefined], ["reviewThought", "reviewIndex"],
    ["fallbackIndex", undefined], ["fallbackThought", "fallbackIndex"],
    ["checkpointInterval", undefined], ["maxRevisions", undefined], ["alwaysOrchestrate", undefined], ["dynamicThinking", undefined],
  ]);
  for (const field of fields) {
    assert.equal(field.type, "select");
    assert.ok(field.title.$i18n["zh-CN"]);
    assert.ok(field.title.$i18n["en-US"]);
  }
  assert.deepEqual(defaults(state), { ...settings, plannerIndex: "0", plannerThought: "max" });
  assert.deepEqual(defaults(open(physical("gone"))), settings);
  assert.deepEqual(defaults(open({ ...models[1], options: { reasoningLevel: "low" } })), { ...settings, plannerIndex: "0" });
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
  assert.deepEqual(defaults(open(selected)), { ...settings, ...params });
  assert.deepEqual(defaults(open(selected)), { ...settings, ...params }, "reopening after a discarded form draft stays on the confirmed values");
  assert.deepEqual(defaults(open(configured({ version: 1, planner: model("plan", "low"), executor: model("gone"), review: model("review", "medium") }))), {
    ...settings, plannerIndex: "0", reviewIndex: "2", reviewThought: "medium",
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
  assert.deepEqual(defaults(state), { ...settings, plannerIndex: "0", plannerThought: "max", executorIndex: "0", reviewIndex: "0", reviewThought: "high" });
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
    ...settings, plannerIndex: "0", plannerThought: "high", executorIndex: "1", executorThought: "off", reviewIndex: "0", reviewThought: "high",
  });
  const explicit = { ...legacy, planner: model("plan", "max"), executor: model("build", "low") };
  assert.deepEqual(parseConfiguration(explicit).review, model("plan", "max"));
  assert.equal(parseConfiguration({ ...legacy, review: null }), null);
});

test("round-trips independent fallback and advanced settings, including clearing them", () => {
  const state = open(null);
  for (const [key, min, max] of [["checkpointInterval", 4, 40], ["maxRevisions", 1, 12]]) {
    assert.deepEqual(state[key + "Options"].map(({ value }) => value),
      Array.from({ length: max - min + 1 }, (_, i) => String(min + i)));
  }
  assert.deepEqual(state.fallbackOptions.slice(1), state.modelOptions);
  const roles = { plannerIndex: "0", executorIndex: "0", reviewIndex: "0" };
  const params = { ...roles, fallbackIndex: "1", fallbackThought: "low", checkpointInterval: "4", maxRevisions: "12", alwaysOrchestrate: "true" };
  const config = JSON.parse(confirm(null, params).configuration);
  const base = { version: 1, planner: model("plan"), executor: model("plan"), review: model("plan") };
  assert.deepEqual(config, { ...base, fallback: model("build", "low"), checkpointInterval: 4, maxRevisions: 12, alwaysOrchestrate: true });
  assert.deepEqual(defaults(open(configured(config))), { ...settings, ...params });
  assert.deepEqual(JSON.parse(confirm(configured(config), { ...roles, ...settings }).configuration), base);
  assert.deepEqual(JSON.parse(confirm(null, { ...roles, fallbackIndex: "3", checkpointInterval: "40", maxRevisions: "1" }).configuration),
    { ...base, fallback: model("plain"), checkpointInterval: 40, maxRevisions: 1 });
});

test("dynamic thinking round-trips independently without changing role levels", () => {
  const params = { plannerIndex: "0", plannerThought: "max", executorIndex: "1", executorThought: "low", reviewIndex: "2", reviewThought: "medium" };
  const base = JSON.parse(confirm(null, params).configuration);
  const enabled = JSON.parse(confirm(null, { ...params, dynamicThinking: "true" }).configuration);
  assert.deepEqual(enabled, { ...base, dynamicThinking: true });
  const selected = configured(enabled);
  const draft = defaults(open(selected));
  assert.deepEqual(draft, { ...settings, ...params, dynamicThinking: "true" });
  assert.deepEqual(JSON.parse(confirm(selected, { ...draft, dynamicThinking: "false" }).configuration), base);
});

test("rejects invalid select values, missing fallback, stale levels and forged presets", () => {
  const params = { plannerIndex: "0", executorIndex: "1" };
  for (const patch of [
    { fallbackIndex: "5" }, { fallbackThought: "max" }, { fallbackIndex: "none", fallbackThought: "default" },
    { fallbackIndex: "0", fallbackThought: "off" }, { fallbackIndex: "3", fallbackThought: "default" },
    { checkpointInterval: "3" }, { checkpointInterval: "41" }, { checkpointInterval: "04" }, { checkpointInterval: 4 },
    { maxRevisions: "1.5" }, { maxRevisions: "0" }, { maxRevisions: "13" }, { maxRevisions: " 3" },
    { alwaysOrchestrate: true }, { alwaysOrchestrate: "1" }, { preset: "constructor" },
    { dynamicThinking: true }, { dynamicThinking: "1" }, { dynamicThinking: null },
  ]) assert.throws(() => confirm(null, { ...params, ...patch }), Error, JSON.stringify(patch));
});

test("validates optional values even on legacy v1 and preserves legacy thought defaults", () => {
  const legacy = { version: 1, planner: model("plan"), executor: model("build") };
  const extra = { fallback: model("plan", "max"), checkpointInterval: 8, maxRevisions: 6, alwaysOrchestrate: true, dynamicThinking: true };
  assert.deepEqual(parseConfiguration({ ...legacy, dynamicThinking: false }), parseConfiguration(legacy));
  assert.deepEqual(parseConfiguration({ ...legacy, ...extra }), { ...parseConfiguration(legacy), ...extra });
  for (const patch of [
    { fallback: null }, { fallback: virtual }, { fallback: model("plan", "bogus") },
    { checkpointInterval: null }, { checkpointInterval: "12" }, { checkpointInterval: 4.5 }, { checkpointInterval: 41 },
    { maxRevisions: 0 }, { maxRevisions: 13 }, { maxRevisions: NaN }, { alwaysOrchestrate: "true" },
    { dynamicThinking: "false" }, { dynamicThinking: 1 }, { dynamicThinking: null },
  ]) assert.equal(parseConfiguration({ ...legacy, ...patch }), null);
});
