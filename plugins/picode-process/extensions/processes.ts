import { Type } from "@sinclair/typebox";
import { createProcessManager } from "../src/process-manager.mjs";

const GUI_SYMBOL = Symbol.for("picode.plugin.gui");

function readGuiHandle(pi) {
  if (!pi || (typeof pi !== "object" && typeof pi !== "function")) return undefined;
  return pi[GUI_SYMBOL] ?? pi.gui;
}

function formatDisplayTitle(row) {
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const command = typeof row.command === "string" ? row.command.trim() : "";
  if (!name || name === command || command.startsWith(`${name} `)) {
    return command || name || row.id;
  }
  return `${name}: ${command}`;
}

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

export function createProcessesExtension(options = {}) {
  return function processesExtension(pi) {
    const gui = readGuiHandle(pi);
    let activeProcessId = null;

    const publishAll = () => {
      if (!gui) return;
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
      }));
      const runningRows = rows.filter((r) => r.running);
      const runningCount = runningRows.length;
      const finishedCount = rows.length - runningCount;
      const activeRow = rows.find((r) => r.id === activeProcessId) ?? null;

      gui.publishState("capsule", {
        runningCount,
        hasRunning: runningCount > 0,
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
        processes: runningRows,
      });

      gui.publishState("process-logs", {
        runningCount,
        hasProcesses: rows.length > 0,
        hasMultiple: rows.length > 1,
        hasFinished: finishedCount > 0,
        activeProcessId: activeRow?.id ?? null,
        activeStreamId: activeRow?.streamId ?? "none",
        activeTitle: activeRow?.displayTitle ?? {
          $i18n: {
            "en-US": "No processes",
            "zh-CN": "暂无进程",
          },
        },
        activeRunning: Boolean(activeRow?.running),
        processes: rows,
      });
    };

    const manager = createProcessManager({
      cwd: options.cwd ?? process.cwd(),
      onChange: publishAll,
      onOutput: (proc, chunk) => {
        gui?.pushStream(proc.streamId, chunk);
      },
    });

    if (gui) {
      gui.onCall("stop", async (params) => {
        const id = typeof params?.id === "string" ? params.id : "";
        if (!id) return { ok: false, error: "missing process id" };
        const result = await manager.stop(id);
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

    pi.registerTool({
      name: "process_start",
      label: "Start Background Process",
      description:
        "Start a long-running background shell command (preferring bash / Git Bash on Windows) and stream its output logs.",
      parameters: Type.Object({
        command: Type.String({ description: "Bash shell command to execute in the background" }),
        name: Type.Optional(Type.String({ description: "Short human-readable label" })),
        cwd: Type.Optional(Type.String({ description: "Optional working directory" })),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const row = manager.start({
          command: params.command,
          name: params.name,
          cwd: params.cwd ?? ctx?.cwd,
        });
        activeProcessId = row.id;
        publishAll();
        return {
          content: [{ type: "text", text: `Started background process ${row.id} (${row.name}): ${row.command}` }],
          details: row,
        };
      },
    });

    pi.registerTool({
      name: "process_list",
      label: "List Background Processes",
      description: "List running and completed background processes managed in this session.",
      parameters: Type.Object({
        status: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("running"), Type.Literal("exited")])),
      }),
      async execute(_toolCallId, params) {
        const rows = manager.list(params?.status ?? "all");
        const text =
          rows.length === 0
            ? "No background processes."
            : rows.map((r) => `${r.id} [${r.status}] ${r.name}: ${r.command}`).join("\n");
        return { content: [{ type: "text", text }], details: { processes: rows } };
      },
    });

    pi.registerTool({
      name: "process_output",
      label: "Read Process Output",
      description: "Read recent stdout/stderr lines of a managed background process.",
      parameters: Type.Object({
        id: Type.String({ description: "Process id returned by process_start" }),
        tailLines: Type.Optional(Type.Number({ description: "Maximum trailing lines (default 200)" })),
      }),
      async execute(_toolCallId, params) {
        const info = manager.output(params.id, params.tailLines);
        if (!info) {
          return { content: [{ type: "text", text: `Process ${params.id} not found.` }], isError: true };
        }
        return {
          content: [{ type: "text", text: info.text || `(no output yet; status=${info.status})` }],
          details: info,
        };
      },
    });

    pi.registerTool({
      name: "process_stop",
      label: "Stop Background Process",
      description: "Stop a running background process without interrupting the agent session.",
      parameters: Type.Object({
        id: Type.String({ description: "Process id to terminate" }),
      }),
      async execute(_toolCallId, params) {
        const res = await manager.stop(params.id);
        publishAll();
        if (!res.ok) {
          return { content: [{ type: "text", text: `Process ${params.id} not found.` }], isError: true };
        }
        return {
          content: [{ type: "text", text: `Stopped process ${params.id} (${res.process.status}).` }],
          details: res,
        };
      },
    });

    pi.on?.("session_shutdown", async () => {
      await manager.disposeAll();
    });

    publishAll();
  };
}

export default createProcessesExtension();
