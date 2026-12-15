import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  version: 1, planner: { ...model, reasoningLevel: "high" }, executor: model, review: model,
  fallback: model, checkpointInterval: 16, maxRevisions: 5, alwaysOrchestrate: true, dynamicThinking: true,
};

test("stores one user-level configuration and reads it back", () => {
  clearConfiguration();
  assert.equal(readConfiguration(), null);
  writeConfiguration(config);
  assert.deepEqual(readConfiguration(), config);
  const stored = JSON.parse(readFileSync(configurationFile(), "utf8"));
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.configuration, config);
  writeConfiguration({ ...config, maxRevisions: 6 });
  assert.equal(readConfiguration().maxRevisions, 6);
});

test("rejects invalid configurations without replacing the stored file", () => {
  writeConfiguration(config);
  const before = readFileSync(configurationFile(), "utf8");
  for (const invalid of [
    { ...config, planner: null },
    { ...config, maxRevisions: 13 },
    { ...config, checkpointInterval: "12" },
    { ...config, dynamicThinking: "true" },
  ]) assert.throws(() => writeConfiguration(invalid), Error, JSON.stringify(invalid));
  assert.equal(readFileSync(configurationFile(), "utf8"), before);
});

test("keeps the legacy default preset as the shared configuration", () => {
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, presets: { daily: config }, defaultName: "daily" }));
  assert.deepEqual(readConfiguration(), config);
  writeFileSync(configurationFile(), JSON.stringify({ version: 1, presets: { daily: config } }));
  assert.equal(readConfiguration(), null);
});

test("ignores a damaged or unreadable file", () => {
  writeFileSync(configurationFile(), "{");
  assert.equal(readConfiguration(), null);
  writeFileSync(configurationFile(), JSON.stringify({ version: 2, configuration: config }));
  assert.equal(readConfiguration(), null);
});

test("clears the shared configuration", () => {
  writeConfiguration(config);
  clearConfiguration();
  assert.equal(readConfiguration(), null);
  assert.equal(existsSync(configurationFile()), false);
});
