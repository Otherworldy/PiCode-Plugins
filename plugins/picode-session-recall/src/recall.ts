import { clip, formatTime, pageText, snippet, squash, textOf } from "./text.ts";

export interface BranchEntry {
  id: string;
  type: string;
  timestamp?: string;
  message?: { role?: unknown; content?: unknown };
  targetId?: string;
  replacement?: { content?: unknown } | null;
  firstKeptEntryId?: string;
  tokensBefore?: number;
}

/** 只依赖 Pi 的只读会话接口，插件不持有任何会话状态。 */
export interface RecallSource {
  getBranch(): readonly BranchEntry[];
  buildContextEntries(): readonly BranchEntry[];
}

export type RecallRole = "all" | "user" | "assistant";
export type RecallOrder = "oldest" | "latest";

export interface RecallParams {
  action?: string;
  query?: string;
  role?: RecallRole;
  order?: RecallOrder;
  limit?: number;
  cursor?: number;
  entryId?: string;
  before?: number;
  after?: number;
  offset?: number;
  maxChars?: number;
}

export interface RecallItem {
  id: string;
  role: "user" | "assistant";
  timestamp: string;
  text: string;
}

export interface RecallSegment {
  tokensBefore: number;
  count: number;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const DEFAULT_PREVIEW = 300;
const DEFAULT_BUDGET = 8_000;
const MIN_BUDGET = 1_000;
const MAX_BUDGET = 20_000;
const READ_PAGE = 4_000;
const NEIGHBOR_PREVIEW = 400;
const QUERY_DISPLAY = 120;

interface Fit {
  text: string;
  delivered: number;
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function roleOf(entry: BranchEntry): "user" | "assistant" | null {
  const role = entry.message?.role;
  return role === "user" || role === "assistant" ? role : null;
}

/**
 * 可回溯消息 = 当前分支记录 − 压缩后活动条目。
 * context_edit 以当前分支上最后一次为准：null 表示对模型隐藏，非 null 用修订后的正文。
 * 压缩段落按 firstKeptEntryId 的实际保留边界归属，消息由第一次排除它的压缩计数。
 */
export function collectRecall(source: RecallSource): {
  items: RecallItem[];
  segments: RecallSegment[];
  branchMessages: number;
} {
  const branch = [...source.getBranch()];
  const active = new Set(source.buildContextEntries().map(entry => entry.id));
  const position = new Map<string, number>();
  branch.forEach((entry, at) => position.set(entry.id, at));
  const edits = new Map<string, { content?: unknown } | null>();
  for (const entry of branch) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      edits.set(entry.targetId, entry.replacement ?? null);
    }
  }

  const found: { item: RecallItem; at: number }[] = [];
  const segments: (RecallSegment & { keptAt: number })[] = [];
  let branchMessages = 0;
  branch.forEach((entry, at) => {
    if (entry.type === "compaction") {
      const keptAt = entry.firstKeptEntryId ? (position.get(entry.firstKeptEntryId) ?? at) : at;
      segments.push({ tokensBefore: entry.tokensBefore ?? 0, count: 0, keptAt });
      return;
    }
    if (entry.type !== "message") return;
    branchMessages += 1;
    const role = roleOf(entry);
    if (!role) return;
    if (active.has(entry.id)) return;
    // 工具结果（包括 session_recall 自身的历史结果）不是正文，靠角色过滤自然排除。
    const edit = edits.get(entry.id);
    if (edit === null) return;
    const text = textOf(edit ? edit.content : entry.message?.content);
    if (!text) return;
    found.push({ item: { id: entry.id, role, timestamp: entry.timestamp ?? "", text }, at });
  });
  for (const { at } of found) {
    const segment = segments.find(candidate => candidate.keptAt > at);
    if (segment) segment.count += 1;
  }
  return {
    items: found.map(({ item }) => item),
    segments: segments.map(({ tokensBefore, count }) => ({ tokensBefore, count })),
    branchMessages,
  };
}

function select(
  items: readonly RecallItem[],
  role: RecallRole,
  order: RecallOrder,
): RecallItem[] {
  const filtered = role === "all" ? [...items] : items.filter(item => item.role === role);
  return order === "latest" ? filtered.reverse() : filtered;
}

function matches(item: RecallItem, needles: readonly string[]): boolean {
  const lower = item.text.toLowerCase();
  return needles.every(needle => lower.includes(needle));
}

function roleLabel(role: "user" | "assistant"): string {
  return role === "user" ? "用户" : "助手";
}

