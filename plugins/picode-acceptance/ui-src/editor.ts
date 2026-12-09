import type { ViewRow } from "../src/sheet.ts";
import { at, make, t } from "./dom.ts";
export type EditMode = "revise" | "review";
const dialog = at<HTMLDialogElement>("entry-dialog"),
  f = at<HTMLFormElement>("entry-form"),
  save = at<HTMLButtonElement>("save"),
  cancel = at<HTMLButtonElement>("cancel");
let active: { id: string; token: string; viewId: string; opener: HTMLButtonElement } | undefined;
export const editing = () => active;
export const setDialogBusy = (busy: boolean) => {
  save.disabled = cancel.disabled = busy;
};
export function dialogError(text: string) {
  const e = at("dialog-error");
  e.textContent = text;
  e.hidden = !text;
}
export function closeEditor(focus = true) {
  if (!active) return;
  const { opener } = active;
  active = undefined;
  dialog.close();
  f.replaceChildren();
  save.onclick = null;
  dialogError("");
  if (focus && opener.isConnected && !opener.disabled) opener.focus({ preventScroll: true });
}
cancel.onclick = () => closeEditor();
dialog.addEventListener("cancel", (e) => {
  e.preventDefault();
  if (!cancel.disabled) closeEditor();
});
f.onsubmit = (e) => e.preventDefault();
export function openEditor(
  mode: EditMode,
  r: ViewRow,
  viewId: string,
  opener: HTMLButtonElement,
  send: (data: Record<string, string>) => void,
) {
  if (active) return;
  active = { id: r.id, token: r.token, viewId, opener };
  f.dataset.kind = mode;
  at("dialog-title").textContent =
    mode === "revise" ? t("退回修改", "Request revision") : t("登记核验", "Record verification");
  at("dialog-item").textContent = r.target;
  cancel.textContent = t("取消", "Cancel");
  save.textContent =
    mode === "revise" ? t("提交意见", "Submit revision") : t("保存核验", "Save verification");
  setDialogBusy(false);
  const controls: Record<string, HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement> = {};
  function control(
    name: string,
    label: string,
    input: HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement,
    required = false,
  ) {
    const l = make("label");
    input.name = name;
    input.required = required;
    l.append(make("span", label, "field-label"), input);
    f.append(l);
    controls[name] = input;
  }
  if (mode === "revise") {
    control(
      "feedback",
      t(
        "应修订什么？退回将清除当前项的测试关联和核验结果。",
        "What must change? Returning to draft clears the current check and verdict.",
      ),
      make("textarea"),
      true,
    );
  } else {
    const select = make("select");
    const choices: [string, string][] = [["", t("选择核验结论", "Choose a verdict")]];
    if (r.check?.kind === "manual" || (r.check?.kind === "shell" && r.run?.outcome === "ok"))
      choices.push([
        "passed",
        t("我已核对实际行为，符合预期", "I verified the actual behavior and it matches"),
      ]);
    choices.push(
      ["failed", t("实际行为不符合预期", "Observed behavior does not match")],
      ["skipped", t("未执行 / 跳过", "Not run / skipped")],
    );
    for (const [v, label] of choices) {
      const op = make("option", label);
      op.value = v;
      select.append(op);
    }
    control("verdict", t("核验结论", "Verdict"), select, true);
    control(
      "observation",
      t("具体看到了什么？未测则说明原因。", "What did you observe? If skipped, say why."),
      make("textarea"),
      true,
    );
    control(
      "environment",
      t("实际测试环境（不是计划测试的环境）", "Actual test environment, not the intended one"),
      make("input"),
    );
    control("build", t("被测版本 / 构建标识", "Version / build actually tested"), make("input"));
    control(
      "reference",
      t(
        "可复核证据：报告、trace 步骤或人工操作记录",
        "Evidence: report, trace step or manual procedure record",
      ),
      make("textarea"),
    );
    if (r.run?.ended)
      f.append(
        make(
          "p",
          t(
            "已有命令回执；请核对目标用例确实执行，零测试或跳过不是通过。",
            "A receipt is attached. Verify the target test actually ran; zero or skipped tests are not a pass.",
          ),
          "small",
        ),
      );
    const requirements = () => {
      const measured = Boolean(select.value) && select.value !== "skipped";
      controls.environment.required = measured;
      controls.build.required = measured;
      controls.reference.required = measured && !(r.check?.kind === "shell" && r.run?.ended);
    };
    select.addEventListener("change", requirements);
    requirements();
  }

  const owner = active;
  // 宿主隔离页只允许脚本：普通按钮校验并发给会话，不依赖原生表单提交。
  save.onclick = () => {
    if (active !== owner || save.disabled) return;
    for (const el of Object.values(controls)) el.value = el.value.trim();
    if (f.reportValidity())
      send(Object.fromEntries(Object.entries(controls).map(([k, el]) => [k, el.value])));
  };
  dialog.showModal();
  Object.values(controls)[0]?.focus();
}
