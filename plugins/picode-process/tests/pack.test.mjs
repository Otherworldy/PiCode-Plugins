import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACK = join(ROOT, "scripts", "pack.py");
const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

function hasPython() {
  try {
    execFileSync("python", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const scratch = [];
function packInto(label) {
  const out = mkdtempSync(join(tmpdir(), `picode-process-pack-${label}-`));
  scratch.push(out);
  execFileSync("python", [PACK, "--out", out], { encoding: "utf8" });
  const zip = join(out, `picode-process-${version}.zip`);
  const sha256 = readFileSync(`${zip}.sha256`, "utf8").trim().split(/\s+/)[0];
  return { out, zip, sha256 };
}

after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("picode-process packaging", { skip: !hasPython() && "python is unavailable" }, () => {
  it("builds byte-identical zip archives with matching sha256 and runtime-only allowlist", () => {
    const first = packInto("a");
    const second = packInto("b");
    assert.ok(existsSync(first.zip));
    assert.equal(first.sha256, second.sha256);
    assert.equal(first.sha256, createHash("sha256").update(readFileSync(first.zip)).digest("hex"));

    const listing = execFileSync(
      "python",
      [
        "-c",
        "import sys, zipfile; print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
        first.zip,
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split(/\r?\n/);

    assert.deepEqual(listing, [
      ".picode-plugin/plugin.json",
      "package.json",
      "README.md",
      "extensions/processes.ts",
      "src/process-manager.mjs",
      "ui/index.html",
      "ui/app.js",
      "ui/detail.js",
      "ui/detail.css",
      "ui/style.css",
    ]);
  });
});
