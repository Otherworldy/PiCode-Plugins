import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(process.platform === "win32" ? "D:/tmp" : tmpdir(), "orchestrator-store-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(homedir(), home);
const { clearConfiguration, configurationFile, readConfiguration, writeConfiguration } = await import("../src/store.mjs");
after(() => rmSync(home, { recursive: true, force: true }));

const model = { providerId: "test", modelId: "one" };
const config = {
  version: 2,
  planner: { ...model, reasoningLevel: "high" },
  executor: { ...model, reasoningLevel: "off" },
};
const legacy = {
  version: 1, planner: model, executor: model, review: model, fallback: model,
  checkpointInterval: 16, maxRevisions: 5, alwaysOrchestrate: true, dynamicThinking: true,
};
const migrated = { version: 2, planner: { ...model, reasoningLevel: "high" }, executor: { ...model, reasoningLevel: "off" } };

test("stores one user-level two-role configuration and reads it back", () => {
  clearConfiguration();
  assert.equal(readConfiguration(), null);
  writeConfiguration(config);
  assert.deepEqual(readConfiguration(), config);
  const stored = JSON.parse(readFileSync(configurationFile(), "utf8"));
  assert.equal(stored.version, 1, "the store envelope stays version 1 for older builds");
  assert.equal(stored.configuration.version, 2);
  assert.deepEqual(stored.configuration, config);
  writeConfiguration({ ...config, executor: { ...model, reasoningLevel: "max" } });
  assert.equal(readConfiguration().executor.reasoningLevel, "max");
});

test("accepts boundary identifiers and optional levels", () => {
  clearConfiguration();
  const boundary = {
    version: 2,
    planner: { providerId: "p".repeat(200), modelId: "m".repeat(500) },
    executor: { ...model, reasoningLevel: "max" },
  };
  writeConfiguration(boundary);
  assert.deepEqual(readConfiguration(), boundary);
});

test("writes atomically with owner-only permissions and leaves no temp file", () => {
  clearConfiguration();
  writeConfiguration(config);
  const directory = join(home, ".picode");
  assert.deepEqual(readdirSync(directory), ["orchestrator.json"]);
  if (process.platform !== "win32") {
    assert.equal(statSync(configurationFile()).mode & 0o777, 0o600);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
  }
  assert.throws(() => writeConfiguration({ ...config, planner: null }));
  assert.deepEqual(readdirSync(directory), ["orchestrator.json"]);
});

test("rejects invalid configurations without replacing the stored file", () => {
  writeConfiguration(config);
  const before = readFileSync(configurationFile(), "utf8");
  for (const invalid of [
    null,
    [],
    "configuration",
    { ...config, version: 3 },
    { ...config, version: "2" },
    { version: 2, planner: model },
    { ...config, planner: null },
    { ...config, executor: undefined },
    { ...config, planner: "test/one" },
    { ...config, planner: { providerId: "", modelId: "one" } },
    { ...config, planner: { providerId: "  ", modelId: "one" } },
    { ...config, executor: { providerId: "test", modelId: "" } },
    { ...config, planner: { providerId: "picode-orchestrator", modelId: "orchestrator" } },
    { ...config, executor: { ...model, reasoningLevel: "ultra" } },
    { ...config, planner: { providerId: "p".repeat(201), modelId: "one" } },
    { ...config, executor: { providerId: "test", modelId: "m".repeat(501) } },
  ]) assert.throws(() => writeConfiguration(invalid), Error, JSON.stringify(invalid));
  assert.equal(readFileSync(configurationFile(), "utf8"), before);
});

test("migrates a stored legacy v1 configuration to version 2 and drops removed fields", () => {
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, configuration: legacy }));
  assert.deepEqual(readConfiguration(), migrated);
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, configuration: {
    version: 1,
    planner: { ...model, reasoningLevel: "max" },
    executor: { ...model, reasoningLevel: "minimal" },
    review: model,
    fallback: model,
    alwaysOrchestrate: false,
  } }));
  assert.deepEqual(readConfiguration(), {
    version: 2,
    planner: { ...model, reasoningLevel: "max" },
    executor: { ...model, reasoningLevel: "minimal" },
  });
});

test("keeps the legacy default preset as the shared configuration", () => {
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, presets: { daily: legacy }, defaultName: "daily" }));
  assert.deepEqual(readConfiguration(), migrated);
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, presets: { daily: config }, defaultName: "daily" }));
  assert.deepEqual(readConfiguration(), config);
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, presets: { daily: legacy } }));
  assert.equal(readConfiguration(), null);
});

test("ignores a damaged or unreadable file", () => {
  writeFileSync(configurationFile(), "{");
  assert.equal(readConfiguration(), null);
  writeFileSync(configurationFile(), JSON.stringify({ version: 2, configuration: config }));
  assert.equal(readConfiguration(), null);
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, configuration: { ...config, version: 4 } }));
  assert.equal(readConfiguration(), null);
});

test("clears the shared configuration", () => {
  writeConfiguration(config);
  clearConfiguration();
  assert.equal(readConfiguration(), null);
  assert.equal(existsSync(configurationFile()), false);
});
