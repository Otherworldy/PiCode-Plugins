export interface TextPage {
  text: string;
  offset: number;
  nextOffset: number | null;
}

const IMAGE_MARKER = "[图片内容未回溯]";

const hasVisible = (value: string) => value.trim().length > 0;

/**
 * 提取模型正文。图片只保留占位，不读取原始附件；思考与工具调用块不进入回溯文本。
 * 空白只用于判断是否为空，返回的正文保留缩进、换行与首尾空白。
 */
export function textOf(content: unknown): string {
  if (typeof content === "string") return hasVisible(content) ? content : "";
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let images = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === "text" && typeof text === "string" && hasVisible(text)) parts.push(text);
    else if (type === "image") images += 1;
  }
  const body = parts.join("\n\n");
  if (images === 0) return body;
  return hasVisible(body) ? `${body}\n${IMAGE_MARKER}` : IMAGE_MARKER;
}

export function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** 切页不拆开代理对，保证逐页拼接能还原原文。 */
function alignStart(text: string, start: number): number {
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    return isHighSurrogate(text.charCodeAt(start - 1)) ? start + 1 : start;
  }
  return start;
}

function alignEnd(text: string, end: number): number {
  if (end > 1 && end < text.length && isLowSurrogate(text.charCodeAt(end))) {
    return isHighSurrogate(text.charCodeAt(end - 1)) ? end - 1 : end;
  }
  return end;
}

/** 按字符偏移切一页，nextOffset 为 null 表示已经读到结尾。 */
export function pageText(text: string, offset: number, size: number): TextPage {
  const start = alignStart(text, Math.min(text.length, offset > 0 ? Math.floor(offset) : 0));
  if (start >= text.length) return { text: "", offset: start, nextOffset: null };
  const end = alignEnd(text, Math.min(text.length, start + Math.max(1, Math.floor(size))));
  return {
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < text.length ? end : null,
  };
}

/** 命中位置附近的片段，便于模型判断相关性。 */
export function snippet(text: string, needles: readonly string[], max: number): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const needle of needles) {
    const index = lower.indexOf(needle);
    if (index >= 0 && (at < 0 || index < at)) at = index;
  }
  if (at < 0) return clip(text, max).text;
  const start = Math.max(0, at - 60);
  const body = text.slice(start, start + max).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${start + max < text.length ? "…" : ""}`;
}

export function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function formatTime(timestamp: string | undefined): string {
  if (!timestamp) return "未知时间";
  const iso = timestamp.slice(5, 16).replace("T", " ");
  return iso || "未知时间";
}
