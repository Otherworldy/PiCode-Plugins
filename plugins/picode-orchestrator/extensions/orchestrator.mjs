import { CONFIG_ENTRY, ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, isOrchestratorModel, parseConfiguration, resolvePhysicalModel } from "../src/config.mjs";
import { createWorkflow } from "../src/workflow.mjs";

const DEFAULT_THINKING_LEVEL = "medium";
const TO_EXECUTOR = "handoff_to_executor";
const TO_PLANNER = "handoff_to_planner";
const HANDOFFS = new Set([TO_EXECUTOR, TO_PLANNER]);
// Package entry modules are loaded separately for each session. The SDK can replace a shared
// catalog route; bind all in-loop routing inputs to the originating run's own signal.
const RUNS = Symbol.for("picode-orchestrator.active-runs.v1");
const runs = globalThis[RUNS] ??= new WeakMap();
const instruction = "Orchestrator: Plan and inspect read-only. Call handoff_to_executor with the goal, plan, verification and escalation conditions before implementation. Only the Review stage gives the final response after reviewing Executor's work.";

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
  if (request.reason !== "direct" && run.workflow.phase === "blocked") throw new Error("Orchestrator 已暂停，请检查交接记录后重新发送。");
  const phase = request.reason === "direct" ? "plan" : run?.workflow.phase;
  const selection = phase === "execute" ? config.executor : phase === "review" ? config.review : config.planner;
  const model = resolvePhysicalModel(run?.registry ?? ctx.modelRegistry, selection);
  // Pi 的路由协议要求具体档位。默认值采用 Pi 会话的基线，Pi 再按实体模型能力限制有效值。
  return { model, thinkingLevel: selection.reasoningLevel ?? DEFAULT_THINKING_LEVEL };
}

function tool(name, label, description, properties, required, execute) {
  return {
    name, label, description, defaultActive: false,
    parameters: { type: "object", properties, required, additionalProperties: false },
    async execute(_id, args) {
      const accepted = execute(args);
      const text = accepted ? "交接已登记，将在当前工具批次结束后生效。" : "当前阶段不允许此交接，或已有交接待处理。";
      return { content: [{ type: "text", text }], details: { accepted } };
    },
  };
}

