import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);

// This identifies the checkout at capture time, not the binary under test.
export async function checkoutBuild(cwd: string): Promise<string> {
  try {
    const { stdout } = await exec(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=normal",
      ],
      { cwd, timeout: 2500, maxBuffer: 1024 * 1024, windowsHide: true, encoding: "utf8" },
    );
    const oid = /^# branch\.oid ([a-f0-9]{40,64})\r?$/mu.exec(stdout)?.[1];
    if (!oid) return "";
    return oid.slice(0, 12) + (/^[12?u] /mu.test(stdout) ? " · dirty" : " · clean");
  } catch {
    return "";
  }
}
