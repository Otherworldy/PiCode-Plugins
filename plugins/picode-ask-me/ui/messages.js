const messages = {
  loading: ["Connecting to PiCode…", "正在连接 PiCode…"],
  disconnected: [
    "No active questionnaire. Open this tool in a supported PiCode session.",
    "没有可用的问卷。请在支持此功能的 PiCode 会话中打开。",
  ],
  denied: ["This questionnaire needs the session response grant.", "此问卷需要会话答题权限。"],
  guide: [
    "Answer any questions that apply. You can combine a choice, a note and an image.",
    "只需回答相关的问题。选项、文字和截图可以一起提交。",
  ],
  noImages: [
    "Images are unavailable for this session or model. Choices and notes still work.",
    "当前会话或模型不支持图片，仍可选择选项或填写文字。",
  ],
  noGrant: [
    "Image permission is not granted. Choices and notes still work.",
    "尚未授予图片权限，仍可选择选项或填写文字。",
  ],
  single: ["Choose one", "单选"],
  multi: ["Choose any", "多选"],
  open: ["Open answer", "开放回答"],
  preview: ["View example", "查看示例"],
  clear: ["Clear selection", "清除选择"],
  note: ["Your answer or additional context", "你的回答或补充说明"],
  attach: ["Attach / paste an image", "选图 / 粘贴截图"],
  imageHint: [
    "Use the PiCode image area for this question to paste or choose a file.",
    "请在此题对应的 PiCode 图片区域粘贴截图或选择文件。",
  ],
  review: ["Review answers in PiCode", "在 PiCode 中核对答案"],
  saving: ["Saving your draft…", "正在同步草稿…"],
  failed: [
    "Some edits were not saved. Return to editing in PiCode and retry before confirming.",
    "部分修改未保存。请先在 PiCode 返回编辑并重试，不要确认旧草稿。",
  ],
  retry: ["Retry unsaved changes", "重试未保存的修改"],
  confirm: [
    "Check the host summary below, then confirm or return to editing.",
    "请核对下方宿主显示的答案，然后确认或返回编辑。",
  ],
  reviewError: [
    "Review is unavailable. Check unfinished uploads and the host controls below.",
    "暂时无法核对，请检查图片上传状态和下方 PiCode 控件。",
  ],
};
export function message(node, key) {
  node.dataset.msg = key;
  node.textContent =
    messages[key][node.ownerDocument.documentElement.lang.startsWith("zh") ? 1 : 0];
}
export function appearance(doc, { locale, theme } = {}) {
  if (locale) doc.documentElement.lang = /^zh/i.test(locale) ? "zh-CN" : "en";
  if (theme === "light" || theme === "dark") doc.documentElement.dataset.theme = theme;
  for (const node of doc.querySelectorAll("[data-msg]")) message(node, node.dataset.msg);
}
