import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewCommands } from "../src/policy.mjs";
import { createVerificationTool } from "../src/verification-tool.mjs";

const command = "node --test";
const outcome = (exit_code = 0, output = "", truncated = false) => ({
  isError: exit_code !== 0,
  result: { structuredContent: { exit_code, output, truncated }, content: [], details: {} },
});

function setup(allowed = () => true) {
  const { tool, matchesNested } = createVerificationTool(allowed);
  const calls = [];
  const ctx = {
    cwd: process.cwd(), tools: [{ name: "bash" }],
    executeTool(...args) {
      calls.push(args);
      return outcome();
    },
  };
  const run = (args = { command }, signal, id = "p") => tool.execute(id, args, signal, undefined, ctx);
  return { tool, matchesNested, calls, ctx, run };
}

function failed(result) {
  assert.equal(result.isError, true);
  assert.equal(result.details.exitCode, null);
}

test("model-only, inactive, exact policy enum and one fixed bash call per command", async () => {
  const { tool, run, calls } = setup();
  assert.equal(tool.name, "run_verification");
  assert.equal(tool.defaultActive, false);
  assert.equal(tool.exposure, "model-only");
  assert.equal(tool.parameters.additionalProperties, false);
  const commands = reviewCommands.split(", ");
  assert.deepEqual(tool.parameters.properties.command.enum, commands);
  const { signal } = new AbortController();
  for (const command of commands) {
    const result = await run({ command }, signal);
    assert.equal(result.isError, false);
    assert.equal(result.details.command, command);
    assert.equal(result.details.exitCode, 0);
    assert.deepEqual(calls.splice(0), [["bash", { command, timeout: 120 }, { signal }]]);
  }
});

test("reject injection, extra fields and invalid directory syntax before dispatch", async () => {
  const { calls, run } = setup();
  for (const args of [null, {}, { command, timeout: 120 }, { command, cwd: "." }, { command, env: {} }]) {
    failed(await run(args));
  }
  for (const value of [null, [command], "node --test ", "node --test\n", "npm test && pwd",
    "cd cart && node --test", "pytest -x", "npm test > out", "node --test | tail -1"]) {
    failed(await run({ command: value }));
  }
  for (const directory of [null, 1, [], "", "..", "./src", "src/..", "src/../tests", "src/",
    "/src", "C:/src", "C:src", "\\host\share", "src\..", "src//x", "src/.", "-",
    "src.", "src ", "NUL", "con.txt", "src\n", "src' && pwd #", "$(pwd)", "src;pwd", "*"]) {
    const result = await run({ command, directory });
    failed(result);
    assert.match(result.content[0].text, /Invalid/);
  }
  assert.equal(calls.length, 0);
});

