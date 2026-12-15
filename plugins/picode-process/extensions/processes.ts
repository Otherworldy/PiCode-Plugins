import { Type } from "@sinclair/typebox";
import { createProcessManager } from "../src/process-manager.mjs";

const GUI_SYMBOL = Symbol.for("picode.plugin.gui");

function readGuiHandle(pi) {
  if (!pi || (typeof pi !== "object" && typeof pi !== "function")) return undefined;
  return pi[GUI_SYMBOL] ?? pi.gui;
}

function formatDisplayTitle(row) {
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (name) return name;
  const command = typeof row.command === "string" ? row.command.trim() : "";
  return command || row.id;
}

function formatElapsed(startedAt, endedAt) {
  const ms = Math.max(0, (endedAt ?? Date.now()) - startedAt);
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}m${String(totalSeconds % 60).padStart(2, "0")}s`;
}

/** 日志监听关键字：数组优先，单个字符串也接受；真正的归一化在进程管理器里做。 */
function readWatchPatterns(params: any): string[] {
  const raw = params?.watch;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((item) => typeof item === "string" && item.trim());
}

function lastLogLine(text) {
  const line =
    String(text ?? "")
      .split(/\r?\n/)
      .filter((entry) => entry.trim())
      .pop() ?? "";
  const trimmed = line.trim();
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}\u2026` : trimmed;
}

const PROCESS_ACTIONS = ["start", "list", "output", "stop", "watch"];
const STATUS_FILTERS = ["all", "running", "exited"];
const FINISH_NOTICE_TYPE = "picode_process_finish";
const WATCH_NOTICE_TYPE = "picode_process_watch";
const WATCH_CONTEXT_MAX_LINES = 10;

const STATUS_I18N: Record<string, { "en-US": string; "zh-CN": string }> = {
  running: { "en-US": "running", "zh-CN": "运行中" },
  terminating: { "en-US": "stopping", "zh-CN": "正在停止" },
  completed: { "en-US": "completed", "zh-CN": "已完成" },
  failed: { "en-US": "failed", "zh-CN": "已失败" },
  killed: { "en-US": "stopped", "zh-CN": "已停止" },
};

const STATUS_TONE: Record<string, string> = {
  running: "success",
  terminating: "warning",
  completed: "neutral",
  failed: "danger",
  killed: "neutral",
};

function i18n(zh: string, en: string) {
  return { $i18n: { "en-US": en, "zh-CN": zh } };
}

