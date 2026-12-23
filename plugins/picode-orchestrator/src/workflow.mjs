import {
  ENTER_TOOL, EXIT_TOOL, PLANNING_ROLE, REVIEW_CADENCE, PLANNER_PROTOCOL, EXECUTOR_PROTOCOL,
  planHandoff, handbackNotice, reviewRequest, interruptionRequest, planGate, reviewGate,
} from "./protocol.mjs";
import { isMutatingTool } from "./policy.mjs";

export const PLANNING = "planning";
export const EXECUTION = "execution";

// A phase is one turn. Planning turns run on the planning model, execution
// turns on the execution model, and the two tools are the only way across.
export const EXIT_ONLY_IN_PLANNING = `${EXIT_TOOL} is only available in plan mode; hand back with ${ENTER_TOOL} first.`;
export const ENTER_ONLY_IN_EXECUTION = `${ENTER_TOOL} is only available in an execution turn; end the plan with ${EXIT_TOOL} first.`;
export const PLAN_EMPTY = "plan must not be empty: it is the plan the execution model carries out";
export const REASON_EMPTY = "reason must not be empty: it is the report the planning model reviews";

const RECORDS = 40;

export function createWorkflow(options = {}) {
  const cadence = options.cadence ?? REVIEW_CADENCE;
  let phase = PLANNING;
  let plan = "";
  let since = 0;
  let forced = null;
  let running = false;
  let handedBack = false;
  let exited = false;
  let lastStep = null;
  const records = [];

  function record(event, detail) {
    records.push({ phase, event, since, detail });
    if (records.length > RECORDS) records.splice(0, records.length - RECORDS);
  }

  // A user message opens a planning turn whatever phase the last turn ended in.
  function openPlanningTurn() {
    phase = PLANNING;
    forced = null;
    handedBack = false;
    exited = false;
    record("user-turn");
  }

  function start() {
    running = true;
    openPlanningTurn();
  }

  function stop() {
    running = false;
    forced = null;
  }

  function settle() {
    running = false;
  }

  function exitPlan(nextPlan) {
    if (phase !== PLANNING) return { ok: false, error: EXIT_ONLY_IN_PLANNING };
    if (typeof nextPlan !== "string" || !nextPlan.trim()) return { ok: false, error: PLAN_EMPTY };
    phase = EXECUTION;
    plan = nextPlan;
    since = 0;
    forced = null;
    exited = true;
    handedBack = false;
    record("exit-plan", String(nextPlan.length));
    lastStep = { step: "plan_mode_handoff", content: planHandoff(nextPlan) };
    return { ok: true, phase, notice: lastStep.content };
  }

  function enterPlan(reason) {
    if (phase !== EXECUTION) return { ok: false, error: ENTER_ONLY_IN_EXECUTION };
    if (typeof reason !== "string" || !reason.trim()) return { ok: false, error: REASON_EMPTY };
    phase = PLANNING;
    forced = null;
    handedBack = true;
    record("enter-plan", String(reason.length));
    lastStep = { step: "plan_mode_handback", content: handbackNotice(reason) };
    return { ok: true, phase, notice: lastStep.content };
  }

  // Called once per completed execution turn. Returns the text of the hidden
  // step the next request must carry, if the plan review came due.
  function finishExecutionTurn({ pendingUser = false } = {}) {
    if (phase !== EXECUTION) return { since, forced };
    since += 1;
    if (pendingUser) forced = "interruption";
    else if (since % cadence === 0) forced = "review";
    if (forced) record("review-due", forced);
    return { since, forced };
  }

  // A user message that arrived while the execution model was working: the next
  // execution request must hand back instead of acting on it.
  function forceInterruption() {
    if (phase !== EXECUTION) return null;
    forced = "interruption";
    record("review-due", "interruption");
    return forced;
  }

  // An execution turn that stops with prose instead of handing back leaves the
  // plan unreviewed; treat its last message as the report.
  function closeUnreviewedTurn(report) {
    if (phase !== EXECUTION) return null;
    phase = PLANNING;
    forced = null;
    handedBack = true;
    record("auto-handback", String(report.length));
    lastStep = { step: "plan_mode_handback", content: handbackNotice(report) };
    return lastStep.content;
  }

  function pendingStep() {
    if (phase !== EXECUTION || !forced) return null;
    return forced === "interruption" ? interruptionRequest() : reviewRequest(since);
  }

  // Returns a refusal when this call must not run, or null.
  function refusal(toolName, input) {
    if (forced) {
      return toolName === ENTER_TOOL ? null : reviewGate(toolName);
    }
    if (phase === PLANNING) {
      if (toolName === ENTER_TOOL) return ENTER_ONLY_IN_EXECUTION;
      if (isMutatingTool(toolName, input)) return planGate(toolName);
      return null;
    }
    if (toolName === EXIT_TOOL) return EXIT_ONLY_IN_PLANNING;
    return null;
  }

  return {
    get phase() { return phase; },
    get plan() { return plan; },
    get since() { return since; },
    get forced() { return forced; },
    get running() { return running; },
    get handedBack() { return handedBack; },
    get exited() { return exited; },
    get records() { return records; },
    get cadence() { return cadence; },
    get lastStep() { return lastStep; },
    get protocol() { return phase === EXECUTION ? EXECUTOR_PROTOCOL : PLANNER_PROTOCOL; },
    get planningRole() { return PLANNING_ROLE; },
    start, stop, settle, openPlanningTurn,
    exitPlan, enterPlan, finishExecutionTurn, closeUnreviewedTurn, forceInterruption,
    pendingStep, refusal,
    reset() { phase = PLANNING; plan = ""; since = 0; forced = null; running = false; handedBack = false; exited = false; lastStep = null; records.length = 0; },
    checkpoint() { return { phase, plan, since, forced, running }; },
    restore(saved) {
      phase = saved.phase === EXECUTION ? EXECUTION : PLANNING;
      plan = typeof saved.plan === "string" ? saved.plan : "";
      since = Number.isSafeInteger(saved.since) && saved.since >= 0 ? saved.since : 0;
      forced = saved.forced === "review" || saved.forced === "interruption" ? saved.forced : null;
      running = true;
      record("restore", phase);
    },
  };
}
