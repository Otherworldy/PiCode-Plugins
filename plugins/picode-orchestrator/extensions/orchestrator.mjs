import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, isOrchestratorModel } from "../src/config.mjs";
import {
  ENTER_DESCRIPTION, ENTER_SCHEMA, ENTER_TOOL, EXIT_DESCRIPTION, EXIT_SCHEMA, EXIT_TOOL,
  withProtocolSection,
} from "../src/protocol.mjs";
import {
  boundaryPlan, deliverySummary, pluginRuntime, runtimeSupport,
} from "../src/runtime-api.mjs";
import { EXECUTION, PLANNING, createWorkflow } from "../src/workflow.mjs";
import {
  CHECKPOINT, account, configurationFor, configurationIssues, configurationProblem, formatMetrics,
  newMetrics, resolveRole, resumePoint, roleOf, snapshot,
} from "../src/runtime.mjs";

const HIDDEN = "picode-orchestrator.hidden-step";
const RESUME = /^(?:恢复编排|@orchestrator resume)$/i;

const text = value => typeof value === "string" ? value
  : Array.isArray(value) ? value.map(part => part?.text ?? "").join("\n") : "";
const clip = value => value.length > 6000 ? value.slice(0, 6000) + "…" : value;

function hiddenStep(step, body) {
  return { type: "custom_message", customType: HIDDEN, content: clip(body), display: false };
}

function phaseTool(name, label, description, parameters, run) {
  return {
    name, label, description, defaultActive: false, parameters,
    async execute(_id, args) {
      const result = run(args ?? {});
      if (!result.ok) return { content: [{ type: "text", text: result.error }], details: { accepted: false } };
      return { content: [{ type: "text", text: result.line }], details: { accepted: true }, terminate: true };
    },
  };
}