/**
 * 先预留页眉与续读页脚，再按预算放入完整片段。
 * delivered 表示真正返回的片段数，续读游标据此推进，不会跳过未返回的条目。
 */
function fit(
  header: readonly string[],
  footer: readonly string[],
  sections: readonly string[],
  budget: number,
): Fit {
  const head = header.join("\n");
  const tail = footer.join("\n");
  let used = head.length + (tail ? tail.length + 1 : 0);
  if (used > budget) {
    const tailText = tail ? `\n${tail}` : "";
    const room = Math.max(0, budget - tailText.length);
    return { text: `${head.slice(0, room)}${tailText}`, delivered: 0 };
  }
  const kept: string[] = [];
  for (const section of sections) {
    if (used + section.length + 1 > budget) break;
    kept.push(section);
    used += section.length + 1;
  }
  const parts = [head, ...kept];
  if (tail) parts.push(tail);
  return { text: parts.join("\n"), delivered: kept.length };
}

function overview(
  collected: ReturnType<typeof collectRecall>,
  limit: number,
  budget: number,
): string {
  const { items, segments, branchMessages } = collected;
  const users = items.filter(item => item.role === "user").length;
  if (items.length === 0) {
    return segments.length === 0
      ? "当前会话尚未发生上下文压缩，没有可回溯的历史正文。"
      : `当前会话已压缩 ${segments.length} 次，但没有被省略的消息正文可回溯。`;
  }
  const header = [
    "会话回溯概览",
    `当前分支消息 ${branchMessages} 条；压缩 ${segments.length} 次；可回溯 ${items.length} 条（用户 ${users} / 助手 ${items.length - users}）`,
  ];
  const sections: string[] = [];
  segments.forEach((segment, index) => {
    sections.push(
      `第 ${index + 1} 次压缩：${segment.count} 条可回溯（压缩前约 ${segment.tokensBefore} tokens）`,
    );
  });
  const anchors = items.filter(item => item.role === "user").slice(0, limit);
  anchors.forEach((anchor, index) => {
    const line = `[${anchor.id}] ${formatTime(anchor.timestamp)} ${clip(squash(anchor.text), 160).text}`;
    sections.push(index === 0 ? `早期用户消息锚点：\n${line}` : line);
  });
  const footer = ["用 action=search 搜索关键词，action=list 浏览，action=read 读取指定 entryId 的原文。"];
  const full = fit(header, footer, sections, budget);
  if (full.delivered === sections.length) return full.text;
  // 省略提示放页脚并预留空间，避免片段放不下时只剩页脚、丢失提示。
  return fit(
    header,
    [...footer, "（部分概览未显示，可用 list 或 search 查看）"],
    sections,
    budget,
  ).text;
}

