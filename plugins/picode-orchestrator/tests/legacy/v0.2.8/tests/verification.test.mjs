import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createEvidence } from "../src/evidence.mjs";
import { canCall, classifyResult, isTestCommand } from "../src/policy.mjs";

const base = "cd D:/Study/Code/Demo/test/cart && node --test";
const tail = n => base + " 2>&1 | tail -" + n;
const failure = "test at cart.test.mjs:14:1\r\n\x1b[31m✖ private cart test (1ms)\x1b[0m\r\n  AssertionError [ERR_ASSERTION]: private value";
const success = "✔ private cart test\nℹ tests 4\nℹ suites 0\nℹ pass 4\nℹ fail 0\nℹ cancelled 0";
const empty = { failed: false, verified: false, changed: false, summary: "" };

function batch(e, ...items) {
  const content = items.map(({ name = "bash", command }, i) =>
    ({ type: "toolCall", name, id: String(i), arguments: { command } }));
  return e.ingest({ content }, items.map(({ name, command, text = "", ...rest }, i) => ({
    toolCallId: String(i), isError: false, content: [{ type: "text", text }], ...rest,
  })));
}
const passed = (e, id) => e.record({ status: "passed", summary: "checked", evidenceIds: [id] });

test("masked assertion failures repeat across tail lengths, edits and checkpoint restore", () => {
  const e = createEvidence();
  assert.deepEqual(e.lastBatch, empty);
  assert.equal(batch(e, { command: tail(40), text: failure }), false);
  assert.deepEqual(e.lastBatch, { ...empty, failed: true, summary: "failed" });
  assert.equal(e.hasFailures, true);
  assert.match(e.describe(), /E1 bash failed/);
  const key = createHash("sha256").update("bash:" + base).digest("hex");
  assert.deepEqual(e.checkpoint, { dirty: false, failedChecks: [[key, 1]] });
  batch(e, { name: "edit" });
  assert.deepEqual(e.lastBatch, { ...empty, changed: true });
  const resumed = createEvidence(e.checkpoint);
  assert.equal(resumed.hasFailures, true);
  assert.deepEqual(resumed.lastBatch, empty);
  assert.equal(batch(resumed, { command: tail(30), text: failure }), true);
  batch(resumed, { name: "read" });
  assert.deepEqual(resumed.lastBatch, empty);
  assert.equal(passed(resumed, "E2"), false);
  assert.equal(batch(resumed, { command: tail(25), text: success }), false);
  assert.equal(resumed.lastBatch.verified, false);
  assert.equal(resumed.hasFailures, true);
  assert.equal(passed(resumed, "E3"), false);
  batch(resumed, { command: base, text: success });
  assert.deepEqual(resumed.lastBatch, { ...empty, verified: true, summary: "passed, tests 4, pass 4, fail 0, cancelled 0" });
  assert.equal(resumed.hasFailures, false);
  assert.equal(passed(resumed, "E4"), true);
  assert.equal(batch(resumed, { command: base, text: failure }), false);
});

test("incomplete piped output cannot certify a test or erase its failure", () => {
  const e = createEvidence();
  const command = tail(25);
  for (const text of ["", "✔ test", "ℹ fail 0", "ℹ pass 0\nℹ fail 0", "ℹ tests 1\nℹ pass 2\nℹ fail 0",
    "ℹ tests 2\nℹ pass 1\nℹ fail 0", "# pass 2\nℹ fail 0", "ℹ pass 1\nℹ pass 2\nℹ fail 0"]) {
    assert.equal(batch(e, { command, text }), false);
    assert.match(e.lastBatch.summary, /^inconclusive/);
    assert.equal(e.lastBatch.verified, false);
    assert.equal(e.lastBatch.failed, false);
    assert.equal(e.hasFailures, false);
  }
  assert.equal(passed(e, "E1"), false);
  batch(e, { command, text: "ℹ tests 2\nℹ pass 1\nℹ fail 1" });
  assert.equal(e.lastBatch.failed, true);
  batch(e, { command, text: "✔ private test" });
  assert.equal(e.hasFailures, true);
  assert.equal(batch(e, { command: base + " | tail -n 20", content: "# pass 1\n# fail 1" }), true);
  assert.equal(batch(e, { command: base + " 2>&1", text: "# pass 2\n# fail 0" }), false);
  assert.equal(e.hasFailures, false);
});

