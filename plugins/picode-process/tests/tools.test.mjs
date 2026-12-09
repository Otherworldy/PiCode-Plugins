import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, ".picode-plugin/plugin.json"), "utf8"));

// The extension imports `@sinclair/typebox`, which ships with the PiCode host rather
// than this repo. Map it to a minimal schema builder so the real extension can run here.
const TYPEBOX_STUB = `export const Type = {
  Object: (properties, options = {}) => ({ type: "object", properties, ...options }),
  String: (options = {}) => ({ type: "string", ...options }),
  Number: (options = {}) => ({ type: "number", ...options }),
  Optional: (schema) => schema,
  Literal: (value) => ({ const: value }),
  Union: (schemas, options = {}) => ({ anyOf: schemas, ...options }),
  Unsafe: (schema) => schema,
};`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@sinclair/typebox") {
      return {
        url: `data:text/javascript,${encodeURIComponent(TYPEBOX_STUB)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { createProcessesExtension } = await import("../extensions/processes.ts");

function createFakePi() {
  return {
    tools: [],
    handlers: {},
    messages: [],
    registerTool(definition) {
      this.tools.push(definition);
    },
    on(event, handler) {
      this.handlers[event] = handler;
    },
    sendMessage(message, options) {
      this.messages.push({ message, options });
    },
  };
}

function createFakeGui() {
  return {
    states: {},
    calls: {},
    streams: [],
    openSurfaces: [],
    publishState(surfaceId, state) {
      this.states[surfaceId] = state;
    },
    pushStream(streamId, chunk) {
      this.streams.push({ streamId, chunk });
    },
    onCall(action, handler) {
      this.calls[action] = handler;
    },
    openSurface(surfaceId) {
      this.openSurfaces.push(surfaceId);
    },
  };
}

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error("timed out waiting for condition"));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

async function findOutput(tool, id, ctx, predicate) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = await tool.execute("output", { action: "output", id, tailLines: 10 }, null, null, ctx);
    if (predicate(result.content[0].text)) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`process ${id} never produced the expected output`);
}

describe("picode-process tools", () => {
  it("registers exactly one tool named process with action-scoped parameters", () => {
    const pi = createFakePi();
    createProcessesExtension()(pi);

    assert.equal(pi.tools.length, 1);
    const [tool] = pi.tools;
    assert.equal(tool.name, "process");
    assert.deepEqual(Object.keys(manifest.toolLabels ?? {}), [tool.name]);
    assert.deepEqual(Object.keys(tool.parameters.properties), [
      "action",
      "command",
      "name",
      "cwd",
      "id",
      "status",
      "tailLines",
    ]);
    // Provider-friendly enum, not anyOf/const (Google rejects anyOf).
    assert.deepEqual(tool.parameters.properties.action.enum, ["start", "list", "output", "stop"]);
    assert.equal(tool.parameters.properties.action.anyOf, undefined);
    assert.equal(tool.parameters.properties.status.enum.join(","), "all,running,exited");
  });

  it("labels processes by name, keeps terminal states out of the transcript, and shows them in capsule and log", async () => {
    const pi = createFakePi();
    pi.gui = createFakeGui();
    createProcessesExtension()(pi);
    const [tool] = pi.tools;
    const ctx = { cwd: process.cwd() };
    const longRunning = `"${process.execPath.replace(/\\/g, "/")}" -e "setInterval(() => {}, 1000)"`;

    try {
      // 显式名称：界面只展示名称，不再拼上整条命令
      const named = await tool.execute(
        "start-named",
        { action: "start", command: longRunning, name: "tick-1s" },
        null,
        null,
        ctx,
      );
      const namedId = named.details.process.id;
      const namedRow = pi.gui.states.capsule.processes.find((row) => row.id === namedId);
      assert.equal(namedRow?.displayTitle, "tick-1s");
      assert.match(namedRow?.displaySummary.$i18n["zh-CN"], /^tick-1s \(/);

      // 手动停止：进模型上下文但不进转录（display:false），状态落在胶囊与日志流里
      const stopResult = await pi.gui.calls.stop({ id: namedId });
      assert.equal(stopResult.ok, true);
      const userNotice = await waitFor(() =>
        pi.messages.find((entry) => entry.message.details?.id === namedId),
      );
      assert.equal(userNotice.message.customType, "picode_process_finish");
      assert.equal(userNotice.message.display, false);
      assert.match(userNotice.message.content, new RegExp(`${namedId} \\(tick-1s\\) was stopped by the user`));

      // 浮动胶囊只保留运行中的进程，终态历史落在侧栏列表里
      assert.equal(pi.gui.states.capsule.processes.some((row) => row.id === namedId), false);
      const stoppedRow = pi.gui.states["process-logs"].processes.find((row) => row.id === namedId);
      assert.equal(stoppedRow?.running, false);
      assert.equal(stoppedRow?.status, "killed");
      assert.equal(stoppedRow?.stopOrigin, "user");
      // A history-only session no longer contributes a capsule section.
      assert.equal(pi.gui.states.capsule.hasRunning, false);
      assert.equal(pi.gui.states.capsule.badge, "");
      assert.equal(pi.gui.states["capsule-badge"], undefined);
      assert.ok(Number.isFinite(stoppedRow?.endedAt));
      assert.ok(
        pi.gui.streams.some(
          (item) => item.streamId === stoppedRow.streamId && item.chunk.includes("stopped by user"),
        ),
      );

      // 工具自己 stop：不重复通知
      const selfStopped = await tool.execute(
        "start-self-stop",
        { action: "start", command: longRunning, name: "self-stop" },
        null,
        null,
        ctx,
      );
      const selfStoppedId = selfStopped.details.process.id;
      assert.equal(pi.gui.states["process-logs"].totalCount, 2);
      assert.equal(pi.gui.states.capsule.hasRunning, true);
      assert.equal(pi.gui.states.capsule.runningLabel.$i18n["zh-CN"], "1 个运行中");
      await tool.execute("stop-self", { action: "stop", id: selfStoppedId }, null, null, ctx);
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(
        pi.messages.filter((entry) => entry.message.details?.id === selfStoppedId).length,
        0,
      );

      // 自然结束：同样只进上下文，胶囊里显示已完成
      const quick = await tool.execute(
        "start-quick",
        { action: "start", command: "echo quick-marker" },
        null,
        null,
        ctx,
      );
      const quickId = quick.details.process.id;
      assert.equal(quick.details.process.name, "echo");
      const exitNotice = await waitFor(() =>
        pi.messages.find((entry) => entry.message.details?.id === quickId),
      );
      assert.equal(exitNotice.message.display, false);
      assert.match(exitNotice.message.content, /finished with exit code 0/);
      const finishedRow = pi.gui.states["process-logs"].processes.find((row) => row.id === quickId);
      assert.equal(finishedRow?.status, "completed");
      assert.equal(finishedRow?.exitCode, 0);
    } finally {
      await pi.handlers.session_shutdown();
    }
  });

  it("publishes raw process rows for the list page and handles clear actions", async () => {
    const pi = createFakePi();
    pi.gui = createFakeGui();
    createProcessesExtension()(pi);
    const [tool] = pi.tools;
    const ctx = { cwd: process.cwd() };
    const longRunning = `"${process.execPath.replace(/\\/g, "/")}" -e "setInterval(() => {}, 1000)"`;
    const pane = () => pi.gui.states["process-logs"];


    try {
      const started = await tool.execute(
        "start-ui",
        { action: "start", command: longRunning, name: "ui-probe" },
        null,
        null,
        ctx,
      );
      const id = started.details.process.id;

      // 列表页拿到原始行，自行做筛选/分组/本地化
      assert.equal(pane().totalCount, 1);
      assert.equal(pane().runningCount, 1);
      assert.equal(pane().processes[0]?.id, id);
      assert.equal(pane().processes[0]?.name, "ui-probe");
      assert.equal(pane().processes[0]?.status, "running");
      assert.equal(pane().processes[0]?.running, true);
      assert.equal(pi.gui.states.capsule.badge, "1");
      assert.equal(pi.gui.states["capsule-badge"], undefined);
      assert.equal(pi.gui.states.capsule.hasRunning, true);
      assert.deepEqual(pi.gui.states.capsule.processes.map((p) => p.id), [id]);
      assert.equal(pane().detailId, null);
      assert.equal(pi.gui.states["process-detail"], undefined);

      // External entries focus one panel; in-panel navigation never mounts a new page.
      await pi.gui.calls.openProcess({ id });
      assert.deepEqual(pi.gui.openSurfaces, ["process-logs"]);
      assert.equal(pane().detailId, id);
      await pi.gui.calls.backToList();
      assert.equal(pane().detailId, null);
      await pi.gui.calls.selectProcess({ id });
      assert.equal(pane().detailId, id);
      assert.deepEqual(pi.gui.openSurfaces, ["process-logs"]);
      const refreshed = await pi.gui.calls.refresh();
      assert.deepEqual(refreshed.panel, pane());
      assert.equal(typeof refreshed.log, "string");
      assert.equal((await pi.gui.calls.openProcess({ id: "missing" })).ok, false);
      assert.deepEqual(pi.gui.openSurfaces, ["process-logs"]);

      // Opening "all history" also clears a previously selected process.
      await pi.gui.calls.openList();
      assert.deepEqual(pi.gui.openSurfaces, ["process-logs", "process-logs"]);
      assert.equal(pane().detailId, null);
      await pi.gui.calls.selectProcess({ id });

      // 停止后列表行落定，composer 计数归零并隐藏
      await pi.gui.calls.stop({ id });
      const settled = await waitFor(() => pane().processes.find((row) => !row.running));
      assert.equal(settled?.status, "killed");
      assert.equal(settled?.stopOrigin, "user");
      assert.equal(pi.gui.states.capsule.badge, "");
      assert.deepEqual(pi.gui.states.capsule.processes, []);

      // 清除已结束
      const cleared = await pi.gui.calls.clearFinished();
      assert.ok(cleared);
      assert.deepEqual(pane().processes, []);
      assert.equal(pane().detailId, null);

      // 清空全部：先停掉运行中的进程，再删除全部记录
      const first = await tool.execute("start-a", { action: "start", command: longRunning, name: "a" }, null, null, ctx);
      const second = await tool.execute("start-b", { action: "start", command: longRunning, name: "b" }, null, null, ctx);
      assert.equal(pane().runningCount, 2);
      assert.equal(pi.gui.states.capsule.badge, "2");
      const all = await pi.gui.calls.clearAll();
      assert.equal(all.ok, true);
      assert.deepEqual(pane().processes, []);
      assert.equal(pane().totalCount, 0);
      assert.equal(pane().detailId, null);
      assert.equal(pi.gui.states.capsule.hasRunning, false);
      assert.equal(pi.gui.states.capsule.badge, "");
      assert.equal(first.details.process.name, "a");
      assert.equal(second.details.process.name, "b");
    } finally {
      await pi.handlers.session_shutdown();
    }
  });

  it("routes every action through the single tool", async () => {
    const pi = createFakePi();
    createProcessesExtension()(pi);
    const [tool] = pi.tools;
    const ctx = { cwd: process.cwd() };
    const marker = "process-tool-ok";

    try {
      const start = await tool.execute("start", { action: "start", command: `echo ${marker}`, name: "probe" }, null, null, ctx);
      assert.equal(start.isError, undefined);
      const id = start.details.process.id;
      assert.equal(start.details.action, "start");
      assert.match(start.content[0].text, new RegExp(`^Started background process ${id} `));

      const output = await findOutput(tool, id, ctx, (text) => text.includes(marker));
      assert.match(output.content[0].text, new RegExp(marker));

      const list = await tool.execute("list", { action: "list" }, null, null, ctx);
      assert.match(list.content[0].text, new RegExp(`${id} \\[`));

      const bogusFilter = await tool.execute("list-bogus", { action: "list", status: "finished" }, null, null, ctx);
      assert.match(bogusFilter.content[0].text, new RegExp(id));

      const stop = await tool.execute("stop", { action: "stop", id }, null, null, ctx);
      assert.match(stop.content[0].text, /^Stopped process /);

      const missingCommand = await tool.execute("start-empty", { action: "start" }, null, null, ctx);
      assert.equal(missingCommand.isError, true);
      assert.match(missingCommand.content[0].text, /requires command/);

      const unknownId = await tool.execute("output-missing", { action: "output", id: "proc_missing" }, null, null, ctx);
      assert.equal(unknownId.isError, true);
      assert.match(unknownId.content[0].text, /not found/);

      const unknownAction = await tool.execute("unknown", { action: "clear" }, null, null, ctx);
      assert.equal(unknownAction.isError, true);
      assert.match(unknownAction.content[0].text, /Unsupported process action: clear/);
    } finally {
      await pi.handlers.session_shutdown();
    }
  });
});