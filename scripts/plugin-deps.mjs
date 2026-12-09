import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function ensurePluginDependencies(cwd) {
  if (existsSync(join(cwd, "node_modules"))) return;
  const pnpm = existsSync(join(cwd, "pnpm-lock.yaml"));
  if (!pnpm && !existsSync(join(cwd, "package-lock.json"))) return;
  execFileSync(pnpm ? "corepack" : "npm", pnpm ? ["pnpm", "install", "--frozen-lockfile"] : ["ci"], {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}