test("a concurrent write prevents a pass from clearing an unresolved failure", () => {
  const e = createEvidence();
  batch(e, { command: tail(30), text: failure });
  batch(e, { command: tail(25), text: success }, { name: "edit" });
  assert.equal(e.hasFailures, true);
  assert.equal(e.lastBatch.verified, false);
  assert.equal(e.describe(), "");
  batch(e, { command: base, text: "# tests 3\n# pass 2\n# fail 0\n# skipped 1" });
  assert.equal(e.lastBatch.verified, true);
  assert.equal(e.hasFailures, false);
});

test("failure signals win over successful tool or summary status", () => {
  for (const extra of [{ isError: true }, { details: { exitCode: 1 } },
    { text: "✖ unexpected cart result (1ms)\n  TypeError: missing default" },
    { text: "not ok 1 - cart" }, { text: "ℹ pass 1\nℹ fail 0\nℹ cancelled 1" },
    { text: success + "\n" + failure }]) {
    const e = createEvidence();
    batch(e, { command: tail(30), text: success, ...extra });
    assert.equal(e.lastBatch.failed, true);
    assert.equal(e.lastBatch.verified, false);
    assert.doesNotMatch(e.lastBatch.summary, /private|cart|AssertionError/);
  }
});

test("canonical identity preserves directory and test target", () => {
  const e = createEvidence();
  batch(e, { command: tail(30), text: failure });
  for (const command of [base.replace("cart", "shop"), base + " tests/cart.test.mjs", "node --test"]) {
    batch(e, { command, text: success });
    assert.equal(e.hasFailures, true);
  }
  batch(e, { command: 'cd "D:/Study/Code/Demo/test/cart" && node --test | tail -n 15', text: success });
  assert.equal(e.hasFailures, true);
  batch(e, { command: 'cd "D:/Study/Code/Demo/test/cart" && node --test', text: success });
  assert.equal(e.hasFailures, false);
});

test("text fixtures, arbitrary shell syntax and snapshot updates cannot supply test evidence", () => {
  for (const command of ['echo "' + tail(40) + '"', "cat fixture.txt", "node --test --test-update-snapshots",
    "npm test -- --updateSnapshot", "cd $(pwd) && node --test", "node --test; echo ok",
    tail(30) + " && echo ok", tail(25) + "\necho ok", "node --test | tail -40 > file"]) {
    const e = createEvidence();
    assert.equal(classifyResult("bash", { command }), "work");
    batch(e, { command, text: failure + "\n" + success });
    assert.deepEqual(e.lastBatch, { ...empty, changed: true });
    assert.equal(e.hasFailures, false);
    assert.equal(e.describe(), "");
  }
  const e = createEvidence();
  batch(e, { name: "read", command: tail(30), text: failure });
  assert.deepEqual(e.lastBatch, empty);
  assert.equal(e.hasFailures, false);
});

test("evidence detection never expands Review permissions", () => {
  for (const command of [tail(40), base, "node --test 2>&1 | tail -25", "node --test tests/cart.test.mjs"]) {
    assert.equal(isTestCommand(command), false);
    for (const toolName of ["bash", "powershell"]) {
      assert.equal(canCall("review", { toolName, input: { command } }), false);
    }
  }
  assert.equal(canCall("review", { toolName: "bash", input: { command: "node --test" } }), true);
});

test("concurrent failures and mutations take precedence over passing results in either order", () => {
  const pass = { command: tail(30), text: success };
  for (const other of [{ command: tail(25), text: failure }, { name: "write" }]) {
    for (const items of [[pass, other], [other, pass]]) {
      const e = createEvidence();
      batch(e, ...items);
      assert.equal(e.lastBatch.verified, false);
      assert.equal(e.lastBatch.changed, !!other.name);
      assert.equal(e.hasFailures, !other.name);
      assert.equal(passed(e, "E1"), false);
    }
  }
});
