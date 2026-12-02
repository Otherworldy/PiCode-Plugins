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

function lastLogLine(text) {
  const line =
    String(text ?? "")
      .split(/\r?\n/)
      .filter((entry) => entry.trim())
      .pop() ?? "";
  const trimmed = line.trim();
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}\u2026` : trimmed;
}

const PROCESS_ACTIONS = ["start", "list", "output", "stop"];
const STATUS_FILTERS = ["all", "running", "exited"];
const FINISH_NOTICE_TYPE = "picode_process_finish";
const CAPSULE_FINISHED_LIMIT = 5;

const STATUS_I18N: Record<string, { "en-US": string; "zh-CN": string }> = {
  running: { "en-US": "running", "zh-CN": "运行中" },
  terminating: { "en-US": "stopping", "zh-CN": "正在停止" },
  completed: { "en-US": "completed", "zh-CN": "已完成" },
  failed: { "en-US": "failed", "zh-CN": "已失败" },
  killed: { "en-US": "stopped", "zh-CN": "已停止" },
};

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

/** 胶囊行的状态文字：运行中不显示（已有秒表与停止按钮），终态显示落定原因。 */
function formatDisplayStatus(row) {
  if (row.running) return "";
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
    let activeProcessId = null;

    const publishSnapshot = () => {
      const rawRows = manager.list("all");
      const rawRunning = rawRows.filter((r) => r.running);
      if (!activeProcessId || !rawRows.some((r) => r.id === activeProcessId)) {
        activeProcessId = rawRunning[0]?.id ?? rawRows[0]?.id ?? null;
      }

      const rows = rawRows.map((row) => ({
        ...row,
        selected: row.id === activeProcessId,
        displayTitle: formatDisplayTitle(row),
        displaySummary: formatDisplaySummary(row),
        displayStatus: formatDisplayStatus(row),
        displayElapsed: formatElapsed(row.startedAt, row.endedAt),
      }));
      const runningRows = rows.filter((r) => r.running);
      const runningCount = runningRows.length;
      const finishedCount = rows.length - runningCount;
      const activeRow = rows.find((r) => r.id === activeProcessId) ?? null;
      // 胶囊只保留运行中的进程和最近几个终态进程，后者用来看到「用户已停止 / 已失败」。
      const recentFinished = rows
        .filter((r) => !r.running)
        .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
        .slice(0, CAPSULE_FINISHED_LIMIT);

      gui.publishState("capsule", {
        runningCount,
        hasRunning: runningCount > 0,
        hasProcesses: rows.length > 0,
        badge: runningCount > 0 ? String(runningCount) : "",
        summary:
          runningCount > 0
            ? {
                $i18n: {
                  "en-US": `${runningCount} running`,
                  "zh-CN": `${runningCount} 个运行中`,
                },
              }
            : "",
        processes: [...runningRows, ...recentFinished],
      });

      gui.publishState("process-logs", {
        runningCount,
        hasProcesses: rows.length > 0,
        hasMultiple: rows.length > 1,
        hasFinished: finishedCount > 0,
        activeProcessId: activeRow?.id ?? null,
        activeStreamId: activeRow?.streamId ?? "none",
        activeCommand: activeRow?.command ?? "",
        activeTitle: activeRow?.displayTitle ?? {
          $i18n: {
            "en-US": "No processes",
            "zh-CN": "暂无进程",
          },
        },
        activeRunning: Boolean(activeRow?.running),
        activeStopping: Boolean(activeRow?.stopping),
        processes: rows,
      });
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

    const manager = createProcessManager({
      cwd: options.cwd ?? process.cwd(),
      onChange: publishAll,
      onFinish: notifyFinished,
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

      gui.onCall("selectProcess", async (params) => {
        const id = typeof params?.id === "string" ? params.id : "";
        if (id) activeProcessId = id;
        publishAll();
        return { ok: true, activeProcessId };
      });

      gui.onCall("clearFinished", async () => {
        const res = manager.clearFinished();
        publishAll();
        return res;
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
        "Manage background shell processes in this session: start a long-running command, list processes, read recent output, and stop them.",
      promptSnippet:
        "Manage background shell processes: action start runs a long-running command, list shows processes, output reads recent logs, stop terminates one.",
      promptGuidelines: [
        "process tool: use action start for long-running commands (dev servers, watchers, builds) instead of shell background patterns like &, nohup, or setsid; run action list first when a duplicate would be noisy.",
        "process tool: always pass a short descriptive name with action start (e.g. dev-server, test-watcher); the UI and completion notices identify a process by that name, not by its command.",
        "process tool: action start returns immediately - keep working instead of sleeping; use action output when you need progress, and action stop to clean up.",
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
            description: "Process id from start or list. Required for output and stop.",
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
          });
          activeProcessId = row.id;
          publishAll();
          return textResult(`Started background process ${row.id} (${row.name}): ${row.command}`, {
            action,
            process: row,
          });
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