export default function orchestrator(pi) {
  const gui = pi.gui;
  const runtime = pluginRuntime(pi);
  const support = runtimeSupport(runtime);
  let workflow = createWorkflow();
  let metrics = newMetrics();
  let configuration, turnStarted, turnPhase, switched, reviewCommitted;
  // Which phase opener already reached the model, in either delivery path.
  let committedStep, emittedStep, proseHandedBack;
  let active = false;
  let lastLeaf;
  let disposers = [];

  const publish = () => gui?.publishState?.("orchestrator-activity", {
    phase: workflow.phase, since: workflow.since, cadence: workflow.cadence,
    forced: workflow.forced, plan: workflow.plan, records: workflow.records, metrics,
    instructions: support.instructions ? "system" : "inline",
    hostVersion: support.hostVersion,
  });
  const notice = content => pi.sendMessage({ customType: "picode-orchestrator.notice", content, display: true }, { triggerTurn: false });

  function setRunTools(on) {
    if (!pi.getActiveTools || !pi.setActiveTools) return;
    try {
      const current = pi.getActiveTools();
      const already = on
        ? current.includes(EXIT_TOOL) && current.includes(ENTER_TOOL)
        : !current.includes(EXIT_TOOL) && !current.includes(ENTER_TOOL);
      if (already) return;
      const kept = current.filter(name => name !== EXIT_TOOL && name !== ENTER_TOOL);
      pi.setActiveTools(on ? [...kept, EXIT_TOOL, ENTER_TOOL] : kept);
    } catch (error) {
      notice("Orchestrator 无法切换工具集：" + (error?.message ?? error));
    }
  }

  function releaseRun() {
    configuration = undefined;
    active = false;
    setRunTools(false);
  }

  // Boundary handler: one private record per boundary, carrying only the phase
  // marker and the instructions. Continue stays with the Pi hook so a host without
  // the runtime behaves exactly the same.
  function boundary(kind) {
    if (!support.instructions) return;
    disposers.push(runtime.onBoundary(kind, context => {
      if (!active) return undefined;
      const due = workflow.forced === "review";
      // The opener lives in the workflow, not in a hand-off flag: whichever handler
      // the host runs first, the boundary still sees the current step.
      const step = workflow.lastStep;
      const fresh = step && step.content !== committedStep;
      const view = {
        phase: workflow.phase,
        phaseStep: fresh ? step : null,
        reviewStep: due ? workflow.pendingStep() : null,
        // Only clear the slot when this run put something in it.
        reviewDue: due ? undefined : (reviewCommitted ? false : null),
      };
      const plan = boundaryPlan(context, view);
      if (!plan) return undefined;
      if (fresh) committedStep = step.content;
      reviewCommitted = due;
      return plan;
    }));
  }

  pi.registerCommand?.("orchestrator-stats", { description: "查看当前分支的最近一次编排用量", handler: async (_args, ctx) => {
    const sameBranch = lastLeaf && ctx.sessionManager.getBranch().some(entry => entry.id === lastLeaf);
    notice(formatMetrics(configuration || sameBranch ? metrics : null));
  } });

  pi.registerVirtualModel({
    provider: ORCHESTRATOR_PROVIDER, id: ORCHESTRATOR_MODEL, name: "Orchestrator",
    async route(request, ctx) {
      // The route is the first hook a headless run is guaranteed to hit, and it only
      // runs for this model, so an idle instance sets its run up here.
      if (!active) {
        configuration = configurationFor();
        if (configuration) {
          workflow = createWorkflow();
          metrics = newMetrics();
          active = true;
          committedStep = emittedStep = undefined;
          // A user message always opens a planning turn; only a continuation can
          // carry a phase across a restart.
          if (request.state && typeof request.state === "object" && request.reason !== "user") workflow.restore(request.state);
          else workflow.start();
          setRunTools(true);
          publish();
        }
      }
      const direct = request.reason === "direct";
      if (direct && request.previous) return { model: request.previous.model, thinkingLevel: request.previous.thinkingLevel ?? "medium" };
      if (!active && !direct) throw Error("没有活动的编排。若上次任务已暂停，请在原会话发送“恢复编排”。");
      const config = configurationFor();
      if (!config) throw Error("请先从模型弹窗配置 Orchestrator。");
      const issues = configurationIssues(ctx.modelRegistry, config);
      if (issues.length) throw Error(configurationProblem(issues));
      const phase = direct ? PLANNING : workflow.phase;
      const chosen = await resolveRole(ctx.modelRegistry, config, roleOf(phase));
      return direct ? chosen : { ...chosen, state: workflow.checkpoint() };
    },
  });

  pi.registerTool(phaseTool(EXIT_TOOL, "交接计划", EXIT_DESCRIPTION, EXIT_SCHEMA, args => {
    const result = workflow.exitPlan(args.plan);
    if (!result.ok) return result;
    switched = true;
    return { ...result, line: "Plan mode is off." };
  }));

  pi.registerTool(phaseTool(ENTER_TOOL, "交回 Planner", ENTER_DESCRIPTION, ENTER_SCHEMA, args => {
    const result = workflow.enterPlan(args.reason);
    if (!result.ok) return result;
    switched = true;
    return { ...result, line: "Plan mode is on." };
  }));

  // A host that emits before_agent_start can carry the prompt, which is what the
  // resume command needs; the route path covers headless runs.
  function beginRun(ctx, prompt) {
    const restorePoint = RESUME.test(prompt.trim()) ? resumePoint(ctx, configuration) : null;
    if (RESUME.test(prompt.trim()) && !restorePoint) {
      notice("当前分支没有与工作区、会话和模型配置匹配的未完成编排。");
      releaseRun();
      return false;
    }
    if (!active) { workflow = createWorkflow(); metrics = newMetrics(); }
    active = true;
    turnStarted = undefined;
    committedStep = emittedStep = undefined;
    if (restorePoint) workflow.restore(restorePoint);
    // A user message opens a planning turn, except while the execution model is
    // still working: that message interrupts it, and the planner answers only
    // after the execution model has handed back.
    else if (!(workflow.running && workflow.phase === EXECUTION && workflow.forced === "interruption")) workflow.start();
    setRunTools(true);
    publish();
    return true;
  }

  function configure(ctx) {
    configuration = isOrchestratorModel(ctx.model) ? configurationFor() : undefined;
    if (!configuration) { releaseRun(); publish(); return false; }
    const issues = ctx.modelRegistry ? configurationIssues(ctx.modelRegistry, configuration) : [];
    if (issues.length) {
      notice(configurationProblem(issues));
      releaseRun();
      publish();
      return false;
    }
    return true;
  }

  pi.on("before_agent_start", (event, ctx) => {
    switched = false;
    if (!configure(ctx)) return;
    beginRun(ctx, event.prompt ?? "");
  });

  pi.on("context_with_system", (event, ctx) => {
    // route() already set the run up; this hook only adds the phase protocol.
    if (!active) return;
    const messages = [...event.messages];
    const head = messages.findIndex(message => message.role === "system");
    if (head >= 0) messages[head] = withProtocolSection(messages[head], workflow.protocol);
    // With the runtime, the phase opener and the scheduled review are delivered as
    // instructions. Only the interruption step is decided at request time, because
    // it depends on a message that arrived after the last boundary.
    const step = support.instructions
      ? (workflow.forced === "interruption" ? workflow.pendingStep() : null)
      : workflow.pendingStep();
    if (step) messages.push({ role: "user", content: [{ type: "text", text: step }], timestamp: Date.now() });
    return { messages };
  });

  pi.on("turn_start", () => { turnStarted = Date.now(); turnPhase = workflow.phase; });

  // Counters and the review cadence belong to the message, not the turn boundary,
  // so they are settled before the host commits its boundary record.
  pi.on("message_end", ({ message }) => {
    if (!active || message.role !== "assistant" || turnPhase !== EXECUTION) return;
    if (workflow.phase !== EXECUTION) return;
    const prose = message.stopReason === "stop" && message.content.some(part => part.type === "text" && part.text.trim());
    if (prose) {
      const report = message.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim();
      if (workflow.closeUnreviewedTurn(report)) proseHandedBack = true;
      return;
    }
    workflow.finishExecutionTurn({});
  });

  pi.on("turn_end", (event, ctx) => {
    if (!active) return;
    const phase = workflow.phase;
    account(metrics[roleOf(turnPhase ?? phase)], event, Date.now() - (turnStarted ?? Date.now()));
    if (event.outcome === "aborted" || ctx.signal?.aborted) { workflow.stop(); releaseRun(); publish(); return; }
    const queued = (event.context.pendingMessages ?? []).some(message => message.role === "user");
    // The turn may have switched from planning to execution; the queued message
    // still belongs to the execution model's turn when that happened.
    const ranExecution = turnPhase === EXECUTION || switched;
    const step = workflow.lastStep;
    const fresh = step && step.content !== (support.instructions ? committedStep : emittedStep);
    let more = switched || proseHandedBack;
    switched = false;
    proseHandedBack = false;

    // Fallback path: without the runtime there is no boundary record, so the
    // opener is persisted here as a hidden message.
    const entries = [];
    if (fresh && !support.instructions) {
      entries.push(hiddenStep(step.step, step.content));
      emittedStep = step.content;
    }
    // The runtime reports consumed inputs, so only a host without them needs the
    // queued-message heuristic.
    if (queued && !support.inputs && ranExecution && workflow.phase === EXECUTION) {
      workflow.forceInterruption();
    }
    if (proseHandedBack || workflow.forced) more = true;

    publish();
    entries.push({ type: "custom", customType: CHECKPOINT, data: snapshot(ctx, configuration, workflow) });
    return { entries, ...(more ? { continue: true } : {}) };
  });

  pi.on("tool_call", (event, ctx) => {
    if (!active) return;
    const refusal = workflow.refusal(event.toolName, event.input);
    if (refusal) return { block: true, reason: refusal };
  });

  pi.on("model_select", event => {
    if (isOrchestratorModel(event.model)) return;
    workflow.stop();
    releaseRun();
    publish();
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!active) return;
    if (event.aborted) workflow.stop();
    else workflow.settle();
    lastLeaf = ctx.sessionManager.getLeafId?.();
    releaseRun();
    publish();
  });

  pi.on("session_shutdown", () => {
    releaseRun();
    for (const off of disposers.splice(0)) { try { off(); } catch { /* the binding may already be gone */ } }
  });

  if (runtime) {
    boundary("turn_end");
    if (support.inputs) {
      disposers.push(runtime.on("input_consumed", event => {
        if (!active || !event.guided || event.delivery !== "steer") return;
        if (workflow.phase !== EXECUTION) return;
        workflow.forceInterruption();
        publish();
      }));
    }
    if (support.instructions) {
      disposers.push(runtime.on("instruction_delivery", event => {
        const message = deliverySummary(event);
        if (message) notice(message);
      }));
    }
  }
}
