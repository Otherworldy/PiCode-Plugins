import test from "node:test";
import assert from "node:assert/strict";
import { activeHarness as harness, sample, plan, proof, confirmed } from "./harness.mjs";

test("GUI row actions need the current rowRevision; a missing or stale revision never changes a row", async () => {
  const h = harness();
  await h.tool("propose", sample);
  const ref = h.guiTag();
  h.act("confirm", ref);
  const before = structuredClone(h.row());
  for (const method of ["confirm", "revise", "review", "readDocument"]) {
    for (const tag of [{ id: ref.id }, ref])
      assert.throws(() => h.act(method, { ...tag, feedback: "stale", ...proof }), {
        code: "stale",
      });
  }
  assert.deepEqual(h.row(), before);
});

test("a real user locks the discriminating example; the agent can only change coverage", async () => {
  const h = harness();
  await h.tool("propose", sample);
  assert.equal(h.row().status, "draft");
  const old = h.guiTag();
  await h.act("confirm", old);
  assert.equal(h.row().status, "gap");
  await assert.rejects(async () => h.act("confirm", old));
  await assert.rejects(() => h.tool("propose", { ...sample, ...h.tag(), behavior: "禁用就行" }));
  await h.tool("link", { ...h.tag(), ...plan });
  assert.equal(h.row().status, "untested");
  assert.equal(h.row().behavior, sample.behavior);
  assert.deepEqual([...h.tools.keys()], ["acceptance"]);
  await h.act("revise", { ...h.guiTag(), feedback: "还要确认退出全屏" });
  assert.equal(h.row().status, "draft");
  assert.match(h.row().feedback, /退出全屏/);
  await h.tool("propose", { ...h.tag(), ...sample, behavior: "退出时保留宿主全屏" });
  assert.equal(h.row().behavior, "退出时保留宿主全屏");
});
test("only a matching post-confirmation start+end is evidence, never a green verdict", async () => {
  const h = harness();
  await h.start("early");
  await confirmed(h);
  await h.end("early");
  await h.start("other", "echo unrelated");
  await h.end("other");
  await h.end("invented");
  assert.equal(h.row().status, "untested");
  await assert.rejects(async () => h.act("review", { ...h.guiTag(), ...proof }));
  await h.start("actual");
  await h.end("actual");
  assert.equal(h.row().status, "needs_review");
  assert.equal(h.row().run.callId, "actual");
  assert.match(h.row().run.output, /ok 1 - keeps the address bar editable/);
  assert.match(h.row().run.build, /abc123/);
  assert.match(h.row().run.environment, new RegExp(process.platform));
  await h.act("review", { ...h.guiTag(), ...proof });
  assert.equal(h.row().status, "passed");
  await h.start("bad");
  assert.notEqual(h.row().status, "passed");
  await h.end("bad", { isError: true });
  assert.equal(h.row().status, "run_failed");
  await assert.rejects(async () => h.act("review", { ...h.guiTag(), ...proof }));
});
test("no-op/zero tests and blocked executions cannot automatically pass; latest run wins", async () => {
  const h = harness();
  await confirmed(h);
  await h.start("a");
  await h.start("b");
  await h.end("b", { result: { content: [{ type: "text", text: "0 tests" }] } });
  await h.end("a", { isError: true });
  assert.equal(h.row().run.callId, "b");
  assert.equal(h.row().status, "no_tests");
  await assert.rejects(async () => h.act("review", { ...h.guiTag(), ...proof }));
  await h.start("denied");
  await h.end("denied", { isError: true, durationMs: undefined });
  assert.equal(h.row().status, "no_receipt");
  await assert.rejects(async () => h.act("review", { ...h.guiTag(), ...proof }));
});
test("changing the check invalidates its receipt and any in-flight write", async () => {
  const h = harness();
  await confirmed(h);
  await h.start();
  await h.end();
  await h.act("review", { ...h.guiTag(), ...proof });
  await h.tool("link", { ...h.tag(), ...plan, assertions: "new assertion at line 68" });
  assert.equal(h.row().status, "untested");
  assert.equal(h.row().review, null);
  await h.start("late");
  await h.act("revise", { ...h.guiTag(), feedback: "描述预期" });
  await h.end("late");
  assert.equal(h.row().status, "draft");
  assert.equal(h.row().run, null);
});
test("manual acceptance needs an actual observation, version, environment and evidence; other targets stay untested", async () => {
  const h = harness();
  await confirmed(h, { kind: "manual", assertions: "输入 abc 并核对地址栏保持焦点" });
  for (const key of ["observation", "environment", "build", "reference"]) {
    await assert.rejects(async () => h.act("review", { ...h.guiTag(), ...proof, [key]: " " }));
  }
  await h.act("review", { ...h.guiTag(), ...proof });
  assert.equal(h.row().status, "passed");
  await h.tool("propose", { ...sample, target: "macOS", targetPlatform: "darwin" });
  await h.act("confirm", h.guiTag(1));
  assert.equal(h.row(1).status, "gap");
  await assert.rejects(async () => h.act("review", { ...h.guiTag(1), ...proof }));
  await h.act("review", { ...h.guiTag(1), verdict: "skipped", observation: "无 macOS 机器" });
  assert.equal(h.row(1).status, "skipped");
});
test("branch replay is session/workspace scoped; old page gestures and late calls cannot settle a different branch", async () => {
  const h = harness();
  await confirmed(h);
  const fork = structuredClone(h.branch);
  const stale = { viewId: h.sheet().viewId, ...h.guiTag() };
  await h.start("previous");
  const restored = harness({ branch: structuredClone(h.branch) });
  assert.equal(restored.row().status, "no_receipt");
  h.branch.splice(0, h.branch.length, ...fork);
  await h.fire("session_tree");
  await h.end("previous");
  assert.equal(h.row().status, "untested");
  await assert.rejects(async () => h.act("revise", { ...stale, feedback: "old tab" }));
  for (const other of [
    { workspace: "remote:user@host/A" },
    { session: "gui-fork" },
    { sid: "pi-fork" },
  ]) {
    assert.equal(harness({ ...other, branch: structuredClone(fork) }).sheet().rows.length, 0);
  }
  assert.equal(harness({ branch: fork }).row().behavior, sample.behavior);
});
test("one host run does not cover a different OS or unrelated scenario with the same invocation", async () => {
  const h = harness();
  await confirmed(h);
  const other = process.platform === "darwin" ? "linux" : "darwin";
  await h.tool("propose", { ...sample, target: other, targetPlatform: other });
  await h.act("confirm", h.guiTag(1));
  await assert.rejects(() => h.tool("link", { ...h.tag(1), ...plan }));
  await h.tool("link", { ...h.tag(1), ...plan, platform: other });
  await h.start();
  await h.end();
  assert.equal(h.row().status, "needs_review");
  assert.equal(h.row(1).status, "untested");
});
test("a confirmed target cannot be moved to this machine even for a unique command; external checks require manual evidence", async () => {
  const other = process.platform === "darwin" ? "linux" : "darwin";
  for (const targetPlatform of [other, "external"]) {
    const h = harness();
    await h.tool("propose", {
      ...sample,
      target: targetPlatform === "external" ? "paired phone" : other,
      targetPlatform,
    });
    await h.act("confirm", h.guiTag());
    await assert.rejects(() =>
      h.tool("link", { ...h.tag(), ...plan, command: "node --test unique.test.mjs" }),
    );
    assert.equal(h.row().status, "gap");
    await h.tool("link", {
      ...h.tag(),
      kind: "manual",
      assertions: "Record the observed result and the tested device.",
    });
    assert.equal(h.row().status, "manual");
  }
});
test("two unrelated scenarios on the same platform need distinguishable commands", async () => {
  const h = harness();
  await confirmed(h);
  await h.tool("propose", {
    ...sample,
    scenario: "Press Esc, then type and read back the value",
  });
  await h.act("confirm", h.guiTag(1));
  await assert.rejects(() => h.tool("link", { ...h.tag(1), ...plan }));
  await h.tool("link", {
    ...h.tag(1),
    ...plan,
    command: "node --test --test-name-pattern=exit fullscreen.test.mjs",
  });
  await h.start();
  await h.end();
  assert.equal(h.row(1).status, "untested");
});
test("all-skipped TAP run and explicit nonzero exit do not pass", async () => {
  const h = harness();
  await confirmed(h);
  await h.start();
  await h.end("shell-1", {
    result: {
      content: [{ type: "text", text: "# tests 2\n# pass 0\n# fail 0\n# skipped 1\n# todo 1" }],
    },
  });
  assert.equal(h.row().status, "no_tests");
  await h.start("exit");
  await h.end("exit", { result: { structuredContent: { exit_code: 2 }, content: [] } });
  assert.equal(h.row().status, "run_failed");
});
test("incomplete drafts and oversized user input are rejected without a partial row", async () => {
  const h = harness();
  for (const p of [
    { ...sample, counterexample: "" },
    { ...sample, behavior: "字".repeat(3000) },
  ]) {
    await assert.rejects(() => h.tool("propose", p));
    assert.equal(h.sheet().rows.length, 0);
  }
});
