import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createProcessManager,
  deriveProcessName,
  normalizeWatchPatterns,
  resolveProcessShell,
} from "../src/process-manager.mjs";

const bashSpec = resolveProcessShell();
const NO_BASH = bashSpec.dialect === "system" ? "bash is unavailable" : false;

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

  it("derives a short fallback name from the command instead of the whole command", () => {
    assert.equal(deriveProcessName('"C:/Program Files/nodejs/node.exe" -e "x"'), "node");
    assert.equal(deriveProcessName("bash -lc 'npm test'"), "bash");
    assert.equal(deriveProcessName("while true; do echo hi; done"), "while");
    assert.equal(deriveProcessName("   "), "");
  });

  it("normalizes watch keywords: trimmed, case-insensitively deduped, length and count capped", () => {
    assert.deepEqual(normalizeWatchPatterns(["  Error ", "error", 42, "", null]), ["Error"]);
    assert.deepEqual(normalizeWatchPatterns("ready in"), ["ready in"]);
    assert.deepEqual(normalizeWatchPatterns(undefined), []);
    assert.deepEqual(normalizeWatchPatterns(["a".repeat(400)])[0].length, 200);
    assert.equal(normalizeWatchPatterns(Array.from({ length: 30 }, (_, i) => `k${i}`)).length, 20);
  });

  it("reports one watch hit per keyword across chunk boundaries and re-arms on demand", { skip: NO_BASH }, async (t) => {
    const hits = [];
    const manager = createProcessManager({ onWatch: (hit) => hits.push(hit) });
    t.after(async () => {
      await manager.disposeAll();
    });

    // 关键字被两次 write 切断，验证跨分块匹配；第二次出现在重新武装之后。
    const script = [
      "process.stdout.write('boot boundary-')",
      "setTimeout(() => process.stdout.write('marker\\n'), 120)",
      "setTimeout(() => process.stdout.write('again boundary-marker\\n'), 1500)",
      "setInterval(() => {}, 1000)",
    ].join(";");
    // 第二个关键字正是命中标记里的文字：标记不能再次参与匹配（否则会自我触发）。
    const proc = manager.start({
      name: "watched",
      command: `"${process.execPath.replace(/\\/g, "/")}" -e "${script}"`,
      watch: ["boundary-marker", "watch matched"],
    });
    assert.deepEqual(
      proc.watchers.map((watcher) => watcher.pattern),
      ["boundary-marker", "watch matched"],
    );

    const deadline = Date.now() + 6000;
    while (hits.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].pattern, "boundary-marker");
    assert.equal(hits[0].matchedLine, "boot boundary-marker");
    assert.equal(hits[0].running, true);
    assert.ok(hits[0].context.includes("boot boundary-marker"));
    assert.ok(manager.output(proc.id, 20)?.text.includes('[process] watch matched "boundary-marker"'));

    // 一次性：命中后自动解除，后续同样文本不再通知；日志标记本身不会触发另一个关键字
    assert.equal(manager.list("all")[0].watchers[0].armed, false);
    assert.equal(manager.list("all")[0].watchers[1].armed, true);
    assert.ok(Number.isFinite(manager.list("all")[0].watchers[0].matchedAt));
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(hits.length, 1);

    // 再挂一次即重新武装，命中第二次输出
    const rearmed = manager.watch(proc.id, ["boundary-marker"]);
    assert.equal(rearmed.ok, true);
    assert.deepEqual(rearmed.added, ["boundary-marker"]);
    const again = Date.now() + 4000;
    while (hits.length < 2 && Date.now() < again) await new Promise((r) => setTimeout(r, 25));
    assert.equal(hits.length, 2);
    assert.equal(hits[1].matchedLine, "again boundary-marker");
    const invalid = manager.watch(proc.id, ["   "]);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.reason, "invalid_patterns");
  });

  it("rejects a watch that would exceed the keyword cap without arming part of it", { skip: NO_BASH }, async (t) => {
    const manager = createProcessManager({});
    t.after(async () => {
      await manager.disposeAll();
    });

    const full = Array.from({ length: 20 }, (_, index) => `keyword-${index}`);
    const proc = manager.start({
      name: "full",
      command: `"${process.execPath.replace(/\\/g, "/")}" -e "setInterval(() => {}, 1000)"`,
      watch: full,
    });
    const res = manager.watch(proc.id, ["keyword-0", "extra"]);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "watch_limit");
    const row = manager.list("all").find((item) => item.id === proc.id);
    assert.equal(row.watchers.length, 20);
    assert.equal(row.watchers.some((watcher) => watcher.pattern === "extra"), false);
    assert.equal(row.watchers.find((watcher) => watcher.pattern === "keyword-0").armed, true);

    // 已武装的关键字不占新额度：重复挂载仍然成功
    const again = manager.watch(proc.id, ["keyword-1"]);
    assert.equal(again.ok, true);
    assert.deepEqual(again.alreadyArmed, ["keyword-1"]);
  });

  it("refuses to watch a finished or unknown process", { skip: NO_BASH }, async (t) => {
    const manager = createProcessManager({});
    t.after(async () => {
      await manager.disposeAll();
    });

    const quick = manager.start({ name: "quick", command: "echo quick-done" });
    const deadline = Date.now() + 5000;
    while (manager.list("running").some((p) => p.id === quick.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const finished = manager.watch(quick.id, ["quick-done"]);
    assert.equal(finished.ok, false);
    assert.equal(finished.reason, "finished");

    // 结束时仍待命的关键字随之失效，历史行不会谎报仍在监听。
    const watched = manager.start({ name: "watched-quick", command: "echo watched-quick-done", watch: ["never-appears"] });
    const done = Date.now() + 5000;
    while (manager.list("running").some((p) => p.id === watched.id) && Date.now() < done) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(manager.list("all").find((p) => p.id === watched.id).watchers, [
      { pattern: "never-appears", armed: false, matchedAt: null },
    ]);

    const missing = manager.watch("proc_missing", ["x"]);
    assert.deepEqual(missing, { ok: false, reason: "not_found" });
  });

  it("reports finish reason and stop origin to the finish listener", { skip: NO_BASH }, async (t) => {
    const finishes = [];
    const manager = createProcessManager({ onFinish: (row) => finishes.push(row) });
    t.after(async () => {
      await manager.disposeAll();
    });

    const quick = manager.start({ name: "quick", command: "echo finish-probe" });
    const deadline = Date.now() + 5000;
    while (!finishes.some((row) => row.id === quick.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const natural = finishes.find((row) => row.id === quick.id);
    assert.equal(natural?.reason, "exit");
    assert.equal(natural?.origin, null);
    assert.equal(natural?.status, "completed");

    const long = manager.start({ name: "long", command: "sleep 30 & wait" });
    await new Promise((r) => setTimeout(r, 300));
    await manager.stop(long.id, "user");
    const stopped = finishes.find((row) => row.id === long.id);
    assert.equal(stopped?.reason, "stop");
    assert.equal(stopped?.origin, "user");
    assert.equal(stopped?.status, "killed");

    const shutdownProc = manager.start({ name: "shutdown-probe", command: "sleep 30 & wait" });
    await new Promise((r) => setTimeout(r, 300));
    await manager.disposeAll();
    const shutdownFinish = finishes.find((row) => row.id === shutdownProc.id);
    assert.equal(shutdownFinish?.reason, "shutdown");
    assert.equal(shutdownFinish?.origin, "shutdown");
  });

  it("executes bash loop syntax directly, streams chunks, reads tail, and stops cleanly", { skip: NO_BASH }, async (t) => {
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

  it("finalizes when the shell exits while a background child keeps stdio open", { skip: NO_BASH }, async (t) => {
    const manager = createProcessManager({});
    t.after(async () => {
      await manager.disposeAll();
    });

    const proc = manager.start({ name: "orphan", command: "sleep 3 & echo orphan-started" });
    const deadline = Date.now() + 5000;
    while (manager.list("running").some((p) => p.id === proc.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const row = manager.list("all").find((p) => p.id === proc.id);
    assert.equal(row?.status, "completed");
    assert.equal(row?.running, false);
    assert.ok(manager.output(proc.id, 10)?.text.includes("orphan-started"));
  });

  it("stop settles even when the child tree keeps the shell stdio open", { skip: NO_BASH }, async (t) => {
    const manager = createProcessManager({});
    t.after(async () => {
      await manager.disposeAll();
    });

    const proc = manager.start({ name: "holder", command: "sleep 30 & wait" });
    await new Promise((r) => setTimeout(r, 400));

    const startedAt = Date.now();
    const res = await manager.stop(proc.id);
    assert.equal(res.ok, true);
    assert.equal(res.process.running, false);
    assert.equal(res.process.stopping, false);
    assert.ok(Date.now() - startedAt < 15000);
    assert.equal(manager.list("running").length, 0);
  });

  it("returns alreadyExited for a finished process and dedupes concurrent stops", { skip: NO_BASH }, async (t) => {
    const manager = createProcessManager({});
    t.after(async () => {
      await manager.disposeAll();
    });

    const quick = manager.start({ name: "quick", command: "echo done" });
    const deadline = Date.now() + 5000;
    while (manager.list("running").some((p) => p.id === quick.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const again = await manager.stop(quick.id);
    assert.equal(again.ok, true);
    assert.equal(again.alreadyExited, true);
    assert.equal(again.process.running, false);

    const slow = manager.start({ name: "slow", command: "sleep 30 & wait" });
    await new Promise((r) => setTimeout(r, 400));
    const [first, second] = await Promise.all([manager.stop(slow.id), manager.stop(slow.id)]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.process.running, false);
    assert.equal(second.process.running, false);
    assert.equal(manager.list("running").length, 0);
  });
});
