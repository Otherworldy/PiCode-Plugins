import { accessSync, constants as fsConstants } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { basename, win32 } from "node:path";

const MAX_LOG_CHARS = 64 * 1024;
const KILL_GRACE_MS = 2500;
const EXIT_DRAIN_MS = 400;

/**
 * 没有显式命名时，用命令的第一个 token 生成一个短标签；
 * 只保留程序名，去掉目录、引号和常见脚本后缀，避免整条命令变成进程名。
 */
export function deriveProcessName(command) {
  const text = String(command ?? "").trim();
  const quoted = text.match(/^["'](.+?)["']/);
  const first = (quoted ? quoted[1] : (text.split(/\s+/)[0] ?? "")).replace(/^["']+|["']+$/g, "");
  if (!first) return "";
  const base = first.split(/[\\/]/).filter(Boolean).pop() ?? first;
  return base.replace(/\.(?:exe|cmd|bat|sh|ps1)$/i, "") || first;
}

function pathExists(filePath) {
  try {
    accessSync(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isLegacyWslBashPath(shellPath, env = process.env) {
  const normalized = win32.normalize(shellPath).toLowerCase();
  const systemRoot = env.SystemRoot;
  if (systemRoot && /^[a-z]:[\\/]/i.test(systemRoot)) {
    return ["System32", "Sysnative"].some(
      (dir) => normalized === win32.join(systemRoot, dir, "bash.exe").toLowerCase(),
    );
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function makeBashSpec(file, env, dialect) {
  if (isLegacyWslBashPath(file, env)) {
    return { dialect, file, args: ["-s"], commandTransport: "stdin", shell: false };
  }
  return { dialect, file, args: ["-c"], commandTransport: "argv", shell: false };
}

function defaultFindCommand(executable, platform) {
  try {
    const tool = platform === "win32" ? "where" : "which";
    const res = spawnSync(tool, [executable], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      return res.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
  } catch {
    // ignore command lookup failures
  }
  return [];
}

/**
 * 解析后台进程优先使用的 Shell：
 * - Windows 优先 Git Bash（SHELL -> 常见 Git 安装目录 -> git.exe 推导 -> PATH 中的 bash.exe），
 *   全部缺失时再回退系统默认 shell（cmd.exe），避免 POSIX 语法直接报“不是内部或外部命令”。
 * - POSIX 优先 SHELL / `/bin/bash` / PATH `bash`，缺失时回退 `sh`。
 */
export function resolveProcessShell(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? pathExists;
  const findCommand = options.findCommand ?? ((cmd) => defaultFindCommand(cmd, platform));
  const customShell = options.customShell;

  if (customShell === "system") {
    return { dialect: "system", shell: true };
  }
  if (typeof customShell === "string" && customShell.trim()) {
    const trimmed = customShell.trim();
    if (exists(trimmed)) {
      return makeBashSpec(trimmed, env, platform === "win32" ? "git-bash" : "posix");
    }
    return { dialect: "system", shell: true };
  }

  if (platform === "win32") {
    const envShell = typeof env.SHELL === "string" ? env.SHELL.trim() : "";
    if (envShell && /^bash(?:\.exe)?$/i.test(win32.basename(envShell)) && exists(envShell)) {
      return makeBashSpec(envShell, env, "git-bash");
    }

    const candidates = [];
    for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]) {
      if (root) candidates.push(win32.join(root, "Git", "bin", "bash.exe"));
    }
    if (env.LOCALAPPDATA) {
      candidates.push(win32.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
    }
    candidates.push(
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    );

    for (const candidate of candidates) {
      if (exists(candidate)) {
        return makeBashSpec(candidate, env, "git-bash");
      }
    }

    for (const gitExe of findCommand("git")) {
      const gitDir = win32.dirname(gitExe);
      const inferred = [
        win32.normalize(win32.join(gitDir, "..", "bin", "bash.exe")),
        win32.normalize(win32.join(gitDir, "..", "..", "bin", "bash.exe")),
      ];
      for (const candidate of inferred) {
        if (exists(candidate)) {
          return makeBashSpec(candidate, env, "git-bash");
        }
      }
    }

    for (const bashOnPath of findCommand("bash.exe")) {
      if (exists(bashOnPath) && !isLegacyWslBashPath(bashOnPath, env)) {
        return makeBashSpec(bashOnPath, env, "git-bash");
      }
    }
    for (const bashOnPath of findCommand("bash.exe")) {
      if (exists(bashOnPath)) {
        return makeBashSpec(bashOnPath, env, "git-bash");
      }
    }

    return { dialect: "system", shell: true };
  }

  const envShell = typeof env.SHELL === "string" ? env.SHELL.trim() : "";
  if (envShell && /^(?:bash|zsh)$/i.test(basename(envShell)) && exists(envShell)) {
    return makeBashSpec(envShell, env, "posix");
  }

  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash"]) {
    if (exists(candidate)) {
      return makeBashSpec(candidate, env, "posix");
    }
  }

  for (const bashOnPath of findCommand("bash")) {
    if (exists(bashOnPath)) {
      return makeBashSpec(bashOnPath, env, "posix");
    }
  }

  if (exists("/bin/sh")) {
    return makeBashSpec("/bin/sh", env, "posix");
  }
  return { dialect: "system", shell: true };
}

export function createProcessManager(options = {}) {
  const defaultCwd = options.cwd ?? process.cwd();
  const onChange = options.onChange ?? (() => {});
  const onOutput = options.onOutput ?? (() => {});
  const onFinish = options.onFinish ?? (() => {});

  const processes = new Map();
  let nextId = 1;
  let disposed = false;

  function appendLog(proc, chunk) {
    if (!chunk) return;
    proc.log += chunk;
    if (proc.log.length > MAX_LOG_CHARS) {
      proc.log = proc.log.slice(proc.log.length - MAX_LOG_CHARS);
    }
    onOutput(proc, chunk);
  }

  function snapshotRow(proc) {
    const running = proc.status === "running" || proc.status === "terminating";
    return {
      id: proc.id,
      streamId: proc.streamId,
      name: proc.name,
      command: proc.command,
      cwd: proc.cwd,
      status: proc.status,
      running,
      stopping: proc.status === "terminating",
      stopOrigin: proc.stopOrigin ?? null,
      pid: proc.pid ?? null,
      exitCode: proc.exitCode,
      startedAt: proc.startedAt,
      endedAt: proc.endedAt,
      summary: `${proc.name} (${proc.status})`,
    };
  }

  function releaseStdio(proc) {
    for (const stream of [proc.child.stdout, proc.child.stderr, proc.child.stdin]) {
      try {
        stream?.destroy();
      } catch {
        // stream already closed
      }
    }
  }

  /**
   * 唯一的状态落定入口：子进程可能已退出但其孙进程仍持有 stdio，
   * 导致 Node 永远不会派发 `close`。这里保证任何路径下状态都会收敛，
   * 避免 UI 卡在 running/terminating。
   * `fallbackReason` 区分自然退出与启动失败；显式 stop 走自己的 origin。
   */
  function finalize(proc, status, exitCode, fallbackReason = "exit") {
    if (proc.done) return false;
    proc.done = true;
    if (proc.exitTimer) {
      clearTimeout(proc.exitTimer);
      proc.exitTimer = null;
    }
    proc.status = status;
    if (exitCode !== undefined) proc.exitCode = exitCode;
    proc.endedAt = Date.now();
    releaseStdio(proc);
    proc.resolveExited?.();
    onChange();
    const origin = proc.stopOrigin ?? null;
    const reason = origin === "shutdown" ? "shutdown" : origin ? "stop" : fallbackReason;
    try {
      onFinish({ ...snapshotRow(proc), reason, origin });
    } catch {
      // 监听方失败不能影响进程状态收敛
    }
    return true;
  }

  function scheduleFinalize(proc, status) {
    if (proc.done || proc.exitTimer) return;
    proc.exitTimer = setTimeout(() => {
      proc.exitTimer = null;
      finalize(proc, status);
    }, EXIT_DRAIN_MS);
  }

  function exitStatus(proc, code) {
    if (proc.status === "terminating") return "killed";
    return (code ?? proc.exitCode) === 0 ? "completed" : "failed";
  }

  function list(statusFilter) {
    const all = [...processes.values()].map(snapshotRow);
    if (!statusFilter || statusFilter === "all") return all;
    if (statusFilter === "running") return all.filter((p) => p.running);
    return all.filter((p) => !p.running);
  }

  function start({ command, name, cwd }) {
    if (disposed) throw new Error("Process manager has been disposed");
    const cmdText = typeof command === "string" ? command.trim() : "";
    if (!cmdText) throw new Error("command must be a non-empty string");
    const id = `proc_${nextId++}`;
    const label =
      (typeof name === "string" && name.trim().replace(/\s+/g, " ")) ||
      deriveProcessName(cmdText) ||
      id;
    const workDir = (typeof cwd === "string" && cwd.trim()) || defaultCwd;

    const shellSpec = resolveProcessShell({ customShell: options.shell });
    const spawnEnv = shellSpec.file
      ? { ...process.env, SHELL: shellSpec.file, GIT_EDITOR: "true" }
      : process.env;
    const child = shellSpec.file
      ? spawn(
          shellSpec.file,
          shellSpec.commandTransport === "stdin" ? shellSpec.args : [...shellSpec.args, cmdText],
          {
            cwd: workDir,
            env: spawnEnv,
            shell: false,
            detached: process.platform !== "win32",
            windowsHide: true,
            stdio: [shellSpec.commandTransport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
          },
        )
      : spawn(cmdText, {
          cwd: workDir,
          env: spawnEnv,
          shell: true,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

    if (shellSpec.commandTransport === "stdin" && child.stdin) {
      child.stdin.write(`${cmdText}\n`);
      child.stdin.end();
    }

    const proc = {
      id,
      streamId: `proc-${id}`,
      name: label,
      command: cmdText,
      cwd: workDir,
      status: "running",
      pid: child.pid ?? null,
      exitCode: null,
      startedAt: Date.now(),
      endedAt: null,
      log: "",
      child,
      done: false,
      exitTimer: null,
      stopPromise: null,
      stopOrigin: null,
      resolveExited: null,
      exited: null,
    };
    proc.exited = new Promise((resolve) => {
      proc.resolveExited = resolve;
    });
    processes.set(id, proc);
    onChange();

    child.stdout?.on("data", (buf) => appendLog(proc, buf.toString("utf8")));
    child.stderr?.on("data", (buf) => appendLog(proc, buf.toString("utf8")));
    child.on("error", (err) => {
      appendLog(proc, `\n[process error] ${err.message}\n`);
      finalize(proc, "failed", undefined, "error");
    });
    child.on("exit", (code, signal) => {
      proc.exitCode = code ?? (signal ? 1 : null);
      proc.resolveExited?.();
      // 孙进程可能仍持有 stdout/stderr；短暂等待缓冲日志后强制落定。
      scheduleFinalize(proc, exitStatus(proc, code));
    });
    child.on("close", (code, signal) => {
      finalize(proc, exitStatus(proc, code), code ?? (signal ? 1 : null));
    });

    return snapshotRow(proc);
  }

  function output(id, tailLines = 200) {
    const proc = processes.get(id);
    if (!proc) return null;
    const lines = proc.log.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const limit = Math.max(1, Math.min(Number(tailLines) || 200, 2000));
    return {
      ...snapshotRow(proc),
      lines: lines.slice(-limit),
      text: lines.slice(-limit).join("\n"),
    };
  }

  function runTaskkill(pid) {
    return new Promise((resolve) => {
      let killer;
      try {
        killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // taskkill already gone
        }
        resolve(false);
      }, KILL_GRACE_MS);
      killer.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      killer.once("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
  }

  async function killTree(proc, signal) {
    const pid = proc.pid;
    if (pid && process.platform === "win32") {
      // taskkill 只能按 ppid 链找树；shell 退出后子进程已重新挂载，且 pid 可能被复用。
      if (proc.child.exitCode !== null) return false;
      if (await runTaskkill(pid)) return true;
    } else if (pid) {
      // POSIX：进程组即使组长已退出也仍然有效，可继续清理残留成员。
      try {
        process.kill(-pid, signal);
        return true;
      } catch {
        // process group already gone; fall back to a direct child kill below
      }
    }
    try {
      proc.child.kill(signal);
      return true;
    } catch {
      return false;
    }
  }

  function waitExited(proc, ms) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, ms);
      proc.exited.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async function stop(id, origin = "tool") {
    const proc = processes.get(id);
    if (!proc) return { ok: false, reason: "not_found" };
    if (proc.done) return { ok: true, alreadyExited: true, process: snapshotRow(proc) };
    if (proc.stopPromise) return proc.stopPromise;

    // Windows 无法在 shell 退出后按 ppid 链枚举遗留子进程；受管进程此时已结束，
    // 不要谎报 killed，而是用真实退出码落定。 POSIX 的进程组仍然有效，继续清理。
    if (process.platform === "win32" && proc.child.exitCode !== null) {
      finalize(proc, proc.exitCode === 0 ? "completed" : "failed");
      return { ok: true, alreadyExited: true, process: snapshotRow(proc) };
    }

    if (!proc.stopOrigin) proc.stopOrigin = origin;
    proc.status = "terminating";
    onChange();

    proc.stopPromise = (async () => {
      await killTree(proc, "SIGTERM");
      let exited = await waitExited(proc, KILL_GRACE_MS);
      if (!exited) {
        await killTree(proc, "SIGKILL");
        exited = await waitExited(proc, KILL_GRACE_MS);
      }
      // 无论 close 是否到达（孙进程可能一直持有 stdio），都必须落定。
      finalize(proc, "killed");
      return { ok: true, forced: !exited, process: snapshotRow(proc) };
    })();

    try {
      return await proc.stopPromise;
    } finally {
      proc.stopPromise = null;
    }
  }

  function clearFinished() {
    let removed = 0;
    for (const [id, proc] of processes.entries()) {
      if (proc.status !== "running" && proc.status !== "terminating") {
        processes.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) onChange();
    return { removed };
  }

  async function disposeAll() {
    if (disposed) return;
    disposed = true;
    const runningIds = [...processes.values()].filter((p) => !p.done).map((p) => p.id);
    await Promise.allSettled(runningIds.map((id) => stop(id, "shutdown")));
    for (const proc of processes.values()) finalize(proc, "killed");
  }

  return {
    start,
    list,
    output,
    stop,
    clearFinished,
    disposeAll,
  };
}
