import test from "node:test";
import assert from "node:assert/strict";
import { activeHarness as harness, confirmed, plan, proof, nodeTap } from "./harness.mjs";

async function endWith(h, check, output) {
  await h.start("real-tool-call", check.command);
  await h.end("real-tool-call", { result: { content: [{ type: "text", text: output }] } });
}
test("exit zero without the unique target case is not reviewable", async () => {
  const title = plan.testName;
  for (const [label, changes, output] of [
    ["no output", {}, ""],
    ["summary only", {}, "1 test passed"],
    ["other leaf", {}, nodeTap.replaceAll(title, "different case")],
    [
      "file-only fallback",
      { testName: "fullscreen.test.mjs" },
      nodeTap.replaceAll(title, "fullscreen.test.mjs"),
    ],
    [
      "skip with an unrelated pass",
      {},
      nodeTap.replace("ok 1 - " + title, "ok 1 - " + title + " # SKIP"),
    ],
    ["suite, not leaf", {}, nodeTap.replace("type: 'test'", "type: 'suite'")],
    ["TAP banner missing", {}, nodeTap.replace("TAP version 13", "earlier output truncated")],
    ["TAP plan missing", {}, nodeTap.replace("1..1", "")],
    ["same name twice", {}, nodeTap.replace("1..1", "ok 2 - " + title + "\n1..2")],
    ["unlinked case", { testName: "" }, nodeTap],
    ["report replay via cat", { command: "cat previous.tap" }, nodeTap],
    ["compound command", { command: plan.command + "; cat previous.tap" }, nodeTap],
  ]) {
    const check = { ...plan, ...changes },
      h = harness();
    await confirmed(h, check);
    await endWith(h, check, output);
    assert.equal(h.row().status, "no_case_evidence", label);
    await assert.rejects(
      async () => h.act("review", { ...h.guiTag(), ...proof }),
      { code: "missing_receipt" },
      label,
    );
  }
});
test("Vitest TAP requires a unique non-skipped leaf, not its file or suite", async () => {
  const check = { ...plan, command: "pnpm exec vitest run --reporter=tap ui.test.ts" };
  const base =
    "TAP version 13\n1..1\nok 1 - ui.test.ts # time=2ms {\n    1..1\n    ok 1 - toolbar # time=1ms {\n        1..2\n        ok 1 - " +
    check.testName +
    " # time=0.5ms\n        ok 2 - untouched # SKIP\n    }\n}";
  for (const [name, report, expected] of [
    [check.testName, base, "needs_review"],
    ["ui.test.ts", base, "no_case_evidence"],
    ["toolbar", base, "no_case_evidence"],
    ["untouched", base, "no_case_evidence"],
    [check.testName, base.replace("untouched", check.testName), "no_case_evidence"],
  ]) {
    const h = harness(),
      c = { ...check, testName: name };
    await confirmed(h, c);
    await endWith(h, c, report);
    assert.equal(h.row().status, expected, name);
    if (expected === "needs_review")
      assert.match(h.row().run.caseLine, /keeps the address bar editable/);
  }
});
test("a literal name filter is not a path to a placeholder test file", async () => {
  for (const selector of [
    '--test-name-pattern="^' + plan.testName + '$"',
    '--test-name-pattern "' + plan.testName + '"',
  ]) {
    const h = harness(),
      check = {
        ...plan,
        command: "node --test --test-reporter=tap " + selector + " fullscreen.test.mjs",
      };
    await confirmed(h, check);
    await endWith(h, check, nodeTap);
    assert.equal(h.row().status, "needs_review");
  }
});
test("a matched TAP line survives tail clipping and replay, but a legacy green without case evidence does not", async () => {
  const h = harness();
  await confirmed(h);
  await endWith(h, plan, nodeTap.replace("1..1", "# " + "context ".repeat(400) + "\n1..1"));
  assert.equal(h.row().status, "needs_review");
  assert.match(h.row().run.caseLine, /^ok 1 - /);
  assert.ok(!h.row().run.output.includes(plan.testName));
  await h.act("review", { ...h.guiTag(), ...proof });
  assert.equal(harness({ branch: structuredClone(h.branch) }).row().status, "passed");
  const old = structuredClone(h.branch),
    row = old.at(-1).data.row;
  delete row.check.testName;
  delete row.run.caseLine;
  const restored = harness({ branch: old }).row();
  assert.ok(restored.locked);
  assert.equal(restored.behavior, h.row().behavior);
  assert.equal(restored.status, "no_case_evidence");
});
