import { classifyResult, DECIDE, nodeTestRun, RUN, TO_PLANNER } from "./policy.mjs";
import { observeShell, observedTarget } from "./shell-observations.mjs";
export { DECIDE };

// Only the Executor's own explicit report can interrupt an edit. Never scan
// user input, file contents, hidden reasoning or test output for contradictions.
export function reportsConflict(message) {
  if (message.role !== "assistant") return false;
  return message.content.some(c => {
    if (c.type === "toolCall" || c.type === "tool_call") {
      return c.name === "handoff_to_planner" && c.arguments?.reason === "plan_conflict";
    }
    if (c.type !== "text") return false;
    return /(?:计划|需求|规划|方案)(?:里|中|本身)?(?:的|有|存在|出现|包含)?(?:一处|一个|明显的?)?自相矛盾|(?:计划|需求|规划|方案)(?:里|中|本身)?(?:有|存在|出现)(?:一处|一个)?(?:矛盾|冲突)|\b(?:the (?:plan|requirements|instructions) (?:is|are) (?:internally )?(?:contradictory|inconsistent)|(?:found|detected) (?:a |an )?(?:conflict|contradiction) in the (?:plan|requirements))\b/i.test(c.text);
  });
}

// This projection is only for the single checkpoint decision. The next role
// sees the original conversation, including complete tool call/result pairs.
export function checkpointMessages(messages) {
  return messages.filter(m => ["user", "system", "compactionSummary", "branchSummary"].includes(m.role)).map(m => {
    if (m.role !== "system") return m;
    const copy = { ...m };
    for (const key of ["toolsAdded", "toolsRemoved"]) {
      if (m[key]) copy[key] = m[key].filter(t => t.name === DECIDE);
    }
    return copy;
  });
}

export function createProgress() {
  const files = new Set(), reads = new Map();
  let readHint = "", lastTest = "", scope = "", lastNote = "", batches = 0;
  let previous = "", successes = 0, observations = 0;

  function resetChecks() {
    previous = "";
    successes = observations = 0;
  }

  function newPlan() {
    resetChecks();
    lastNote = lastTest = scope = readHint = "";
    batches = 0;
  }

  function trackRead({ path, offset = 1, limit }) {
    if (!path) return;
    const ranges = reads.get(path) ?? [];
    const end = limit ? offset + limit : offset + 1;
    if (ranges.some(([a, b]) => Math.min(end, b) - Math.max(offset, a) >= 0.8 * (end - offset))) {
      readHint = "Already requested this range in " + JSON.stringify(path.slice(0, 200)) +
        ". Reuse prior results unless truncated, stale or insufficient.";
    }
    if (reads.size >= 64 && !reads.has(path)) reads.delete(reads.keys().next().value);
    reads.set(path, [...ranges.slice(-15), [offset, end]]);
  }

  function ingest(message, results, signals) {
    readHint = "";
    if (signals.changed) reads.clear();
    const calls = new Map(message.content.filter(c => c.type === "toolCall" || c.type === "tool_call").map(c => [c.id, c]));
    let edits = false, docsOnly = true, unknown = false, milestone = "", advisory = "";
    const tests = [];
    for (const result of results) {
      const call = calls.get(result.toolCallId);
      if (!call) { unknown = true; continue; }
      const { name, arguments: args = {} } = call;
      const kind = classifyResult(name, args);
      if (name === "write" || name === "edit") {
        edits = true;
        docsOnly &&= typeof args.path === "string" && /\.(?:md|mdx|rst)$/i.test(args.path) && !result.isError;
        if (!result.isError && typeof args.path === "string") {
          const path = args.path.slice(0, 256);
          files.delete(path);
          files.add(path);
          if (files.size > 12) files.delete(files.keys().next().value);
        }
      } else if (kind === "test") {
        const run = nodeTestRun(args.command);
        if (run?.piped) advisory = observeShell(args.command, result).summary;
        tests.push(name === RUN ? [args.directory ?? ".", args.command] : [".", run?.command ?? args.command]);
      } else if (kind === "work") {
        const shell = name === "bash" && observeShell(args.command, result);
        if (shell?.test) {
          if (!advisory.startsWith("failed")) advisory = shell.summary;
          tests.push(["shell", observedTarget(args.command)]);
        } else if (!shell?.readOnly) unknown = true;
      } else if (!result.isError) {
        if (name === "read" && !signals.changed) trackRead(args);
        if (name === TO_PLANNER && result.details?.accepted && args.reason === "progress") milestone = args.summary;
      }
    }
    // Assistant prose precedes its tools. Never carry a pre-write note forward as current state.
    if (signals.changed || tests.length) lastNote = "";
    else {
      const note = message.content.find(c => c.type === "text" && c.text?.trim());
      if (note) lastNote = note.text.trim().slice(0, 400);
      if (milestone) lastNote = milestone.slice(0, 600);
    }
    // Shell wrappers can write scratch files. Keep only their advisory count across
    // unknown shell work, never the success count of a trusted check.
    const error = signals.failed || results.some(r => r.isError);
    if (edits || (unknown && !observations) || error || tests.length > 1) resetChecks();
    if (signals.changed && lastTest) {
      if (edits && docsOnly && !unknown) scope = "before documentation edits; recheck for acceptance";
      else if (edits || unknown) lastTest = scope = "";
    }
    if (signals.failed || signals.verified) {
      lastTest = signals.summary;
      scope = signals.changed ? "concurrent changes" : "current";
    } else if (advisory || signals.summary) {
      lastTest = advisory || signals.summary;
      scope = "observation only; requires verification";
    } else if (signals.changed && !edits) lastTest = scope = "";

    if (results.length) batches++;
    if (tests.length !== 1 || edits || error) return false;
    const key = JSON.stringify(tests[0]);
    if (key !== previous) resetChecks();
    previous = key;
    if (signals.verified) successes++;
    else if (advisory.startsWith("passed")) observations++;
    else resetChecks();
    // A repeated observation can prompt a handoff but can never certify completion.
    return successes >= 2 || observations >= 3;
  }

  function summary() {
    return JSON.stringify({ batches, observedEdits: [...files], latestTest: lastTest || "unknown",
      testScope: scope || undefined, latestNote: lastNote });
  }

  return { ingest, summary, newPlan, resetChecks, get readHint() { return readHint; } };
}
