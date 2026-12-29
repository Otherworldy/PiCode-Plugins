import assert from "node:assert/strict";
import test from "node:test";
import {
  assistant,
  compact,
  idsIn,
  newSession,
  run,
  toolResult,
  user,
} from "./harness.mjs";

test("A1: recovers a user constraint that only exists before compaction", async () => {
  const session = newSession();
  const early = user(session, "模块 X 不允许修改，其他功能都依赖它。");
  const kept = user(session, "继续实现功能 Y。");
  compact(session, "正在实现功能 Y。", kept);
  user(session, "开始下一步。");

  const { text } = await run(session, { action: "search", query: "不允许修改" });
  assert.match(text, /命中 1 条/);
  assert.match(text, /模块 X 不允许修改/);
  assert.ok(idsIn(text).includes(early));

  const overview = await run(session, { action: "overview" });
  assert.match(overview.text, /可回溯 1 条（用户 1 \/ 助手 0 \/ 工具调用 0 \/ 工具结果 0）/);
  assert.match(overview.text, /第 1 次压缩：1 条可回溯/);
});

test("A2: keeps history across two compactions without duplicates", async () => {
  const session = newSession();
  const first = user(session, "第一段：必须支持离线运行。");
  const second = user(session, "第二段：否决方案 A。");
  compact(session, "摘要一", second);
  const third = user(session, "第二段之后：采用方案 B。");
  compact(session, "摘要二", third);
  user(session, "当前请求。");

  const { text } = await run(session, { action: "list", limit: 20 });
  assert.match(text, /可回溯消息 2 条/);
  const ids = idsIn(text);
  assert.ok(ids.includes(first), "first compaction history missing");
  assert.ok(ids.includes(second), "second compaction history missing");
  assert.equal(new Set(ids).size, ids.length, "entry ids must not repeat");

  const offline = await run(session, { action: "search", query: "离线运行" });
  assert.match(offline.text, /命中 1 条/);
  const rejected = await run(session, { action: "search", query: "否决方案 A" });
  assert.match(rejected.text, /命中 1 条/);
});

test("A3: ignores messages from another branch", async () => {
  const session = newSession();
  const root = user(session, "共同起点。");
  const side = user(session, "只在侧分支出现的暗号：蓝鲸协议。");
  session.branch(root);
  const keep = user(session, "主分支继续。");
  compact(session, "摘要", keep);

  const { text } = await run(session, { action: "list", limit: 20 });
  assert.match(text, /可回溯消息 1 条/);
  assert.ok(idsIn(text).includes(root));
  assert.ok(!idsIn(text).includes(side));
  const search = await run(session, { action: "search", query: "蓝鲸协议" });
  assert.match(search.text, /命中 0 条/);
});

test("A4: applies the latest context edit instead of the original text", async () => {
  const session = newSession();
  const target = user(session, "旧说法：先做方案 A。");
  const keep = user(session, "继续。");
  compact(session, "摘要", keep);
  session.appendContextEdit(target, { content: "更正：不做方案 A，改做方案 B。" });

  const { text } = await run(session, { action: "read", entryId: target, before: 0, after: 0 });
  assert.match(text, /更正：不做方案 A，改做方案 B。/);
  assert.doesNotMatch(text, /旧说法/);
});

test("A5: hides a message whose latest context edit is null", async () => {
  const session = newSession();
  const target = user(session, "这段内容已被删除。");
  const keep = user(session, "继续。");
  compact(session, "摘要", keep);
  session.appendContextEdit(target, null);

  const { text } = await run(session, { action: "list" });
  assert.doesNotMatch(text, /这段内容已被删除/);
  assert.match(text, /没有被压缩省略的正文|没有可回溯/);
});

