import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(process.platform === "win32" ? "D:/tmp" : tmpdir(), "orchestrator-profiles-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(homedir(), home);
const { loadDefaultConfiguration } = await import("../src/profiles.mjs");
const file = join(home, ".picode", "orchestrator.json");
const model = { providerId: "test", modelId: "one" };
const config = {
  version: 1, planner: { ...model, reasoningLevel: "high" }, executor: model, review: model,
  fallback: model, checkpointInterval: 16, maxRevisions: 5, alwaysOrchestrate: true, dynamicThinking: true,
};

function run(script, args, input, status = 0) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../" + script, import.meta.url)), ...args],
    { input, encoding: "utf8", timeout: 8000 });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result.stdout.trim();
}

function cli(args, input, status) {
  return run("src/profiles.mjs", args, JSON.stringify(input), status);
}

function menu(params, selected) {
  const models = [{ ...model, label: "One", thoughtLevels: ["high"] }];
  const input = { frozenContext: { modelMenu: { models, selected } }, params };
  const action = params ? "confirm-orchestrator" : "read-orchestrator-config";
  const request = JSON.stringify({ type: "call", action, input, id: "1" });
  const output = run("runner/model-menu.mjs", [], request + '\n{"type":"shutdown"}\n');
  const [ready, frame] = output.split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(ready.type, "ready");
  return frame;
}

test("CLI opt-in, read-only runner, catalog checks and session precedence", (t) => {
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(loadDefaultConfiguration(), null);
  assert.equal(menu().output.plannerIndex, undefined);
  assert.equal(menu({ plannerIndex: "0", executorIndex: "0" }).type, "result");
  assert.equal(existsSync(file), false);

  cli(["save", "日常", "-"], config);
  assert.equal(loadDefaultConfiguration(), null);
  assert.equal(menu().output.plannerIndex, undefined);
  cli(["default", "日常"]);
  assert.deepEqual(loadDefaultConfiguration(), config);
  assert.equal(cli(["list"]), "* 日常");
  assert.deepEqual(JSON.parse(cli(["show", "日常"])), config);
  const before = readFileSync(file, "utf8");
  const state = menu().output;
  assert.equal(state.plannerThought, "high");
  assert.equal(state.fallbackIndex, "0");
  assert.equal(state.checkpointInterval, "16");
  assert.equal(state.maxRevisions, "5");
  assert.equal(state.alwaysOrchestrate, "true");
  assert.equal(state.dynamicThinking, "true");
  const selected = { providerId: "picode-orchestrator", modelId: "orchestrator",
    options: { pluginConfiguration: JSON.stringify({ ...config, checkpointInterval: 7, dynamicThinking: false }) } };
  const session = menu(undefined, selected).output;
  assert.equal(session.checkpointInterval, "7");
  assert.equal(session.dynamicThinking, "false");
  const receipt = menu({ preset: "日常", checkpointInterval: "7", dynamicThinking: "false" }, selected).output;
  assert.deepEqual(JSON.parse(receipt.configuration), config);
  assert.equal(readFileSync(file, "utf8"), before);

  cli(["save", "gone", "-"], { ...config, executor: { ...model, modelId: "gone" } });
  cli(["save", "stale", "-"], { ...config, fallback: { ...model, reasoningLevel: "max" } });
  cli(["default", "stale"]);
  const unavailable = menu().output;
  assert.equal(unavailable.plannerIndex, undefined);
  assert.deepEqual(unavailable.presetOptions.map(({ value }) => value), ["*", "日常"]);
  for (const preset of ["stale", "gone"]) assert.equal(menu({ preset }).code, "invalid_configuration");

  cli(["clear-default"]);
  assert.equal(loadDefaultConfiguration(), null);
  cli(["default", "日常"]);
  cli(["delete", "日常"]);
  assert.equal(loadDefaultConfiguration(), null);
  cli(["show", "日常"], undefined, 1);

  const original = readFileSync(file, "utf8");
  cli(["default", "missing"], undefined, 1);
  cli(["save", "../bad", "-"], config, 1);
  cli(["save", "gone", "-"], { ...config, maxRevisions: 13 }, 1);
  cli(["save", "gone", "-"], { ...config, dynamicThinking: "true" }, 1);
  assert.equal(readFileSync(file, "utf8"), original);
  for (const bad of ["{", JSON.stringify({ version: 1, defaultName: "bad", presets: { bad: { ...config, fallback: {} } } })]) {
    writeFileSync(file, bad);
    assert.equal(loadDefaultConfiguration(), null);
    assert.equal(menu().type, "result");
    cli(["save", "valid", "-"], config, 1);
    assert.equal(readFileSync(file, "utf8"), bad);
  }
});
