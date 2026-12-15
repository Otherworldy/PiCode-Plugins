import { isDeepStrictEqual } from "node:util";
import { TO_EXECUTOR } from "./policy.mjs";
import { CONFIG_ENTRY, ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, parseConfiguration, resolvePhysicalModel, sameModel } from "./config.mjs";
import { validSavedPlan } from "./plan.mjs";
import { loadDefaultConfiguration, loadProfiles } from "./profiles.mjs";

export const CHECKPOINT = "picode-orchestrator.checkpoint.v1";
export const roleOf = phase => phase === "execute" ? "executor" : phase === "review" ? "review" : "planner";
const level = selection => selection.reasoningLevel ?? "medium";

export function configurationFor(ctx, preset) {
  if (preset) return loadProfiles().presets.get(preset) ?? null;
  const entry = ctx.sessionManager.getBranch().findLast(item => item.type === "custom" &&
    item.customType === CONFIG_ENTRY && item.data?.providerId === ORCHESTRATOR_PROVIDER && item.data.modelId === ORCHESTRATOR_MODEL);
  if (!entry) return loadDefaultConfiguration();
  try { return parseConfiguration(JSON.parse(entry.data.configuration)); }
  catch { return null; }
}

export function sameRoles({ planner, executor, review, alwaysOrchestrate }) {
  return !alwaysOrchestrate && [executor, review].every(s => sameModel(s, planner) && level(s) === level(planner));
}

export function resolveRole(registry, config, role, fallback = false) {
  const selection = config[role];
  if (!fallback || !config.fallback) {
    try {
      return { model: resolvePhysicalModel(registry, selection), thinkingLevel: level(selection) };
    } catch (error) {
      if (!config.fallback) throw error;
    }
  }
  return { model: resolvePhysicalModel(registry, config.fallback), thinkingLevel: level(config.fallback) };
}

export function snapshot(ctx, config, workflow, evidence) {
  return { session: ctx.sessionManager.getSessionId?.(), cwd: ctx.cwd,
    config: JSON.stringify(config), ...workflow.checkpoint, ...(evidence?.checkpoint ?? { dirty: false, failedChecks: [] }) };
}

// v0.2.3 reset userChanged when a rejected replan entered blocked. Only
// recover that flag across equivalent checkpoints and rejected handoffs.
function lostUserChange(branch, index, saved) {
  if (saved.phase !== "blocked" || saved.userChanged !== false || !saved.contract) return false;
  let rejected = false;
  for (let i = index - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "message") {
      const m = entry.message;
      if (m.role === "user" || (m.role === "assistant" && m.stopReason === "stop")) return false;
      if (m.role === "toolResult") {
        if (m.toolName !== TO_EXECUTOR || !(m.isError || m.details?.accepted === false)) return false;
        rejected = true;
      }
    }
    if (entry.type !== "custom" || entry.customType !== CHECKPOINT) continue;
    if (isDeepStrictEqual(entry.data, saved)) continue;
    return rejected && isDeepStrictEqual(entry.data, { ...saved, phase: "plan", userChanged: true });
  }
  return false;
}

export function resumePoint(ctx, config) {
  const branch = ctx.sessionManager.getBranch();
  const index = branch.findLastIndex(e => e.type === "custom" && e.customType === CHECKPOINT);
  const saved = branch[index]?.data;
  // A final assistant response closes this checkpoint without appending a
  // non-message leaf after the answer. Never replay across a later task.
  if (branch.slice(index + 1).some(e => e.type === "message" &&
      (e.message.role === "user" || (e.message.role === "assistant" && e.message.stopReason === "stop")))) return null;
  if (!saved || !validSavedPlan(saved.contract) ||
      (saved.userChanged !== undefined && typeof saved.userChanged !== "boolean") ||
      (saved.userChanged && !["plan", "blocked"].includes(saved.phase)) || saved.session !== ctx.sessionManager.getSessionId?.() || saved.cwd !== ctx.cwd ||
      saved.config !== JSON.stringify(config) || !["execute", "plan", "review", "blocked"].includes(saved.phase) ||
      typeof saved.lastPlan !== "string" || typeof saved.startedWork !== "boolean" || typeof saved.dirty !== "boolean" ||
      !["revisions", "handoffs", "batches"].every(k => Number.isSafeInteger(saved[k]) && saved[k] >= 0) ||
      !Array.isArray(saved.failedChecks) || !saved.failedChecks.every(pair => Array.isArray(pair) && pair.length === 2 &&
        /^[0-9a-f]{64}$/.test(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] >= 0)) return null;
  return lostUserChange(branch, index, saved) ? { ...saved, userChanged: true } : saved;
}

export function newMetrics() {
  return Object.fromEntries(["planner", "executor", "review"].map(role => [role, {
    requests: 0, errors: 0, elapsedMs: 0, input: 0, output: 0, reasoning: null, missingReasoning: 0,
    cacheRead: 0, cacheWrite: 0, cost: 0, missingCost: 0,
  }]));
}

export function account(stats, event, elapsedMs) {
  stats.requests++;
  if (event.outcome === "error") stats.errors++;
  stats.elapsedMs += Math.max(0, elapsedMs);
  for (const { usage } of [event.message, ...event.toolResults]) {
    if (!usage) continue;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
      if (Number.isFinite(usage[key])) stats[key] += usage[key];
    }
    if (Number.isFinite(usage.reasoning) && usage.reasoning >= 0) {
      stats.reasoning = (stats.reasoning ?? 0) + usage.reasoning;
    } else stats.missingReasoning++;
    if (Number.isFinite(usage.cost?.total)) stats.cost += usage.cost.total;
    else stats.missingCost++;
  }
  if (!event.message.usage) {
    stats.missingCost++;
    stats.missingReasoning++;
  }
}

export function formatMetrics(stats) {
  if (!stats) return "当前分支没有编排统计。";
  return Object.entries(stats).map(([role, v]) =>
    role + " · " + v.requests + " 次（错误 " + v.errors + "） · " + (v.elapsedMs / 1000).toFixed(1) +
    "s · 输入/输出 " + v.input + "/" + v.output + " · 推理 " + (v.reasoning ?? "未知") +
    (v.reasoning != null && v.missingReasoning ? "（部分未知）" : "") +
    " · 缓存读/写 " + v.cacheRead + "/" + v.cacheWrite +
    " · $" + v.cost.toFixed(5) + (v.missingCost ? "（部分费用未知）" : "")).join("\n");
}