test("A6: recalls tool calls and tool results by default, with an opt-out", async () => {
  const session = newSession();
  user(session, "请检查实现。\n");
  const assistantEntry = session.appendMessage({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "不应回溯的私密思考。" },
      { type: "text", text: "我会检查相关文件。" },
      { type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "grep -R SECRET src" } },
    ],
    api: "messages",
    provider: "anthropic",
    model: "test-model",
    usage: {},
    stopReason: "toolUse",
    timestamp: Date.now(),
  });
  toolResult(session, "bash", "src/config.ts:1: SECRET = true");
  const recallResult = toolResult(session, "session_recall", "HISTORICAL RECALL PAYLOAD");
  const keep = user(session, "继续。\n");
  compact(session, "摘要", keep);

  const overview = await run(session, { action: "overview" });
  assert.match(overview.text, /可回溯 3 条（用户 1 \/ 助手 1 \/ 工具调用 1 \/ 工具结果 1）/);
  const { text } = await run(session, { action: "list", limit: 20 });
  assert.match(text, /工具结果\(bash\)/);
  assert.match(text, /SECRET = true/);
  assert.match(text, /我会检查相关文件/);
  assert.doesNotMatch(text, /私密思考/);
  assert.doesNotMatch(text, /HISTORICAL RECALL PAYLOAD/);
  assert.ok(idsIn(text).includes(assistantEntry));
  assert.ok(!idsIn(text).includes(recallResult));
  const selfSearch = await run(session, { action: "search", query: "HISTORICAL RECALL PAYLOAD" });
  assert.match(selfSearch.text, /命中 0 条/);

  const toolOnly = await run(session, { action: "list", role: "tool", limit: 20 });
  assert.match(toolOnly.text, /可回溯消息 2 条/);
  assert.match(toolOnly.text, /工具调用: bash/);
  assert.match(toolOnly.text, /工具结果\(bash\)/);
  const calls = await run(session, { action: "list", kind: "toolCall" });
  assert.match(calls.text, /可回溯消息 1 条/);
  assert.match(calls.text, /grep -R SECRET src/);

  const textOnly = await run(session, { action: "list", includeTools: false, limit: 20 });
  assert.match(textOnly.text, /可回溯消息 2 条/);
  assert.match(textOnly.text, /请检查实现/);
  assert.match(textOnly.text, /我会检查相关文件/);
  assert.doesNotMatch(textOnly.text, /工具调用|助手调用|SECRET|私密思考/);

  const counts = await run(session, { action: "overview", includeTools: false });
  assert.match(counts.text, /可回溯 2 条（用户 1 \/ 助手 1 \/ 工具调用 0 \/ 工具结果 0）/);
  const search = await run(session, {
    action: "search", includeTools: false, role: "assistant", kind: "message", query: "相关文件",
  });
  assert.deepEqual(idsIn(search.text), [assistantEntry]);
  const hidden = await run(session, { action: "search", includeTools: false, query: "SECRET" });
  assert.match(hidden.text, /命中 0 条/);
  const read = await run(session, { action: "read", includeTools: false, entryId: assistantEntry });
  assert.match(read.text, /我会检查相关文件。/);
  assert.doesNotMatch(read.text, /工具调用|助手调用|SECRET|私密思考/);
});

test("A7: bounded output paginates and continues long text", async () => {
  const session = newSession();
  const ids = [];
  for (let index = 0; index < 12; index += 1) {
    ids.push(user(session, `历史消息 ${index}:${"细节".repeat(40)}`));
  }
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const page1 = await run(session, { action: "list", limit: 5 });
  assert.match(page1.text, /显示第 1–5 条（共 12 条）/);
  assert.match(page1.text, /cursor=5/);
  const page3 = await run(session, { action: "list", limit: 5, cursor: 10 });
  assert.match(page3.text, /显示第 11–12 条/);
  assert.match(page3.text, /已到末尾/);
  const pagedIds = [...idsIn(page1.text)];
  assert.equal(new Set(pagedIds).size, pagedIds.length);

  const narrow = await run(session, { action: "list", limit: 20, maxChars: 1000 });
  assert.ok(narrow.text.length <= 1000, `budget exceeded: ${narrow.text.length}`);
  assert.match(narrow.text, /显示第 1–\d+ 条（共 12 条）/);
  assert.match(narrow.text, /继续：cursor=\d+/);

  const long = newSession();
  const longId = user(long, `长文本开头。${"内容".repeat(3000)}长文本结尾。`);
  const longKeep = user(long, "当前。");
  compact(long, "摘要", longKeep);
  const first = await run(long, { action: "read", entryId: longId, before: 0, after: 0 });
  assert.match(first.text, /共 60\d\d 字符/);
  assert.match(first.text, /继续读取：action=read entryId=/);
  const next = first.text.match(/offset=(\d+)/)[1];
  const second = await run(long, {
    action: "read",
    entryId: longId,
    before: 0,
    after: 0,
    offset: Number(next),
  });
  assert.match(second.text, /长文本结尾/);
});

