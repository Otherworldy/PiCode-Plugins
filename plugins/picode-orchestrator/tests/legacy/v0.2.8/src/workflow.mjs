import { mergePlan } from "./plan.mjs";

function text(value) {
  if (Array.isArray(value)) return value.filter(v => typeof v === "string" && v.trim()).join("\n");
  return typeof value === "string" ? value.trim() : "";
}

function details(fields) {
  return Object.entries(fields).flatMap(([label, value]) => text(value) ? [label + ": " + text(value)] : []).join("\n");
}

export const PLANNER = "Planner: Read only. Answer questions, explanations and read-only reviews directly. For changes use handoff_to_executor with a concise plan, checks and escalation conditions. Keep the plan short. Capture invariants (including valid ranges) in constraints and every planned approved command in checks. Cross-check defaults, units and boundary examples.";
export const EXECUTOR = "Executor: Implement and verify the latest plan. On completion immediately call handoff_to_planner with reason completed, changed files and evidence. No delivery report. Before editing, check for contradictory requirements, defaults or examples. If inconsistent, stop and call handoff_to_planner with reason plan_conflict and both conflicting statements. Escalate blockers and design decisions immediately. Use progress for unfinished milestones. Perform all required checks after the final edit. Use run_verification alone, with a relative directory if needed. Report unavailable checks explicitly. After success do not repeat unchanged checks or wrap them in shell commands.";
export const REVIEW = "Review: Check the actual results against the plan. Inspect files or use run_verification at workspace root for approved tests. Use handoff_to_executor for repairs. Cite current evidence for every required check. If a required subdirectory check is missing, send it to Executor or mark unverified. Call record_verification alone without any accompanying prose. Wait for acceptance, then give one non-empty final response with results, omissions and limitations.";
export const SOLO = "Single model: Answer questions directly. For changes, implement and verify with run_verification, then call record_verification with current evidence IDs before answering. Return blockers to Planner.";
const REPLAN = "Planner: Resolve the reported issue against the latest user instructions. Preserve all still-applicable constraints and checks. Reconcile changed requirements against existing boundaries and the observed work, without assuming the prior plan was implemented. Send a concise delta via handoff_to_executor, or call decide_progress with action review if complete. Never write a final report after implementation.";
const CHECK = "Planner checkpoint: Call decide_progress once. Choose continue for remaining work, review for a completed task, or replan for a real conflict. Do not read files, emit a report or repeat the plan.";
const REPORT = "Executor: Stop running checks. Call handoff_to_planner alone now. Use completed if done, progress with specific remaining tasks if unfinished, or report blockers. Observed output alone is not proof of success.";

