import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { classifyResult, nodeTestRun, RUN, VERIFY } from "./policy.mjs";
import { isInspection, nodeOutcome } from "./shell-observations.mjs";

const emptyBatch = () => ({ failed: false, verified: false, changed: false, summary: "" });

function testOutcome(result, ok, run) {
  if (!ok) result = { ...result, isError: true };
  if (run) return nodeOutcome(result, run.piped ? "pipeline" : "direct");
  return { failed: !ok, verified: ok, summary: ok ? "passed" : "failed" };
}

// Match a fixed check and the equivalent Bash invocation, including Git Bash drive paths.
function checkIdentity(name, check, directory, cwd) {
  const shell = name === RUN ? "bash" : name;
  if (!cwd) return shell + ":" + (directory ? "cd " + directory + " && " : "") + check;
  const match = /^cd (.+) && (node --test.*)$/.exec(check);
  let dir = name === RUN ? directory : match?.[1];
  if (dir && process.platform === "win32") dir = dir.replace(/^\/([a-z])\//i, "$1:/");
  return shell + ":cd " + resolve(cwd, dir ?? ".").replaceAll("\\", "/") + " && " + (match?.[2] ?? check);
}

function checkKey(name, check, directory, cwd) {
  return createHash("sha256").update(checkIdentity(name, check, directory === "." ? undefined : directory, cwd)).digest("hex");
}

// Keep command text and outputs in the existing conversation only.
export function createEvidence(resume, cwd) {
  const failures = new Map(resume?.failedChecks ?? []);
  let serial = 0, observations = [], verdict, dirty = resume?.dirty ?? false;
  let lastBatch = emptyBatch();
  const describe = () => observations.map(o => o.id + " " + o.name + " " + o.status + " [" + o.callId + "]").join(", ");

  function ingest(message, results) {
    const calls = new Map(message.content.filter(c => c.type === "toolCall" || c.type === "tool_call").map(c => [c.id, c]));
    let repeated = false;
    const batch = emptyBatch();
    const failedKeys = new Set(), passedKeys = new Set();
    for (const result of results) {
      const call = calls.get(result.toolCallId);
      const name = call?.name ?? result.toolName;
      let kind = classifyResult(name, call?.arguments);
      if (kind === "work" && name === "bash" && isInspection(call?.arguments?.command)) kind = "read";
      if (name === VERIFY && (results.length !== 1 || result.isError || result.details?.accepted === false)) verdict = undefined;
      if (kind === "control" || kind === "question") continue;
      verdict = undefined;
      if (kind === "work") {
        dirty = batch.changed = true;
        continue;
      }
      let ok = !result.isError && !(typeof result.details?.exitCode === "number" && result.details.exitCode !== 0);
      let status = ok ? "ok" : "failed", identity;
      if (kind === "test") {
        const { command, directory } = call.arguments;
        const run = nodeTestRun(command);
        if (name === RUN) ok &&= result.details?.exitCode === 0;
        const check = run?.command ?? command.trim();
        const canonical = checkKey(name, check, directory, cwd);
        const legacy = checkKey(name, check, directory);
        const key = failures.has(legacy) ? legacy : canonical;
        // A wrapper or an extra shell option may redirect execution elsewhere.
        if (name === RUN || (!run?.piped && Object.keys(call.arguments).every(k => k === "command" || k === "timeout"))) {
          identity = canonical;
        }
        const outcome = testOutcome(result, ok, run);
        ok = outcome.verified;
        status = ok ? "ok" : outcome.failed ? "failed" : "inconclusive";
        if (outcome.failed || (ok && !batch.failed) || !batch.summary) batch.summary = outcome.summary;
        batch.failed ||= outcome.failed;
        batch.verified ||= ok;
        if (ok && identity) passedKeys.add(key);
        if (outcome.failed) {
          observations = observations.filter(item => item.identity !== canonical);
          failedKeys.add(key);
          failures.set(key, (failures.get(key) ?? 0) + 1);
          if (failures.get(key) >= 2) repeated = true;
        }
      }
      observations.push({ id: "E" + ++serial, name, ok, status, kind, identity, callId: result.toolCallId });
      if (observations.length > 32) observations.shift();
    }
    // Tool batches can run concurrently. A read in the same batch as a write
    // cannot establish the post-write state regardless of result ordering.
    if (batch.changed) observations = [];
    else for (const key of passedKeys) if (!failedKeys.has(key)) failures.delete(key);
    if (batch.changed || batch.failed) batch.verified = false;
    lastBatch = batch;
    return repeated;
  }

  function checklist(checks, pool = observations) {
    return checks.map(({ command, directory = ".", required }) => {
      const id = checkKey(RUN, command, directory, cwd);
      const result = pool.findLast(o => o.identity === id);
      return { command, directory, required, status: result?.status ?? "missing", evidenceId: result?.id };
    });
  }

  function record({ status, summary, evidenceIds } = {}, checks = []) {
    verdict = undefined;
    if (!["passed", "unverified"].includes(status) || typeof summary !== "string" || !summary.trim() || !Array.isArray(evidenceIds)) return false;
    const cited = evidenceIds.map(id => observations.find(o => o.id === id));
    if (cited.some(o => !o)) return false;
    if (status === "passed" && (!cited.length || cited.some(o => !o.ok) || failures.size)) return false;
    if (status === "passed" && checklist(checks, cited).some(c => c.required && c.status !== "ok")) return false;
    if (dirty && status === "passed" && !cited.some(o => o.kind === "test" || o.name === "read" || o.name === "grep")) return false;
    verdict = { status, evidenceIds: [...evidenceIds] };
    return true;
  }

  return {
    ingest, record, describe, checklist,
    get verdict() { return verdict; },
    get dirty() { return dirty; },
    get lastBatch() { return { ...lastBatch }; },
    get hasFailures() { return failures.size > 0; },
    get checkpoint() { return { dirty, failedChecks: [...failures] }; },
    invalidate() { observations = []; verdict = undefined; },
    resetAttempts() { for (const key of failures.keys()) failures.set(key, 0); },
  };
}
