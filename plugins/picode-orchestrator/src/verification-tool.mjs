import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { RUN, validCheck, verificationCommands } from "./policy.mjs";

const timeout = 120;
const outputLimit = 16 * 1024;

async function checkDirectory(cwd, directory) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("Missing workspace root");
  const root = await realpath(cwd);
  let current = root;
  for (const part of directory.split("/")) {
    current = await realpath(join(current, part));
    const path = relative(root, current);
    if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) {
      throw new Error("Directory escapes the workspace");
    }
  }
  if (!(await stat(current)).isDirectory()) throw new Error("Expected a directory");
}

function response(command, output, exitCode = null, failed = false, truncated = false) {
  truncated ||= output.length > outputLimit;
  const text = (truncated ? "[Output truncated]\n" : "") + output.slice(-outputLimit) +
    "\nExit code: " + (exitCode ?? "unknown");
  return {
    content: [{ type: "text", text }],
    details: { command, exitCode, truncated },
    isError: failed || exitCode !== 0,
  };
}

export function createVerificationTool(isAllowed) {
  const pending = new Map();

  function matchesNested(event) {
    const expected = pending.get(event?.parentToolCallId);
    const input = event?.input;
    if (!expected || expected.used || expected.signal?.aborted || event.toolName !== "bash" ||
        input?.command !== expected.command || input.timeout !== timeout ||
        Object.keys(input).length !== 2 || !Object.hasOwn(input, "command") || !Object.hasOwn(input, "timeout") ||
        isAllowed() !== true) return false;
    expected.used = true;
    return true;
  }

  const tool = {
    name: RUN,
    label: "运行验收",
    description: "Run one approved check alone through Bash. Preserves the exit code. Executor can use a workspace-relative directory such as cart. Review must omit directory.",
    exposure: "model-only",
    defaultActive: false,
    reachesTools: () => ["bash"],
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", enum: [...verificationCommands] },
        directory: { type: "string", description: "Workspace-relative directory using /, default ." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async execute(id, args, signal, _onUpdate, ctx) {
      const { command, directory = "." } = args ?? {};
      if (!validCheck(args, "execute")) return response("", "Invalid verification command or directory");

      const display = directory.includes(" ") ? "'" + directory + "'" : directory;
      const canonical = directory === "." ? command : "cd " + display + " && " + command;
      const shell = directory === "." ? command : "cd './" + directory + "' && " + command;
      const fail = message => response(canonical, message);
      try {
        if (signal?.aborted) return fail("Verification cancelled");
        if (typeof id !== "string" || !id.trim() || isAllowed() !== true) return fail("Verification denied");
        await checkDirectory(ctx?.cwd, directory);
        if (signal?.aborted) return fail("Verification cancelled");
        if (pending.has(id) || isAllowed() !== true) return fail("Verification denied");
        if (typeof ctx.executeTool !== "function" || !Array.isArray(ctx.tools) ||
            !ctx.tools.some(t => t?.name === "bash")) return fail("Bash is unavailable");

        pending.set(id, { command: shell, signal, used: false });
        let outcome;
        try {
          outcome = await ctx.executeTool("bash", { command: shell, timeout }, { signal });
        } finally {
          pending.delete(id);
        }
        if (signal?.aborted) return fail("Verification cancelled");
        const result = outcome?.result;
        const data = result?.structuredContent;
        const code = Number.isSafeInteger(data?.exit_code) ? data.exit_code : null;
        const output = typeof data?.output === "string" && data.output ? data.output :
          result?.content?.filter(c => c?.type === "text").map(c => c.text).join("\n");
        return response(canonical, output || "(no output)", code,
          outcome?.isError !== false || !!result?.isError, data?.truncated === true);
      } catch (error) {
        return fail(signal?.aborted ? "Verification cancelled" : String(error?.message ?? error));
      }
    },
  };
  return { tool, matchesNested, ownsNested: event => pending.has(event.parentToolCallId) };
}
