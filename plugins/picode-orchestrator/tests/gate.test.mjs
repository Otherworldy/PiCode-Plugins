import assert from "node:assert/strict";
import test from "node:test";
import { ENTER_TOOL, EXIT_TOOL } from "../src/protocol.mjs";
import { isMutatingTool, isObservationCommand, isReadOnlyTool, isShell } from "../src/policy.mjs";
import { createWorkflow } from "../src/workflow.mjs";

test("read tools and observing shell commands stay available in plan mode", () => {
  for (const name of ["read", "grep", "find", "ls", "one_search", "web_fetch", "ask_user_question"]) {
    assert.equal(isReadOnlyTool(name), true, name);
    assert.equal(isMutatingTool(name, {}), false, name);
  }
  for (const command of ["pwd", "ls -la", "cat a.mjs", "git status", "git diff --stat", "git log --oneline -5",
    "node --test", "npm test", "pytest -q", "go test ./...", "tsc --noEmit", "rg -n foo src", "ls src && cat a.mjs",
    "node --test 2>&1 | tail -20", "sed -n 1,40p src/a.mjs"]) {
    assert.equal(isObservationCommand(command), true, command);
    assert.equal(isMutatingTool("bash", { command }), false, command);
  }
});

test("write tools, redirections and in-place commands are workspace changes", () => {
  for (const name of ["edit", "write", "multiedit", "apply_patch", "move", "delete", "picode_subagent"]) {
    assert.equal(isMutatingTool(name, {}), true, name);
  }
  for (const command of ["rm -rf build", "echo x > a.txt", "cat a >> b", "sed -i s/a/b/ f", "git commit -m x",
    "git checkout -- .", "npm install left-pad", "mv a b", "cp a b", "mkdir out", "touch f", "python -c 'open(1)'",
    "cat $(ls)", "ls `pwd`", "cat a\nrm b", ""]) {
    assert.equal(isObservationCommand(command), false, JSON.stringify(command));
    assert.equal(isMutatingTool("bash", { command }), true, JSON.stringify(command));
  }
});

test("unknown extension tools are treated as workspace changes", () => {
  assert.equal(isMutatingTool("third_party_tool", {}), true);
  assert.equal(isMutatingTool("bash", {}), true);
  assert.equal(isMutatingTool("bash", { command: 42 }), true);
  assert.equal(isShell("bash"), true);
  assert.equal(isShell("read"), false);
});

test("plan mode refuses the call instead of hiding the tool", () => {
  const flow = createWorkflow();
  flow.start();
  const refusal = flow.refusal("bash", { command: "rm -rf src" });
  assert.equal(typeof refusal, "string");
  assert.ok(refusal.includes("Plan mode is read-only"));
  assert.equal(flow.refusal("bash", { command: "git status" }), null);
  assert.equal(flow.refusal(EXIT_TOOL, { plan: "p" }), null);
});

test("the gate switches with the phase, not with the tool list", () => {
  const flow = createWorkflow();
  flow.start();
  assert.equal(flow.refusal("edit", {}), flow.refusal("edit", {}));
  flow.exitPlan("Plan.");
  assert.equal(flow.refusal("edit", {}), null);
  assert.equal(flow.refusal("bash", { command: "rm -rf build" }), null);
  assert.ok(flow.refusal(EXIT_TOOL).includes("only available in plan mode"));
  assert.equal(flow.refusal(ENTER_TOOL, { reason: "done" }), null);
});
