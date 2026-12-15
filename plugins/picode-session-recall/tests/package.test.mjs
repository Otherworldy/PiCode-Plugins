import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, ".picode-plugin/plugin.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

test("manifest matches the package and declares one loadable Pi extension", () => {
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.piExtensions.length, 1);
  assert.ok(existsSync(join(root, manifest.piExtensions[0])), "extension entry must exist");
  assert.equal(manifest.toolLabels.session_recall.titleI18n["zh-CN"], "会话回溯");
  assert.ok(manifest.descriptionI18n["zh-CN"].includes("压缩"));
});

const python = process.platform === "win32" ? "python" : "python3";
let hasPython = true;
try {
  execFileSync(python, ["--version"], { stdio: "ignore" });
} catch {
  hasPython = false;
}

test("pack builds a deterministic ZIP with runtime files only", { skip: !hasPython }, () => {
  const dist = join(root, "dist");
  const zipPath = join(dist, `${pkg.name}-${pkg.version}.zip`);
  const sumPath = `${zipPath}.sha256`;
  for (const path of [zipPath, sumPath]) if (existsSync(path)) unlinkSync(path);
  execFileSync(python, ["scripts/pack.py"], { cwd: root, stdio: "pipe" });
  const first = readFileSync(join(dist, `${pkg.name}-${pkg.version}.zip.sha256`), "utf8");
  execFileSync(python, ["scripts/pack.py"], { cwd: root, stdio: "pipe" });
  const second = readFileSync(join(dist, `${pkg.name}-${pkg.version}.zip.sha256`), "utf8");
  assert.equal(first, second, "pack output must be reproducible");

  const listed = execFileSync(
    python,
    [
      "-c",
      "import sys,zipfile;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
      join(dist, `${pkg.name}-${pkg.version}.zip`),
    ],
    { encoding: "utf8" },
  ).trim();
  const names = listed.split(/\r?\n/);
  for (const required of [
    ".picode-plugin/plugin.json",
    "package.json",
    "README.md",
    "extensions/recall.ts",
    "src/recall.ts",
    "src/text.ts",
  ]) {
    assert.ok(names.includes(required), `zip missing ${required}`);
  }
  assert.ok(!names.some(name => name.startsWith("tests/")), "zip must not ship tests");
});
