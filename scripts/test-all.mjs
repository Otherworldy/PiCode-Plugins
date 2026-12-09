import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePluginDependencies } from "./plugin-deps.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const metadata = JSON.parse(readFileSync(join(ROOT, "scripts/catalog-metadata.json"), "utf8"));

for (const name of Object.keys(metadata.plugins)) {
  const pluginDir = join(ROOT, "plugins", name);
  ensurePluginDependencies(pluginDir);
  console.log(`\n=== Testing ${name} ===`);
  execFileSync("npm", ["test"], {
    cwd: pluginDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}
console.log("\nAll plugin test suites passed.");