test("A8: explains when there is nothing to recall", async () => {
  const session = newSession();
  user(session, "普通消息。");
  assistant(session, "普通回复。");

  const overview = await run(session, { action: "overview" });
  assert.match(overview.text, /尚未发生上下文压缩/);
  const list = await run(session, { action: "list" });
  assert.match(list.text, /没有匹配的消息|没有被压缩省略的正文/);
});

test("A9: read returns neighbours and rejects ids outside the recallable range", async () => {
  const session = newSession();
  const one = user(session, "第一条：需求约束。");
  const two = assistant(session, "第二条：方案说明。");
  const three = user(session, "第三条：验收标准。");
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const read = await run(session, { action: "read", entryId: two, before: 1, after: 1 });
  assert.match(read.text, /第二条：方案说明/);
  assert.match(read.text, new RegExp(`\\[${one}\\] 前文`));
  assert.match(read.text, new RegExp(`\\[${three}\\] 后文`));

  const missing = await run(session, { action: "read", entryId: "not-an-entry" });
  assert.match(missing.text, /未找到可回溯消息/);
  const active = await run(session, { action: "read", entryId: keep });
  assert.match(active.text, /未找到可回溯消息/);
});

test("role filter, ordering and unknown actions stay explicit", async () => {
  const session = newSession();
  const first = user(session, "用户早期的要求。");
  assistant(session, "助手早期的解释。");
  const keep = user(session, "当前。");
  compact(session, "摘要", keep);

  const users = await run(session, { action: "list", role: "user" });
  assert.ok(idsIn(users.text).includes(first));
  assert.doesNotMatch(users.text, /助手早期的解释/);
  const latest = await run(session, { action: "list", order: "latest" });
  assert.ok(latest.text.indexOf("助手早期的解释") < latest.text.indexOf("用户早期的要求"));

  const unknown = await run(session, { action: "everything" });
  assert.match(unknown.text, /未知 action/);
  const noQuery = await run(session, { action: "search" });
  assert.match(noQuery.text, /需要 query/);
});

test("tool definition exposes bounded schema, guidance and read-only description", async () => {
  const { loadTool } = await import("./harness.mjs");
  const tool = await loadTool();
  assert.equal(tool.name, "session_recall");
  assert.match(tool.description, /Read earlier conversation text/);
  assert.match(tool.description, /tool calls, and tool results/);
  assert.match(tool.description, /never changes compaction/);
  assert.ok(tool.promptGuidelines.length >= 3);
  assert.match(tool.promptGuidelines[0], /compaction/);
  assert.deepEqual(tool.parameters.properties.action.enum, [
    "overview",
    "search",
    "list",
    "read",
  ]);
  assert.equal(tool.parameters.additionalProperties, false);
});

test("execute reports an error instead of throwing when the session is unavailable", async () => {
  const { loadTool } = await import("./harness.mjs");
  const tool = await loadTool();
  const result = await tool.execute("call-err", { action: "overview" }, undefined, undefined, {
    sessionManager: {
      getBranch() {
        throw new Error("session closed");
      },
      buildContextEntries() {
        return [];
      },
    },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /session_recall 失败：session closed/);
});
