import { createHash } from "node:crypto";

const limit = 12;
const idSchema = { type: "string", pattern: "^V[1-9][0-9]{0,2}$" };
const obj = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const list = (items, maxItems) => ({ type: "array", items, maxItems });
const actionSchema = obj({
  tool: { type: "string", minLength: 1, maxLength: 100 },
  arguments: { type: "object", additionalProperties: true },
  assertSuccess: { type: "boolean", description: "Only true if a successful tool exit IS the check, e.g. a self-checking test. Not for inspecting a file or screenshot." },
}, ["tool", "arguments"]);
export const checksSchema = { ...list(obj({
  id: idSchema, expect: { type: "string", minLength: 1, maxLength: 500 }, action: actionSchema,
}, ["id", "expect"]), limit), minItems: 1 };
export const resultsSchema = list(obj({
  id: idSchema, verdict: { type: "string", enum: ["supported", "failed", "unverified"] },
  refs: list({ type: "string", minLength: 1, maxLength: 256 }, 8),
}, ["id", "verdict", "refs"]), limit);

const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ownTool = (name) => name === "handoff_to_executor" || name === "handoff_to_planner";
const validRef = (v) => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(v);
// Compare the full JSON arguments, including nested objects and array order. Retain no command or output in observations.
const key = (name, args) => createHash("sha256").update(JSON.stringify([name, args], (_, v) =>
  object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex");

export function validChecks(checks) {
  return Array.isArray(checks) && checks.length > 0 && checks.length <= limit &&
    new Set(checks.map(c => c?.id)).size === checks.length &&
    checks.every(c => c && typeof c.id === "string" && /^V[1-9][0-9]{0,2}$/.test(c.id) && typeof c.expect === "string" && c.expect.trim() && c.expect.length <= 500 &&
      (c.action === undefined || (typeof c.action?.tool === "string" && c.action.tool.length > 0 && c.action.tool.length <= 100 &&
        !ownTool(c.action.tool) && object(c.action.arguments) && JSON.stringify(c.action.arguments).length <= 4096 &&
        (c.action.assertSuccess === undefined || typeof c.action.assertSuccess === "boolean"))));
}

export function validReports(results) {
  return Array.isArray(results) && results.length <= limit && results.every(r => r &&
    typeof r.id === "string" && /^V[1-9][0-9]{0,2}$/.test(r.id) && ["supported", "failed", "unverified"].includes(r.verdict) &&
    Array.isArray(r.refs) && r.refs.length <= 8 && r.refs.every(validRef));
}

// Only a real call AND its final tool result in the same assistant batch make an observation.
export function batchEvidence(content = [], results = []) {
  const calls = new Map();
  for (const c of content) if (c.type === "toolCall" && validRef(c.id))
    calls.set(c.id, calls.has(c.id) ? null : c);
  const repeated = new Set(), seen = new Set();
  for (const r of results) {
    if (seen.has(r.toolCallId)) repeated.add(r.toolCallId);
    seen.add(r.toolCallId);
  }
  return results.flatMap(r => {
    const c = !repeated.has(r.toolCallId) && calls.get(r.toolCallId);
    return c && r.role === "toolResult" && typeof r.isError === "boolean" && c.name === r.toolName && !ownTool(c.name) && object(c.arguments)
      ? [{ ref: c.id, op: key(c.name, c.arguments), error: r.isError }] : [];
  });
}

export function createVerification(checks = [], revision = 0) {
  const items = checks.map(c => ({ id: c.id, op: c.action && key(c.action.tool, c.action.arguments),
    automatic: c.action?.assertSuccess === true, status: "pending", semanticFailure: false, streak: 0, last: 0, sources: [] }));
  const facts = new Map();
  let sequence = 0, previousFailures = new Map(), full = false;
  const snapshot = () => ({
    revision, checks: items.map(({ id, status }) => ({ id, status })),
    supported: items.filter(c => c.status === "supported").length,
    failed: items.filter(c => c.status === "failed").length,
    pending: items.filter(c => c.status === "pending").length,
    limited: full,
  });
  return {
    snapshot,
    release() { facts.clear(); previousFailures.clear(); for (const c of items) c.sources = []; },
    resetStreaks() { previousFailures.clear(); for (const c of items) c.streak = 0; },
    observe(observations, threshold) {
      if (!items.length) return {};
      sequence++;
      const batch = [];
      for (const f of observations) {
        const prior = facts.get(f.ref);
        if (prior) {
          if (prior.op !== f.op || prior.error !== f.error) {
            prior.ambiguous = true;
            for (const c of items) if (c.sources.includes(f.ref) || c.op === f.op) {
              if (c.status !== "failed") c.status = "pending";
              c.last = sequence;
            }
          }
          continue;
        }
        // At capacity stop granting support; never evict an ID and then accept a replay as new proof.
        if (facts.size >= 2048) {
          full = true;
          for (const c of items) {
            if (c.op === f.op && f.error) c.status = "failed";
            else if (c.status !== "failed") c.status = "pending";
            c.last = sequence;
          }
          continue;
        }
        const fact = { ...f, sequence };
        facts.set(f.ref, fact);
        batch.push(fact);
      }
      if (!batch.length) return {};
      const matched = new Set();
      let failedCheck;
      for (const c of items) {
        const hits = batch.filter(f => f.op === c.op);
        if (!hits.length) continue;
        matched.add(c.op);
        const failed = hits.some(f => f.error);
        c.last = sequence;
        c.streak = failed ? c.streak + 1 : 0;
        if (!failed && c.automatic) c.semanticFailure = false;
        c.status = failed || c.semanticFailure ? "failed" : c.automatic && !full ? "supported" : "pending";
        c.sources = hits.map(f => f.ref).slice(-8);
        if (c.streak >= threshold) failedCheck ??= c.id;
      }
      const stalled = new Map();
      if (batch.every(f => f.error)) {
        for (const f of batch) if (!matched.has(f.op)) stalled.set(f.op, (previousFailures.get(f.op) ?? 0) + 1);
      }
      previousFailures = stalled;
      return { failedCheck, stalled: [...stalled.values()].some(n => n >= threshold),
        refs: batch.slice(-8).map(f => f.ref) };
    },
    report(results = []) {
      let invalid = false;
      const ids = new Set(results.map(r => r.id));
      if (ids.size !== results.length) return false;
      for (const r of results) {
        const c = items.find(c => c.id === r.id);
        const refs = r.refs.map(ref => facts.get(ref));
        if (!c || refs.some(f => !f || f.ambiguous || (c.op && f.op !== c.op)) ||
            (r.verdict !== "unverified" && !refs.length) || (full && r.verdict === "supported")) {
          invalid = true; continue;
        }
        if (r.verdict === "unverified") {
          if (c.status === "supported") c.status = "pending";
          continue;
        }
        const latest = Math.max(...refs.map(f => f.sequence));
        if (latest < c.last) { invalid = true; continue; }
        // A successful inspection alone proves nothing. A supported semantic check is an explicit
        // model interpretation of cited results, not an independent certification.
        if (refs.some(f => f.error) || r.verdict === "failed") {
          c.status = "failed";
          if (r.verdict === "failed") c.semanticFailure = true;
        } else if (c.status !== "failed" || latest > c.last) {
          c.status = "supported"; c.semanticFailure = false;
        }
        c.sources = [...r.refs]; c.last = latest;
      }
      return !invalid;
    },
    summary() {
      return items.length ? "Checks r" + revision + ": " + items.map(c => c.id + "=" + c.status).join(", ") +
        (full ? ". Observation limit reached; further evidence is unverified." : ".") : "";
    },
  };
}
