import type { DecisionSpec } from "@plannotator/ui/utils/decisionSpec";

export type Locale = "zh-CN" | "en-US";

export function detectLocale(preferred?: string): Locale {
  const candidate = (
    preferred ||
    (typeof navigator !== "undefined" ? navigator.language : "en-US") ||
    "en-US"
  ).toLowerCase();
  return candidate.startsWith("zh") ? "zh-CN" : "en-US";
}

export interface CopyBundle {
  panelTitle: string;
  revisionTag: (rev: number) => string;
  tocTitle: string;
  toggleToc: string;
  diffLabel: string;
  exitDiffLabel: string;
  diffTooltip: string;
  statusApproved: string;
  statusChangesRequested: string;
  statusDismissed: string;
  annotationsTitle: string;
  toggleAnnotations: string;
  emptyAnnotationsHint: string;
  addGlobalComment: string;
  globalCommentPlaceholder: string;
  saveComment: string;
  cancel: string;
  clearAnnotations: string;
  closePanel: string;
  togglePaperMode: string;
  paperModeTooltip: (gridEnabled: boolean) => string;
  toggleTheme: string;
  themeTooltip: (isDark: boolean) => string;
  dismissLabel: string;
  dismissSubtitle: string;
  sendFeedbackButton: string;
  waitingTitle: string;
  waitingSubtitle: string;
  userNotesHeading: string;
  actionFailed: (msg: string) => string;
  dismissError: string;
}

const EN: CopyBundle = {
  panelTitle: "Plan Review",
  revisionTag: (rev) => `v${rev}`,
  tocTitle: "Contents",
  toggleToc: "Table of contents",
  diffLabel: "Diff",
  exitDiffLabel: "Plan",
  diffTooltip: "Compare with previous revision",
  statusApproved: "Approved",
  statusChangesRequested: "Changes Requested",
  statusDismissed: "Dismissed",
  annotationsTitle: "Annotations",
  toggleAnnotations: "Annotations",
  emptyAnnotationsHint: "Select text in the plan to add comments or deletions",
  addGlobalComment: "Global comment",
  globalCommentPlaceholder: "Add an overall comment on this plan...",
  saveComment: "Add",
  cancel: "Cancel",
  clearAnnotations: "Clear all",
  closePanel: "Close panel",
  togglePaperMode: "Toggle paper framing",
  paperModeTooltip: (gridEnabled) => (gridEnabled ? "Switch to clean view" : "Switch to paper card view"),
  toggleTheme: "Toggle color theme",
  themeTooltip: (isDark) => (isDark ? "Switch to light mode" : "Switch to dark mode"),
  dismissLabel: "Dismiss review",
  dismissSubtitle: "Close without approving or requesting changes",
  sendFeedbackButton: "Send Feedback",
  waitingTitle: "Waiting for a plan",
  waitingSubtitle:
    "Turn on Plan mode and describe your task. After the agent inspects the codebase and submits a plan, you can annotate and approve it here.",
  userNotesHeading: "## Additional Notes",
  actionFailed: (msg) => `Action failed: ${msg}`,
  dismissError: "Dismiss",
};

const ZH: CopyBundle = {
  panelTitle: "计划审阅",
  revisionTag: (rev) => `v${rev}`,
  tocTitle: "目录",
  toggleToc: "切换目录",
  diffLabel: "对比变更",
  exitDiffLabel: "返回正文",
  diffTooltip: "对比上一版计划变更",
  statusApproved: "已批准",
  statusChangesRequested: "已发送修改意见",
  statusDismissed: "已关闭",
  annotationsTitle: "批注",
  toggleAnnotations: "批注面板",
  emptyAnnotationsHint: "在正文中划词即可添加批注或删改意见",
  addGlobalComment: "全局批注",
  globalCommentPlaceholder: "输入对整份计划的整体意见…",
  saveComment: "添加",
  cancel: "取消",
  clearAnnotations: "清空",
  closePanel: "关闭面板",
  togglePaperMode: "切换纸张/纯净视图",
  paperModeTooltip: (gridEnabled) => (gridEnabled ? "切换为纯净视图" : "切换为纸张卡片视图"),
  toggleTheme: "切换浅色/深色主题",
  themeTooltip: (isDark) => (isDark ? "切换为浅色模式" : "切换为深色模式"),
  dismissLabel: "暂不决策，关闭",
  dismissSubtitle: "保持计划模式开启，不批准也不发送修改意见",
  sendFeedbackButton: "发送修改意见",
  waitingTitle: "等待提交实施计划",
  waitingSubtitle:
    "开启计划模式并描述你的需求。模型只读调研并调用 plan_submit 提交计划后，即可在此划词批注并审批。",
  userNotesHeading: "## 补充说明",
  actionFailed: (msg) => `操作失败：${msg}`,
  dismissError: "关闭",
};

export function getCopy(locale: Locale): CopyBundle {
  return locale === "zh-CN" ? ZH : EN;
}

/**
 * Localizes a Plannotator `buildDecisionSpec` output into Chinese while keeping
 * authentic Plannotator English copy untouched when `locale === "en-US"`.
 */
export function localizeDecisionSpec(
  spec: DecisionSpec,
  locale: Locale,
  annotationCount: number,
): DecisionSpec {
  if (locale !== "zh-CN") return spec;

  const hasFeedback = annotationCount > 0;
  const primary = hasFeedback
    ? {
        ...spec.primary,
        label: "发送修改意见",
        shortLabel: "发送意见",
        mobileLabel: "发送意见",
        title: "将批注反馈发送给模型修订计划",
      }
    : {
        ...spec.primary,
        label: "批准并实施",
        title: "批准计划并开始实施",
      };

  const items = spec.items.map((item) => {
    switch (item.id) {
      case "note-with-approval":
        return {
          ...item,
          label: "附带说明并批准…",
          subtitle: "批准计划，并向模型附带一段简短说明",
          composer: item.composer
            ? {
                ...item.composer,
                title: "附带说明并批准",
                actionLabel: "批准并发送说明",
                placeholder: "输入补充说明…",
              }
            : undefined,
        };
      case "request-changes":
        return {
          ...item,
          label: "请求修改计划…",
          subtitle: "撰写整体修改意见，要求模型修订计划",
          composer: item.composer
            ? {
                ...item.composer,
                title: "请求修改计划",
                actionLabel: "发送修改意见",
                placeholder: "描述需要修改的地方…",
              }
            : undefined,
        };
      case "note-with-feedback":
        return {
          ...item,
          label: "附带总结并发送…",
          subtitle: `在 ${annotationCount} 条批注之外补充一段整体说明`,
          composer: item.composer
            ? {
                ...item.composer,
                title: "附带总结并发送",
                actionLabel: "发送批注与说明",
                placeholder: "补充整体修改说明…",
              }
            : undefined,
        };
      case "approve-with-notes":
        return {
          ...item,
          label: "带着批注批准",
          subtitle: `批准实施，并将 ${annotationCount} 条批注作为参考附带给模型`,
        };
      case "discard-and-finish":
        return {
          ...item,
          label: `批准并丢弃 ${annotationCount} 条批注…`,
          subtitle: "需要确认：这些批注不会被发送给模型",
          confirm: item.confirm
            ? {
                ...item.confirm,
                title: `丢弃 ${annotationCount} 条批注并批准？`,
                message:
                  "这些批注代表修改意见。丢弃批注直接批准会告知模型无需修改并立即开始实施。",
                confirmText: "丢弃并批准",
              }
            : undefined,
        };
      default:
        return item;
    }
  });

  return { primary, items };
}
