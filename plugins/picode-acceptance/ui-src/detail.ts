import type { ViewRow } from "../src/sheet.ts";
import { at, make, t, icon, statusText } from "./dom.ts";

export const platform = (r: ViewRow) =>
  ({
    win32: "Windows",
    darwin: "macOS",
    linux: "Linux",
    external: t("外部环境", "External environment"),
  })[r.targetPlatform];
export const method = (r: ViewRow) =>
  !r.check
    ? t("待关联核验", "No check linked")
    : r.check.kind === "shell"
      ? t("关联单测", "Linked test")
      : r.check.kind === "manual"
        ? t("人工验证", "Manual check")
        : t("测试缺口", "Coverage gap");
const returned = (r: ViewRow) => !r.locked && !!r.feedback;
export function badge(parent: HTMLElement, r: ViewRow) {
  parent.dataset.state = r.status;
  parent.dataset.returned = String(returned(r));
  const el = make("span", undefined, "badge text-ui-xs");
  el.append(
    icon(
      returned(r)
        ? "contrast"
        : r.status === "passed"
          ? "check"
          : ["failed", "run_failed"].includes(r.status)
            ? "x"
            : "clock",
    ),
    make("span", returned(r) ? t("已退回", "Returned") : statusText(r.status)),
  );
  return el;
}
function decision(r: ViewRow): [string, string, string, string] | null {
  if (returned(r))
    return ["revision", "contrast", t("已退回修改", "Revision requested"), r.feedback];
  if (!r.locked) return null;
  if (r.review) {
    const [tone, glyph, label] =
      r.review.verdict === "passed"
        ? ["success", "check", t("人工核验通过", "Accepted by reviewer")]
        : r.review.verdict === "failed"
          ? ["failure", "x", t("人工核验未通过", "Rejected by reviewer")]
          : ["neutral", "minus", t("已登记跳过", "Recorded as skipped")];
    return [tone, glyph, label, r.review.observation];
  }
  switch (r.status) {
    case "needs_review":
      return [
        "waiting",
        "clock",
        t("命令成功 · 待人工核验", "Command succeeded · review needed"),
        t(
          "已命中目标用例，尚未确认实际行为符合预期。",
          "The named case passed. The behavior has not been signed off.",
        ),
      ];
    case "running":
      return [
        "info",
        "clock",
        t("正在运行", "Check running"),
        t("等待当前命令的运行回执。", "Waiting for the current execution receipt."),
      ];
    case "run_failed":
      return [
        "failure",
        "x",
        t("命令执行失败", "Command failed"),
        t(
          "请查看本次回执，不能据此签收。",
          "Inspect this run. A failed command cannot support acceptance.",
        ),
      ];
    case "no_case_evidence":
    case "no_tests":
    case "no_receipt":
      return [
        "revision",
        "minus",
        statusText(r.status),
        t(
          "缺少本次目标用例的有效证据，不能签收。",
          "No valid evidence for the target case; cannot sign off.",
        ),
      ];
    default:
      return [
        "info",
        "list",
        t("已确认预期", "Expectation confirmed"),
        r.status === "manual"
          ? t("等待人工实测，尚未签收。", "Awaiting a manual check; not signed off.")
          : r.status === "untested"
            ? t("关联用例尚未执行，尚未签收。", "The linked case has not run; not signed off.")
            : t("还缺少验证方式，尚未签收。", "A check is still needed; not signed off."),
      ];
  }
}
function fold(title: string, open = false) {
  const el = make("details", undefined, "fold");
  el.open = open;
  const s = make("summary", undefined, "text-ui-sm");
  s.append(icon("chevron", "mini caret"), document.createTextNode(title));
  el.append(s);
  const body = make("div", undefined, "inside text-ui-caption");
  el.append(body);
  return { el, body };
}
function field(parent: HTMLElement, title: string, value: string) {
  if (!value) return;
  const p = make("p");
  p.append(make("span", title + ": ", "label"), document.createTextNode(value));
  parent.append(p);
}
const date = (s: string) => new Date(s).toLocaleString(document.documentElement.lang);
export function paintDetail(r: ViewRow) {
  at("back").querySelector("span")!.textContent = t("返回列表", "Back to list");
  at("subject").textContent = r.target;
  at("detail-status").replaceChildren(badge(at("detail-head"), r));
  at("meta").replaceChildren(
    icon("monitor"),
    document.createTextNode(platform(r) + " · " + method(r)),
  );
  at("expect-label").textContent = r.locked
    ? t("已确认的预期", "Confirmed expectation")
    : t("待确认的预期", "Proposed expectation");
  at("behavior").textContent = r.behavior;
  const result = decision(r),
    box = at("decision-result");
  box.hidden = !result;
  if (result) {
    const [tone, glyph, title, description] = result;
    box.dataset.tone = tone;
    box.querySelector("use")!.setAttribute("href", "#i-" + glyph);
    at("decision-title").textContent = title;
    at("decision-message").textContent = description;
  }
  const checks = at("checks");
  checks.replaceChildren();
  const scenario = fold(t("核验细节", "Distinguishing scenario"), !r.hasMarkdown);
  field(scenario.body, t("不算通过", "False positive"), r.counterexample);
  field(scenario.body, t("操作与断言", "Action and assertion"), r.scenario);
  checks.append(scenario.el);
  if (r.check) {
    const c = r.check,
      link = fold(
        c.kind === "shell"
          ? t("关联用例与命令", "Linked case and command")
          : c.kind === "manual"
            ? t("人工步骤", "Manual steps")
            : t("测试缺口", "Coverage gap"),
      );
    link.body.append(make("p", c.assertions));
    if (c.kind === "shell") {
      field(link.body, t("目标用例", "Target case"), c.testName || t("未关联", "Not linked"));
      link.body.append(
        make("p", c.platform + " / " + c.shell, "label text-ui-sm"),
        make("pre", c.command, "text-ui-sm"),
      );
    }
    checks.append(link.el);
  }
  if (r.locked && r.feedback) {
    const old = fold(t("上一次退回意见", "Previous revision request"));
    old.body.textContent = r.feedback;
    checks.append(old.el);
  }
  const evidence = at("evidence");
  evidence.replaceChildren();
  if (r.run || r.review || !result)
    evidence.append(make("h2", t("本次结果与证据", "Result and evidence")));
  if (r.run) {
    const run = r.run,
      receipt = fold(t("查看运行回执", "Inspect execution receipt"));
    for (const [label, value] of [
      [t("工作区运行环境", "Workspace host"), run.environment],
      [t("工作区 Git 版本", "Workspace Git revision"), run.build || t("未取得", "Unavailable")],
      [t("开始", "Started"), date(run.started)],
      [t("结束", "Ended"), run.ended ? date(run.ended) : ""],
      [t("调用 ID", "Call ID"), run.callId],
      [t("命中的用例记录", "Matched case"), run.caseLine || ""],
      [t("耗时", "Duration"), run.durationMs === null ? "" : run.durationMs + " ms"],
      [t("退出码", "Exit code"), run.exitCode === null ? "" : String(run.exitCode)],
    ])
      field(receipt.body, label, value);
    receipt.body.append(
      make("pre", run.output || t("没有文本输出", "No text output"), "text-ui-sm"),
    );
    evidence.append(receipt.el);
  } else if (!result)
    evidence.append(
      make("p", t("尚无本次验证证据。", "No evidence from this run."), "muted text-ui-caption"),
    );
  if (r.review) {
    field(evidence, t("人工登记", "Human review"), date(r.review.at));
    field(evidence, t("实测环境", "Tested environment"), r.review.environment);
    field(evidence, t("被测版本", "Tested version"), r.review.build);
    field(evidence, t("证据出处", "Evidence reference"), r.review.reference);
  }
  at("secondary").textContent = t("退回修改", "Request revision");
  at("primary").textContent = !r.locked
    ? t("确认预期", "Confirm expectation")
    : r.status === "running"
      ? t("执行中", "Running")
      : t("登记核验", "Record verification");
}
