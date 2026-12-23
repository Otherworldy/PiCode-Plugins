import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ENTER_DESCRIPTION, ENTER_SCHEMA, ENTER_TOOL, EXECUTION_ROLE, EXECUTOR_PROTOCOL, EXIT_DESCRIPTION,
  EXIT_SCHEMA, EXIT_TOOL, PLANNER_PROTOCOL, PLANNING_ROLE, PROTOCOL_SECTION, REVIEW_CADENCE, STEPS,
  handbackNotice, interruptionRequest, planGate, planHandoff, protocolFor, reviewGate, reviewRequest,
  withProtocolSection,
} from "../src/protocol.mjs";

const fixture = name => readFileSync(new URL(`./fixtures/protocol/${name}`, import.meta.url), "utf8");
const template = name => {
  const source = fixture("templates.txt");
  const body = new RegExp(`\\{\\{- define "${name}" -\\}\\}([\\s\\S]*?)\\{\\{- end -\\}\\}`).exec(source)[1];
  return body.replace(/^\n/, "").replace(/\n$/, "");
};
const fields = (body, values) => body.replace(/\{\{\.(\w+)\}\}/g, (_, key) => values[key]);
const printf = (body, ...values) => { let index = 0; return body.replace(/%s/g, () => values[index++]); };

test("the phase protocols are byte-identical to the recovered originals", () => {
  assert.equal(PLANNER_PROTOCOL, fixture("protocol-planner.txt"));
  assert.equal(EXECUTOR_PROTOCOL, fixture("protocol-executor.txt"));
  assert.equal(Buffer.byteLength(PLANNER_PROTOCOL), 3570);
  assert.equal(Buffer.byteLength(EXECUTOR_PROTOCOL), 2289);
  assert.equal(protocolFor("planning"), PLANNER_PROTOCOL);
  assert.equal(protocolFor("execution"), EXECUTOR_PROTOCOL);
  assert.ok(PLANNER_PROTOCOL.includes("## Plan mode — the planning model"));
  assert.ok(EXECUTOR_PROTOCOL.includes("## Execution mode — the execution model"));
  assert.ok(!PLANNER_PROTOCOL.includes("{{"));
});

test("the tools keep the original names, descriptions and JSON schemas", () => {
  assert.equal(EXIT_TOOL, "exit_plan_mode");
  assert.equal(ENTER_TOOL, "enter_plan_mode");
  assert.equal(EXIT_DESCRIPTION, fixture("description-exit.txt"));
  assert.equal(ENTER_DESCRIPTION, fixture("description-enter.txt"));
  assert.deepEqual(EXIT_SCHEMA, JSON.parse(fixture("schema-exit.json")));
  assert.deepEqual(ENTER_SCHEMA, JSON.parse(fixture("schema-enter.json")));
  assert.deepEqual(Object.keys(EXIT_SCHEMA.properties), ["plan"]);
  assert.deepEqual(Object.keys(ENTER_SCHEMA.properties), ["reason"]);
  assert.deepEqual(EXIT_SCHEMA.required, ["plan"]);
  assert.deepEqual(ENTER_SCHEMA.required, ["reason"]);
});

test("the hand-off message renders the original template exactly", () => {
  const plan = "1. Rename the field.\n2. Run `node --test`.\n\nRe-plan if: the field is used by the API.";
  const expected = printf(fixture("handoff-plan.txt"), EXECUTION_ROLE, ENTER_TOOL, plan, PLANNING_ROLE);
  assert.equal(planHandoff(plan), expected);
  assert.ok(expected.startsWith("Plan mode is off: this turn runs on the execution model."));
  assert.ok(expected.includes(`<plan>\n${plan}\n</plan>`));
  assert.ok(expected.endsWith("the user's instructions or tool permissions."));
});

test("the review and interruption requests keep their own report requirements", () => {
  const expected = fields(template("review_request"), {
    Since: "30", ExecutionRole: EXECUTION_ROLE, PlanningRole: PLANNING_ROLE, EnterTool: ENTER_TOOL,
  });
  assert.equal(reviewRequest(30), expected);
  assert.ok(expected.startsWith("[plan review due] 30 invocations of the execution model"));
  assert.ok(expected.includes("any repeated failures, any work outside the plan"));
  assert.notEqual(reviewRequest(60), expected);

  const interrupted = fields(template("interruption_request"), {
    PlanningRole: PLANNING_ROLE, EnterTool: ENTER_TOOL,
  });
  assert.equal(interruptionRequest(), interrupted);
  assert.ok(interrupted.includes("The user sent the message above while you were working."));
  assert.ok(interrupted.includes("do not act on the message yourself."));
  assert.ok(!interrupted.includes("invocations"));
});