function formatClock(timestamp: number) {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function formatDisplaySummary(row) {
  const statusMap = STATUS_I18N[row.status];
  if (!statusMap) return row.summary;
  return {
    $i18n: {
      "en-US": `${row.name} (${statusMap["en-US"]})`,
      "zh-CN": `${row.name} (${statusMap["zh-CN"]})`,
    },
  };
}

/** 列表与日志详情共用的状态徽标：运行中、正在停止、以及终态的落定原因。 */
function formatDisplayStatus(row) {
  if (row.stopping) return { $i18n: STATUS_I18N.terminating };
  if (row.running) return { $i18n: STATUS_I18N.running };
  const byUser = row.status === "killed" && row.stopOrigin === "user";
  const labels = byUser
    ? { "en-US": "stopped by user", "zh-CN": "用户已停止" }
    : row.stopOrigin === "shutdown"
      ? { "en-US": "stopped (session closed)", "zh-CN": "已停止（会话关闭）" }
      : (STATUS_I18N[row.status] ?? { "en-US": row.status, "zh-CN": row.status });
  return { $i18n: labels };
}

/** 写进进程日志流的一行终态标记，让侧栏日志按时间顺序看得到停止原因。 */
function finishLogLine(row) {
  const elapsed = formatElapsed(row.startedAt, row.endedAt);
  if (row.status === "killed") {
    const who = row.stopOrigin === "user" ? "stopped by user" : "stopped";
    return `[process] ${who} after ${elapsed}`;
  }
  const exit =
    row.exitCode === null || row.exitCode === undefined ? "" : ` exit=${row.exitCode}`;
  if (row.status === "completed") return `[process] exited after ${elapsed}${exit}`;
  return `[process] ended (${row.status}) after ${elapsed}${exit}`;
}

export function createProcessesExtension(options = {}) {
  return function processesExtension(pi) {
    const gui = readGuiHandle(pi);
    let detailId: string | null = null;

    const buildSnapshot = () => {
      const rawRows = manager.list("all");
      if (detailId && !rawRows.some((row) => row.id === detailId)) detailId = null;

      const rows = rawRows.map((row) => {
        const statusTone = STATUS_TONE[row.status] ?? "neutral";
        return {
          ...row,
          selected: row.id === detailId,
          displayTitle: formatDisplayTitle(row),
          displaySummary: formatDisplaySummary(row),
          displayStatus: formatDisplayStatus(row),
          displayElapsed: formatElapsed(row.startedAt, row.endedAt),
          statusTone,
          settled: !row.running,
          completed: row.status === "completed",
          failed: row.status === "failed",
          stopped: row.status === "killed",
          canStop: row.running && !row.stopping,
        };
      });
      const runningRows = rows
        .filter((r) => r.running)
        .sort((a, b) => b.startedAt - a.startedAt);
      const finishedRows = rows
        .filter((r) => !r.running)
        .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
      const runningCount = runningRows.length;
      const finishedCount = finishedRows.length;
      const totalCount = rows.length;

      const listRow = (row) => ({
        id: row.id,
        streamId: row.streamId,
        name: row.displayTitle,
        command: row.command,
        status: row.status,
        running: row.running,
        stopping: row.stopping,
        stopOrigin: row.stopOrigin,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        exitCode: row.exitCode,
        pid: row.pid,
        watchers: row.watchers,
      });

      const panel = {
        detailId,
        processes: rows.map(listRow),
        runningCount,
        finishedCount,
        totalCount,
      };

      const capsule = {
        runningCount,
        hasRunning: runningCount > 0,
        // Only the composer uses this badge; the collapsed status capsule has no process tag.
        badge: runningCount > 0 ? String(runningCount) : "",
        summary: runningCount > 0 ? i18n(`${runningCount} 个运行中`, `${runningCount} running`) : "",
        runningLabel: i18n(`${runningCount} 个运行中`, `${runningCount} running`),
        processes: runningRows,
      };

      return { panel, capsule };
    };

    // 侧栏列表/日志是自定义 page：只发原始字段，筛选/分组/文案由页面本地处理。
    const publishSnapshot = () => {
      const snapshot = buildSnapshot();
      gui.publishState("capsule", snapshot.capsule);
      gui.publishState("process-logs", snapshot.panel);
    };

    const publishAll = () => {
      if (!gui) return;
      try {
        publishSnapshot();
      } catch {
        // GUI surface may already be torn down (shutdown finalization).
      }
    };

    // 终态回传会话：display:false 只进模型上下文（空闲时留给下一轮，运行中 steer 送达），
    // 转录里不再出现拟人化的文本段落；用户可见的状态走胶囊行与日志流。
    // 模型自己 process stop 的结果已经在工具返回里，不重复通知。
    function notifyFinished(row) {
      if (!row || row.reason === "shutdown") return;
      const userFacing = row.reason === "stop" ? row.origin === "user" : true;

      try {
        gui?.pushStream(row.streamId, `\n${finishLogLine(row)}\n`);
      } catch {
        // stream may already be gone (shutdown finalization)
      }
      if (row.reason === "stop" && row.origin !== "user") return;

      const elapsed = formatElapsed(row.startedAt, row.endedAt);
      let content;
      if (row.reason === "stop") {
        content = `Background process ${row.id} (${row.name}) was stopped by the user after ${elapsed}.`;
      } else if (row.reason === "error") {
        content = `Background process ${row.id} (${row.name}) failed to start after ${elapsed}.`;
      } else if (row.status === "completed") {
        content = `Background process ${row.id} (${row.name}) finished with exit code 0 after ${elapsed}.`;
      } else {
        content = `Background process ${row.id} (${row.name}) exited with code ${
          row.exitCode ?? "unknown"
        } after ${elapsed}.`;
      }
      if (userFacing && (row.reason === "stop" || row.status !== "completed")) {
        let tail = "";
        try {
          tail = lastLogLine(manager.output(row.id, 5)?.text);
        } catch {
          // process already cleared
        }
        if (tail) content += `\nLast output: ${tail}`;
      }

      try {
        pi.sendMessage?.({
          customType: FINISH_NOTICE_TYPE,
          display: false,
          content,
          details: { ...row, notice: true },
        });
      } catch {
        // session may already be torn down (shutdown race)
      }
    }

    // 日志关键字命中：与终态通知一样只进模型上下文（display:false），
    // 但带上 triggerTurn，空闲会话会被直接唤醒回一轮，不用模型轮询 output。
    function notifyWatch(hit) {
      const elapsed = formatElapsed(hit.startedAt, hit.matchedAt);
      // exit 与 finalize 之间有 400ms 排空窗口，此时状态还是 running 但子进程已经退出。
      const state = hit.exited
        ? "it has already exited"
        : hit.stopping
          ? "it is stopping"
          : "it is still running";
      let content = `Background process ${hit.id} (${hit.name}) matched log keyword "${hit.pattern}" after ${elapsed}; ${state}.`;
      if (hit.matchedLine) content += `\nMatched line: ${hit.matchedLine}`;
      const context = Array.isArray(hit.context) ? hit.context.slice(-WATCH_CONTEXT_MAX_LINES) : [];
      if (context.length > 1) content += `\nRecent output:\n${context.join("\n")}`;
      content += hit.exited
        ? "\nThe process has already exited, so this keyword is no longer armed."
        : "\nThis keyword is now disarmed; call process action watch to arm it again.";

      try {
        pi.sendMessage?.(
          { customType: WATCH_NOTICE_TYPE, display: false, content, details: { ...hit, notice: true } },
          { triggerTurn: true },
        );
      } catch {
        // session may already be torn down (shutdown race)
      }
    }

    const manager = createProcessManager({
      cwd: options.cwd ?? process.cwd(),
      onChange: publishAll,
      onFinish: notifyFinished,
      onWatch: notifyWatch,
      onOutput: (proc, chunk) => {
        gui?.pushStream(proc.streamId, chunk);
      },
    });

    if (gui) {
      gui.onCall("stop", async (params) => {
        const id = typeof params?.id === "string" ? params.id : "";
        if (!id) return { ok: false, error: "missing process id" };
        const result = await manager.stop(id, "user");
        publishAll();
        return result;
      });

      const select = (params) => {
        const id = params?.id;
        if (!manager.list("all").some((row) => row.id === id)) return { ok: false };
        detailId = id;
        publishAll();
        return { ok: true };
      };
      const list = () => {
        detailId = null;
        publishAll();
        return { ok: true };
      };

      // Actions inside the page change state only. Native entries also focus
      // this session's one panel, after publishing the requested view.
      gui.onCall("selectProcess", select);
      gui.onCall("backToList", list);
      gui.onCall("openProcess", (params) => {
        const res = select(params);
        if (res.ok) gui.openSurface("process-logs");
        return res;
      });
      gui.onCall("openList", () => {
        const res = list();
        gui.openSurface("process-logs");
        return res;
      });

      gui.onCall("refresh", () => {
        const { panel } = buildSnapshot();
        const log = panel.detailId ? (manager.output(panel.detailId, 200)?.text ?? "").slice(-20000) : "";
        return { panel, log };
      });

      gui.onCall("clearFinished", async () => {
        const res = manager.clearFinished();
        publishAll();
        return res;
      });

      gui.onCall("clearAll", async () => {
        const running = manager.list("running");
        await Promise.allSettled(running.map((row) => manager.stop(row.id, "user")));
        manager.clearFinished();
        detailId = null;
        publishAll();
        return { ok: true };
      });
    }

    const textResult = (text, details) => ({ content: [{ type: "text", text }], details });
    const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });
    const readString = (params, key) =>
      typeof params?.[key] === "string" ? params[key].trim() : "";

    // Provider-friendly string enums: `Type.Union`/`Type.Literal` emits anyOf/const,
    // which Google's API rejects.
    const stringEnum = (values, description) =>
      Type.Unsafe({ type: "string", enum: values, description });

    pi.registerTool({
      name: "process",
      label: "Process",
      description:
        "Manage background shell processes in this session: start a long-running command, list processes, read recent output, watch their logs for keywords that wake the session, and stop them.",
      promptSnippet:
        "Manage background shell processes: action start runs a long-running command, list shows processes, output reads recent logs, watch arms log keywords, stop terminates one.",
      promptGuidelines: [
        "process tool: use action start for long-running commands (dev servers, watchers, builds) instead of shell background patterns like &, nohup, or setsid; run action list first when a duplicate would be noisy.",
        "process tool: always pass a short descriptive name with action start (e.g. dev-server, test-watcher); the UI and completion notices identify a process by that name, not by its command.",
        "process tool: action start returns immediately - keep working instead of sleeping; use action output when you need progress, and action stop to clean up.",
        "process tool: pass watch keywords (with action start, or action watch on a running process) instead of polling output when you need to react to specific log lines such as errors or ready banners; matching is a case-insensitive substring, and each keyword reports once, then you must arm it again.",
      ],
      parameters: Type.Object({
        action: stringEnum(PROCESS_ACTIONS, "Operation to perform."),
        command: Type.Optional(
          Type.String({ description: "Shell command to run. Required for start." }),
        ),
        name: Type.Optional(
          Type.String({
            description:
              "Short human-readable label shown in the UI and notices, e.g. dev-server. Always provide it for start; do not paste the command.",
          }),
        ),
        cwd: Type.Optional(
          Type.String({ description: "Working directory. Only for start." }),
        ),
        id: Type.Optional(
          Type.String({
            description: "Process id from start or list. Required for output, stop and watch.",
          }),
        ),
        status: Type.Optional(
          stringEnum(["all", "running", "exited"], "Status filter. Only for list; defaults to all."),
        ),
        tailLines: Type.Optional(
          Type.Number({
            description: "Maximum trailing lines. Only for output; defaults to 200.",
          }),
        ),
        watch: Type.Optional(
          Type.Array(Type.String({ maxLength: 200 }), {
            maxItems: 20,
            description:
              "Log keywords that wake the session when their text appears in the output, e.g. error or ready. Only for start and watch. Case-insensitive substring match; each keyword reports once.",
          }),
        ),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const action = params?.action;

        if (action === "start") {
          const command = readString(params, "command");
          if (!command) return errorResult("process start requires command.");
          const row = manager.start({
            command,
            name: readString(params, "name") || undefined,
            cwd: readString(params, "cwd") || ctx?.cwd,
            watch: readWatchPatterns(params),
          });
          publishAll();
          const watching = (row.watchers ?? []).filter((watcher) => watcher.armed).map((w) => w.pattern);
          const watchNote = watching.length
            ? `\nWatching for: ${watching.join(", ")} (each keyword reports once).`
            : "";
          return textResult(
            `Started background process ${row.id} (${row.name}): ${row.command}${watchNote}`,
            { action, process: row },
          );
        }

        if (action === "watch") {
          const id = readString(params, "id");
          if (!id) return errorResult("process watch requires id.");
          const patterns = readWatchPatterns(params);
          if (patterns.length === 0) return errorResult("process watch requires watch keywords.");
          const res = manager.watch(id, patterns);
          publishAll();
          if (!res.ok) {
            if (res.reason === "finished") {
              return errorResult(`Process ${id} already finished; start it again to watch its log.`);
            }
            if (res.reason === "stopping") {
              return errorResult(`Process ${id} is stopping; arm log keywords after it is running again.`);
            }
            if (res.reason === "invalid_patterns") {
              return errorResult("process watch requires non-empty watch keywords.");
            }
            if (res.reason === "watch_limit") {
              return errorResult(`Process ${id} already watches the maximum of ${res.limit} keywords.`);
            }
            return errorResult(`Process ${id} not found.`);
          }
          const text =
            (res.added as string[]).length > 0
              ? `Watching process ${id} (${res.process.name}) for: ${(res.added as string[]).join(", ")}. Each keyword reports once.`
              : `Process ${id} (${res.process.name}) is already watching: ${(res.alreadyArmed as string[]).join(", ")}.`;
          return textResult(text, { action, ...res });
        }

        if (action === "list") {
          const status = STATUS_FILTERS.includes(params?.status) ? params.status : "all";
          const rows = manager.list(status);
          const text =
            rows.length === 0
              ? "No background processes."
              : rows.map((r) => `${r.id} [${r.status}] ${r.name}: ${r.command}`).join("\n");
          return textResult(text, { action, processes: rows });
        }

        if (action === "output") {
          const id = readString(params, "id");
          if (!id) return errorResult("process output requires id.");
          const info = manager.output(id, params?.tailLines);
          if (!info) return errorResult(`Process ${id} not found.`);
          return textResult(info.text || `(no output yet; status=${info.status})`, {
            action,
            ...info,
          });
        }

        if (action === "stop") {
          const id = readString(params, "id");
          if (!id) return errorResult("process stop requires id.");
          const res = await manager.stop(id);
          publishAll();
          if (!res.ok) return errorResult(`Process ${id} not found.`);
          return textResult(`Stopped process ${id} (${res.process.status}).`, { action, ...res });
        }

        return errorResult(
          `Unsupported process action: ${String(action)}. Use ${PROCESS_ACTIONS.join(", ")}.`,
        );
      },
    });

    pi.on?.("session_shutdown", async () => {
      await manager.disposeAll();
    });

    publishAll();
  };
}

export default createProcessesExtension();
