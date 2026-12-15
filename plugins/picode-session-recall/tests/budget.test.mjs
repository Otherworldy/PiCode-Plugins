import assert from "node:assert/strict";
import test from "node:test";
import { compact, idsIn, newSession, run, user } from "./harness.mjs";

const BUDGET = 1_000;

function long(index) {
  return `历史消息 ${index}:${"细节".repeat(60)}`;
}

async function drainPages(session, params) {
  const pages = [];
  let cursor = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    const { text } = await run(session, { ...params, cursor, maxChars: BUDGET });
    assert.ok(text.length <= BUDGET, `page exceeds budget: ${text.length}`);
    pages.push(text);
    const next = text.match(/cursor=(\d+)/);
    if (!next) break;
    cursor = Number(next[1]);
  }
  return pages;
}

test("list paginates within 1000 chars without losing or repeating entries", async () => {
  const session = newSession();
  for (let index = 0; index < 12; index += 1) user(session, long(index));
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const pages = await drainPages(session, { action: "list", limit: 20 });
  assert.ok(pages.length > 1, "expected multiple pages");
  const seen = [];
  for (const page of pages) {
    assert.match(page, /显示第 \d+–\d+ 条（共 12 条）/);
    seen.push(...idsIn(page));
  }
  assert.equal(seen.length, 12, "every recallable entry must be returned exactly once");
  assert.equal(new Set(seen).size, 12, "no entry may repeat across pages");
  assert.match(pages.at(-1), /已到末尾/);
});

test("search paginates within 1000 chars and keeps the continuation cursor", async () => {
  const session = newSession();
  for (let index = 0; index < 8; index += 1) user(session, `可搜索 ${index}:${"内容".repeat(80)}`);
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const pages = await drainPages(session, { action: "search", query: "可搜索", limit: 20 });
  assert.ok(pages.length > 1);
  const seen = [];
  for (const page of pages) {
    assert.match(page, /命中 8 条/);
    seen.push(...idsIn(page));
  }
  assert.equal(new Set(seen).size, 8);
  assert.equal(seen.length, 8);
});

test("read paginates raw text byte-for-byte across pages and surrogates", async () => {
  const session = newSession();
  const raw = `开头🙂${"内容🙂".repeat(400)}结尾`;
  const id = user(session, raw);
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const pieces = [];
  let offset = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    const { text } = await run(session, {
      action: "read",
      entryId: id,
      before: 0,
      after: 0,
      offset,
      maxChars: BUDGET,
    });
    assert.ok(text.length <= BUDGET, `read page exceeds budget: ${text.length}`);
    const lines = text.split("\n");
    assert.match(lines[0], new RegExp(`^\\[${id}\\]`));
    assert.match(lines[1], /正文第 \d+–\d+ 字符/);
    const footer = lines.at(-1);
    pieces.push(lines.slice(2, -1).join("\n"));
    const next = footer.match(/offset=(\d+)/);
    if (!next) {
      assert.match(footer, /已读到结尾/);
      break;
    }
    offset = Number(next[1]);
  }
  assert.equal(pieces.join(""), raw, "concatenated pages must reproduce the original text");
});

test("overview stays within budget and reports omitted rows", async () => {
  const session = newSession();
  for (let index = 0; index < 20; index += 1) {
    const kept = user(session, `第 ${index} 段需求：${"约束".repeat(20)}`);
    compact(session, `摘要 ${index}`, kept);
  }
  user(session, "当前。");

  const { text } = await run(session, { action: "overview", limit: 20, maxChars: BUDGET });
  assert.ok(text.length <= BUDGET, `overview exceeds budget: ${text.length}`);
  assert.match(text, /压缩 20 次/);
  assert.match(text, /概览未显示/);
});

test("overview attributes messages to the compaction that first dropped them", async () => {
  const session = newSession();
  user(session, "第一次压缩会丢掉这条。");
  const preserved = user(session, "第一次压缩保留，第二次才丢。");
  compact(session, "摘要一", preserved);
  for (let index = 0; index < 10; index += 1) user(session, `第二段消息 ${index}`);
  const active = user(session, "当前。");
  compact(session, "摘要二", active);

  const { text } = await run(session, { action: "overview", limit: 5 });
  assert.match(text, /第 1 次压缩：1 条可回溯/);
  assert.match(text, /第 2 次压缩：11 条可回溯/);
});