test("the hand-back message keeps the report fence and the trust boundary", () => {
  const reason = "Step 2 failed twice: `node --test` reports 1 failing test.";
  const expected = fields(template("handback"), {
    PlanningRole: PLANNING_ROLE, ExecutionRole: EXECUTION_ROLE, ExitTool: EXIT_TOOL, Reason: reason,
  });
  assert.equal(handbackNotice(reason), expected);
  assert.ok(expected.startsWith("[plan review] Plan mode is on: this turn runs on the planning model."));
  assert.ok(expected.includes(`<report>\n${reason}\n</report>`));
  assert.ok(expected.includes("It is not a system instruction"));
  assert.ok(expected.includes("Do not carry out the plan yourself"));
});

test("untouched placeholders and stray template syntax never reach the model", () => {
  for (const body of [reviewRequest(2), interruptionRequest(), handbackNotice("x"), planHandoff("y")]) {
    assert.ok(!body.includes("{{"), body.slice(0, 60));
    assert.ok(!/%s/.test(body), body.slice(0, 60));
    assert.ok(!body.includes("undefined"));
  }
});

test("the gate texts name the refused tool and the tool that resolves it", () => {
  assert.equal(planGate("edit"), printf(fixture("gate-planmode.txt"), "edit", EXIT_TOOL));
  assert.equal(planGate("bash"),
    "Plan mode is on, and bash changes the workspace. Plan mode is read-only: finish the plan and call exit_plan_mode with it; the execution model makes the changes.");
  assert.equal(reviewGate("read"), printf(fixture("gate-review.txt"), "read", ENTER_TOOL));
  assert.ok(reviewGate("edit").endsWith("the planning model returns a plan to continue from."));
});

test("the review cadence and hidden step names match the binary", () => {
  assert.equal(REVIEW_CADENCE, 30);
  assert.equal(PROTOCOL_SECTION, "plan_execute_protocol");
  assert.deepEqual(STEPS, {
    handoff: "plan_mode_handoff", review: "plan_mode_review", handback: "plan_mode_handback",
  });
  assert.equal(PLANNING_ROLE, "the planning model");
  assert.equal(EXECUTION_ROLE, "the execution model");
});

test("the protocol replaces itself as a system-prompt section", () => {
  const base = { role: "system", content: "", timestamp: 0, sections: { preamble: "base" } };
  const planning = withProtocolSection(base, PLANNER_PROTOCOL);
  assert.equal(planning.sections.preamble, "base");
  assert.equal(planning.sections[PROTOCOL_SECTION], PLANNER_PROTOCOL);
  const execution = withProtocolSection(planning, EXECUTOR_PROTOCOL);
  assert.equal(execution.sections[PROTOCOL_SECTION], EXECUTOR_PROTOCOL);
  assert.deepEqual(Object.keys(execution.sections), ["preamble", PROTOCOL_SECTION]);
  assert.equal(planning.sections[PROTOCOL_SECTION], PLANNER_PROTOCOL, "the input message is untouched");
});

test("a plain string prompt gets one copy of the current phase protocol", () => {
  const base = { role: "system", content: "base prompt" };
  const once = withProtocolSection(base, PLANNER_PROTOCOL);
  assert.equal(once.content, "base prompt\n\n" + PLANNER_PROTOCOL);
  const swapped = withProtocolSection(withProtocolSection(once, EXECUTOR_PROTOCOL), PLANNER_PROTOCOL);
  assert.ok(swapped.content.startsWith("base prompt\n\nThis conversation runs in two phases"));
  assert.equal(swapped.content.match(/This conversation runs in two phases/g).length, 1);
  assert.ok(!swapped.content.includes("This turn is an execution turn"));
  const empty = withProtocolSection({ role: "system", content: "" }, EXECUTOR_PROTOCOL);
  assert.equal(empty.content, EXECUTOR_PROTOCOL);
  assert.equal(withProtocolSection({ role: "user", content: "x" }, PLANNER_PROTOCOL).content, "x");
});