function browse(
  collected: ReturnType<typeof collectRecall>,
  params: RecallParams,
  budget: number,
  needles: readonly string[],
): string {
  const limit = bounded(params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
  const cursor = bounded(params.cursor, 0, 0, Number.MAX_SAFE_INTEGER);
  const role = params.role ?? "all";
  const order = params.order ?? "oldest";
  const filtered = select(collected.items, role, order);
  const pool = needles.length ? filtered.filter(item => matches(item, needles)) : filtered;
  const query = clip(needles.join(" "), QUERY_DISPLAY).text;
  const title = needles.length
    ? `搜索「${query}」命中 ${pool.length} 条`
    : `可回溯消息 ${pool.length} 条`;
  if (pool.length === 0) {
    return [
      title,
      collected.items.length === 0
        ? "当前没有被压缩省略的正文。"
        : "没有匹配的消息，可换关键词或先从 action=overview 查看范围。",
    ].join("\n");
  }
  if (cursor >= pool.length) {
    return `${title}\ncursor=${cursor} 已超出范围，共 ${pool.length} 条。`;
  }
  const requested = pool.slice(cursor, cursor + limit);
  const sections = requested.map(item => {
    const body = needles.length
      ? snippet(item.text, needles, DEFAULT_PREVIEW)
      : clip(squash(item.text), DEFAULT_PREVIEW).text;
    return `[${item.id}] ${roleLabel(item.role)} ${formatTime(item.timestamp)}\n${body}`;
  });
  const headerFor = (delivered: number) => [
    title,
    `显示第 ${cursor + 1}–${cursor + delivered} 条（共 ${pool.length} 条）`,
  ];
  const footerFor = (next: number) => [
    next < pool.length
      ? `继续：cursor=${next}（保持相同 action 与参数）`
      : "已到末尾。用 action=read entryId=<id> 读取原文。",
  ];
  const probe = fit(
    headerFor(requested.length),
    footerFor(cursor + requested.length),
    sections,
    budget,
  );
  let delivered = Math.min(sections.length, Math.max(1, probe.delivered));
  let result = fit(headerFor(delivered), footerFor(cursor + delivered), sections.slice(0, delivered), budget);
  for (let attempt = 0; attempt < 3 && result.delivered < delivered; attempt += 1) {
    delivered = result.delivered;
    if (delivered < 1) break;
    result = fit(headerFor(delivered), footerFor(cursor + delivered), sections.slice(0, delivered), budget);
  }
  if (delivered < 1 || result.delivered < delivered) {
    return `${title}\n输出预算不足，请提高 maxChars 或减少 limit。`;
  }
  return result.text;
}

function read(
  collected: ReturnType<typeof collectRecall>,
  params: RecallParams,
  budget: number,
): string {
  const id = typeof params.entryId === "string" ? params.entryId.trim() : "";
  if (!id) return "缺少 entryId。先用 action=search 或 action=list 取得消息 id。";
  const index = collected.items.findIndex(item => item.id === id);
  if (index < 0) {
    return `未找到可回溯消息 ${clip(id, QUERY_DISPLAY).text}。它可能仍在当前上下文中、已被编辑隐藏，或属于其他分支。改用 action=overview 查看可回溯范围。`;
  }
  const item = collected.items[index];
  const before = bounded(params.before, 2, 0, 6);
  const after = bounded(params.after, 2, 0, 6);
  const neighbours = [
    ...collected.items.slice(Math.max(0, index - before), index).map(entry => ({ entry, where: "前文" })),
    ...collected.items.slice(index + 1, index + 1 + after).map(entry => ({ entry, where: "后文" })),
  ];
  const neighbourSections = neighbours.map(({ entry, where }) => {
    return `[${entry.id}] ${where} ${roleLabel(entry.role)} ${formatTime(entry.timestamp)}\n${clip(squash(entry.text), NEIGHBOR_PREVIEW).text}`;
  });
  const sectionsFor = (pageTextValue: string) => {
    const sections = [pageTextValue || "（空）"];
    if (neighbourSections.length) {
      const [first, ...rest] = neighbourSections;
      sections.push(`相邻回溯消息：\n${first}`, ...rest);
    }
    return sections;
  };
  const headerFor = (page: ReturnType<typeof pageText>) => [
    `[${item.id}] ${roleLabel(item.role)} ${formatTime(item.timestamp)}`,
    `正文第 ${page.offset + 1}–${page.offset + page.text.length} 字符（共 ${item.text.length} 字符）`,
  ];
  const footerFor = (page: ReturnType<typeof pageText>) => [
    page.nextOffset === null
      ? "已读到结尾。"
      : `继续读取：action=read entryId=${item.id} offset=${page.nextOffset}`,
  ];
  const neighbourReserve = neighbours.length ? Math.min(1_200, Math.floor(budget / 3)) : 0;
  let pageSize = Math.max(160, Math.min(READ_PAGE, budget - 240 - neighbourReserve));
  let page = pageText(item.text, params.offset ?? 0, pageSize);
  let result = fit(headerFor(page), footerFor(page), sectionsFor(page.text), budget);
  for (let attempt = 0; attempt < 4 && result.delivered < 1; attempt += 1) {
    pageSize = Math.max(120, Math.floor(pageSize / 2));
    page = pageText(item.text, params.offset ?? 0, pageSize);
    result = fit(headerFor(page), footerFor(page), sectionsFor(page.text), budget);
  }
  return result.text;
}

export function runRecall(source: RecallSource, params: RecallParams): string {
  const collected = collectRecall(source);
  const budget = bounded(params.maxChars, DEFAULT_BUDGET, MIN_BUDGET, MAX_BUDGET);
  const action = (params.action ?? "overview").trim();
  switch (action) {
    case "overview":
      return overview(collected, bounded(params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT), budget);
    case "search": {
      const query = typeof params.query === "string" ? squash(params.query).toLowerCase() : "";
      if (!query) return "action=search 需要 query；若只想浏览，请用 action=list 或 action=overview。";
      return browse(collected, params, budget, query.split(/\s+/));
    }
    case "list":
      return browse(collected, params, budget, []);
    case "read":
      return read(collected, params, budget);
    default:
      return `未知 action「${clip(action, QUERY_DISPLAY).text}」。支持 overview、search、list、read。`;
  }
}