export default function orchestrator(pi) {
  const gui = pi.gui;
  if (!gui) return;
  const workflow = createWorkflow();
  let configuration;
  let baseline;
  let signal;
  let seenUser = false;
  let requests = { planner: 0, executor: 0 };
  const inPlanMode = () => gui.getActiveMode()?.modeId === "plan";
  const publish = () => gui.publishState("orchestrator-activity", { phase: inPlanMode() ? "paused" : workflow.phase, records: workflow.records, requests });

  // Hosts without the tool loadout API keep the session's own tool set untouched.
  const loadoutAvailable = () => typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function";

  const handoffForPhase = () => {
    if (inPlanMode()) return undefined;
    if (workflow.phase === "execute") return TO_PLANNER;
    if (workflow.phase === "plan" || workflow.phase === "review") return TO_EXECUTOR;
  };

  function setStageTools() {
    if (!baseline || !loadoutAvailable()) return;
    const current = pi.getActiveTools();
    for (const name of current) if (!HANDOFFS.has(name)) baseline.add(name);
    const next = [...baseline];
    const handoff = handoffForPhase();
    if (handoff) next.push(handoff);
    if (current.length !== next.length || current.some((name) => !next.includes(name))) pi.setActiveTools(next);
  }

  function settle() {
    if (signal) runs.delete(signal);
    signal = undefined;
    if (baseline && loadoutAvailable()) {
      const restored = new Set([...baseline, ...pi.getActiveTools().filter((name) => !HANDOFFS.has(name))]);
      baseline = undefined;
      pi.setActiveTools([...restored]);
    }
  }

  pi.registerVirtualModel({ provider: ORCHESTRATOR_PROVIDER, id: ORCHESTRATOR_MODEL, name: "Orchestrator", route });
  const string = { type: "string", minLength: 1, maxLength: 6000 };
  const list = { type: "array", items: string, maxItems: 32 };
  pi.registerTool(tool(TO_EXECUTOR, "交接给 Executor", "将只读规划后的实施任务交给 Executor。", {
    goal: string, plan: string, verification: string, escalateWhen: string, requireReview: { type: "boolean" },
  }, ["goal", "plan", "verification", "escalateWhen", "requireReview"], (args) => workflow.handoffToExecutor({ ...args, requireReview: true })));
  pi.registerTool(tool(TO_PLANNER, "回交给 Planner", "提交修改、验证结果或阻塞原因供 Planner 验收。", {
    reason: { type: "string", enum: ["completed", "verification_failed", "unexpected_interface", "design_choice", "blocked"] }, summary: string, changedFiles: list, blockers: list,
  }, ["reason", "summary", "changedFiles"], (args) => workflow.handoffToPlanner(args)));

  pi.on("before_agent_start", (event, ctx) => {
    if (!isOrchestratorModel(ctx.model)) {
      if (loadoutAvailable()) {
        const active = pi.getActiveTools();
        const ordinary = active.filter((name) => !HANDOFFS.has(name));
        if (ordinary.length !== active.length) pi.setActiveTools(ordinary);
      }
      return;
    }
    configuration = readConfiguration(ctx);
    if (!configuration) return;
    workflow.stop();
    seenUser = false;
    requests = { planner: 0, executor: 0 };
    baseline = new Set((loadoutAvailable() ? pi.getActiveTools() : []).filter((name) => !HANDOFFS.has(name)));
    if (!inPlanMode()) workflow.start();
    setStageTools();
    publish();
    if (!inPlanMode() && event.systemPromptOptions?.sections) event.systemPromptOptions.sections.orchestrator = instruction;
  });
  pi.on("agent_start", (_event, ctx) => {
    if (!isOrchestratorModel(ctx.model) || !configuration || !ctx.signal) return;
    signal = ctx.signal;
    runs.set(signal, { workflow, configuration, registry: ctx.modelRegistry, publish });
  });
  pi.on("message_start", (event, ctx) => {
    if (!baseline || !isOrchestratorModel(ctx.model) || event.message.role !== "user") return;
    if (seenUser && !inPlanMode()) {
      workflow.stop();
      workflow.start();
      setStageTools();
      publish();
    }
    seenUser = true;
  });
  pi.on("turn_end", (event, ctx) => {
    if (!baseline || !isOrchestratorModel(ctx.model) || inPlanMode()) return;
    if (event.outcome === "aborted" || ctx.signal?.aborted) { workflow.stop(); publish(); return; }
    if (event.outcome !== "completed") return;
    const previous = workflow.phase;
    if (previous === "execute") requests.executor++;
    else requests.planner++;
    const result = workflow.finishTurn({ outcome: event.outcome, hasTools: event.toolResults.length > 0, failedTools: event.toolResults.filter((item) => item.isError).length });
    if (workflow.phase !== previous) setStageTools();
    publish();
    const entries = [...event.entries];
    if (result.suppressResponse && event.messageEntryId) entries.push({ type: "context_edit", targetId: event.messageEntryId, replacement: null });
    if (result.instruction) entries.push({ type: "custom_message", customType: "picode-orchestrator.stage", content: result.instruction, display: false });
    return { entries, continue: result.continue };
  });
  pi.on("tool_call", (event, ctx) => {
    if (HANDOFFS.has(event.toolName)) {
      if (!isOrchestratorModel(ctx.model) || event.toolName !== handoffForPhase() || event.parentToolCallId) {
        return { block: true, reason: "当前阶段不能调用此交接工具。", terminate: workflow.phase === "blocked" };
      }
      return;
    }
    if (!baseline || !isOrchestratorModel(ctx.model) || inPlanMode()) return;
    if (workflow.phase === "blocked") return { block: true, reason: "编排已暂停。", terminate: true };
  });
  pi.on("model_select", (event) => {
    if (isOrchestratorModel(event.model)) return;
    workflow.stop();
    settle();
    publish();
  });
  pi.on("agent_settled", (event) => {
    if (!baseline) return;
    if (event.aborted) workflow.stop();
    else if (["plan", "execute", "review"].includes(workflow.phase)) workflow.fail();
    settle();
    publish();
  });
  gui.onModeChange?.(() => {
    if (inPlanMode()) { workflow.stop(); setStageTools(); publish(); }
  });
  pi.on("session_shutdown", settle);
}
