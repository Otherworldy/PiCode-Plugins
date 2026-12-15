// A view within the history document. Only app.js owns the host connection.
function createProcessDetail({ t, invoke, toast, isLive, statusLabel, statusIcon, statusTone, elapsedOf }) {
  const $ = (selector) => document.querySelector(selector);
  let row = null;
  let text = "";
  let watermark = "";
  let hasStream = false;
  let autoScroll = true;
  let wrap = true;

  function older(value) {
    const parse = (v) => /^wm_([^_]+)_(\d+)$/.exec(v || "");
    const a = parse(value), b = parse(watermark);
    return a && b && a[1] === b[1] && Number(a[2]) < Number(b[2]);
  }

  function updateText(next, mark) {
    text = next.slice(-300000);
    watermark = mark || "";
    renderLog();
  }

  function renderLog() {
    const scroll = $("#scroll");
    $("#log").textContent = text;
    const n = text ? text.replace(/\n$/, "").split("\n").length : 0;
    $("#lines").textContent = t("lines")(n);
    $("#logempty").hidden = n > 0;
    $("#logemptytext").textContent = t(isLive(row) ? "waiting" : "noOutput");
    scroll.classList.toggle("nowrap", !wrap);
    if (autoScroll) scroll.scrollTop = scroll.scrollHeight;
    $("#jump").hidden = autoScroll || scroll.scrollHeight - scroll.clientHeight < 24;
  }

  function select(next) {
    const changed = row?.id !== next?.id || row?.streamId !== next?.streamId;
    row = next;
    if (changed) {
      text = watermark = "";
      hasStream = false;
      autoScroll = true;
    }
    return changed;
  }

  function snapshot(streams) {
    const s = row && streams?.find((item) => item?.streamId === row.streamId);
    if (!s || typeof s.text !== "string" || older(s.watermark)) return;
    hasStream = true;
    updateText(s.text, s.watermark);
  }

  function chunk(msg) {
    if (!row || msg.streamId !== row.streamId || typeof msg.chunk !== "string") return;
    if (msg.watermark && (msg.watermark === watermark || older(msg.watermark))) return;
    hasStream = true;
    updateText(msg.reset ? msg.chunk : text + msg.chunk, msg.watermark);
    return true;
  }

  function fallback(id, log) {
    if (row && row.id === id && !hasStream && typeof log === "string") updateText(log, "");
  }

  function tick() {
    if (row) $("#elapsed").textContent = elapsedOf(row);
  }

  function render() {
    if (!row) return;
    const tone = statusTone(row);
    $("#name").textContent = row.name || row.id;
    $("#name").title = row.name || row.id;
    $("#command").textContent = row.command || "";
    $("#command").title = row.command || "";
    $("#glyph").className = "node " + tone;
    $("#glyph").innerHTML = statusIcon(row);
    $("#status").className = "pill " + tone;
    $("#status").textContent = statusLabel(row);
    // 已结束且从未命中的关键字不再展示：进程没了，监听也失效了。
    const watchers = (Array.isArray(row.watchers) ? row.watchers : []).filter(
      (w) => w && typeof w.pattern === "string" && (w.armed || w.matchedAt),
    );
    const clip = (text) => (text.length > 24 ? `${text.slice(0, 24)}…` : text);
    const watchText = watchers
      .slice(0, 2)
      .map((w) => `${clip(w.pattern)}${!w.armed && w.matchedAt ? `(${t("watchHit")})` : ""}`)
      .join(", ");
    const watchMore = watchers.length > 2 ? ` +${watchers.length - 2}` : "";
    $("#meta").textContent =
      t("pid") + " " + (row.pid ?? "—") + (watchText ? ` · ${t("watch")} ${watchText}${watchMore}` : "");
    $("#meta").title = watchers.map((w) => w.pattern).join(", ");
    $("#stop").hidden = !isLive(row);
    $("#stop").disabled = Boolean(row.stopping || row.status === "terminating");
    $("#stop span").textContent = t($("#stop").disabled ? "statusStopping" : "stop");
    $("#elapsed").classList.toggle("live", isLive(row));
    for (const [id, label] of [["back", "allProcesses"], ["copy", "copy"], ["stop", $("#stop").disabled ? "statusStopping" : "stop"]]) {
      $("#" + id).setAttribute("aria-label", t(label));
    }
    $("#live").hidden = !isLive(row);
    tick();
    renderLog();
  }

  $("#back").addEventListener("click", () => invoke("backToList"));
  $("#stop").addEventListener("click", () => row && invoke("stop", { id: row.id }));
  $("#copy").addEventListener("click", async () => {
    if (!text) return toast(t("copyEmpty"));
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const field = document.createElement("textarea");
      field.value = text;
      document.body.append(field);
      field.select();
      const ok = document.execCommand("copy");
      field.remove();
      if (!ok) return toast(t("copyFailed"));
    }
    toast(t("copied"));
  });
  $("#wrap").addEventListener("click", () => {
    wrap = !wrap;
    $("#wrap").setAttribute("aria-pressed", String(wrap));
    renderLog();
  });
  $("#jump").addEventListener("click", () => {
    autoScroll = true;
    renderLog();
  });
  $("#scroll").addEventListener("scroll", () => {
    if (!row) return;
    const scroll = $("#scroll");
    autoScroll = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 24;
    $("#jump").hidden = autoScroll;
  });

  return { select, snapshot, chunk, fallback, render, tick, needsLog: () => Boolean(row && !hasStream) };
}