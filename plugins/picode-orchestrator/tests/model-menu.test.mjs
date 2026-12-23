import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { after, test } from "node:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, parseConfiguration } from "../src/config.mjs";

const home = await mkdtemp(join(process.platform === "win32" ? "D:/tmp" : tmpdir(), "orchestrator-menu-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(homedir(), home);
after(() => rm(home, { recursive: true, force: true }));
const { runModelMenuAction } = await import("../runner/model-menu.mjs");
const { clearConfiguration, readConfiguration, writeConfiguration } = await import("../src/store.mjs");
const storePath = join(home, ".picode", "orchestrator.json");

const physical = (modelId, thoughtLevels) => ({ providerId: "test", modelId, label: modelId, thoughtLevels });
const virtual = { providerId: ORCHESTRATOR_PROVIDER, modelId: ORCHESTRATOR_MODEL, label: "Orchestrator" };
const models = [virtual, physical("plan", ["high", "max"]), physical("build", ["off", "low"]), physical("inspect", ["medium"]), physical("plain", []), physical("unknown")];
const model = (modelId, reasoningLevel) => ({ providerId: "test", modelId, ...(reasoningLevel ? { reasoningLevel } : {}) });
const config = (planner, executor) => ({ version: 2, planner, executor });
const configured = (configuration) => ({ ...virtual, options: { pluginConfiguration: JSON.stringify(configuration) } });
const open = (selected) => runModelMenuAction("read-orchestrator-config", { frozenContext: { modelMenu: { models, selected } } });
const confirm = (selected, params) => runModelMenuAction("confirm-orchestrator", { frozenContext: { modelMenu: { models, selected } }, params });
const enable = (selected) => runModelMenuAction("enable-orchestrator", { frozenContext: { modelMenu: { models, selected } } });

const manifest = JSON.parse(await readFile(new URL("../.picode-plugin/plugin.json", import.meta.url), "utf8"));
const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const configEntry = manifest.contributions.entries.find((entry) => entry.surfaceId === "orchestrator-config");
const popupEntries = manifest.contributions.entries.filter((entry) => entry.slot === "session.composer.modelPopup");

// Mirrors what the host sends back for every default rendered by the form.
function defaults(state) {
  const params = {};
  for (const role of ["planner", "executor"]) {
    const index = state[role + "Index"];
    if (index === undefined) continue;
    params[role + "Index"] = index;
    const options = state.thoughtOptions?.[index] ?? [];
    let thought = state[role + "Thought"];
    if (thought === undefined && options.some((option) => option.value === "default") &&
        !state.issues?.some((issue) => issue.role === role && issue.reason === "level")) {
      thought = "default";
    }
    if (thought !== undefined && options.some((option) => option.value === thought)) params[role + "Thought"] = thought;
  }
  return params;
}

test("mounts the single workspace v2 Orchestrator entry with a host-owned switch and empty body", async () => {
  assert.equal(manifest.contributions.entries.some((entry) => entry.slot === "session.composer.modelMenu"), false);
  assert.equal(popupEntries.length, 1);
  const popup = popupEntries[0];
  assert.equal(popup.version, 2);
  assert.equal(popup.mode, "extend");
  assert.equal(popup.placement, "afterModel");
  assert.equal(popup.scope, "workspace");
  assert.equal(popup.renderer, "native");
  assert.equal("page" in popup, false);
  assert.equal("initialStateActionId" in popup, false);
  assert.deepEqual(popup.view, { type: "column", children: [] });
  assert.equal(popup.runner, "runner/model-menu.mjs");
  assert.equal(popup.enableActionId, "enable-orchestrator");
  assert.equal(popup.targetSurfaceId, "orchestrator-config");
  assert.equal(popup.confirmActionId, "confirm-orchestrator");
  assert.deepEqual(popup.configuredModel, { providerId: ORCHESTRATOR_PROVIDER, modelId: ORCHESTRATOR_MODEL, displayName: "Orchestrator" });
  assert.deepEqual(popup.actions.map((action) => action.id), ["enable-orchestrator"]);
  assert.equal(popup.actions[0].access, "read");
  assert.equal(popup.actions[0].gesture, true);
  assert.notEqual(popup.actions[0].execution, "job");
  assert.deepEqual(popup.actions[0].requires, []);
  assert.equal(manifest.contributions.entries.filter((entry) => entry.surfaceId === "orchestrator-config").length, 1);
  for (const file of ["orchestrator-summary.html", "orchestrator-summary.css", "orchestrator-summary.js"]) {
    await assert.rejects(access(new URL(`../ui/${file}`, import.meta.url)));
  }
});

test("uses a native dialog with read initial state and confirm action", async () => {
  assert.equal(manifest.version, packageJson.version);
  assert.match(packageJson.version, /^0\.3\.\d+$/);
  assert.equal(configEntry.version, 2);
  assert.equal(configEntry.mode, "create");
  assert.equal(configEntry.presentation, "dialog");
  assert.equal(configEntry.scope, "workspace");
  assert.equal("slot" in configEntry, false);
  assert.equal(configEntry.renderer, "native");
  assert.equal("page" in configEntry, false);
  assert.equal(configEntry.initialStateActionId, "read-orchestrator-config");
  assert.equal(configEntry.view.type, "column");
  assert.equal(configEntry.runner, "runner/model-menu.mjs");
  assert.deepEqual(configEntry.capabilities, []);
  const readAction = configEntry.actions.find((action) => action.id === "read-orchestrator-config");
  assert.equal(readAction.access, "read");
  assert.equal(readAction.gesture, undefined);
  assert.deepEqual(readAction.requires, []);
  const confirmAction = configEntry.actions.find((action) => action.id === "confirm-orchestrator");
  assert.equal(confirmAction.access, "read");
  assert.equal(confirmAction.gesture, true);
  assert.notEqual(confirmAction.execution, "job");
  assert.deepEqual(confirmAction.requires, []);
  for (const file of ["orchestrator-config.html", "orchestrator-config.css", "orchestrator-config.js"]) {
    await assert.rejects(access(new URL(`../ui/${file}`, import.meta.url)));
  }
});

test("renders a native two-role form with paired selects, localized titles and conditional notices", () => {
  const view = configEntry.view;
  assert.deepEqual(view.children.slice(0, 2).map((node) => [node.type, node.when.$bind]), [
    ["text", "insufficientModels"],
    ["text", "hasIssue"],
  ]);
  assert.equal(view.children[1].text.$bind, "notice");
  const form = view.children[2];
  assert.equal(form.type, "form");
  assert.equal(form.submitAction, "confirm-orchestrator");
  assert.deepEqual(Object.keys(form.submitTitle.$i18n).sort(), ["en-US", "zh-CN"]);
  assert.deepEqual(Object.keys(form.cancelTitle.$i18n).sort(), ["en-US", "zh-CN"]);
  const ids = ["plannerIndex", "plannerThought", "executorIndex", "executorThought"];
  assert.deepEqual(form.fields.map((field) => field.id), ids);
  for (const field of form.fields) {
    assert.deepEqual(Object.keys(field.title.$i18n).sort(), ["en-US", "zh-CN"], field.id);
    assert.equal(field.type === "segmented", false);
    assert.equal(field.type === "switch", false);
  }
  const field = (id) => form.fields.find((entry) => entry.id === id);
  for (const [modelId, thoughtId] of [
    ["plannerIndex", "plannerThought"],
    ["executorIndex", "executorThought"],
  ]) {
    assert.equal(field(modelId).type, "select");
    assert.deepEqual(field(modelId).options, { $bind: "modelOptions" });
    assert.deepEqual(field(modelId).defaultValue, { $bind: modelId });
    assert.equal(field(modelId).required, true);
    assert.equal(field(thoughtId).type, "select");
    assert.equal(field(thoughtId).optionsBy, modelId);
    assert.deepEqual(field(thoughtId).options, { $bind: "thoughtOptions" });
    assert.deepEqual(field(thoughtId).defaultValue, { $bind: thoughtId });
    assert.equal("required" in field(thoughtId), false);
  }
  const serialized = JSON.stringify(view);
  for (const removed of ["reviewIndex", "reviewThought", "fallbackIndex", "fallbackOptions", "fallbackThought",
    "checkpointInterval", "maxRevisions", "alwaysOrchestrate", "dynamicThinking", "备用", "collapsible"]) {
    assert.equal(serialized.includes(removed), false, removed);
  }
  const refs = [];
  const collect = (node) => {
    if (node.type === "field") refs.push(node.id);
    else if (node.header) { collect(node.header); collect(node.body); }
    else for (const child of node.children ?? []) collect(child);
  };
  collect(form.layout);
  assert.deepEqual(refs.slice().sort(), ids.slice().sort());
  assert.equal(new Set(refs).size, refs.length);
  assert.equal(JSON.stringify(form.layout).includes("plannerThought\",\"when"), false);
});

test("opens the two-role form with per-model thought options and the current physical Planner", () => {
  clearConfiguration();
  const state = open({ ...models[1], options: { reasoningLevel: "max" } });
  assert.equal(state.hasIssue, false);
  assert.equal(state.insufficientModels, false);
  assert.deepEqual(defaults(state), { plannerIndex: "0", plannerThought: "max" });
  assert.deepEqual(defaults(open(physical("gone"))), {});
  assert.equal(open(physical("gone")).hasIssue, false);
  assert.deepEqual(defaults(open({ ...models[1], options: { reasoningLevel: "low" } })), { plannerIndex: "0", plannerThought: "default" });
  assert.deepEqual(state.modelOptions.map(({ label }) => label), ["plan · test", "build · test", "inspect · test", "plain · test", "unknown · test"]);
  assert.deepEqual(state.modelOptions.map(({ providerId, modelId }) => [providerId, modelId]), [
    ["test", "plan"], ["test", "build"], ["test", "inspect"], ["test", "plain"], ["test", "unknown"],
  ]);
  assert.deepEqual(Object.values(state.thoughtOptions).map((options) => options.map(({ value }) => value)), [
    ["default", "high", "max"], ["default", "off", "low"], ["default", "medium"], [], [],
  ]);
  for (const removed of ["reviewIndex", "reviewThought", "fallbackIndex", "fallbackOptions", "fallbackThought",
    "checkpointInterval", "maxRevisions", "alwaysOrchestrate", "dynamicThinking"]) {
    assert.equal(removed in state, false, removed);
  }
});

test("confirms both roles into the shared configuration and ignores per-session copies", () => {
  clearConfiguration();
  const params = { plannerIndex: "0", plannerThought: "max", executorIndex: "1", executorThought: "low" };
  const receipt = confirm(null, params);
  const expected = config(model("plan", "max"), model("build", "low"));
  assert.deepEqual(receipt, {
    kind: "selectModel", providerId: virtual.providerId, modelId: virtual.modelId, configuration: JSON.stringify(expected), saved: true,
  });
  assert.deepEqual(readConfiguration(), expected);
  assert.deepEqual(defaults(open(configured(config(model("build"), model("build"))))), params);
  const before = readFileSyncStore();
  open(null);
  assert.equal(readFileSyncStore(), before, "reading the form does not write");
});

function readFileSyncStore() {
  return JSON.stringify(readConfiguration());
}

test("first confirmation does not invent levels and requires both roles", () => {
  clearConfiguration();
  const receipt = confirm(models[1], { plannerIndex: "1", plannerThought: "low", executorIndex: "3" });
  assert.equal(receipt.saved, true);
  assert.deepEqual(JSON.parse(receipt.configuration), config(model("build", "low"), model("plain")));
  const explicit = confirm(null, { plannerIndex: "0", plannerThought: "default", executorIndex: "1", executorThought: "low" });
  assert.equal(explicit.saved, true);
  assert.deepEqual(JSON.parse(explicit.configuration), config(model("plan"), model("build", "low")));
  assert.throws(() => confirm(null, { plannerIndex: "0", plannerThought: "default" }), /Executor 原模型 test\/build 已不可用/);
});

test("saves and reopens both roles using the only available model with independent thought levels", () => {
  clearConfiguration();
  const params = { plannerIndex: "0", plannerThought: "max", executorIndex: "0", executorThought: "default" };
  const modelMenu = { models: [virtual, models[1]] };
  const run = (action, selected) => runModelMenuAction(action, { frozenContext: { modelMenu: { ...modelMenu, selected } }, params });
  const receipt = run("confirm-orchestrator", null);
  assert.equal(receipt.saved, true);
  assert.deepEqual(JSON.parse(receipt.configuration), config(model("plan", "max"), model("plan")));
  const state = run("read-orchestrator-config", configured(JSON.parse(receipt.configuration)));
  assert.equal(state.insufficientModels, false);
  assert.equal(state.hasIssue, false);
  assert.deepEqual(defaults(state), params);
});

test("rejects missing or forged models and levels invalidated by a model change", () => {
  clearConfiguration();
  const params = { plannerIndex: "0", executorIndex: "1" };
  for (const patch of [
    { plannerIndex: undefined }, { plannerIndex: "00" }, { executorIndex: undefined }, { executorIndex: 1 },
    { executorIndex: "5" }, { plannerIndex: "5" }, { plannerIndex: "2", plannerThought: "max" },
    { executorIndex: "3", executorThought: "off" }, { executorIndex: "4", executorThought: "high" },
    { plannerThought: "unknown" }, { executorThought: "medium" },
  ]) {
    assert.throws(() => confirm(null, { ...params, ...patch }), Error, JSON.stringify(patch));
  }
});

test("legacy v1 payloads migrate to version 2 with the old defaults and without review or fallback", () => {
  const legacy = { version: 1, planner: model("plan"), executor: model("build") };
  const normalized = config(model("plan", "high"), model("build", "off"));
  assert.deepEqual(parseConfiguration(legacy), normalized);
  clearConfiguration();
  writeConfiguration(legacy);
  assert.deepEqual(readConfiguration(), normalized);
  assert.deepEqual(defaults(open(null)), {
    plannerIndex: "0", plannerThought: "high", executorIndex: "1", executorThought: "off",
  });
  const explicit = {
    ...legacy, planner: model("plan", "max"), executor: model("build", "low"),
    review: model("inspect", "medium"), fallback: model("plan", "max"),
    checkpointInterval: 8, maxRevisions: 4, alwaysOrchestrate: true, dynamicThinking: true,
  };
  assert.deepEqual(parseConfiguration(explicit), config(model("plan", "max"), model("build", "low")));
  assert.deepEqual(parseConfiguration({ ...legacy, review: null, fallback: null }), normalized);
});

test("removed settings and roles never reach the popup state or the saved configuration", () => {
  clearConfiguration();
  const state = open(null);
  for (const removed of ["reviewIndex", "reviewThought", "fallbackIndex", "fallbackOptions", "fallbackThought",
    "checkpointInterval", "checkpointIntervalOptions", "maxRevisions", "maxRevisionsOptions",
    "alwaysOrchestrate", "dynamicThinking"]) {
    assert.equal(removed in state, false, removed);
  }
  const saved = JSON.parse(confirm(null, {
    plannerIndex: "0", executorIndex: "1",
    reviewIndex: "2", reviewThought: "medium", fallbackIndex: "1", fallbackThought: "low",
    checkpointInterval: "8", maxRevisions: "4", alwaysOrchestrate: true, dynamicThinking: true,
  }).configuration);
  assert.deepEqual(saved, config(model("plan"), model("build")));
  assert.deepEqual(Object.keys(saved).sort(), ["executor", "planner", "version"]);
  assert.deepEqual(defaults(open(null)), {
    plannerIndex: "0", plannerThought: "default", executorIndex: "1", executorThought: "default",
  });
});

test("rejects invalid select values and stale levels", () => {
  clearConfiguration();
  const params = { plannerIndex: "0", executorIndex: "1" };
  for (const patch of [
    { plannerIndex: "6" }, { plannerIndex: " 0" }, { plannerIndex: null }, { plannerIndex: "01" },
    { executorIndex: "01" }, { executorIndex: null }, { executorIndex: "6" },
    { plannerIndex: "3", plannerThought: "high" }, { plannerThought: "xhigh" },
    { executorIndex: "2", executorThought: "high" }, { executorIndex: "3", executorThought: "default" },
    { executorThought: "medium" }, { plannerThought: 1 }, { executorThought: "Off" },
  ]) assert.throws(() => confirm(null, { ...params, ...patch }), Error, JSON.stringify(patch));
});

test("direct enable returns validated shared config and never writes", async () => {
  clearConfiguration();
  assert.throws(() => enable(models[1]), /尚未配置 Orchestrator/);

  const saved = config(model("plan", "high"), model("build", "low"));
  const normalized = parseConfiguration(saved);
  writeConfiguration(normalized);
  const raw = await readFile(storePath, "utf8");
  const receipt = enable({ ...models[1], options: { reasoningLevel: "max" } });
  assert.deepEqual(receipt, {
    kind: "selectModel",
    providerId: ORCHESTRATOR_PROVIDER,
    modelId: ORCHESTRATOR_MODEL,
    configuration: JSON.stringify(normalized),
  });
  assert.equal("saved" in receipt, false);
  assert.ok(receipt.configuration.length <= 4096);
  assert.deepEqual(JSON.parse(receipt.configuration), normalized);
  assert.equal(await readFile(storePath, "utf8"), raw, "enable does not write");
  open(null);
  assert.equal(await readFile(storePath, "utf8"), raw, "read does not write");
});

test("direct enable fails clearly for unavailable configured roles or levels and preserves the file", async () => {
  for (const [configuration, pattern] of [
    [config(model("plan", "high"), model("gone")), /Executor test\/gone 不在当前可用目录中/],
    [config(model("plan", "high"), model("plain", "minimal")), /Executor test\/plain 不支持思考等级 minimal/],
    [config(model("build", "max"), model("build", "low")), /Planner test\/build 不支持思考等级 max/],
  ]) {
    clearConfiguration();
    writeConfiguration(configuration);
    const raw = await readFile(storePath, "utf8");
    assert.throws(() => enable(null), pattern);
    assert.equal(await readFile(storePath, "utf8"), raw);
  }
  clearConfiguration();
  const onlyPlan = { frozenContext: { modelMenu: { models: [virtual, models[1]], selected: null } } };
  writeConfiguration(config(model("plan", "high"), model("build", "low")));
  const raw = await readFile(storePath, "utf8");
  assert.throws(() => runModelMenuAction("enable-orchestrator", onlyPlan), /Executor test\/build 不在当前可用目录中/);
  assert.equal(await readFile(storePath, "utf8"), raw);
});

test("read state exposes the real saved summary and missing-model notice", () => {
  clearConfiguration();
  let state = open(null);
  assert.equal(state.hasSummary, false);
  assert.equal(state.summary, "");
  writeConfiguration(config(model("plan", "high"), model("build", "low")));
  state = open(null);
  assert.equal(state.hasSummary, true);
  assert.match(state.summary, /Planner test\/plan \(high\)/);
  assert.match(state.summary, /Executor test\/build \(low\)/);
  assert.equal(state.summary.includes("Review"), false);
  assert.equal(state.summary.includes("备用"), false);
  assert.equal(state.notice, "");
  writeConfiguration(config(model("plan", "high"), model("gone")));
  state = open(null);
  assert.equal(state.hasSummary, true);
  assert.equal(state.hasIssue, true);
  assert.match(state.notice, /Executor test\/gone 不在当前可用目录中/);
});

test("supports a 256-model catalog with select-friendly options", () => {
  clearConfiguration();
  const many = [virtual, ...Array.from({ length: 256 }, (_, i) => physical(`m${i}`, ["off", "high"]))];
  const state = runModelMenuAction("read-orchestrator-config", { frozenContext: { modelMenu: { models: many, selected: null } } });
  assert.equal(state.modelOptions.length, 256);
  assert.equal(state.modelOptions[0].value, "0");
  assert.equal(state.modelOptions[255].value, "255");
  assert.equal("fallbackOptions" in state, false);
  assert.deepEqual(state.thoughtOptions["255"].map(({ value }) => value), ["default", "off", "high"]);
  const receipt = runModelMenuAction("confirm-orchestrator", {
    frozenContext: { modelMenu: { models: many, selected: null } },
    params: { plannerIndex: "255", plannerThought: "high", executorIndex: "0", executorThought: "default" },
  });
  assert.equal(receipt.saved, true);
  assert.deepEqual(JSON.parse(receipt.configuration), config(model("m255", "high"), model("m0")));
});

test("missing Executor requires explicit reselection while omitted levels are preserved", async () => {
  clearConfiguration();
  writeConfiguration(config(model("plan", "high"), model("gone", "low")));
  const raw = await readFile(storePath, "utf8");
  const state = open(null);
  assert.equal(state.hasIssue, true);
  assert.match(state.notice, /Executor test\/gone 不在当前可用目录中/);
  assert.equal(state.executorIndex, undefined);
  assert.throws(() => confirm(null, { plannerIndex: "0", plannerThought: "high" }), /Executor 原模型 test\/gone 已不可用/);
  assert.equal(await readFile(storePath, "utf8"), raw);
  const receipt = confirm(null, { plannerIndex: "0", executorIndex: "1" });
  assert.equal(receipt.saved, true);
  assert.deepEqual(JSON.parse(receipt.configuration), config(model("plan", "high"), model("build")));

  writeConfiguration(config(model("plan", "high"), model("build", "low")));
  const preserved = confirm(null, { plannerIndex: "0", executorIndex: "1" });
  assert.deepEqual(JSON.parse(preserved.configuration), config(model("plan", "high"), model("build", "low")));
});

test("explicit default clears a valid saved level while omitted levels are preserved", () => {
  clearConfiguration();
  writeConfiguration(config(model("plan", "high"), model("build", "low")));
  const preserved = confirm(null, { plannerIndex: "0", executorIndex: "1" });
  assert.deepEqual(JSON.parse(preserved.configuration), config(model("plan", "high"), model("build", "low")));
  const cleared = confirm(null, {
    plannerIndex: "0", plannerThought: "default",
    executorIndex: "1", executorThought: "default",
  });
  assert.deepEqual(JSON.parse(cleared.configuration), config(model("plan"), model("build")));
});

test("failed confirmation and enable-adjacent reads preserve the shared file", async () => {
  clearConfiguration();
  writeConfiguration(config(model("plan", "high"), model("build", "low")));
  const raw = await readFile(storePath, "utf8");
  assert.throws(() => confirm(null, {
    plannerIndex: "0", plannerThought: "bogus", executorIndex: "1",
  }), Error);
  assert.equal(await readFile(storePath, "utf8"), raw);
  open(null);
  assert.equal(await readFile(storePath, "utf8"), raw);
});

test("names the role and full model id when a configured model disappears, then requires a new choice", () => {
  clearConfiguration();
  writeConfiguration(config(model("plan", "high"), model("gone")));
  const state = open(null);
  assert.equal(state.hasIssue, true);
  assert.match(state.notice, /Executor test\/gone 不在当前可用目录中/);
  assert.equal(state.executorIndex, undefined);
  assert.equal(state.plannerIndex, "0");
  assert.deepEqual(state.issues, [{ role: "executor", providerId: "test", modelId: "gone", reason: "missing" }]);
  assert.throws(() => confirm(null, { plannerIndex: "0" }), /Executor 原模型 test\/gone 已不可用/);
  const receipt = confirm(null, { plannerIndex: "0", executorIndex: "1" });
  assert.equal(receipt.saved, true);
  assert.deepEqual(JSON.parse(receipt.configuration), config(model("plan", "high"), model("build")));
  assert.equal(open(null).hasIssue, false);
});

test("flags a configured thought level the model no longer supports", () => {
  clearConfiguration();
  writeConfiguration(config(model("build", "max"), model("plan", "high")));
  const state = open(null);
  assert.equal(state.hasIssue, true);
  assert.match(state.notice, /Planner test\/build 不支持思考等级 max/);
  assert.equal(state.plannerThought, undefined);
  assert.deepEqual(state.issues, [{ role: "planner", providerId: "test", modelId: "build", reasoningLevel: "max", reason: "level" }]);
  assert.throws(() => confirm(null, { plannerIndex: "1", executorIndex: "0" }),
    /Planner 模型 test\/build 不支持原思考等级 max/);
  const receipt = confirm(null, { plannerIndex: "1", plannerThought: "low", executorIndex: "0" });
  assert.equal(receipt.saved, true);
  assert.deepEqual(JSON.parse(receipt.configuration), config(model("build", "low"), model("plan", "high")));
});

test("every session reads and writes the same shared configuration", () => {
  clearConfiguration();
  writeConfiguration(config(model("plan", "high"), model("build", "low")));
  const sessionA = defaults(open(configured(config(model("plain"), model("plain")))));
  const sessionB = defaults(open({ ...models[2] }));
  assert.deepEqual(sessionA, sessionB);
  assert.deepEqual(sessionA, { plannerIndex: "0", plannerThought: "high", executorIndex: "1", executorThought: "low" });
  confirm(models[2], { plannerIndex: "1", executorIndex: "1", executorThought: "low" });
  assert.deepEqual(defaults(open(null)), {
    plannerIndex: "1", plannerThought: "default", executorIndex: "1", executorThought: "low",
  });
});

test("validates version 2 shapes and ignores removed legacy fields", () => {
  const valid = config(model("plan"), model("build"));
  for (const invalid of [
    null,
    [],
    "configuration",
    { version: 3, planner: model("plan"), executor: model("build") },
    { version: "2", planner: model("plan"), executor: model("build") },
    { planner: model("plan"), executor: model("build") },
    { version: 2, planner: model("plan") },
    { version: 2, planner: null, executor: model("build") },
    { version: 2, planner: model("plan"), executor: virtual },
    { version: 2, planner: model("plan", "bogus"), executor: model("build") },
    { version: 2, planner: { providerId: " ", modelId: "plan" }, executor: model("build") },
    { version: 1, planner: null, executor: model("build") },
  ]) assert.equal(parseConfiguration(invalid), null, JSON.stringify(invalid));
  assert.deepEqual(parseConfiguration({ version: 2, planner: model("plan"), executor: model("build") }), valid);
  assert.deepEqual(parseConfiguration({
    ...valid, review: model("inspect", "medium"), fallback: null,
    checkpointInterval: 8, maxRevisions: 4, alwaysOrchestrate: "yes", dynamicThinking: 1,
  }), valid);
});
