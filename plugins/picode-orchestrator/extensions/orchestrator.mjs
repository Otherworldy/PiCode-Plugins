import { CONFIG_ENTRY, ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, isOrchestratorModel, parseConfiguration, resolvePhysicalModel } from "../src/config.mjs";
import { createActivity, activityState } from "../src/activity.mjs";
import { batchEvidence, checksSchema, resultsSchema } from "../src/verification.mjs";
import { createWorkflow } from "../src/workflow.mjs";

const DEFAULT_THINKING_LEVEL = "medium";
const TO_EXECUTOR = "handoff_to_executor";
const TO_PLANNER = "handoff_to_planner";
const HANDOFFS = new Set([TO_EXECUTOR, TO_PLANNER]);
// Package entry modules are loaded separately for each session. The SDK can replace a shared
// catalog route; bind all in-loop routing inputs to the originating run's own signal.
const RUNS = Symbol.for("picode-orchestrator.active-runs.v1");
const runs = globalThis[RUNS] ??= new WeakMap();
const instruction = "Orchestrator uses one conversation. Start as Planner: inspect read-only, then use handoff_to_executor with a short plan and observable checks when applicable. As Executor, implement and cite current tool results per check. As Review, judge the evidence, state what was not verified, request revisions or give the final answer. Follow the current stage; while orchestration is suspended, follow the active session mode instead.";

function readConfiguration(ctx) {
  const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === CONFIG_ENTRY && item.data?.providerId === ORCHESTRATOR_PROVIDER && item.data.modelId === ORCHESTRATOR_MODEL);
  try { return parseConfiguration(JSON.parse(entry?.data?.configuration ?? "null")); }
  catch { return null; }
}

function route(request, ctx) {
  const run = request.signal && runs.get(request.signal);
  if (!run && request.reason !== "direct") throw new Error("Orchestrator 配置未生效，请从模型菜单重新配置。");
  // 旁路请求已有成功响应时沿用它，否则按规划阶段选择模型。
  if (request.reason === "direct" && request.previous) {
    return { model: request.previous.model, thinkingLevel: request.previous.thinkingLevel ?? DEFAULT_THINKING_LEVEL };
  }
  const config = run?.configuration ?? readConfiguration(ctx);
  if (!config) throw new Error("Orchestrator 尚未配置，请先确认 Planner 和 Executor。");
  const phase = request.reason === "direct" ? "plan" : run.getPhase();
  if (phase === "blocked") throw new Error("Orchestrator 已暂停，请检查交接记录后重新发送。");
  const selection = phase === "execute" ? config.executor : phase === "review" ? config.review : config.planner;
  const observe = request.reason !== "direct" && ["plan", "execute", "review"].includes(phase);
  if (observe) run.onRoute(phase, request.reason);
  let model;
  try { model = resolvePhysicalModel(run?.registry ?? ctx.modelRegistry, selection); }
  catch (error) { if (observe) run.onRouteError(); throw error; }
  // Pi 的路由协议要求具体档位。默认值采用 Pi 会话的基线，Pi 再按实体模型能力限制有效值。
  return { model, thinkingLevel: selection.reasoningLevel ?? DEFAULT_THINKING_LEVEL };
}

function tool(name, label, description, properties, required, execute) {
  return {
    name, label, description, defaultActive: false,
    parameters: { type: "object", properties, required, additionalProperties: false },
    async execute(id, args) {
      const accepted = execute(args, id);
      const text = accepted ? "交接已登记，将在当前工具批次结束后生效。" : "未登记交接：请检查当前阶段、已有交接及验收参数（V1…V999，编号不可重复）。";
      return { content: [{ type: "text", text }], details: { accepted } };
    },
  };
}

