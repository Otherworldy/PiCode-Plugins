import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProcessManager, resolveProcessShell } from "../src/process-manager.mjs";

describe("process-manager", () => {
  it("prefers Git Bash on Windows and bash on POSIX before falling back", () => {
    const winGitBash = resolveProcessShell({
      platform: "win32",
      env: { ProgramFiles: "C:\\Program Files" },
      exists: (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe",
      findCommand: () => [],
    });
    assert.equal(winGitBash.file, "C:\\Program Files\\Git\\bin\\bash.exe");
    assert.deepEqual(winGitBash.args, ["-c"]);
    assert.equal(winGitBash.shell, false);

    const winGitFromWhere = resolveProcessShell({
      platform: "win32",
      env: {},
      exists: (p) => p === "D:\\Portable\\Git\\bin\\bash.exe",
      findCommand: (cmd) => (cmd === "git" ? ["D:\\Portable\\Git\\cmd\\git.exe"] : []),
    });
    assert.equal(winGitFromWhere.file, "D:\\Portable\\Git\\bin\\bash.exe");

    const winFallback = resolveProcessShell({
      platform: "win32",
      env: {},
      exists: () => false,
      findCommand: () => [],
    });
    assert.equal(winFallback.dialect, "system");
    assert.equal(winFallback.shell, true);

    const posixBash = resolveProcessShell({
      platform: "linux",
      env: {},
      exists: (p) => p === "/bin/bash",
      findCommand: () => [],
    });
    assert.equal(posixBash.file, "/bin/bash");
    assert.deepEqual(posixBash.args, ["-c"]);
  });

  it("executes bash loop syntax directly, streams chunks, reads tail, and stops cleanly", async (t) => {
    const chunks = [];
    let changeCount = 0;
    const manager = createProcessManager({
      onChange: () => {
        changeCount += 1;
      },
      onOutput: (proc, chunk) => {
        chunks.push({ id: proc.id, chunk });
      },
    });
    t.after(async () => {
      await manager.disposeAll();
    });

    const bashProc = manager.start({
      name: "loop",
      command: 'for i in 1 2; do echo "bash-tick:$i"; done',
    });
    const waitBash = Date.now() + 5000;
    while (manager.list("running").some((p) => p.id === bashProc.id) && Date.now() < waitBash) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const bashOut = manager.output(bashProc.id, 10);
    assert.equal(bashOut?.status, "completed");
    assert.ok(bashOut?.text.includes("bash-tick:1"));
    assert.ok(bashOut?.text.includes("bash-tick:2"));

    const proc = manager.start({
      name: "ticker",
      command: `"${process.execPath.replace(/\\/g, "/")}" -e "console.log('boot'); setInterval(() => console.log('tick'), 40);"`,
    });
    assert.equal(proc.status, "running");
    assert.equal(proc.running, true);

    const deadline = Date.now() + 4000;
    while (!chunks.some((item) => item.id === proc.id && item.chunk.includes("boot")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(chunks.some((item) => item.id === proc.id && item.chunk.includes("boot")));

    const out = manager.output(proc.id, 10);
    assert.ok(out && out.text.includes("boot"));

    const stopRes = await manager.stop(proc.id);
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.process.running, false);
    assert.ok(changeCount >= 2);

    const cleared = manager.clearFinished();
    assert.equal(cleared.removed, 2);
    assert.deepEqual(manager.list("all"), []);
  });
});
