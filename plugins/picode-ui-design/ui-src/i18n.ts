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
  viewportFull: string;
  viewportDesktop: string;
  viewportTablet: string;
  viewportMobile: string;
  annotateModeLabel: string;
  interactModeLabel: string;
  annotateModeTooltip: (active: boolean) => string;
  statusApproved: string;
  statusChangesRequested: string;
  statusDismissed: string;
  sendChanges: string;
  sendChangesWithCount: (count: number) => string;
  approveAndImplement: string;
  finishDesign: string;
  dismiss: string;
  changeNotePlaceholder: string;
  sendFeedbackNow: string;
  cancel: string;
  annotationsTitle: string;
  toggleAnnotations: string;
  emptyAnnotationsHint: string;
  addGlobalComment: string;
  globalCommentPlaceholder: string;
  saveComment: string;
  clearAnnotations: string;
  closePanel: string;
  toggleTheme: string;
  themeTooltip: (isDark: boolean) => string;
  waitingTitle: string;
  waitingSubtitle: string;
  previewUnavailableTitle: string;
  previewUnavailableSubtitle: string;
  previewRegisterFailed: string;
  viewportGroupLabel: string;
  userNotesHeading: string;
  actionFailed: (msg: string) => string;
  errUnknown: string;
  errRejected: string;
  errDisconnected: string;
  errTimeout: string;
  errCallFailed: string;
  errAlreadySettled: (status?: string) => string;
  dismissError: string;
}

const EN: CopyBundle = {
  panelTitle: "UI Design Review",
  revisionTag: (rev) => `v${rev}`,
  viewportFull: "Full",
  viewportDesktop: "Desktop",
  viewportTablet: "Tablet",
  viewportMobile: "Mobile",
  annotateModeLabel: "Annotate",
  interactModeLabel: "Interact",
  annotateModeTooltip: (active) =>
    active ? "Annotate mode active (click to interact with page)" : "Interact mode active (click to annotate elements)",
  statusApproved: "Approved",
  statusChangesRequested: "Changes Requested",
  statusDismissed: "Dismissed",
  sendChanges: "Send Changes",
  sendChangesWithCount: (count) => `Send Changes (${count})`,
  approveAndImplement: "Approve & Implement",
  finishDesign: "Finish Design",
  dismiss: "Dismiss",
  changeNotePlaceholder: "Describe the visual or layout adjustments you want...",
  sendFeedbackNow: "Send",
  cancel: "Cancel",
  annotationsTitle: "Annotations",
  toggleAnnotations: "Toggle annotations panel",
  emptyAnnotationsHint: "Click any element (Pinpoint) or select text in the prototype to add design feedback",
  addGlobalComment: "Global comment",
  globalCommentPlaceholder: "Add an overall note about this prototype...",
  saveComment: "Add",
  clearAnnotations: "Clear all",
  closePanel: "Close panel",
  toggleTheme: "Toggle color theme",
  themeTooltip: (isDark) => (isDark ? "Switch to light mode" : "Switch to dark mode"),
  waitingTitle: "Waiting for a UI prototype",
  waitingSubtitle:
    "Turn on UI Design mode and describe the screen you want. After the agent writes a self-contained HTML prototype under designs/ and calls ui_design_submit, you can inspect and annotate it offline here.",
  previewUnavailableTitle: "Offline HTML preview not enabled",
  previewUnavailableSubtitle:
    "Grant the \"Isolated Offline HTML Preview\" (platform.untrusted-html-preview) capability to picode-ui-design in Settings to render interactive prototypes.",
  previewRegisterFailed:
    "Unable to load the offline HTML preview. Check that \"Isolated Offline HTML Preview\" permission is granted in Settings and try again.",
  viewportGroupLabel: "Viewport width",
  userNotesHeading: "## Additional Notes",
  actionFailed: (msg) => `Action failed: ${msg}`,
  errUnknown: "Unknown error",
  errRejected: "Request rejected",
  errDisconnected: "Not connected to PiCode host",
  errTimeout: "Host request timed out",
  errCallFailed: "Host call failed",
  errAlreadySettled: (status) => (status ? `Already settled (${status})` : "Already settled"),
  dismissError: "Dismiss",
};

const ZH: CopyBundle = {
  panelTitle: "UI 设计审阅",
  revisionTag: (rev) => `v${rev}`,
  viewportFull: "自适应",
  viewportDesktop: "桌面",
  viewportTablet: "平板",
  viewportMobile: "手机",
  annotateModeLabel: "批注",
  interactModeLabel: "交互",
  annotateModeTooltip: (active) =>
    active ? "当前为批注模式（点击切换为页面交互）" : "当前为交互模式（点击切换为元素批注）",
  statusApproved: "已批准",
  statusChangesRequested: "已发送修改意见",
  statusDismissed: "已关闭",
  sendChanges: "发送修改意见",
  sendChangesWithCount: (count) => `发送修改意见 (${count})`,
  approveAndImplement: "批准并开始实现",
  finishDesign: "完成设计并退出",
  dismiss: "关闭",
  changeNotePlaceholder: "描述希望调整的布局、配色或交互细节…",
  sendFeedbackNow: "发送",
  cancel: "取消",
  annotationsTitle: "批注",
  toggleAnnotations: "切换批注面板",
  emptyAnnotationsHint: "点击页面元素（点选模式）或划词即可添加精准的 UI 修改批注",
  addGlobalComment: "全局批注",
  globalCommentPlaceholder: "输入对整份 UI 原型的整体意见…",
  saveComment: "添加",
  clearAnnotations: "清空",
  closePanel: "关闭面板",
  toggleTheme: "切换浅色/深色主题",
  themeTooltip: (isDark) => (isDark ? "切换为浅色模式" : "切换为深色模式"),
  waitingTitle: "等待提交 UI 原型",
  waitingSubtitle:
    "开启 UI 设计模式并描述界面需求。模型在 designs/ 下生成自包含 HTML 并调用 ui_design_submit 后，即可在此离线预览与元素级批注。",
  previewUnavailableTitle: "未开启离线 HTML 预览权限",
  previewUnavailableSubtitle:
    "请在设置中为 picode-ui-design 授予「隔离离线 HTML 预览」（platform.untrusted-html-preview）能力以安全渲染交互原型。",
  previewRegisterFailed:
    "无法加载离线 HTML 预览，请确认已在设置中授予「隔离离线 HTML 预览」权限后重试。",
  viewportGroupLabel: "预览视口宽度",
  userNotesHeading: "## 补充说明",
  actionFailed: (msg) => `操作失败：${msg}`,
  errUnknown: "未知错误",
  errRejected: "请求被拒绝",
  errDisconnected: "尚未连接到 PiCode 宿主",
  errTimeout: "宿主调用超时",
  errCallFailed: "宿主调用失败",
  errAlreadySettled: (status) => (status ? `已结束（${status}）` : "当前审阅已结束"),
  dismissError: "关闭",
};

export function getCopy(locale: Locale): CopyBundle {
  return locale === "zh-CN" ? ZH : EN;
}
