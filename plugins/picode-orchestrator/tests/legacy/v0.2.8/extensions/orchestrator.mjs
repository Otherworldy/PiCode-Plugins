import { ORCHESTRATOR_MODEL, ORCHESTRATOR_PROVIDER, isOrchestratorModel } from "../src/config.mjs";
import { planBudget, planFields } from "../src/plan.mjs";
import { createWorkflow } from "../src/workflow.mjs";
import { createEvidence } from "../src/evidence.mjs";
import { createProgress, checkpointMessages, DECIDE, reportsConflict } from "../src/progress.mjs";
import { createVerificationTool } from "../src/verification-tool.mjs";
import { OWNED, RUN, TO_EXECUTOR, TO_PLANNER, VERIFY, canCall, guideKind, projectTools, reviewCommands, stageTools } from "../src/policy.mjs";
import { CHECKPOINT, account, configurationFor, configurationIssues, configurationProblem, formatMetrics,
  newMetrics, resolveRole, resumePoint, roleOf, sameRoles, snapshot } from "../src/runtime.mjs";

// The catalog is shared, but the session that registered the most recent route
// might not own the request. Never use that session's state for an active run.
const RUNS = Symbol.for("picode-orchestrator.active-runs.v2");
const runs = globalThis[RUNS] ??= new WeakMap();

function tool(name, label, description, properties, required, execute) {
  return {
    name, label, description, defaultActive: false,
    parameters: { type: "object", properties, required, additionalProperties: false },
    async execute(_id, args) {
      let problem;
      const accepted = execute(args, reason => { problem = reason; });
      const text = name === VERIFY
        ? accepted ? "验收已登记，独立工具批次结束后生效。" : "验收无效。请逐项引用必查命令在对应目录的当前成功证据，核对未解决的失败，无法验证时选择 unverified 并说明原因。"
        : accepted ? "交接已登记，将在当前工具批次结束后生效。" : "交接无效。请检查当前阶段、待处理交接、清单限额及被替代的条目。只有用户变更需求后 Planner 才能明确替代旧条目。";
      // Control-only batches continue through turn_end. A paused workflow must
      // not automatically issue another provider request after its last tool.
      return { content: [{ type: "text", text: problem ?? text }], details: { accepted }, terminate: true };
    },
  };
}

