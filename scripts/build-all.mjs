import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS_DIR = join(ROOT, "plugins");
const ROOT_DIST_DIR = join(ROOT, "dist");
const METADATA_PATH = join(ROOT, "scripts/catalog-metadata.json");

const args = new Set(process.argv.slice(2));
const skipUiBuild = args.has("--skip-ui-build");
const repoArgIndex = process.argv.indexOf("--repo");
const repo =
  repoArgIndex !== -1 && process.argv[repoArgIndex + 1]
    ? process.argv[repoArgIndex + 1]
    : "Otherworldy/PiCode-Plugins";

function detectPython() {
  for (const cmd of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    try {
      execFileSync(cmd, ["--version"], { stdio: "ignore" });
      return cmd;
    } catch {
      // try next
    }
  }
  throw new Error("Python 3 is required to pack PiCode plugins.");
}

function runCommand(cmd, cmdArgs, cwd) {
  execFileSync(cmd, cmdArgs, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && (cmd === "npm" || cmd === "npx"),
  });
}

const pythonCmd = detectPython();
const metadata = JSON.parse(readFileSync(METADATA_PATH, "utf8"));
const pluginNames = Object.keys(metadata.plugins);

mkdirSync(ROOT_DIST_DIR, { recursive: true });

const marketplaceEntries = [];

for (const name of pluginNames) {
  const pluginDir = join(PLUGINS_DIR, name);
  const manifestPath = join(pluginDir, ".picode-plugin", "plugin.json");
  const pkgPath = join(pluginDir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing plugin manifest: ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));

  if (manifest.name !== name) {
    throw new Error(`Plugin directory ${name} does not match manifest name ${manifest.name}`);
  }
  if (manifest.version !== pkg.version) {
    throw new Error(`Version mismatch for ${name}: manifest=${manifest.version}, package.json=${pkg.version}`);
  }

  if (!skipUiBuild && pkg.scripts?.["build:ui"]) {
    if (!existsSync(join(pluginDir, "node_modules"))) {
      console.log(`[${name}] npm ci`);
      runCommand("npm", ["ci"], pluginDir);
    }
    console.log(`[${name}] npm run build:ui`);
    runCommand("npm", ["run", "build:ui"], pluginDir);
  }

  console.log(`[${name}] ${pythonCmd} scripts/pack.py`);
  runCommand(pythonCmd, ["scripts/pack.py"], pluginDir);

  const zipName = `${name}-${manifest.version}.zip`;
  const shaName = `${zipName}.sha256`;
  const pluginZipPath = join(pluginDir, "dist", zipName);
  const pluginShaPath = join(pluginDir, "dist", shaName);
  if (!existsSync(pluginZipPath) || !existsSync(pluginShaPath)) {
    throw new Error(`Missing packed artifacts for ${name} in ${join(pluginDir, "dist")}`);
  }

  const shaRaw = readFileSync(pluginShaPath, "utf8").trim();
  const sha256 = shaRaw.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(`Invalid sha256 for ${name}: ${shaRaw}`);
  }

  copyFileSync(pluginZipPath, join(ROOT_DIST_DIR, zipName));
  copyFileSync(pluginShaPath, join(ROOT_DIST_DIR, shaName));

  const curated = metadata.plugins[name];
  const releaseTag = `${name}-v${manifest.version}`;
  const downloadUrl = `https://github.com/${repo}/releases/download/${releaseTag}/${zipName}`;

  marketplaceEntries.push({
    name,
    version: manifest.version,
    displayName: curated.displayName,
    displayName_i18n: curated.displayName_i18n,
    description: curated.description,
    description_i18n: curated.description_i18n,
    category: curated.category,
    tags: Array.isArray(manifest.keywords) ? manifest.keywords : [],
    author: metadata.author,
    homepage: `https://github.com/${repo}/tree/main/plugins/${name}`,
    source: {
      source: "url",
      type: "zip",
      url: downloadUrl,
      sha256,
    },
  });
}

const marketplace = {
  name: metadata.name,
  description: metadata.description,
  featured: metadata.featured,
  plugins: marketplaceEntries,
};

const marketplacePath = join(ROOT, "marketplace.json");
writeFileSync(marketplacePath, `${JSON.stringify(marketplace, null, 2)}\n`, "utf8");
console.log(`\nWrote ${marketplacePath} with ${marketplaceEntries.length} plugins.`);
for (const entry of marketplaceEntries) {
  console.log(`  - ${entry.name}@${entry.version} sha256=${entry.source.sha256}`);
}
