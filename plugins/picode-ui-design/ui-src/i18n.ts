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
  finish: string;
  finishTooltip: string;
  sendBack: string;
  sendBackTooltip: string;
  unaddedCommentHint: string;
  retryExit: string;
  exitFailed: string;
  draftRestoreFailed: string;
  draftSaveFailed: string;
  draftTooLarge: string;
  draftStorageFull: string;
  feedbackTooLarge: string;
  retry: string;
  dismiss: string;
  pageSwitcherLabel: string;
  pageLoading: string;
  pageLoadFailed: string;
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
  reviewSyncing: string;
  reviewSyncFailed: string;
  reopenReview: string;
  refreshReview: string;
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
  finish: "Finish",
  finishTooltip: "Approve the prototype and exit UI Design Mode without starting implementation",
  sendBack: "Send back",
  sendBackTooltip: "Send annotations from all pages and keep UI Design Mode active",
  unaddedCommentHint: "Choose Add in the annotations panel to turn your draft into feedback. Finish will discard the draft.",
  retryExit: "Retry mode exit",
  exitFailed: "The design is approved, but UI Design Mode is still active. Retry the exit.",
  draftRestoreFailed: "Could not load this review’s saved drafts. Retry to load them before annotating.",
  draftSaveFailed: "Some changes are only in this panel. Keep it open and retry saving, or use Send back to send the annotations.",
  draftTooLarge: "A page draft exceeds the 64 KiB save limit. Keep this panel open. Shorten the notes or remove annotations, then retry.",
  draftStorageFull: "Drafts for this review exceed the 512 KiB storage limit. Keep this panel open and shorten some notes or remove annotations before retrying.",
  feedbackTooLarge: "Feedback exceeds the 64 KiB host limit. Shorten the notes or remove some annotations.",
  retry: "Retry",
  dismiss: "Dismiss",
  pageSwitcherLabel: "Prototype page",
  pageLoading: "Loading prototype page...",
  pageLoadFailed: "Unable to load this prototype page",
  cancel: "Cancel",
  annotationsTitle: "Annotations",
  toggleAnnotations: "Toggle annotations panel",
  emptyAnnotationsHint: "Click any element (Pinpoint) or select text in the prototype to add design feedback",
  addGlobalComment: "Global comment",
  globalCommentPlaceholder: "Add an overall note about this prototype...",
  saveComment: "Add",
  clearAnnotations: "Clear this page’s annotations",
  closePanel: "Close panel",
  toggleTheme: "Toggle color theme",
  themeTooltip: (isDark) => (isDark ? "Switch to light mode" : "Switch to dark mode"),
  reviewSyncing: "Reading this session’s review…",
  reviewSyncFailed: "The review state did not arrive",
  reopenReview: "No need to resubmit. Close this tab and any other plugin tabs in this window, then reopen UI Design Review from the original conversation’s toolbar.",
  refreshReview: "Refresh review",
  waitingTitle: "Waiting for a UI prototype",
  waitingSubtitle:
    "Turn on UI Design mode and describe the screen you want. After the agent writes a multi-file HTML/CSS prototype under designs/ and calls ui_design_submit, inspect and annotate every linked page here. Approval exits UI Design Mode without starting implementation.",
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
  finish: "完成",
  finishTooltip: "批准原型并退出 UI 设计模式，不开始实现",
  sendBack: "打回",
  sendBackTooltip: "发送所有页面的批注，请模型修改原型，保留 UI 设计模式",
  unaddedCommentHint: "还有未添加的批注草稿。要打回，请先在批注面板点「添加」；直接完成会丢弃草稿。",
  retryExit: "重试退出设计模式",
  exitFailed: "设计已批准，但尚未退出 UI 设计模式。请重试退出。",
  draftRestoreFailed: "未能读取本次评审已保存的草稿。请点「重试」，等草稿载入后再标注。",
  draftSaveFailed: "部分修改还只保存在当前面板。请不要关闭；可以重试保存，或点「打回」发送已添加的批注。",
  draftTooLarge: "单页草稿超过 64 KiB 暂存上限。请保持面板打开，缩短文字或减少批注后重试。",
  draftStorageFull: "本次评审的草稿合计超过 512 KiB。请保持面板打开，缩短文字或减少批注后重试。",
  feedbackTooLarge: "修改意见超过宿主的 64 KiB 上限，请缩短说明或减少批注。",
  retry: "重试",
  dismiss: "关闭",
  pageSwitcherLabel: "原型页面",
  pageLoading: "正在加载原型页面…",
  pageLoadFailed: "无法加载该原型页面",
  cancel: "取消",
  annotationsTitle: "批注",
  toggleAnnotations: "切换批注面板",
  emptyAnnotationsHint: "点击页面元素（点选模式）或划词即可添加精准的 UI 修改批注",
  addGlobalComment: "全局批注",
  globalCommentPlaceholder: "输入对整份 UI 原型的整体意见…",
  saveComment: "添加",
  clearAnnotations: "清空本页批注",
  closePanel: "关闭面板",
  toggleTheme: "切换浅色/深色主题",
  themeTooltip: (isDark) => (isDark ? "切换为浅色模式" : "切换为深色模式"),
  reviewSyncing: "正在读取当前会话的评审…",
  reviewSyncFailed: "未收到当前会话的评审状态",
  reopenReview: "不需要重新提交。请关闭此标签和本窗口的其他插件标签，再从原会话输入框旁的评审入口重新打开。",
  refreshReview: "刷新评审",
  waitingTitle: "等待提交 UI 原型",
  waitingSubtitle:
    "开启 UI 设计模式并描述界面需求。模型在 designs/ 下生成多文件 HTML/CSS 原型并调用 ui_design_submit 后，即可在此离线预览与逐页批注。批准只会结束设计模式，不会自动开始实现。",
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
