(function () {
  const page = document.body.dataset.page;
  if (page === "chat") initChat();
  if (page === "config") initConfig();
})();

function initChat() {
  const popup = document.getElementById("popup");
  const trigger = document.getElementById("model-trigger");
  const range = document.getElementById("thinking");
  const value = document.getElementById("thinking-value");
  const scale = [...document.querySelectorAll(".scale span")];
  const levels = ["默认", "低", "中", "高", "最高"];
  let currentModel = "gpt-6.3-astra";

  function paint() {
    const index = Number(range.value);
    const pct = `${(index / Number(range.max)) * 98 + 1}%`;
    range.style.setProperty("--fill", pct);
    value.textContent = levels[index];
    scale.forEach((span, i) => span.classList.toggle("on", i === index));
  }

  function setOpen(open) {
    popup.classList.toggle("hidden", !open);
    trigger.setAttribute("aria-expanded", String(open));
    if (open) range.focus({ preventScroll: true });
    else trigger.focus({ preventScroll: true });
  }

  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    setOpen(popup.classList.contains("hidden"));
  });

  popup.addEventListener("click", (event) => event.stopPropagation());
  document.addEventListener("click", () => {
    if (!popup.classList.contains("hidden")) setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !popup.classList.contains("hidden")) setOpen(false);
  });

  range.addEventListener("input", () => paint());
  document.getElementById("thinking-reset").addEventListener("click", () => {
    range.value = range.max;
    paint();
  });

  const pluginRow = document.getElementById("orchestrator-row");
  const pluginSwitch = document.getElementById("orchestrator-switch");
  const pluginTag = document.getElementById("orchestrator-tag");
  const pluginSub = document.getElementById("orchestrator-sub");
  const glyph = trigger.querySelector(".glyph");
  const name = trigger.querySelector(".name");

  function paintPlugin() {
    const on = pluginSwitch.checked;
    pluginRow.dataset.on = String(on);
    if (on) pluginRow.setAttribute("aria-current", "true");
    else pluginRow.removeAttribute("aria-current");
    pluginTag.className = on ? "tag on" : "tag";
    pluginTag.textContent = on ? "已启用" : "未启用";
    pluginSub.textContent = on ? "gpt-6.3-astra → sonnet-4.6 → gpt-6.3-astra" : "规划、实施与验收模型";
    glyph.textContent = on ? "⇄" : "◇";
    name.textContent = on ? "Orchestrator" : currentModel;
    trigger.setAttribute("aria-label", `模型选择：${on ? "Orchestrator" : currentModel}`);
    for (const row of document.querySelectorAll(".model-row")) {
      const label = row.querySelector(".row-title .t").textContent;
      row.setAttribute("aria-pressed", String(!on && label === currentModel));
    }
  }

  pluginSwitch.addEventListener("change", paintPlugin);

  const rows = [...document.querySelectorAll(".model-row")];
  for (const row of rows) {
    row.addEventListener("click", () => {
      currentModel = row.querySelector(".row-title .t").textContent;
      pluginSwitch.checked = false;
      paintPlugin();
      paint();
      setOpen(false);
    });
  }

  paintPlugin();
  paint();
}

function initConfig() {
  for (const group of document.querySelectorAll("[data-group]")) {
    const buttons = [...group.querySelectorAll("button")];
    for (const button of buttons) {
      button.addEventListener("click", () => {
        if (button.disabled) return;
        for (const other of buttons) other.setAttribute("aria-pressed", String(other === button));
      });
    }
  }

  const toggle = document.getElementById("dynamic-thinking");
  const toggleNote = document.getElementById("dynamic-note");
  toggle.addEventListener("change", () => {
    toggleNote.textContent = toggle.checked
      ? "轻量检查与最终汇报降到低档，其余保持所选档位。"
      : "所有阶段沿用所选思考档位。";
  });
}
