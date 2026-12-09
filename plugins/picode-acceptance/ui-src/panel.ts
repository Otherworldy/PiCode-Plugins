import type { SheetView, ViewRow } from "../src/sheet.ts";
import { connect, type CallBridge } from "./bridge.ts";
import { at, make, t, lang, setLocale, icon } from "./dom.ts";
import { badge, platform, method, paintDetail } from "./detail.ts";
import {
  openEditor,
  editing,
  closeEditor,
  setDialogBusy,
  dialogError,
  type EditMode,
} from "./editor.ts";
import { renderMarkdown } from "./markdown.ts";

const button = (id: string) => at<HTMLButtonElement>(id);
const list = at("rows"),
  assist = button("assist"),
  primary = button("primary"),
  secondary = button("secondary");
let sheet: SheetView | undefined,
  bridge: CallBridge | undefined,
  selected = "",
  onlyOpen = false,
  offline = false,
  detailKey = "",
  readEpoch = 0,
  source = false,
  listY = 0;
const busy = new Set<string>();
const row = () => sheet?.rows.find((r) => r.id === selected);
const scopeKey = (view: string, id: string) => view + ":" + id;
// GUI 入参中的 token 是宿主保留名；插件只传行版本，不改变历史记录或 Agent 工具的字段。
const guiRowRef = (r: ViewRow) => ({ id: r.id, rowRevision: r.token });
function notice(text = "") {
  const el = at(selected ? "detail-notice" : "list-notice");
  el.textContent = text;
  el.hidden = !text;
}
function buttons() {
  const active = !!sheet?.ready && !offline;
  assist.disabled = !active || busy.has(scopeKey(sheet?.viewId ?? "", "assist"));
  const r = row(),
    blocked = !r || !active || busy.has(scopeKey(sheet?.viewId ?? "", selected));
  secondary.disabled = blocked;
  primary.disabled = blocked || r?.status === "running";
  if (editing()) setDialogBusy(blocked);
}
async function invoke(
  method: string,
  viewId: string,
  r?: ViewRow,
  params: Record<string, unknown> = {},
) {
  const key = scopeKey(viewId, r?.id ?? "assist");
  if (
    !bridge ||
    busy.has(key) ||
    offline ||
    !sheet?.ready ||
    sheet.viewId !== viewId ||
    (r && row()?.token !== r.token)
  )
    return;
  const draft = editing();
  notice();
  dialogError("");
  busy.add(key);
  buttons();
  try {
    await bridge.call(method, {
      ...params,
      viewId,
      ...(r ? guiRowRef(r) : { locale: lang }),
    });
    if (sheet.viewId !== viewId) return;
    if (method === "assist") notice(t("已发到当前会话。", "Sent to this session."));
    if (draft && editing() === draft) closeEditor();
  } catch (err) {
    if (sheet?.viewId !== viewId || (r && row()?.token !== r.token)) return;
    const msg = err instanceof Error ? err.message : String(err);
    const info =
      msg === "unknown_outcome"
        ? t(
            "未收到回执，操作可能已经生效。请重开面板核对，不会自动重发。",
            "No receipt. Reopen the panel to check before retrying.",
          )
        : t("未取得回执：", "No confirmed result: ") + msg;
    if (draft && draft === editing() && msg !== "unknown_outcome") dialogError(info);
    else {
      if (draft && draft === editing()) closeEditor();
      notice(info);
    }
  } finally {
    busy.delete(key);
    buttons();
    if (
      draft &&
      !editing() &&
      selected === draft.id &&
      sheet?.viewId === draft.viewId &&
      document.activeElement === document.body &&
      !draft.opener.disabled
    )
      draft.opener.focus({ preventScroll: true });
  }
}
function edit(mode: EditMode, r: ViewRow, trigger: HTMLButtonElement) {
  if (!sheet || !sheet.ready || offline || trigger.disabled) return;
  const view = sheet.viewId;
  openEditor(mode, r, view, trigger, (data) => void invoke(mode, view, r, data));
}
secondary.onclick = () => {
  const r = row();
  if (r) edit("revise", r, secondary);
};
primary.onclick = () => {
  const r = row();
  if (!r || !sheet) return;
  if (r.locked) {
    if (r.status !== "running") edit("review", r, primary);
  } else void invoke("confirm", sheet.viewId, r);
};
assist.onclick = () => {
  if (sheet) void invoke("assist", sheet.viewId);
};
const filter = (value: boolean) => {
  onlyOpen = value;
  render();
};
button("filter").onclick = () => filter(true);
button("all").onclick = () => filter(false);
// 切分支或离开详情时清掉旧文档/裁决，迟到的读取也不能把内容写回隐藏页面。
function clearDetail() {
  selected = "";
  detailKey = "";
  readEpoch++;
  closeEditor(false);
  for (const id of [
    "doc-source",
    "doc-reading",
    "subject",
    "detail-status",
    "meta",
    "behavior",
    "decision-title",
    "decision-message",
    "checks",
    "evidence",
    "dialog-item",
    "detail-notice",
  ])
    at(id).replaceChildren();
  at("detail-notice").hidden = true;
}
function select(id: string) {
  if (id === selected) return;
  const previous = selected;
  if (id) listY = document.documentElement.scrollTop;
  notice();
  clearDetail();
  selected = id;
  render();
  if (id) {
    at("scroller").scrollTop = 0;
    at("subject").focus({ preventScroll: true });
  } else {
    document.documentElement.scrollTop = listY;
    const trigger = Array.from(list.querySelectorAll("button")).find(
      (b) => b.dataset.id === previous,
    );
    (trigger ?? button("all")).focus({ preventScroll: true });
  }
}
button("back").onclick = () => select("");
function drawList() {
  const hadFocus = list.contains(document.activeElement)
    ? (document.activeElement as HTMLElement)?.dataset.id
    : undefined;
  const rows = sheet?.rows ?? [],
    done = rows.filter((r) => r.status === "passed").length,
    active = !!sheet?.ready && !offline;
  at("title").textContent = t("本次验收", "Current sheet");
  assist.hidden = !active;
  assist.querySelector("span")!.textContent = t("请 Agent 协助", "Ask the agent");
  at("tools").hidden = !active;
  for (const [id, label, count, pressed] of [
    ["all", t("全部", "All"), rows.length, !onlyOpen],
    ["filter", t("待处理", "Pending"), rows.length - done, onlyOpen],
  ] as const) {
    const b = button(id);
    b.querySelector("span")!.textContent = label;
    b.querySelector(".count")!.textContent = String(count);
    b.setAttribute("aria-pressed", String(pressed));
    b.disabled = !active || !rows.length;
  }
  const progress = at<HTMLProgressElement>("progress");
  progress.max = rows.length || 1;
  progress.value = done;
  const counts = done + " / " + rows.length + t(" 已通过", " passed");
  progress.setAttribute("aria-label", counts);
  at("counts").textContent = counts;
  const fragment = document.createDocumentFragment();
  if (active)
    rows.forEach((r, i) => {
      if (onlyOpen && r.status === "passed") return;
      const el = make("div", undefined, "item"),
        b = make("button", undefined, "item-head");
      b.type = "button";
      b.dataset.id = r.id;
      const caption = make("span", undefined, "caption"),
        meta = make("span", undefined, "meta text-ui-sm");
      meta.append(icon("monitor"), document.createTextNode(platform(r) + " · " + method(r)));
      caption.append(make("span", r.target, "row-title text-ui-base"), meta);
      b.append(
        make("span", String(i + 1).padStart(2, "0"), "index mono text-ui-sm"),
        caption,
        badge(el, r),
        icon("chevron", "mini caret"),
      );
      b.onclick = () => select(r.id);
      el.append(b);
      fragment.append(el);
    });
  list.replaceChildren(fragment);
  list.setAttribute("aria-label", t("验收项", "Acceptance criteria"));
  if (hadFocus)
    Array.from(list.querySelectorAll("button"))
      .find((b) => b.dataset.id === hadFocus)
      ?.focus({ preventScroll: true });
  const summary = at("summary");
  summary.hidden = active && !!list.childElementCount;
  summary.textContent = offline
    ? t(
        "未连接 PiCode 会话。请从会话工具栏重新打开。",
        "Disconnected. Reopen from the session toolbar.",
      )
    : !sheet
      ? t("正在连接 PiCode…", "Connecting to PiCode…")
      : !sheet.ready
        ? t(
            "验收模式未开启。请在当前会话的模式菜单选择「需求验收」。",
            "Acceptance mode is off. Choose Acceptance in the session mode menu.",
          )
        : rows.length
          ? t("没有待处理的验收项。", "No outstanding criteria.")
          : t(
              "尚无验收项。请 Agent 协助为当前需求拟定第一项。",
              "No criteria yet. Ask the agent to propose the first one.",
            );
}
function docMode(raw: boolean) {
  source = raw;
  at("doc-reading").hidden = raw;
  at("doc-source").hidden = !raw;
  button("doc-toggle").setAttribute("aria-pressed", String(raw));
  button("doc-toggle").textContent = raw ? t("阅读", "Read") : t("源码", "Source");
}
button("doc-toggle").onclick = () => docMode(!source);
async function documentFor(r: ViewRow, viewId: string) {
  const epoch = ++readEpoch,
    section = at("doc-section"),
    reading = at("doc-reading"),
    raw = at("doc-source"),
    toggle = button("doc-toggle");
  section.hidden = !r.hasMarkdown;
  at("doc-title").textContent = t("核验说明", "Verification notes");
  docMode(false);
  raw.textContent = "";
  reading.replaceChildren();
  toggle.disabled = true;
  if (!r.hasMarkdown || !bridge) return;
  reading.textContent = t("正在读取说明…", "Loading notes…");
  try {
    const data = await bridge.call("readDocument", { viewId, ...guiRowRef(r) });
    if (epoch !== readEpoch) return;
    if (typeof data.markdown !== "string") throw Error("invalid_document");
    raw.textContent = data.markdown;
    renderMarkdown(reading, data.markdown);
    toggle.disabled = false;
  } catch {
    if (epoch === readEpoch)
      reading.textContent = t(
        "未读取到核验说明，请返回列表后重新打开。",
        "Could not load notes. Return to the list and reopen this item.",
      );
  }
}
function render() {
  document.documentElement.lang = lang;
  document.title = t("需求验收单", "Acceptance sheet");
  const r = row();
  if (selected && (!sheet?.ready || !r || offline)) {
    clearDetail();
  }
  at("list-page").hidden = !!selected;
  at("detail-page").hidden = !selected;
  if (!selected) drawList();
  else if (sheet && r) {
    at("ordinal").textContent =
      String(sheet.rows.indexOf(r) + 1).padStart(2, "0") +
      " / " +
      String(sheet.rows.length).padStart(2, "0");
    const key = sheet.viewId + ":" + r.token + ":" + lang;
    if (detailKey !== key) {
      detailKey = key;
      const editor = editing();
      if (editor && (editor.token !== r.token || editor.viewId !== sheet.viewId)) {
        const pending = busy.has(scopeKey(editor.viewId, editor.id));
        closeEditor();
        if (!pending)
          notice(
            t(
              "此项已更新，请核对后重新填写。",
              "This item changed. Review it before editing again.",
            ),
          );
      }
      paintDetail(r);
      void documentFor(r, sheet.viewId);
    }
  }
  buttons();
}
bridge = connect(
  (value) => {
    const v = value as SheetView | null;
    if (v?.viewId !== sheet?.viewId) {
      clearDetail();
      onlyOpen = false;
      listY = 0;
      at("list-notice").hidden = at("detail-notice").hidden = true;
    }
    sheet = v && Array.isArray(v.rows) && typeof v.viewId === "string" ? v : undefined;
    render();
  },
  (theme, locale) => {
    document.documentElement.dataset.theme = theme;
    if (locale) setLocale(locale);
    render();
  },
  () => {
    offline = true;
    readEpoch++;
    render();
  },
);
if (!bridge) offline = true;
render();
