import { accessSync, constants as fsConstants } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { basename, win32 } from "node:path";

const MAX_LOG_CHARS = 64 * 1024;
const KILL_GRACE_MS = 2500;
const EXIT_DRAIN_MS = 400;
const MAX_WATCH_PATTERNS = 20;
const WATCH_PATTERN_MAX_CHARS = 200;
const WATCH_CARRY_CHARS = 256;
const WATCH_CONTEXT_LINES = 8;
const WATCH_LINE_MAX_CHARS = 400;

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

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 归一化日志监听关键字：去空白、忽略大小写去重、限制长度与数量。
 * 监听语义是子串匹配（不做正则），因此日志里的正则特殊字符不会引发误报。
 */
export function normalizeWatchPatterns(input) {
  const raw = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  const patterns = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = item.trim().slice(0, WATCH_PATTERN_MAX_CHARS);
    if (!text) continue;
    if (patterns.some((pattern) => pattern.toLowerCase() === text.toLowerCase())) continue;
    patterns.push(text);
    if (patterns.length >= MAX_WATCH_PATTERNS) break;
  }
  return patterns;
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
  const onWatch = options.onWatch ?? (() => {});

  const processes = new Map();
  let nextId = 1;
  let disposed = false;

  function writeLog(proc, chunk) {
    if (!chunk) return;
    proc.log += chunk;
    if (proc.log.length > MAX_LOG_CHARS) {
      proc.log = proc.log.slice(proc.log.length - MAX_LOG_CHARS);
    }
    onOutput(proc, chunk);
  }

  function appendLog(proc, chunk) {
    if (!chunk) return;
    writeLog(proc, chunk);
    scanWatch(proc, chunk);
  }

  /**
   * 在“上一块尾部 + 新块”上做子串匹配，避免关键字被 stdout 的分块切断后漏报。
   * 命中后写一条日志标记（该标记不再参与匹配），再交给监听方唤醒会话。
   */
  function scanWatch(proc, chunk) {
    if (disposed) return;
    const merged = proc.matchCarry ? proc.matchCarry + chunk : chunk;
    proc.matchCarry = merged.slice(-WATCH_CARRY_CHARS);
    const armed = proc.watchers.filter((watcher) => watcher.armed);
    if (armed.length === 0) return;
    // 用转义后的字面量正则而不是 toLowerCase+indexOf：大小写折叠会改变字符串长度（如 İ），
    // 让命中位置错位到别的行。
    for (const watcher of armed) {
      const hit = watcher.matcher.exec(merged);
      if (hit) fireWatch(proc, watcher, merged, hit.index);
    }
  }

  function watchLine(text, index) {
    const start = text.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
    const end = text.indexOf("\n", index);
    return text.slice(start, end === -1 ? text.length : end);
  }

  function watchContext(text, index, matchedLine) {
    const before = text.slice(0, index).split(/\r?\n/).slice(0, -1);
    return [...before.slice(-(WATCH_CONTEXT_LINES - 1)), matchedLine].map((line) =>
      line.trim().slice(0, WATCH_LINE_MAX_CHARS),
    );
  }

  function fireWatch(proc, watcher, text, index) {
    watcher.armed = false;
    watcher.matchedAt = Date.now();
    const matchedLine = watchLine(text, index).trim().slice(0, WATCH_LINE_MAX_CHARS);
    const marker = `[process] watch matched "${watcher.pattern}"`;
    writeLog(proc, `${proc.log.endsWith("\n") || !proc.log ? "" : "\n"}${marker}\n`);
    onChange();
    try {
      onWatch({
        ...snapshotRow(proc),
        pattern: watcher.pattern,
        matchedLine,
        context: watchContext(text, index, matchedLine),
        // exit 到 finalize 之间有 400ms 的排空窗口，此时状态仍是 running，
        // 但子进程已经退出，通知不能再说“仍在运行”。
        exited: proc.exitCode !== null || proc.child.exitCode !== null,
      });
    } catch {
      // 监听方失败不能影响进程状态与日志流
    }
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
      watchers: proc.watchers.map((watcher) => ({
        pattern: watcher.pattern,
        armed: watcher.armed,
        matchedAt: watcher.matchedAt,
      })),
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
    // 进程结束后没有“待命中”的监听：未命中的关键字随进程一起失效，避免历史行谎报仍在监听。
    for (const watcher of proc.watchers) watcher.armed = false;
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

  function start({ command, name, cwd, watch }) {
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
      watchers: normalizeWatchPatterns(watch).map((pattern) => ({
        pattern,
        matcher: new RegExp(escapeRegExp(pattern), "i"),
        armed: true,
        matchedAt: null,
      })),
      matchCarry: "",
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

  /**
   * 给运行中的进程补挂日志监听。命中过的关键字再次挂载即重新武装；
   * 只匹配挂载之后的新输出，不会回头命中历史日志。
   */
  function watch(id, patterns) {
    const proc = processes.get(id);
    if (!proc) return { ok: false, reason: "not_found" };
    if (proc.done || proc.status !== "running") {
      return {
        ok: false,
        reason: proc.status === "terminating" ? "stopping" : "finished",
        process: snapshotRow(proc),
      };
    }
    const requested = normalizeWatchPatterns(patterns);
    if (requested.length === 0) return { ok: false, reason: "invalid_patterns", process: snapshotRow(proc) };

    const known = new Set(proc.watchers.map((watcher) => watcher.pattern.toLowerCase()));
    const fresh = requested.filter((pattern) => !known.has(pattern.toLowerCase()));
    // 先校验容量再改动：不能返回 watch_limit 的同时已经武装了部分关键字。
    if (proc.watchers.length + fresh.length > MAX_WATCH_PATTERNS) {
      return { ok: false, reason: "watch_limit", limit: MAX_WATCH_PATTERNS, process: snapshotRow(proc) };
    }

    // 只匹配挂载之后的新输出：先清掉上一块的残留，任何分支都不会误报旧文本。
    proc.matchCarry = "";
    const added = [];
    const alreadyArmed = [];
    for (const pattern of requested) {
      const existing = proc.watchers.find(
        (watcher) => watcher.pattern.toLowerCase() === pattern.toLowerCase(),
      );
      if (existing?.armed) {
        alreadyArmed.push(pattern);
        continue;
      }
      if (existing) {
        existing.armed = true;
        existing.matchedAt = null;
      } else {
        proc.watchers.push({
          pattern,
          matcher: new RegExp(escapeRegExp(pattern), "i"),
          armed: true,
          matchedAt: null,
        });
      }
      added.push(pattern);
    }

    if (added.length > 0) onChange();
    return { ok: true, added, alreadyArmed, process: snapshotRow(proc) };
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
    watch,
    output,
    stop,
    clearFinished,
    disposeAll,
  };
}