test("overview counts a keep-none compaction and never echoes summary text", async () => {
  const session = newSession();
  const hidden = user(session, "HIDDEN-SUMMARY-PHRASE 旧口令");
  const keep = user(session, "继续。");
  compact(session, "摘要包含 HIDDEN-SUMMARY-PHRASE", keep);
  session.appendContextEdit(hidden, null);

  const { text } = await run(session, { action: "overview", limit: 5 });
  assert.match(text, /已压缩 1 次，但没有被省略的消息正文可回溯/, "hidden message must not be counted");
  assert.doesNotMatch(text, /HIDDEN-SUMMARY-PHRASE/);

  const none = newSession();
  user(none, "无保留条目的压缩前消息。");
  none.appendCompaction("摘要", null, 500);
  user(none, "当前。");
  const noneOverview = await run(none, { action: "overview" });
  assert.match(noneOverview.text, /第 1 次压缩：1 条可回溯/);
});

test("mixed content keeps text, marks images, and drops thinking", async () => {
  const session = newSession();
  user(session, [
    { type: "text", text: "带图片的需求" },
    { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
  ]);
  session.appendMessage({
    role: "assistant",
    content: [
      { type: "thinking", text: "私密思考内容" },
      { type: "text", text: "可见回复" },
    ],
    api: "messages",
    provider: "anthropic",
    model: "test-model",
    usage: {},
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const { text } = await run(session, { action: "list", limit: 20 });
  assert.match(text, /带图片的需求/);
  assert.match(text, /\[图片内容未回溯\]/);
  assert.match(text, /可见回复/);
  assert.doesNotMatch(text, /私密思考内容/);
});

test("read preserves indentation, internal newlines and trailing whitespace", async () => {
  const session = newSession();
  const raw = "    第一行\n  第二行 🎵\n";
  const id = user(session, raw);
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const { text } = await run(session, { action: "read", entryId: id, before: 0, after: 0 });
  const lines = text.split("\n");
  assert.equal(lines.slice(2, -1).join("\n"), raw);
});

test("read keeps whitespace inside content blocks and across pages", async () => {
  const session = newSession();
  const raw = `  start ${"行 🎵\n".repeat(400)}  end\n`;
  const id = user(session, [
    { type: "text", text: raw },
    { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
  ]);
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  let offset = 0;
  let joined = "";
  for (let guard = 0; guard < 60; guard += 1) {
    const { text } = await run(session, {
      action: "read",
      entryId: id,
      before: 0,
      after: 0,
      offset,
      maxChars: BUDGET,
    });
    assert.ok(text.length <= BUDGET);
    const lines = text.split("\n");
    joined += lines.slice(2, -1).join("\n");
    const next = lines.at(-1).match(/offset=(\d+)/);
    if (!next) break;
    offset = Number(next[1]);
  }
  assert.equal(joined, `${raw}\n[图片内容未回溯]`);
});

test("oversized parameters and thrown errors stay within budget", async () => {
  const session = newSession();
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const missing = await run(session, { action: "read", entryId: "a".repeat(3_000) });
  assert.ok(missing.text.length <= BUDGET);
  assert.match(missing.text, /未找到可回溯消息/);

  const unknown = await run(session, { action: "bad".repeat(1_000) });
  assert.ok(unknown.text.length <= BUDGET);
  assert.match(unknown.text, /未知 action/);

  const query = await run(session, { action: "search", query: "q".repeat(3_000) });
  assert.ok(query.text.length <= BUDGET);

  const { text } = await run(
    { getBranch() { throw new Error("x".repeat(5_000)); }, buildContextEntries() { return []; } },
    { action: "overview" },
  );
  assert.ok(text.length <= BUDGET, `error output ${text.length}`);
  assert.match(text, /session_recall 失败/);
});

test("overview with 80 compactions still shows the omission notice", async () => {
  const session = newSession();
  for (let index = 0; index < 80; index += 1) {
    user(session, "foo");
    session.appendCompaction("omitted", null, 9_000);
  }
  const { text } = await run(session, { action: "overview", maxChars: BUDGET });
  assert.ok(text.length <= BUDGET, `overview ${text.length}`);
  assert.match(text, /第 1 次压缩：1 条可回溯/);
  assert.match(text, /部分概览未显示/);
});
