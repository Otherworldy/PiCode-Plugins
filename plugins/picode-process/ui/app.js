(() => {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const el = (tag, cls, html) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (html !== undefined) node.innerHTML = html;
    return node;
  };
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  // 关键字最长 200 字符，徽标只展示开头，完整值在 title 里。
  const clip = (text, max = 24) => (text.length > max ? `${text.slice(0, max)}…` : text);

  const I18N = {
    "zh-CN": {
      all: "全部", running: "运行中", finished: "已结束",
      clear: "清除", clearFinished: "清除已结束", clearAll: "清空全部",
      stop: "停止",
      statusRunning: "运行中", statusStopping: "正在停止",
      statusCompleted: "已完成", statusFailed: "已失败", statusKilled: "已停止",
      statusByUser: "用户已停止", statusShutdown: "已停止（会话关闭）",
      emptyAllTitle: "还没有后台命令",
      emptyAllHint: "让模型运行 process start，命令会出现在这里和右上角浮层。",
      emptyRunningTitle: "当前没有运行中的命令",
      emptyRunningHint: "切到「全部」可以查看已结束的历史。",
      emptyFinishedTitle: "还没有已结束的命令",
      emptyFinishedHint: "命令结束后会归档到这里，方便回看退出码和输出。",
      browseAll: "查看全部",
      disconnectedTitle: "未收到进程面板数据",
      disconnectedHint: "如果还开着旧版进程页或其他插件页面，请先关闭它们，再打开进程面板。",
      noStateHint: "页面已连到宿主，但扩展还没有返回这个会话的数据。",
      watch: "监听", watchHit: "已命中",
      copy: "复制", copied: "已复制输出", copyEmpty: "还没有输出", copyFailed: "未能复制输出",
      lines: (n) => `${n} 行`, live: "实时", wrap: "换行", jump: "跳到最新",
      waiting: "等待输出…", noOutput: "没有输出",
      pid: "pid",
      clearTitle: "清空进程列表？",
      clearTextRunning: (n) => `还有 ${n} 个进程正在运行，清空列表会先停止它们，并删除全部历史记录。`,
      clearTextIdle: "确定要删除全部历史记录吗？",
      cancel: "取消", stopAndClear: "停止并清空",
      cleared: "列表已清空", clearedFinished: "已清除历史",
      exit: "exit",
      allProcesses: "全部进程",
    },
    "en-US": {
      all: "All", running: "Running", finished: "Finished",
      clear: "Clear", clearFinished: "Clear finished", clearAll: "Clear all",
      stop: "Stop",
      statusRunning: "running", statusStopping: "stopping",
      statusCompleted: "completed", statusFailed: "failed", statusKilled: "stopped",
      statusByUser: "stopped by user", statusShutdown: "stopped (session closed)",
      emptyAllTitle: "No background commands yet",
      emptyAllHint: "Ask the model to run process start; commands show up here and in the capsule.",
      emptyRunningTitle: "No running commands",
      emptyRunningHint: "Switch to All to browse finished history.",
      emptyFinishedTitle: "No finished commands yet",
      emptyFinishedHint: "Finished commands are archived here with their exit code and output.",
      browseAll: "View all",
      disconnectedTitle: "No process panel data received",
      disconnectedHint: "If an old process tab or another plugin page is open, close it before opening this panel again.",
      noStateHint: "The host is connected, but the extension hasn't returned data for this session.",
      watch: "watch", watchHit: "matched",
      copy: "Copy", copied: "Output copied", copyEmpty: "No output yet", copyFailed: "Could not copy output",
      lines: (n) => `${n} lines`, live: "Live", wrap: "Wrap", jump: "Jump to latest",
      waiting: "Waiting for output…", noOutput: "No output",
      pid: "pid",
      clearTitle: "Clear process list?",
      clearTextRunning: (n) => `${n} process(es) are still running. Clearing stops them first and removes all history.`,
      clearTextIdle: "Remove all process history?",
      cancel: "Cancel", stopAndClear: "Stop and clear",
      cleared: "List cleared", clearedFinished: "History cleared",
      exit: "exit",
      allProcesses: "All processes",
    },
  };

  const ui = {
    filter: "all",
    lang: ((navigator.language || "en-US").toLowerCase().startsWith("zh") ? "zh-CN" : "en-US"),
    menuOpen: false,
    confirming: false,
    loaded: false,
    hostSeen: false,
    bridgeClosed: false,
    stateLive: false,
    refreshing: false,
    callError: "",
    disconnected: false,
    state: { processes: [], runningCount: 0, finishedCount: 0, totalCount: 0 },
    demo: false,
  };

  const t = (key) => I18N[ui.lang][key] ?? I18N["en-US"][key] ?? key;

  /* ---------------- bridge ---------------- */
  const PROTOCOL = "picode-native-plugin-page";
  const VERSION = 1;
  const SURFACE = "process-logs";

  function readConnection(loc) {
    const parts = loc.pathname.split("/").filter(Boolean);
    if (parts.length >= 4 && parts[0] === "page") {
      try {
        const instanceId = decodeURIComponent(parts[2] || "");
        const channel = decodeURIComponent(parts[3] || "");
        if (instanceId && channel) return { instanceId, channel };
      } catch {}
    }
    const search = new URLSearchParams(loc.search);
    const hash = new URLSearchParams(loc.hash.startsWith("#") ? loc.hash.slice(1) : "");
    const instanceId = search.get("instanceId") || hash.get("instanceId") || "";
    const channel =
      search.get("token") || search.get("channel") || hash.get("token") || hash.get("channel") || "";
    return instanceId && channel ? { instanceId, channel } : null;
  }

  let bridge = null;

  function connectBridge() {
    const conn = readConnection(window.location);
    if (!conn || window.parent === window) {
      const q = new URLSearchParams(window.location.search);
      if (window.parent !== window || !q.has("demo")) {
        ui.loaded = ui.disconnected = true;
        ui.callError = "no_page_bridge";
        render();
        return;
      }
      ui.demo = true;
      ui.loaded = true;
      ui.state = q.get("demo") === "empty" ? normalizeState({ processes: [] }) : demoState();
      if (q.get("demo") === "history") {
        ui.state = normalizeState({ processes: demoState().processes.filter((p) => !isLive(p)) });
        ui.filter = "running";
      }
      if (["all", "running", "finished"].includes(q.get("filter"))) ui.filter = q.get("filter");
      if (["light", "dark"].includes(q.get("theme"))) document.documentElement.dataset.theme = q.get("theme");
      render();
      startTimer();
      return;
    }

    const envelope = { protocol: PROTOCOL, version: VERSION, channel: conn.channel, instanceId: conn.instanceId };
    const channel = new MessageChannel();
    const port = channel.port1;
    const pending = new Map();
    let seq = 0;
    let revision = -1;

    port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || msg.protocol !== PROTOCOL || msg.version !== VERSION) return;
      if (msg.channel !== conn.channel || msg.instanceId !== conn.instanceId) return;
      ui.hostSeen = true;
      if (msg.type === "hostAppearance") {
        if (msg.theme === "light" || msg.theme === "dark") {
          document.documentElement.dataset.theme = msg.theme;
        }
        if (typeof msg.locale === "string" && msg.locale.trim()) {
          const lang = msg.locale.trim().toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
          if (lang !== ui.lang) {
            ui.lang = lang;
            localize();
            render();
          }
        }
        return;
      }
      if (msg.type === "guiState") {
        if (msg.surfaceId && msg.surfaceId !== SURFACE) return;
        const nextRevision = typeof msg.stateRevision === "number" ? msg.stateRevision : 0;
        if (nextRevision < revision) return;
        if (!Array.isArray(msg.state?.processes)) {
          // Null is not an empty list; a scoped refresh may still return data.
          if (!ui.stateLive) void refreshNow();
          return;
        }
        revision = nextRevision;
        ui.stateLive = true;
        const changed = applyPanel(msg.state, msg.streams);
        if (changed && ui.state.detailId && !Array.isArray(msg.streams)) subscribe();
        return;
      }
      if (msg.type === "guiStream") {
        const needed = detail.needsLog();
        if (detail.chunk(msg) && needed) subscribe();
        return;
      }
      if (msg.type === "guiCallResult" && typeof msg.requestId === "string") {
        const resolve = pending.get(msg.requestId);
        if (!resolve) return;
        pending.delete(msg.requestId);
        resolve(msg.result && typeof msg.result === "object" ? msg.result : { outcome: "ok" });
      }
    };

    const subscribe = () => port.postMessage({ ...envelope, type: "guiSubscribe", surfaceId: SURFACE });
    bridge = {
      call(method, params) {
        if (ui.bridgeClosed) return Promise.resolve({ outcome: "error", code: "bridge_closed" });
        const requestId = `process-${Date.now()}-${++seq}`;
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            pending.delete(requestId);
            resolve({ outcome: "error", code: "timeout" });
          }, method === "refresh" ? 5000 : 30000);
          pending.set(requestId, (result) => {
            clearTimeout(timer);
            resolve(result);
          });
          port.postMessage({ ...envelope, type: "guiCall", requestId, method, ...(params ? { params } : {}) });
        });
      },
    };
    port.addEventListener("close", () => {
      ui.bridgeClosed = ui.disconnected = ui.loaded = true;
      ui.stateLive = false;
      ui.callError = "bridge_closed";
      for (const settle of pending.values()) settle({ outcome: "error", code: ui.callError });
      pending.clear();
      render();
    });
    port.start();
    window.parent.postMessage({ ...envelope, type: "ready", guiBridge: true }, "*", [channel.port2]);
    subscribe();
    startTimer();
    setTimeout(() => {
      if (!ui.loaded) {
        ui.disconnected = ui.loaded = true;
        render();
      }
    }, 2500);
    setInterval(() => {
      if (!ui.bridgeClosed && (!ui.stateLive || detail.needsLog())) void refreshNow();
    }, 1800);
  }

  function applyPanel(raw, streams) {
    ui.state = normalizeState(raw);
    ui.loaded = true;
    ui.disconnected = false;
    ui.callError = "";
    const row = ui.state.processes.find((p) => p.id === ui.state.detailId) ?? null;
    const changed = detail.select(row);
    if (changed) {
      closeMenu();
      $("#scrim").hidden = true;
      ui.confirming = false;
    }
    render();
    if (Array.isArray(streams)) detail.snapshot(streams);
    return changed;
  }

  function normalizeState(raw) {
    const s = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const processes = Array.isArray(s.processes) ? s.processes.filter((p) => p && typeof p === "object") : [];
    return {
      processes,
      detailId: typeof s.detailId === "string" && processes.some((p) => p.id === s.detailId) ? s.detailId : null,
      runningCount: Number.isFinite(s.runningCount) ? s.runningCount : processes.filter(isLive).length,
      finishedCount: Number.isFinite(s.finishedCount) ? s.finishedCount : processes.filter((p) => !isLive(p)).length,
      totalCount: Number.isFinite(s.totalCount) ? s.totalCount : processes.length,
    };
  }

  function demoState() {
    const now = Date.now();
    return normalizeState({
      processes: [
        { id: "proc_1", name: "vite-dev", command: "npm run dev -- --port 5173", status: "running", running: true, startedAt: now - 158000, pid: 48213,
          watchers: [{ pattern: "ready in", armed: true, matchedAt: null }] },
        { id: "proc_2", name: "worker", command: "node scripts/worker.mjs --queue billing", status: "running", running: true, startedAt: now - 52000, pid: 48390,
          watchers: [{ pattern: "TypeError", armed: false, matchedAt: now - 41000 }] },
        { id: "proc_3", name: "tests", command: "npm test -- --watch=false", status: "completed", running: false, startedAt: now - 520000, endedAt: now - 478000, exitCode: 0, pid: 47120 },
        { id: "proc_4", name: "migrate", command: "npx prisma migrate deploy", status: "failed", running: false, startedAt: now - 900000, endedAt: now - 897000, exitCode: 1, pid: 46882 },
        { id: "proc_5", name: "storybook", command: "npm run storybook", status: "killed", running: false, startedAt: now - 1540000, endedAt: now - 1400000, stopOrigin: "user", pid: 46651 },
      ],
    });
  }

  function demoCall(method, params) {
    const state = ui.state;
    let rows = state.processes;
    let detailId = state.detailId;
    if (method === "selectProcess") detailId = params?.id;
    if (method === "backToList") detailId = null;
    if (method === "stop") {
      rows = rows.map((p) => p.id !== params?.id ? p : {
        ...p, status: "killed", running: false, stopping: false, stopOrigin: "user", endedAt: Date.now(),
      });
    }
    if (method === "clearFinished") rows = rows.filter(isLive);
    if (method === "clearAll") rows = [];
    applyPanel({ processes: rows, detailId });
    if (detailId) detail.fallback(detailId, "Demo output");
    return { outcome: "ok" };
  }

  /* ---------------- helpers ---------------- */
  function isLive(p) {
    return p?.status === "running" || p?.status === "terminating" || p?.running === true;
  }

  async function invoke(method, params) {
    const result = ui.demo ? demoCall(method, params) : await bridge?.call(method, params);
    const ok = result?.outcome === "ok" && result.data?.ok !== false;
    if (!ok) toast(result?.message || result?.code || "action_failed");
    if (ok && !ui.demo && !ui.stateLive) void refreshNow();
    return ok;
  }

  async function refreshNow() {
    if (!bridge || ui.refreshing || ui.bridgeClosed) return;
    ui.refreshing = true;
    try {
      const result = await bridge.call("refresh");
      const data = result?.outcome === "ok" ? result.data : null;
      if (Array.isArray(data?.panel?.processes)) {
        // A delayed poll must not replace a newer pushed route or log.
        if (!ui.stateLive) applyPanel(data.panel);
        detail.fallback(data.panel.detailId, data.log);
      } else {
        ui.callError = result?.code || "refresh_failed";
        if (ui.disconnected) render();
      }
    } finally {
      ui.refreshing = false;
    }
  }

  function formatElapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  }
  function elapsedOf(p) {
    return formatElapsed((p.endedAt ?? Date.now()) - (p.startedAt ?? Date.now()));
  }
  function statusTone(p) {
    if (p.status === "terminating" || p.stopping) return "warn";
    if (p.status === "failed") return "bad";
    if (p.status === "completed") return "ok";
    if (p.status === "killed") return "off";
    return "run";
  }
  function statusLabel(p) {
    if (p.stopping || p.status === "terminating") return t("statusStopping");
    if (p.status === "failed") return t("statusFailed");
    if (p.status === "completed") return t("statusCompleted");
    if (p.status === "killed") {
      if (p.stopOrigin === "user") return t("statusByUser");
      if (p.stopOrigin === "shutdown") return t("statusShutdown");
      return t("statusKilled");
    }
    return t("statusRunning");
  }
  function statusIcon(p) {
    if (p.status === "failed") return '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>';
    if (p.status === "completed") return '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>';
    if (p.status === "killed") return '<svg width="8" height="8" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>';
    if (p.status === "terminating" || p.stopping) return '<svg width="8" height="8" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>';
    return '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="6" opacity=".2"/><circle cx="7" cy="7" r="6" stroke-dasharray="13 25" stroke-linecap="round"/></svg>';
  }
  function sortRows(rows) {
    const live = rows.filter((p) => isLive(p)).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    const done = rows.filter((p) => !isLive(p)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    return { live, done };
  }
  function filtered() {
    const { live, done } = sortRows(ui.state.processes);
    if (ui.filter === "running") return { live, done: [] };
    if (ui.filter === "finished") return { live: [], done };
    return { live, done };
  }

  /* ---------------- render ---------------- */
  function render() {
    const inDetail = ui.loaded && !ui.disconnected && Boolean(ui.state.detailId);
    $("#history").hidden = inDetail;
    $("#detail").hidden = !inDetail;
    if (inDetail) return detail.render();

    const { live, done } = filtered();
    const total = ui.state.processes.length;
    $("#nAll").textContent = String(ui.state.totalCount ?? total);
    $("#nRun").textContent = String(ui.state.runningCount ?? live.length);
    $("#nDone").textContent = String(ui.state.finishedCount ?? done.length);
    $("#menuDone").textContent = String(ui.state.finishedCount ?? 0);
    $("#clearFinished").disabled = (ui.state.finishedCount ?? 0) === 0;
    $("#clearAll").disabled = (ui.state.totalCount ?? 0) === 0;
    for (const btn of document.querySelectorAll("#seg button")) {
      btn.classList.toggle("on", btn.dataset.filter === ui.filter);
      btn.setAttribute("aria-selected", btn.dataset.filter === ui.filter ? "true" : "false");
    }

    const list = $("#list");
    const scrollTop = list.scrollTop;
    list.innerHTML = "";
    if (!ui.loaded) return;
    if (ui.disconnected) {
      list.append(emptyState("disconnected"));
      return;
    }
    if (ui.state.processes.length === 0) {
      list.append(emptyState("all"));
      return;
    }
    const rows = [...live, ...done];
    if (!rows.length) {
      list.append(filteredEmpty());
      return;
    }
    for (const p of rows) list.append(processRow(p));
    list.scrollTop = scrollTop;
  }

  function processRow(p) {
    const tone = statusTone(p);
    const row = el("div", `row${p.id === ui.state.detailId ? " on" : ""}`);
    row.tabIndex = 0;
    row.dataset.id = p.id;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `${p.name || p.id} ${statusLabel(p)}`);
    // In-page navigation only: the existing port also carries the log stream.
    const openDetail = async () => {
      await invoke("selectProcess", { id: p.id });
    };
    row.addEventListener("click", openDetail);
    row.addEventListener("keydown", (event) => {
      if (event.target === row && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        openDetail();
      }
    });

    const top = el("div", "row-top");
    top.append(
      el("span", `node ${tone}`, statusIcon(p)),
      el("span", "row-name", esc(p.name || p.id)),
      el("span", `pill ${tone}`, esc(statusLabel(p))),
    );
    const watchers = Array.isArray(p.watchers) ? p.watchers.filter((w) => w && typeof w.pattern === "string") : [];
    const armed = watchers.filter((w) => w.armed).map((w) => w.pattern);
    const hit = watchers.filter((w) => !w.armed && w.matchedAt).map((w) => w.pattern);
    // 已结束且从未命中的监听不展示：进程没了，关键字也不会再触发。
    if (armed.length || hit.length) {
      const label = armed.length
        ? `${t("watch")} ${clip(armed[0])}${armed.length > 1 ? ` +${armed.length - 1}` : ""}`
        : `${t("watchHit")} ${clip(hit[0])}`;
      const pill = el("span", `pill ${armed.length ? "watch" : "watch-hit"}`, esc(label));
      pill.title = watchers
        .map((w) => `${w.pattern}${!w.armed && w.matchedAt ? ` (${t("watchHit")})` : ""}`)
        .join(", ");
      top.append(pill);
    }
    const time = el("span", "row-time");
    time.dataset.elapsed = p.id;
    time.textContent = elapsedOf(p);
    top.append(time);

    const bot = el("div", "row-bot");
    bot.append(el("span", "row-cmd", esc(p.command || "")));
    if (!isLive(p)) {
      if (p.status === "completed" || p.status === "failed") {
        const code = Number.isFinite(p.exitCode) ? p.exitCode : 0;
        bot.append(el("span", `row-exit${code === 0 ? "" : " bad"}`, `${esc(t("exit"))} ${code}`));
      }
    }
    row.append(top, bot);

    if (isLive(p) && !p.stopping && p.status !== "terminating") {
      const stop = el("button", "stop", '<svg width="8" height="8" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>');
      stop.type = "button";
      stop.title = t("stop");
      stop.dataset.stop = p.id;
      stop.addEventListener("click", (event) => {
        event.stopPropagation();
        invoke("stop", { id: p.id });
      });
      bot.append(stop);
    }
    return row;
  }

  function filteredEmpty() {
    const dict = {
      running: ["emptyRunningTitle", "emptyRunningHint"],
      finished: ["emptyFinishedTitle", "emptyFinishedHint"],
    }[ui.filter] ?? ["emptyAllTitle", "emptyAllHint"];
    const wrap = el("div", "list-empty");
    wrap.append(el("h3", "", esc(t(dict[0]))), el("p", "", esc(t(dict[1]))));
    const btn = el("button", "btn", esc(t("browseAll")));
    btn.type = "button";
    btn.addEventListener("click", () => {
      ui.filter = "all";
      render();
    });
    wrap.append(btn);
    return wrap;
  }

  function emptyState(kind) {
    const dict = {
      all: ["emptyAllTitle", "emptyAllHint"],
      running: ["emptyRunningTitle", "emptyRunningHint"],
      finished: ["emptyFinishedTitle", "emptyFinishedHint"],
      disconnected: ["disconnectedTitle", ui.hostSeen && !ui.bridgeClosed ? "noStateHint" : "disconnectedHint"],
    }[kind] ?? ["emptyAllTitle", "emptyAllHint"];
    const wrap = el("div", "empty");
    const ico = el("div", "empty-ico", '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 15l3-3-3-3M13 15h4"/></svg>');
    wrap.append(ico, el("h3", "", esc(t(dict[0]))), el("p", "", esc(t(dict[1]))));
    if (kind === "disconnected") {
      wrap.append(el("p", "empty-code", esc(ui.callError || (ui.hostSeen ? "waiting_for_state" : "no_bridge_reply"))));
    }
    return wrap;
  }

  /* ---------------- timers ---------------- */
  let timer = null;
  function startTimer() {
    if (timer) return;
    timer = setInterval(() => {
      if (!$("#detail").hidden) return detail.tick();
      for (const node of document.querySelectorAll("[data-elapsed]")) {
        const p = ui.state.processes.find((x) => x.id === node.dataset.elapsed);
        if (p) node.textContent = elapsedOf(p);
      }
    }, 1000);
  }

  /* ---------------- interactions ---------------- */
  function closeMenu() {
    ui.menuOpen = false;
    $("#clearMenu").hidden = true;
    $("#clearBtn").setAttribute("aria-expanded", "false");
  }
  function toggleMenu() {
    ui.menuOpen = !ui.menuOpen;
    $("#clearMenu").hidden = !ui.menuOpen;
    $("#clearBtn").setAttribute("aria-expanded", ui.menuOpen ? "true" : "false");
  }

  $("#seg").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-filter]");
    if (!btn) return;
    ui.filter = btn.dataset.filter;
    render();
  });

  $("#clearBtn").addEventListener("click", (event) => {
    event.stopPropagation();
    toggleMenu();
  });

  $("#clearMenu").addEventListener("click", (event) => {
    event.stopPropagation();
    const item = event.target.closest(".menu-item");
    if (!item) return;
    if (item.id === "clearFinished") {
      closeMenu();
      invoke("clearFinished").then((ok) => ok && toast(t("clearedFinished")));
      return;
    }
    if (item.id === "clearAll") {
      closeMenu();
      const running = ui.state.runningCount;
      if (running > 0) {
        $("#dlgText").innerHTML = esc(t("clearTextRunning")(running));
        $("#scrim").hidden = false;
        ui.confirming = true;
      } else {
        invoke("clearAll").then((ok) => ok && toast(t("cleared")));
      }
    }
  });

  $("#dlgCancel").addEventListener("click", () => {
    $("#scrim").hidden = true;
    ui.confirming = false;
  });
  $("#dlgOk").addEventListener("click", () => {
    $("#scrim").hidden = true;
    ui.confirming = false;
    invoke("clearAll").then((ok) => ok && toast(t("cleared")));
  });
  $("#scrim").addEventListener("click", (event) => {
    if (event.target.id === "scrim") {
      $("#scrim").hidden = true;
      ui.confirming = false;
    }
  });

  document.addEventListener("click", (event) => {
    if (!event.target.closest(".tools")) closeMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!$("#scrim").hidden) {
      $("#scrim").hidden = true;
      ui.confirming = false;
      return;
    }
    if (ui.menuOpen) closeMenu();
  });

  let toastTimer = null;
  function toast(message) {
    if (!message) return;
    const node = $("#toast");
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 1600);
  }

  const detail = createProcessDetail({ t, invoke, toast, isLive, statusLabel, statusIcon, statusTone, elapsedOf });
  function localize() {
    document.documentElement.lang = ui.lang;
    $("#clearBtn").setAttribute("aria-label", t("clear"));
    $("#clearBtn").title = t("clear");
    document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  }
  localize();
  if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
    document.documentElement.dataset.theme = "light";
  }
  render();
  connectBridge();
})();