export function createWorkflow({ maxHandoffs = Number.MAX_SAFE_INTEGER, maxConsecutiveFailures = 2,
  checkpointInterval = 12, maxRevisions = 3, solo = false } = {}) {
  for (const [key, value] of Object.entries({ maxHandoffs, maxConsecutiveFailures, checkpointInterval, maxRevisions })) {
    if (!Number.isSafeInteger(value) || value < (key === "maxHandoffs" ? 0 : 1)) throw new RangeError(key);
  }

  let phase = "idle", pending, records, handoffs, revisions, batches, failures, corrected, answered, startedWork, compact, lastPlan;
  let checking = false, reporting = false, contract, userChanged, planErrors;
  const active = () => ["plan", "execute", "review"].includes(phase);
  const record = reason => records.push(Object.freeze({ phase, reason }));
  function reset() {
    pending = null;
    records = [];
    handoffs = revisions = batches = failures = 0;
    answered = corrected = startedWork = compact = false;
    lastPlan = "";
    contract = mergePlan(null);
    userChanged = false;
  }
  reset();

  function move(target, reason) {
    phase = target;
    if (target !== "plan" && target !== "blocked") userChanged = false;
    planErrors = 0;
    reporting = false;
    checking = reason === "progress-check" || reason === "milestone";
    if ((target === "plan" && !checking) || target === "review") compact = false;
    pending = null;
    corrected = answered = false;
    failures = batches = 0;
    record(reason);
  }

  function block(reason, notice) {
    move("blocked", reason);
    return { continue: false, ...(notice && { notice }) };
  }

  function transition(target, reason, instruction, revision = false) {
    if (handoffs >= maxHandoffs) return block("handoff-limit");
    if (revision && revisions >= maxRevisions) return block("revision-limit", "已达返工上限，请检查最近的失败记录后再继续。");
    if (revision) revisions++;
    handoffs++;
    if (target === "execute") startedWork = true;
    move(target, reason);
    return { continue: true, instruction };
  }

  function correct(reason, instruction) {
    if (corrected) return { ...block(reason, "编排已暂停，模型未能提交有效的验收记录或最终答复。"), suppressResponse: true };
    corrected = true;
    record(phase + "-correction");
    return { continue: true, instruction, suppressResponse: true };
  }

  return Object.freeze({
    get phase() { return phase; },
    get checkpointInterval() { return checkpointInterval; },
    get solo() { return compact && phase === "execute"; },
    get checking() { return checking; },
    get reporting() { return reporting; },
    get canDecide() { return phase === "plan" && (checking || startedWork); },
    get pending() { return pending; },
    get records() { return Object.freeze(records.slice()); },
    get contract() { return contract; },
    get userChanged() { return userChanged; },
    get checkpoint() { return { phase, lastPlan, revisions, handoffs, batches, startedWork, contract, userChanged }; },
    get instruction() {
      if (checking) return CHECK;
      if (phase === "plan") return startedWork ? REPLAN : PLANNER;
      if (phase === "execute") return compact ? SOLO : reporting ? REPORT : EXECUTOR;
      return phase === "review" ? REVIEW : "";
    },

    start(resume) {
      if (active()) return;
      reset();
      compact = solo && !resume;
      if (resume) {
        lastPlan = resume.lastPlan;
        contract = mergePlan(null, resume.contract);
        userChanged = resume.userChanged === true;
        startedWork = resume.startedWork;
        revisions = resume.revisions;
        handoffs = resume.handoffs;
      }
      move(compact ? "execute" : "plan", resume ? "resumed" : "started");
    },
    suspend() { if (active()) move("blocked", "suspended"); },
    stop() { if (phase !== "idle") move("idle", "stopped"); },
    fail() { if (phase !== "blocked") move("blocked", "failed"); },
    settle() {
      if (active()) move(answered ? "done" : "blocked", answered ? "completed" : "failed");
    },
    decideProgress({ action, summary } = {}) {
      if (phase !== "plan" || pending || !text(summary) || !["continue", "review", "replan"].includes(action)) return false;
      if (!checking && !(startedWork && action === "review")) return false;
      pending = Object.freeze({ decision: action, summary: text(summary) });
      return true;
    },
    handoffToExecutor(args = {}, report) {
      if (checking || (phase !== "plan" && phase !== "review") || pending) return false;
      const next = mergePlan(contract, args, phase === "plan" && userChanged, report);
      if (!next) return false;
      const { goal, plan, verification, escalateWhen } = args;
      pending = Object.freeze({ phase: "execute", reason: "implementation", contract: next,
        summary: details({ Goal: goal, Plan: plan, Verification: verification, "Escalate when": escalateWhen }) });
      return true;
    },
    handoffToPlanner({ reason, summary, changedFiles, blockers } = {}) {
      if (phase !== "execute" || pending) return false;
      pending = Object.freeze({ phase: reason === "completed" && !text(blockers) ? "review" : "plan",
        reason: reason === "progress" && text(blockers) ? "blocked" : text(reason) || "executor-return", summary: details({ Summary: summary, "Changed files": changedFiles, Blockers: blockers }) });
      return true;
    },

    finishTurn({ outcome, hasTools = false, failedTools = 0, hasFinalText = false, pendingUser = false, truncated = false,
      guide = "none", invalidHandoff = false, repeatedVerification = false, repeatedSuccess = false, verified = false, planConflict = false, verdict, dirty = false, didWork = hasTools } = {}) {
      if (!active()) return { continue: false };
      answered = false;
      if (outcome === "error" || (outcome === "completed" && truncated && !hasTools)) {
        pending = null;
        return { continue: false };
      }
      if (outcome !== "completed") {
        move(outcome === "aborted" ? "idle" : "blocked", outcome === "aborted" ? "stopped" : "turn-failed");
        return { continue: false };
      }
      if (compact && dirty) startedWork = true;
      if (guide === "replan") {
        userChanged = true;
        failures = planErrors = 0;
        pending = null;
        if (phase === "plan") {
          if (checking) move("plan", "user-change");
          return { continue: true, instruction: "Planner: Reconcile the new request before any handoff.", ...(!hasTools && { suppressResponse: true }) };
        }
        return transition("plan", "user-change", REPLAN);
      }
      if (phase === "execute" && planConflict && pending?.reason !== "plan_conflict") {
        return transition("plan", "plan-conflict", "Planner: Resolve the contradictory requirements identified by Executor before allowing changes.", true);
      }
      if (phase === "execute" && repeatedVerification) {
        return transition("plan", "verification-failed", REPLAN + " The same verification failed repeatedly, inspect its results.", true);
      }
      if (checking || pending?.decision) {
        const decision = hasTools && !failedTools ? pending?.decision : undefined;
        const note = decision ? "Checkpoint: " + pending.summary : "Checkpoint decision missing. Inspect remaining work and report status.";
        if (decision === "replan") {
          move("plan", "checkpoint-replan");
          return { continue: true, instruction: note };
        }
        if (decision === "review") return transition("review", "ready-for-review", note);
        if (checking) return { ...transition("execute", "resume-execution", note), ...(!hasTools && { suppressResponse: true }) };
        pending = null;
      }
      if (pending) {
        if (!hasTools) return { ...block("missing-tool-batch"), suppressResponse: true };
        const { phase: target, reason, summary, contract: next } = pending;
        if (target === "execute") {
          const turn = transition(target, "handoff-to-executor", [EXECUTOR, summary].filter(Boolean).join("\n"), phase === "review");
          if (turn.continue) { lastPlan = summary; contract = next; }
          return turn;
        }
        const conflict = target === "review" && failedTools > 0
          ? "Completion is unverified: the same tool batch contains failed results. Inspect them before accepting the work." : "";
        const progress = reason === "progress" && !failedTools && !failures && (batches > 0 || didWork);
        const instruction = [progress ? CHECK : target === "plan" ? REPLAN : REVIEW, conflict, "Reason: " + reason, summary].filter(Boolean).join("\n");
        return transition(target, progress ? "milestone" : "handoff-to-planner", instruction, target === "plan" && !progress);
      }

      if (reporting) {
        return { ...transition("plan", "progress-check", CHECK), ...(!hasTools && { suppressResponse: true }) };
      }
      // A rejected plan has not executed any project tools. Give the model two
      // corrections without consuming the budget for actual tool failures.
      if (invalidHandoff && hasTools && failedTools && (phase === "plan" || phase === "review")) {
        if (++planErrors > 2) return block("invalid-handoff", "本阶段交接参数已三次未通过校验，编排已暂停。发送“恢复编排”可按原约束重新规划。");
        return { continue: true, instruction: "Correct the rejected handoff_to_executor arguments and retry once. Send only new constraints and checks. Do not drop existing requirements." };
      }
      failures = hasTools && failedTools > 0 ? failures + 1 : 0;
      if (failures >= maxConsecutiveFailures) {
        if (phase === "execute") return transition("plan", "tool-failures",
          "Planner: Control has already returned to you after repeated Executor tool failures. Inspect them, revise the plan and use handoff_to_executor.", true);
        return block("tool-failures");
      }
      if (phase === "execute" && didWork && !failedTools) {
        batches++;
        if (!compact && (repeatedSuccess || (verified && batches >= checkpointInterval))) {
          reporting = true;
          record("report-required");
          return { continue: true, instruction: REPORT };
        }
        if (batches >= checkpointInterval || repeatedSuccess) return transition("plan", "progress-check", CHECK);
      }
      if (hasTools || pendingUser || guide !== "none") return { continue: true };
      if (phase === "execute" && !compact) return transition("review", "executor-finished", REVIEW);
      if (phase === "plan" && startedWork) return { ...transition("review", "planner-finished", REVIEW), suppressResponse: true };
      if ((phase === "review" || (compact && dirty)) && !verdict) {
        return correct("missing-verification", phase === "review" ? REVIEW : SOLO);
      }
      if (!hasFinalText) return correct("empty-" + phase, phase === "review" ? REVIEW : this.instruction);
      answered = true;
      return { continue: false };
    },
  });
}
