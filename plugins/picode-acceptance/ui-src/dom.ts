import type { ViewRow } from "../src/sheet.ts";
export const at = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
export const make = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  cls?: string,
) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
export let lang = navigator.language.startsWith("zh") ? "zh" : "en";
export const setLocale = (locale: string) => {
  lang = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
};
export const t = (zh: string, en: string) => (lang === "zh" ? zh : en);
export const statusText = (s: ViewRow["status"]) =>
  ({
    draft: t("待确认", "Draft"),
    gap: t("缺少验证", "Coverage gap"),
    manual: t("待人工验证", "Manual test needed"),
    untested: t("未执行", "Not run"),
    running: t("执行中", "Running"),
    no_receipt: t("无执行回执", "No execution receipt"),
    no_tests: t("没有执行用例", "No tests executed"),
    no_case_evidence: t("缺少目标用例证据", "Target case not verified"),
    needs_review: t("待核验", "Needs review"),
    run_failed: t("命令失败", "Command failed"),
    passed: t("已通过", "Passed"),
    failed: t("未通过", "Failed"),
    skipped: t("未执行 / 跳过", "Skipped"),
  })[s];

export function icon(id: string, cls = "mini") {
  const ns = "http://www.w3.org/2000/svg",
    svg = document.createElementNS(ns, "svg"),
    use = document.createElementNS(ns, "use");
  svg.setAttribute("class", "icon " + cls);
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + id);
  svg.append(use);
  return svg;
}
