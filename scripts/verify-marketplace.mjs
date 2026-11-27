import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const checkRemote = process.argv.includes("--check-remote");
const marketplacePath = join(ROOT, "marketplace.json");
const marketplace = JSON.parse(readFileSync(marketplacePath, "utf8"));

assert.equal(marketplace.name, "picode-plugins-official", "marketplace name must be picode-plugins-official");
assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length > 0, "marketplace must list plugins");

const sdkPath = [
  process.env.PICODE_REPO_ROOT
    ? resolve(process.env.PICODE_REPO_ROOT, "apps/picode-cli/packages/plugin-sdk/dist/index.js")
    : "",
  resolve(ROOT, "../ZCode/apps/picode-cli/packages/plugin-sdk/dist/index.js"),
].find((candidate) => candidate && existsSync(candidate));

let validatePluginManifest = null;
if (sdkPath) {
  ({ validatePluginManifest } = await import(pathToFileURL(sdkPath).href));
}

const seenNames = new Set();

for (const entry of marketplace.plugins) {
  assert.ok(typeof entry.name === "string" && entry.name.length > 0);
  assert.equal(seenNames.has(entry.name), false, `duplicate plugin entry: ${entry.name}`);
  seenNames.add(entry.name);

  const pluginDir = join(ROOT, "plugins", entry.name);
  const manifest = JSON.parse(readFileSync(join(pluginDir, ".picode-plugin", "plugin.json"), "utf8"));
  assert.equal(entry.version, manifest.version, `version mismatch for ${entry.name}`);

  assert.equal(entry.source?.source, "url", `${entry.name}: source.source must be "url"`);
  assert.equal(entry.source?.type, "zip", `${entry.name}: source.type must be "zip"`);
  assert.ok(
    typeof entry.source?.url === "string" && entry.source.url.startsWith("https://"),
    `${entry.name}: source.url must be https`,
  );
  assert.match(entry.source?.sha256 ?? "", /^[a-f0-9]{64}$/, `${entry.name}: invalid sha256`);

  assert.ok(entry.displayName_i18n?.["en-US"] && entry.displayName_i18n?.["zh-CN"]);
  assert.ok(entry.description_i18n?.["en-US"] && entry.description_i18n?.["zh-CN"]);

  const localZip = join(ROOT, "dist", `${entry.name}-${entry.version}.zip`);
  if (existsSync(localZip)) {
    const actualSha = createHash("sha256").update(readFileSync(localZip)).digest("hex");
    assert.equal(actualSha, entry.source.sha256, `local zip sha256 mismatch for ${entry.name}`);
  }

  if (validatePluginManifest) {
    const report = validatePluginManifest(manifest);
    assert.deepEqual(report.issues, [], `manifest validation failed for ${entry.name}`);
  }

  if (checkRemote) {
    const res = await fetch(entry.source.url, { redirect: "follow" });
    assert.equal(res.status, 200, `remote zip fetch failed for ${entry.name}: ${res.status} ${entry.source.url}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const remoteSha = createHash("sha256").update(bytes).digest("hex");
    assert.equal(remoteSha, entry.source.sha256, `remote zip sha256 mismatch for ${entry.name}`);
    console.log(`[remote OK] ${entry.name}@${entry.version} (${bytes.length} bytes, sha256 verified)`);
  } else {
    console.log(`[local OK] ${entry.name}@${entry.version} sha256=${entry.source.sha256}`);
  }
}

console.log(`\nVerified ${marketplace.plugins.length} official plugins successfully.`);