test("resolve from ctx.cwd, quote shell paths and reject files and escaping links", async t => {
  const base = await mkdtemp(join(tmpdir(), "verify-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { run, ctx, calls } = setup();
  ctx.cwd = join(base, "repo");
  await mkdir(join(ctx.cwd, "cart", "my tests"), { recursive: true });
  await writeFile(join(ctx.cwd, "file"), "");
  const outside = join(base, "repo-other");
  await mkdir(outside);
  await symlink(outside, join(ctx.cwd, "link"), "junction");
  await symlink(ctx.cwd, join(outside, "back"), "junction");
  for (const directory of ["file", "missing", "link", "link/back"]) failed(await run({ command, directory }));
  assert.equal(calls.length, 0);
  for (const [directory, shell, display] of [
    [".", command, command],
    ["cart", "cd './cart' && node --test", "cd cart && node --test"],
    ["cart/my tests", "cd './cart/my tests' && node --test", "cd 'cart/my tests' && node --test"],
  ]) {
    const result = await run({ command, directory });
    assert.equal(result.isError, false);
    assert.equal(result.details.command, display);
    assert.deepEqual(calls.shift()[1], { command: shell, timeout: 120 });
  }
});

test("workflow, callable bash, dispatch function, cwd and parent id are required", async () => {
  const denied = setup(() => false);
  failed(await denied.run());
  assert.equal(denied.calls.length, 0);
  const { run, calls, ctx } = setup();
  for (const id of ["", " ", null, 1]) failed(await run({ command }, undefined, id));
  for (const tools of [undefined, [], [{ name: "powershell" }]]) {
    ctx.tools = tools;
    failed(await run());
  }
  ctx.tools = [{ name: "bash" }];
  ctx.cwd = "";
  failed(await run());
  ctx.cwd = process.cwd();
  delete ctx.executeTool;
  failed(await run());
  assert.equal(calls.length, 0);
});

test("only the exact in-flight parent and bash input match, once", async () => {
  const { run, matchesNested, ctx } = setup();
  const input = { command: "cd './src' && node --test", timeout: 120 };
  const event = { toolName: "bash", parentToolCallId: "p", input };
  assert.equal(matchesNested(event), false);
  ctx.executeTool = async () => {
    for (const patch of [{ parentToolCallId: undefined }, { parentToolCallId: "p/1" },
      { parentToolCallId: "P" }, { toolName: "powershell" }, { input: { command, timeout: 120 } },
      { input: { ...input, timeout: 121 } }, { input: { ...input, cwd: "." } }, { input: {} }]) {
      assert.equal(matchesNested({ ...event, ...patch }), false);
    }
    failed(await run());
    assert.equal(matchesNested(event), true);
    assert.equal(matchesNested(event), false);
    return outcome();
  };
  assert.equal((await run({ command, directory: "src" })).isError, false);
  assert.equal(matchesNested(event), false);
});

test("bound output and preserve test counts, status, and SDK truncation", async () => {
  const { run, ctx } = setup();
  const summary = "\n# tests 11\n# pass 10\n# fail 1";
  ctx.executeTool = () => ({ ...outcome(1, "x".repeat(100000) + summary), isError: false });
  const result = await run();
  assert.equal(result.isError, true);
  assert.equal(result.details.exitCode, 1);
  assert.equal(result.details.truncated, true);
  assert.ok(result.content[0].text.length < 17000);
  assert.ok(result.content[0].text.endsWith(summary + "\nExit code: 1"));
  ctx.executeTool = () => outcome(0, summary, true);
  assert.equal((await run()).details.truncated, true);
});

test("errors, denial, missing exit and thrown timeouts cannot imply success or leak a match", async () => {
  const { run, ctx, matchesNested } = setup();
  for (const exit of [null, "0", NaN, 0.5]) {
    ctx.executeTool = () => ({ ...outcome(exit), isError: false });
    failed(await run());
  }
  ctx.executeTool = () => ({ ...outcome(), isError: true });
  assert.equal((await run()).isError, true);
  ctx.executeTool = () => ({ isError: true, result: { content: [{ type: "text", text: "Denied" }] } });
  const denied = await run();
  failed(denied);
  assert.match(denied.content[0].text, /Denied/);
  ctx.executeTool = () => ({ isError: false, result: { details: { exitCode: 0 } } });
  failed(await run());
  ctx.executeTool = async () => { throw new Error("Command timed out after 120 seconds"); };
  const timeout = await run();
  failed(timeout);
  assert.match(timeout.content[0].text, /timed out/);
  assert.equal(matchesNested({ toolName: "bash", parentToolCallId: "p", input: { command, timeout: 120 } }), false);
});

test("cancellation before and during execution fails even with a late zero exit", async () => {
  const { run, ctx, calls, matchesNested } = setup();
  failed(await run({ command }, AbortSignal.abort()));
  assert.equal(calls.length, 0);
  const controller = new AbortController();
  ctx.executeTool = (_name, input, { signal }) => {
    controller.abort();
    assert.equal(signal, controller.signal);
    assert.equal(matchesNested({ toolName: "bash", parentToolCallId: "p", input }), false);
    return outcome();
  };
  const result = await run({ command }, controller.signal);
  failed(result);
  assert.match(result.content[0].text, /cancelled/);
});

test("recheck workflow before authorizing the nested call and clear unused matches", async () => {
  let allowed = true;
  const { run, ctx, matchesNested } = setup((...args) => allowed && args.length === 0);
  const event = { toolName: "bash", parentToolCallId: "p", input: { command, timeout: 120 } };
  let matched;
  ctx.executeTool = () => {
    allowed = false;
    matched = matchesNested(event);
    return { isError: true, result: { content: [{ type: "text", text: "Paused" }] } };
  };
  failed(await run());
  assert.equal(matched, false);
  allowed = true;
  assert.equal(matchesNested(event), false);
});