export default function orchestrator(pi) {
  const gui = pi.gui;
  if (!gui) return;
  let workflow = createWorkflow();
  let configuration;
  let signal;
  let paused = false;
  let activity = createActivity();
  const inPlanMode = () => gui.getActiveMode()?.modeId === "plan";
  const publish = () => {
    const phase = paused ? "paused" : workflow.phase;
    activity.phase(phase);
    gui.publishState("orchestrator-activity", activityState(phase, workflow, activity));
  };

  // Hosts without the tool loadout API keep the session's own tool set untouched.
  const loadoutAvailable = () => typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function";

  const handoffForPhase = () => {
    if (!configuration || paused) return undefined;
    if (workflow.phase === "execute") return TO_PLANNER;
    if (workflow.phase === "plan" || workflow.phase === "review") return TO_EXECUTOR;
  };

  function setStageTools() {
    if (!loadoutAvailable()) return;
    const current = pi.getActiveTools();
    const wanted = handoffForPhase();
    if ([...HANDOFFS].every((name) => current.includes(name) === (name === wanted))) return;
    const ordinary = current.filter((name) => !HANDOFFS.has(name));
    pi.setActiveTools(wanted ? [...ordinary, wanted] : ordinary);
  }

  // The GUI notifies mode owners only. Observe the authoritative mode at run boundaries.
  // Once suspended, this run never resumes the old implementation, even if /plan exits.
  function getPhase() {
    if (configuration && !paused && inPlanMode()) {
      paused = true;
      workflow.stop();
      setStageTools();
      publish();
    }
    return paused ? "paused" : workflow.phase;
  }

  function releaseRun() {
    if (signal) runs.delete(signal);
    signal = undefined;
    configuration = undefined;
    setStageTools();
  }

  pi.registerVirtualModel({ provider: ORCHESTRATOR_PROVIDER, id: ORCHESTRATOR_MODEL, name: "Orchestrator", route });
  const string = { type: "string", minLength: 1, maxLength: 6000 };
  const list = { type: "array", items: string, maxItems: 32 };
  pi.registerTool(tool(TO_EXECUTOR, "交接给 Executor", "将规划或验收要求的修订交给 Executor 实施并验证。", {
    goal: string, plan: string, verification: string, escalateWhen: string, checks: checksSchema, requireReview: { type: "boolean", description: "Legacy flag; Review is always required." },
  }, ["goal", "plan", "verification", "escalateWhen"], (args, id) => workflow.handoffToExecutor(args, id)));
  pi.registerTool(tool(TO_PLANNER, "回交给 Planner", "完成且无阻塞时交给 Review；验证失败、阻塞或需要决策时回到 Planner。", {
    reason: { type: "string", enum: ["completed", "verification_failed", "unexpected_interface", "design_choice", "blocked"] }, summary: string, changedFiles: list, blockers: list, results: resultsSchema,
  }, ["reason", "summary", "changedFiles"], (args, id) => workflow.handoffToPlanner(args, id)));

  pi.on("before_agent_start", (event, ctx) => {
    const hadActivity = paused || workflow.phase !== "idle";
    workflow.stop();
    paused = false;
    configuration = isOrchestratorModel(ctx.model) ? readConfiguration(ctx) : undefined;
    if (!configuration) { setStageTools(); if (hadActivity) publish(); return; }
    activity = createActivity();
    paused = inPlanMode();
    if (!paused) workflow.start();
    setStageTools();
    publish();
    if (!paused && event.systemPromptOptions?.sections) event.systemPromptOptions.sections.orchestrator = instruction;
  });
  pi.on("agent_start", (_event, ctx) => {
    if (!isOrchestratorModel(ctx.model) || !configuration || !ctx.signal) return;
    if (signal && signal !== ctx.signal) runs.delete(signal);
    signal = ctx.signal;
    runs.set(signal, { getPhase, configuration, registry: ctx.modelRegistry,
      onRoute(phase, reason) { activity.route(phase, reason); },
      onRouteError() { activity.finish("routeErrors"); },
    });
  });

  pi.on("context_with_system", (event, ctx) => {
    if (!configuration || !isOrchestratorModel(ctx.model)) return;
    if (!paused) {
      // Refs are convenience handles for models whose provider hides tool IDs. Project only
      // the latest batch rather than accumulating a second evidence transcript.
      const content = workflow.evidenceHint;
      if (content) return { messages: [...event.messages, { role: "custom", customType: "picode-orchestrator.evidence",
        display: false, timestamp: Date.now(), content }] };
      return;
    }
    // Mode can change after Pi snapshots the loadout but before route(). Remove only our
    // stale declarations from this outgoing projection, not from persisted history.
    const messages = event.messages.map((msg) => msg.role === "system" && msg.toolsAdded?.some((t) => HANDOFFS.has(t.name))
      ? { ...msg, toolsAdded: msg.toolsAdded.filter((t) => !HANDOFFS.has(t.name)) } : msg);
    messages.push({ role: "custom", customType: "picode-orchestrator.pause", display: false, timestamp: Date.now(),
      content: "Orchestrator is suspended for this run. Ignore earlier Orchestrator stage instructions and follow the current session mode." });
    return { messages };
  });
  pi.on("turn_end", (event, ctx) => {
    if (!configuration || !isOrchestratorModel(ctx.model)) return;
    const aborted = event.outcome === "aborted" || ctx.signal?.aborted;
    activity.finish(aborted ? "aborted" : event.outcome !== "completed" ? "failed" :
      event.message.stopReason === "length" ? "truncated" : "completed");
    if (getPhase() === "paused") return;
    if (aborted) { workflow.stop(); setStageTools(); publish(); return; }
    const previous = workflow.phase;
    const queued = workflow.pending;
    const receipts = queued?.callId ? event.toolResults.filter(r => r.toolCallId === queued.callId) : [];
    const result = workflow.finishTurn({
      handoffConfirmed: !queued?.callId || (receipts.length === 1 && receipts[0].role === "toolResult" &&
        receipts[0].toolName === handoffForPhase() && receipts[0].isError === false),
      outcome: event.outcome, hasTools: event.toolResults.length > 0, failedTools: event.toolResults.filter((item) => item.isError).length,
      evidence: workflow.hasChecks ? batchEvidence(event.message.content, event.toolResults) : [],
      truncated: event.message.stopReason === "length",
      hasFinalText: event.message.stopReason === "stop" && event.message.content.some((part) => part.type === "text" && part.text.trim()),
      pendingUser: event.context.pendingMessages.some((message) => message.role === "user"),
    });
    if (workflow.phase !== previous) setStageTools();
    publish();
    const entries = [...event.entries];
    if (result.suppressResponse && event.messageEntryId) entries.push({ type: "context_edit", targetId: event.messageEntryId, replacement: null });
    if (result.instruction) entries.push({ type: "custom_message", customType: "picode-orchestrator.stage", content: result.instruction, display: false });
    if (result.notice) pi.sendMessage({ customType: "picode-orchestrator.notice", content: result.notice, display: true }, { triggerTurn: false });
    return { entries, ...(result.continue ? { continue: true } : {}) };
  });
  pi.on("tool_call", (event, ctx) => {
    const phase = getPhase();
    if (HANDOFFS.has(event.toolName)) {
      if (!isOrchestratorModel(ctx.model) || event.toolName !== handoffForPhase() || event.parentToolCallId) {
        return { block: true, reason: "当前阶段不能调用此交接工具。", terminate: workflow.phase === "blocked" };
      }
      return;
    }
    if (configuration && isOrchestratorModel(ctx.model) && phase === "blocked") return { block: true, reason: "编排已暂停。", terminate: true };
  });
  pi.on("model_select", (event) => {
    if (isOrchestratorModel(event.model)) return;
    workflow.stop();
    paused = false;
    releaseRun();
    publish();
  });
  pi.on("agent_settled", (event) => {
    if (!configuration) return;
    if (event.aborted) { activity.finish("aborted"); workflow.stop(); }
    else workflow.settle();
    releaseRun();
    publish();
  });
  pi.on("session_tree", (event) => {
    if (event.oldLeafId === event.newLeafId || (!paused && !workflow.records.length)) return;
    // Capsule state is session-scoped. A previous branch's verdict must not appear
    // on the selected branch, even before its first new user message.
    releaseRun(); paused = false; workflow = createWorkflow(); activity = createActivity();
    publish();
  });
  pi.on("session_shutdown", releaseRun);
}
