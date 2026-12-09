import { registerAcceptance } from "../src/session.ts";

export const sample = {
  behavior: "视频铺满页签，地址栏仍可输入",
  counterexample: "直接禁用视频全屏也能让宿主保持普通窗口",
  scenario: "点击视频全屏，比较视频与页签尺寸，然后在地址栏输入并读取输入值",
  target: process.platform + " 桌面",
  targetPlatform: process.platform,
};
export const plan = {
  kind: "shell",
  shell: "bash",
  platform: process.platform,
  command: "node --test --test-reporter=tap fullscreen.test.mjs",
  testName: "keeps the address bar editable",
  assertions: "fullscreen.test.mjs:23 比较尺寸并读取地址栏输入值",
};
export const nodeTap = `TAP version 13
# Subtest: ${plan.testName}
ok 1 - ${plan.testName}
  ---
  duration_ms: 0.41
  type: 'test'
  ...
1..1
# tests 1
# pass 1
# fail 0
# cancelled 0
# skipped 0
# todo 0`;
export const proof = {
  verdict: "passed",
  observation: "输入框读回 abc；视频与页签等宽",
  environment: "Windows 11 / Electron",
  build: "build-42",
  reference: "trace.zip / step 4",
};

export const ownMode = { pluginId: "picode-acceptance@picode-local", modeId: "acceptance" };
export const activeHarness = (options) => harness({ mode: ownMode, ...options });

export function harness({
  mode = null,
  branch = [],
  workspace = "local-A",
  session = "gui-1",
  sid = "pi-1",
  build = async () => "abc123 · dirty",
} = {}) {
  const tools = new Map(),
    events = new Map(),
    calls = new Map(),
    surfaces = new Map(),
    messages = [];
  let loadout = ["read", "bash"],
    reads = 0,
    modeListener;
  const opens = [];
  const select = (next, notify = true) => {
    mode = next;
    if (notify) modeListener?.(mode?.pluginId === ownMode.pluginId, mode?.modeId ?? null);
  };
  const gui = {
    pluginId: ownMode.pluginId,
    getActiveMode: () => mode,
    onModeChange: (cb) => {
      modeListener = cb;
      return () => {
        modeListener = undefined;
      };
    },
    workspaceKey: workspace,
    sessionId: session,
    onCall: (k, v) => calls.set(k, v),
    openSurface: (id) => opens.push(id),
    publishState: (k, v) => surfaces.set(k, structuredClone(v)),
  };
  const pi = {
    registerTool: (def) => {
      tools.set(def.name, def);
      if (def.defaultActive !== false) loadout.push(def.name);
    },
    getActiveTools: () => [...loadout],
    setActiveTools: (names) => {
      loadout = [...names];
    },
    on: (k, v) => events.set(k, v),
    appendEntry: (customType, data) =>
      branch.push(structuredClone({ type: "custom", customType, data })),
    sendUserMessage: (...args) => messages.push(args),
  };
  const ctx = {
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => sid,
      getBranch: () => {
        reads++;
        return branch;
      },
    },
  };
  registerAcceptance(pi, gui, build);
  const fire = (k, payload = {}) => events.get(k)?.(payload, ctx);
  fire("session_start");
  const sheet = () => surfaces.get("acceptance-sheet");
  const row = (i = 0) => sheet().rows[i];
  const tag = (i = 0) => ({ id: row(i).id, token: row(i).token });
  const guiTag = (i = 0) => ({ id: row(i).id, rowRevision: row(i).token });
  const act = (k, p = {}) => calls.get(k)({ viewId: sheet().viewId, ...p });
  const tool = async (action, params = {}) => {
    const r = await tools
      .get("acceptance")
      .execute("call", { ...params, action }, undefined, undefined, ctx);
    if (r.isError) throw Error(r.content[0].text);
    return r;
  };
  const start = (toolCallId = "shell-1", command = plan.command, toolName = "bash") =>
    fire("tool_execution_start", { toolCallId, toolName, args: { command } });
  const end = (toolCallId = "shell-1", opts = {}) =>
    fire("tool_execution_end", {
      toolCallId,
      toolName: "bash",
      isError: false,
      durationMs: 14,
      result: { content: [{ type: "text", text: nodeTap }] },
      ...opts,
    });
  return {
    sheet,
    row,
    tag,
    guiTag,
    act,
    tool,
    start,
    end,
    fire,
    branch,
    tools,
    messages,
    calls,
    select,
    opens,
    activeTools: pi.getActiveTools,
    reads: () => reads,
  };
}
export async function confirmed(h, p = plan) {
  await h.tool("propose", sample);
  await h.tool("link", { ...h.tag(), ...p });
  await h.act("confirm", h.guiTag());
}
