import { test } from "node:test";
import assert from "node:assert/strict";
import { observeShell } from "../src/shell-observations.mjs";

const result = text => ({ content: [{ type: "text", text }], isError: false });
const counts = "ℹ tests 30\nℹ pass 30\nℹ fail 0";
const passed = "passed, tests 30, pass 30, fail 0";

test("Executor shell forms report only status and available counts", () => {
  const cd = "cd /d/demo/cart && ";
  for (const [command, output] of [
    ["node --test 2>&1 | tail -30", counts],
    ['node --test 2>&1 | tail -10 && echo "--- exit: $? ---"', counts + "\n--- exit: 0 ---"],
    ['node --test --test-reporter=spec > ./out 2>&1; echo "EXIT=$?"; grep -E "^ℹ (tests|pass|fail)" ./out; rm -f ./out', "EXIT=0\n" + counts],
    ['node --test > ./out 2>&1; EXIT=$?; echo "EXIT=$EXIT"; rm -f ./out; find . -type f | sort', "EXIT=0\n./private"],
    ['node --test > ./out 2>&1; STATUS=$?; echo "TEST_EXIT=$STATUS"; exit $STATUS', "TEST_EXIT=0"],
    ['node --test 2>&1 | grep -E "^(ℹ|#) (tests|pass|fail|skipped|todo)"; echo "PIPE_STATUS=${PIPESTATUS[0]}"', counts + "\nPIPE_STATUS=0"],
    ['node --test; echo "EXIT_STATUS=$?"', counts + "\nEXIT_STATUS=0"],
    ['node --test --test-reporter=spec > ./out 2>&1; STATUS=$?; echo "REAL_EXIT=$STATUS"; tail -8 ./out; rm -f ./out; ls -a', "REAL_EXIT=0\n" + counts],
    ['node --test; echo "UNPIPED_EXIT=$?"', counts + "\nUNPIPED_EXIT=0"],
    ['git status --short | grep -v ignored; echo "--- test exit (unpiped) ---"; cd cart && node --test > /dev/null 2>&1; echo "EXIT=$?"', "?? secret\nEXIT=0"],
    ['node --test; EXIT=$?; echo "UNPIPED_TEST_EXIT=$EXIT"; echo "--- files ---"; find . -type f | sort', counts + "\nUNPIPED_TEST_EXIT=0\n./secret"],
  ]) {
    assert.deepEqual(observeShell(cd + command, result(output)), {
      test: true, readOnly: false, summary: output.includes(counts) ? passed : "passed",
    }, command);
  }
});

test("only an exit marker tied to Node can supply missing counts", () => {
  for (const [command, output, expected] of [
    ["node --test", "", "inconclusive"],
    ['node --test | tail -10 && echo "--- exit: $? ---"', "--- exit: 0 ---", "inconclusive"],
    ['node --test | tail -10; echo "EXIT=$?"', "EXIT=0", "inconclusive"],
    ['node --test; echo "EXIT=0"', "EXIT=0", "inconclusive"],
    ['node --test | tail -10; STATUS=$?; echo "PIPE_STATUS=${PIPESTATUS[0]}"', "PIPE_STATUS=0", "inconclusive"],
    ['node --test; STATUS=$?; echo "EXIT=$OTHER"', "EXIT=0", "inconclusive"],
    ['node --test | tail -10; echo "PIPE_STATUS=${PIPESTATUS[0]}"', "PIPE_STATUS=0", "passed"],
    ['node --test; echo "EXIT=$?"', "EXIT=1", "failed"],
  ]) assert.equal(observeShell(command, result(output)).summary, expected, command);
});

test("Node summaries respect failures and discard arbitrary output", () => {
  const run = "node --test tests/*.test.mjs";
  assert.equal(observeShell(run, { content: counts.replaceAll("ℹ", "#") }).summary, passed);
  for (const output of ["# fail 1", "ℹ cancelled 1", "not ok 1 - secret", "✖ secret"]) {
    assert.match(observeShell(run, result(output)).summary, /^failed(?:, (?:fail|cancelled) 1)?$/);
  }
  for (const output of ["# fail 0", "# pass 1\nℹ fail 0", counts + "\nℹ pass 30", "# tests 3\n# pass 1\n# fail 0"]) {
    assert.match(observeShell(run, result(output)).summary, /^inconclusive/);
  }
  for (const error of [{ isError: true }, { details: { exitCode: 1 } }]) {
    assert.match(observeShell(run, { ...result(counts), ...error }).summary, /^failed/);
  }
});

test("fixtures, unknown syntax and writes never qualify as inspections", () => {
  for (const command of [
    undefined, "", "echo node --test", "echo 'cd cart && node --test'", '"node --test"',
    'node -e "console.log(\'node --test\')"', "node --test-only", "cat <<EOF\nnode --test\nEOF",
    "ls > out", "ls $(touch file)", "ls; pwd", "pwd\nrm file", "ls | tee out",
    "git status --short && touch file", "git clean -f", "sed -i s/a/b/ file",
  ]) assert.deepEqual(observeShell(command, result(counts)), { test: false, readOnly: false, summary: "" }, command);
  for (const command of ["pwd", "ls", "ls -la src", "git status --short"]) {
    assert.deepEqual(observeShell(command, result(counts)), { test: false, readOnly: true, summary: "" });
  }
});