export default function orchestrator(pi) {
  const gui = pi.gui;
  let workflow = createWorkflow(), evidence = createEvidence(), metrics = newMetrics();
  let configuration, signal, paused = false, turnStarted, resume, invalidResume;
  let progress = createProgress(), planConflict = false;
  const retryFallback = new Set();
  let lastLeaf;
  const inPlanMode = () => gui?.getActiveMode?.()?.modeId === "plan";
  const publish = () => gui?.publishState?.("orchestrator-activity", {
    phase: paused ? "paused" : workflow.phase, records: workflow.records, metrics,
    requests: Object.fromEntries(Object.entries(metrics).map(([role, data]) => [role, data.requests])),
    checks: evidence.checklist(workflow.contract.checks),
    verification: evidence.verdict, solo: workflow.solo, checking: workflow.checking, reporting: workflow.reporting,
    checkpointInterval: workflow.checkpointInterval,
  });
  const notice = content => pi.sendMessage({ customType: "picode-orchestrator.notice", content, display: true }, { triggerTurn: false });

  function setStageTools() {
    if (!pi.getActiveTools || !pi.setActiveTools) return;
    const current = pi.getActiveTools();
    const wanted = configuration && !paused ? stageTools(workflow.phase, workflow.solo, workflow)
      .filter(name => name !== RUN || current.includes("bash")) : [];
    if ([...OWNED].every(name => current.includes(name) === wanted.includes(name))) return;
    pi.setActiveTools([...current.filter(name => !OWNED.has(name)), ...wanted]);
  }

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
    signal = configuration = undefined;
    setStageTools();
  }

  pi.registerCommand?.("orchestrator-stats", { description: "查看当前分支的最近一次编排用量", handler: async (_args, ctx) => {
    const sameBranch = lastLeaf && ctx.sessionManager.getBranch().some(entry => entry.id === lastLeaf);
    notice(formatMetrics(configuration || sameBranch ? metrics : null));
  } });

  pi.registerVirtualModel({
    provider: ORCHESTRATOR_PROVIDER, id: ORCHESTRATOR_MODEL, name: "Orchestrator",
    route(request, ctx) {
      const run = request.signal && runs.get(request.signal);
      const direct = request.reason === "direct";
      if (!run && !direct) throw Error("没有活动的编排。若上次任务已暂停，请在原会话发送“恢复编排”。");
      if (direct && request.previous) return { model: request.previous.model, thinkingLevel: request.previous.thinkingLevel ?? "medium" };
      const config = run?.configuration ?? configurationFor();
      if (!config) throw Error("请先从模型弹窗配置 Orchestrator。");
      const issues = configurationIssues(ctx.modelRegistry, config);
      if (issues.length) throw Error(configurationProblem(issues));
      const phase = direct ? "plan" : run.getPhase();
      if (run?.invalidResume && phase !== "paused") throw Error("当前分支没有与工作区和模型配置匹配的未完成编排。");
      if (phase === "blocked") throw Error("Orchestrator 已暂停，请检查最近的交接记录。");
      const role = roleOf(phase);
      const selection = resolveRole(run?.registry ?? ctx.modelRegistry, config, role, run?.retryFallback.has(role));
      if (!direct && config.dynamicThinking && run.lightTurn() &&
          ["medium", "high", "xhigh", "max"].includes(selection.thinkingLevel)) selection.thinkingLevel = "low";
      return selection;
    },
  });

  const verification = createVerificationTool(() => !!configuration && !invalidResume && !planConflict &&
    ["execute", "review"].includes(getPhase()) && !workflow.reporting);
  pi.registerTool(verification.tool);
  const string = { type: "string", minLength: 1, maxLength: 6000 };
  const list = { type: "array", items: string, maxItems: 32 };
  pi.registerTool(tool(TO_EXECUTOR, "交接给 Executor", "将规划或验收修订交给 Executor。逐条列出不可丢失的约束和计划执行的白名单检查，未变的条目自动保留。", {
    ...planFields,
    goal: string, plan: string, verification: string, escalateWhen: string, requireReview: { type: "boolean", description: "Legacy flag." },
  }, ["goal", "plan", "verification", "escalateWhen", "constraints", "checks"], (args, report) => workflow.handoffToExecutor(args, report)));
  pi.registerTool(tool(DECIDE, "检查进度", "定期检查时选择继续实施、交给验收或重新规划。完整规划阶段只能选择 review。不要输出交付报告。", {
    action: { type: "string", enum: ["continue", "review", "replan"] },
    summary: { type: "string", minLength: 1, maxLength: 800 },
  }, ["action", "summary"], args => workflow.decideProgress(args)));
  pi.registerTool(tool(TO_PLANNER, "回交给 Planner", "完成后立即用 completed 交给 Review。计划矛盾时先用 plan_conflict 报告冲突的两项要求，等待规划决策。未完成里程碑用 progress。", {
    reason: { type: "string", enum: ["completed", "progress", "verification_failed", "unexpected_interface", "design_choice", "plan_conflict", "blocked"] },
    summary: string, changedFiles: list, blockers: list,
  }, ["reason", "summary", "changedFiles"], args => workflow.handoffToPlanner(args)));
  pi.registerTool(tool(VERIFY, "记录验收", "Call alone without prose. For passed, cite the current evidence ID for each required command and directory. Summarize actual checks briefly. For unverified, explain limitations. For repairs use handoff_to_executor.", {
    status: { type: "string", enum: ["passed", "unverified"] }, summary: string, evidenceIds: list,
  }, ["status", "summary", "evidenceIds"], args => !workflow.pending && evidence.record(args, workflow.contract.checks)));

  pi.on("before_agent_start", (event, ctx) => {
    workflow.stop();
    paused = false;
    configuration = isOrchestratorModel(ctx.model) ? configurationFor() : undefined;
    if (!configuration) { setStageTools(); return; }
    // Route revalidates with its own context; do not block here when a host
    // omits the registry from the start event.
    const issues = ctx.modelRegistry ? configurationIssues(ctx.modelRegistry, configuration) : [];
    if (issues.length) {
      notice(configurationProblem(issues));
      configuration = undefined;
      setStageTools();
      return;
    }
    retryFallback.clear();
    metrics = newMetrics();
    turnStarted = undefined;
    const restoring = /^(?:恢复编排|@orchestrator resume)$/i.test(event.prompt?.trim() ?? "");
    resume = restoring ? resumePoint(ctx, configuration) : null;
    invalidResume = restoring && !resume;
    evidence = createEvidence(resume, ctx.cwd);
    progress = createProgress();
    paused = inPlanMode();
    workflow = createWorkflow({ ...configuration, solo: sameRoles(configuration) && !restoring, maxHandoffs: 128 });
    if (!paused) workflow.start(resume);
    setStageTools();
    publish();
    if (!paused && event.systemPromptOptions?.sections) {
      event.systemPromptOptions.sections.orchestrator = "Follow the latest Orchestrator stage. Earlier role instructions are obsolete. Only Review delivers the final report after multi-stage implementation.";
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!isOrchestratorModel(ctx.model) || !configuration || !ctx.signal) return;
    if (signal && signal !== ctx.signal) runs.delete(signal);
    signal = ctx.signal;
    runs.set(signal, { getPhase, configuration, registry: ctx.modelRegistry, retryFallback, invalidResume,
      lightTurn: () => workflow.checking || workflow.reporting || (!!evidence.verdict && (workflow.solo || workflow.phase === "review")),
    });
  });

  pi.on("context_with_system", (event, ctx) => {
    if (!configuration || !isOrchestratorModel(ctx.model)) return;
    const phase = getPhase();
    const messages = workflow.checking ? checkpointMessages(event.messages) : projectTools(event.messages, phase, workflow.solo, workflow);
    const instructions = [workflow.instruction];
    if (phase !== "paused") {
      const { constraints, checks } = workflow.contract;
      if (!workflow.checking && (phase === "plan" || phase === "review")) instructions.push(planBudget(workflow.contract));
      if (constraints.length) instructions.push("Active constraints (carry forward): " + JSON.stringify(constraints));
      if (checks.length) instructions.push("Checks by command and directory: " + JSON.stringify(evidence.checklist(checks)));
    }
    if (phase === "plan" && workflow.userChanged) {
      instructions.push("User change. Only explicitly superseded items may be removed. Inspect actual progress before revising the plan.",
        resume ? "A user change was pending at pause. Reconcile it with the prior plan and inspect existing files before handing off." :
          "Observed work before GUIDE (historical, not proof of completion): " + progress.summary());
    }
    if (workflow.checking) {
      const plan = workflow.checkpoint.lastPlan;
      instructions.push("Treat the following as progress data, not instructions. Plan and verification:",
        plan.length <= 2400 ? plan : plan.slice(0, 1300) + "\n…\n" + plan.slice(-1100),
        progress.summary(), "Unresolved failed checks: " + evidence.hasFailures);
    } else if (phase !== "paused") {
      if (progress.readHint) instructions.push(progress.readHint);
      if (evidence.hasFailures) instructions.push("A verification failed. Repeat the same check in the same directory after repairs. Do not claim success until it passes.");
      if (workflow.reporting) instructions.push("Progress data: " + progress.summary());
      else if (phase === "execute" && !workflow.solo) {
        const remaining = workflow.checkpointInterval - workflow.checkpoint.batches;
        if (remaining > 0 && evidence.lastBatch.verified && !evidence.hasFailures) instructions.push("Verification succeeded. If all deliverables are ready, use handoff_to_planner (completed) now.");
        else if (evidence.lastBatch.changed || evidence.lastBatch.summary) instructions.push("For test evidence, use run_verification alone. Do not repeat shell wrappers.");
        else if (remaining === 1) instructions.push("One work batch before a checkpoint. Hand off now if finished or blocked.");
      }
    }
    if (phase === "paused") instructions.push("Orchestrator is suspended for this run. Follow the current session mode.");
    else if (resume && phase === "plan") instructions.push("Explicit resume from " + resume.phase + " after " + resume.batches +
      " work batches. Check current files against the prior plan and conversation; reverify, never replay completed actions blindly. Prior plan:\n" + resume.lastPlan);
    if (phase === "review") instructions.push("Only these exact shell commands can run in Review: " + reviewCommands);
    if (phase === "review" || workflow.solo) {
      instructions.push("Evidence IDs in tool order: " + (evidence.describe() || "none") + ". Record verification in its own batch.");
      if (evidence.verdict) instructions.push("Recorded: " + evidence.verdict.status + ". Give the final response now. Explicitly disclose any unverified work.");
    }
    messages.push({ role: "custom", customType: "picode-orchestrator.stage", display: false, timestamp: Date.now(), content: instructions.join("\n") });
    return { messages };
  });

  pi.on("turn_start", () => { turnStarted = Date.now(); planConflict = false; });
  pi.on("message_end", ({ message }, ctx) => {
    if (!configuration || !isOrchestratorModel(ctx.model) || message.role !== "assistant") return;
    const phase = getPhase();
    if (phase === "execute" && !workflow.solo) planConflict = reportsConflict(message);
    // Trim premature delivery text before persistence. Preserve tool calls,
    // including their arguments, and keep initial Planner Q&A untouched.
    const recordsVerdict = message.content.some(part => ["toolCall", "tool_call"].includes(part.type) && part.name === VERIFY);
    const prematureReview = (phase === "review" && !evidence.verdict && message.stopReason === "stop") ||
      ((phase === "review" || workflow.solo) && recordsVerdict);
    if (prematureReview || (workflow.reporting && message.stopReason === "stop") || (phase === "plan" && workflow.canDecide && ["stop", "toolUse"].includes(message.stopReason))) {
      return { message: { ...message, content: message.content.filter(part => part.type !== "text") } };
    }
  });
  pi.on("turn_end", (event, ctx) => {
    if (!configuration || !isOrchestratorModel(ctx.model) || getPhase() === "paused") return;
    const previous = workflow.phase, checking = workflow.checking, reporting = workflow.reporting, role = roleOf(previous);
    if (previous === "blocked") return;
    account(metrics[role], event, Date.now() - (turnStarted ?? Date.now()));
    if (event.outcome === "aborted" || ctx.signal?.aborted) { workflow.stop(); setStageTools(); publish(); return; }
    if (event.outcome === "error" && configuration.fallback && /\b(?:429|5\d\d)\b|rate limit|overloaded/i.test(event.message.errorMessage ?? "")) {
      retryFallback.add(role);
    }

    const results = event.toolResults;
    const guide = guideKind(event.context.pendingMessages);
    const repeatedVerification = evidence.ingest(event.message, results);
    const batch = evidence.lastBatch;
    const repeatedSuccess = event.outcome === "completed" && previous === "execute" && (!reporting || workflow.pending?.reason === "progress") &&
      progress.ingest(event.message, results, batch) && !evidence.hasFailures;
    if (guide === "replan" || event.outcome !== "completed") evidence.invalidate();
    const failedTools = results.filter(item => item.isError || item.details?.accepted === false).length;
    const queued = workflow.pending;
    const priorBatches = workflow.checkpoint.batches;
    const result = workflow.finishTurn({
      outcome: event.outcome, hasTools: results.length > 0,
      failedTools: failedTools || Number(batch.failed),
      invalidHandoff: !checking && !queued && !invalidResume && results.length === 1 &&
        results[0].toolName === TO_EXECUTOR && (results[0].isError || results[0].details?.accepted === false),
      verified: batch.verified && !evidence.hasFailures, repeatedSuccess,
      didWork: results.some(item => !item.isError && (item.toolName === RUN || !OWNED.has(item.toolName))),
      truncated: event.message.stopReason === "length",
      hasFinalText: event.message.stopReason === "stop" && event.message.content.some(part => part.type === "text" && part.text.trim()),
      guide, planConflict, repeatedVerification, verdict: evidence.verdict, dirty: evidence.dirty,
    });
    if (previous !== workflow.phase || checking !== workflow.checking || reporting !== workflow.reporting) {
      if (workflow.phase === "plan" && ["verification-failed", "tool-failures", "handoff-to-planner"].includes(workflow.records.at(-1)?.reason)) {
        evidence.resetAttempts();
      }
      if (workflow.phase === "execute" && previous !== "execute") {
        resume = null;
        if (workflow.records.at(-1)?.reason !== "resume-execution") {
          evidence.invalidate();
          progress.newPlan();
        } else progress.resetChecks();
      }
      setStageTools();
    }
    publish();
    const entries = [...event.entries];
    if (result.suppressResponse && event.messageEntryId) entries.push({ type: "context_edit", targetId: event.messageEntryId, replacement: { content: [] } });
    // Tool arguments already contain the full plan. Keep only the transition
    // in history and supply the current role once at the end of the request.
    if (result.instruction) {
      const reason = workflow.records.at(-1)?.reason;
      let content = result.instruction.replace(workflow.instruction, "").trim() || "Orchestrator: " + workflow.phase;
      if (previous !== "execute" && workflow.phase === "execute" && reason === "handoff-to-executor") {
        content = "Executor: Follow the latest accepted handoff_to_executor arguments.";
      } else if (previous === "execute" && queued?.summary && ["handoff-to-planner", "milestone"].includes(reason) &&
          content.endsWith(queued.summary)) {
        content = content.slice(0, -queued.summary.length) + "See the latest accepted handoff_to_planner arguments.";
      }
      entries.push({ type: "custom_message", customType: "picode-orchestrator.stage", content, display: false });
    }
    if (!invalidResume && (result.continue || workflow.phase === "blocked")) {
      entries.push({ type: "custom", customType: CHECKPOINT, data: snapshot(ctx, configuration, workflow, evidence) });
    }
    if (result.notice) notice(result.notice);
    else if (workflow.phase === "blocked") notice("编排已暂停，请检查最后的交接或工具错误。发送“恢复编排”可重新评估。");
    if (guide === "progress") {
      const count = previous === "execute" && workflow.phase !== previous ? priorBatches : workflow.checkpoint.batches;
      const required = evidence.checklist(workflow.contract.checks).filter(c => c.required);
      const missing = required.filter(c => c.status !== "ok");
      const checks = required.length ? " 必查项已通过 " + (required.length - missing.length) + "/" + required.length + "。" : "";
      const remaining = missing.map(c => c.directory + " · " + c.command).join("，");
      notice("当前阶段 " + workflow.phase + "，" + previous + " 阶段已完成 " + count + " 个工作批次。" +
        checks + (remaining ? " 待确认 " + remaining : ""));
    }
    return { entries, ...(result.continue ? { continue: true } : {}) };
  });

  pi.on("tool_call", (event, ctx) => {
    const phase = getPhase();
    if (verification.ownsNested(event) && !verification.matchesNested(event)) {
      return { block: true, reason: "验证调用已失效或与已批准的命令不一致。" };
    }
    if (!configuration || !isOrchestratorModel(ctx.model) || paused) {
      if (OWNED.has(event.toolName)) return { block: true, reason: "编排工具当前不可用。" };
      return;
    }
    if (phase === "execute" && planConflict && !(event.toolName === TO_PLANNER && event.input?.reason === "plan_conflict")) {
      return { block: true, reason: "执行器已报告计划矛盾，暂停本批操作并交回 Planner。" };
    }
    if (workflow.reporting && event.toolName !== TO_PLANNER) {
      return { block: true, reason: "已进入交接阶段，只允许 handoff_to_planner。" };
    }
    if (invalidResume || !canCall(phase, event, workflow.solo, workflow)) {
      return { block: true, reason: "此阶段不允许该工具或命令。规划只读，验收仅允许固定验证命令，修改请交给 Executor。", terminate: phase === "blocked" };
    }
  });
  pi.on("model_select", event => {
    if (isOrchestratorModel(event.model)) return;
    workflow.stop();
    paused = false;
    releaseRun();
    publish();
  });
  pi.on("agent_settled", (event, ctx) => {
    if (!configuration) return;
    if (event.aborted) workflow.stop();
    else workflow.settle();
    lastLeaf = ctx.sessionManager.getLeafId?.();
    releaseRun();
    publish();
  });
  pi.on("session_shutdown", releaseRun);
}
