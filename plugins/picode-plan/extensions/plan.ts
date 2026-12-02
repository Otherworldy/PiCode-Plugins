import { getPluginGui } from "@picode/plugin-sdk";
import { Type } from "@sinclair/typebox";
import {
  PLAN_ENTRY_TYPE,
  PLAN_MODE_ID,
  PLAN_MODE_SYSTEM_PROMPT,
  PLAN_PROGRESS_SURFACE_ID,
  PLAN_REVIEW_SURFACE_ID,
  PLAN_TODO_DRAWER_SURFACE_ID,
  approvePlan,
  buildApprovalMessage,
  buildChangesRequestedMessage,
  buildPlanProgressState,
  buildPlanReviewState,
  buildPlanTodoDrawerState,
  canApprovePlan,
  canDismissPlan,
  canRequestPlanChanges,
  createInitialPlanState,
  dismissPlan,
  requestPlanChanges,
  restorePlanStateFromBranch,
  serializePlanEntry,
  submitPlan,
  updatePlanProgress,
} from "../src/plan-state.mjs";

const StepStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
]);

const StepInputSchema = Type.Object({
  id: Type.Optional(Type.String({ description: "Optional stable step identifier" })),
  title: Type.String({ description: "Concise human-readable step title" }),
  status: Type.Optional(StepStatusSchema),
});

const PLAN_TOOL_NAMES = new Set(["plan_submit", "plan_progress"]);

export function createPlanExtension() {
  return function planExtension(pi: any) {
    const gui = getPluginGui(pi);
    let state = createInitialPlanState(gui?.sessionId);
    let restoredFromSession = false;
    let lastToolSyncSignature = "";
    // 标记本轮已提交计划，用于拦截同轮内排队跟在 plan_submit 之后的额外工具调用
    let submittedThisTurn = false;

    const isOwnPlanMode = (active: { pluginId?: string; modeId?: string } | null | undefined): boolean => {
      if (!active || active.modeId !== PLAN_MODE_ID) return false;
      if (!gui?.pluginId) return true;
      return active.pluginId === gui.pluginId;
    };

    let modeActive = isOwnPlanMode(gui?.getActiveMode?.());

    // Tools stay registered for the session but only reach the model while the plan workflow
    // needs them: both in Plan mode, and plan_progress alone while an approved plan is executed.
    const planToolNamesForState = (): string[] => {
      if (modeActive) return ["plan_submit", "plan_progress"];
      const implementingApprovedPlan =
        state.status === "approved" && state.steps.some((step: { status?: string }) => step.status !== "completed");
      return implementingApprovedPlan ? ["plan_progress"] : [];
    };

    const syncPlanTools = () => {
      if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
      const current = pi.getActiveTools();
      if (!Array.isArray(current)) return;
      const desired = planToolNamesForState();
      // An empty list is a valid loadout (every tool disabled), not proof that the host is still
      // resolving it, so keep syncing: outside Plan mode it is a no-op, inside Plan mode the plan
      // tools must still be offered or the workflow has no way to start.
      const signature = `${current.join("\u0000")}|${desired.join("\u0000")}`;
      if (signature === lastToolSyncSignature) return;
      const next = [...current.filter((name: string) => !PLAN_TOOL_NAMES.has(name)), ...desired];
      if (next.length === current.length && next.every((name, index) => name === current[index])) {
        lastToolSyncSignature = signature;
        return;
      }
      try {
        pi.setActiveTools(next);
      } catch {
        // Keep the last signature untouched so a later turn retries the write.
        return;
      }
      lastToolSyncSignature = signature;
    };

    const publishAll = () => {
      if (!gui) return;
      gui.publishState(PLAN_REVIEW_SURFACE_ID, buildPlanReviewState(state, { modeActive }));
      gui.publishState(PLAN_PROGRESS_SURFACE_ID, buildPlanProgressState(state));
      gui.publishState(PLAN_TODO_DRAWER_SURFACE_ID, buildPlanTodoDrawerState(state));
    };

    const persist = () => {
      pi.appendEntry?.(PLAN_ENTRY_TYPE, serializePlanEntry(state));
    };

    const refreshModeActive = () => {
      if (typeof gui?.getActiveMode !== "function") return;
      const next = isOwnPlanMode(gui.getActiveMode());
      if (next === modeActive) return;
      modeActive = next;
      publishAll();
    };

    const restoreFromContext = (ctx: any, force = false) => {
      if (restoredFromSession && !force) return;
      const branch = ctx?.sessionManager?.getBranch?.();
      if (!Array.isArray(branch)) return;
      const sessionId = ctx.sessionManager.getSessionId?.() || gui?.sessionId || "";
      const restored = restorePlanStateFromBranch(branch, sessionId, {
        allowLegacy: !ctx.sessionManager.getHeader?.()?.parentSession,
      });
      restoredFromSession = true;
      // 回退到不含计划的分支时，不能沿用旧分支的计划或待审锁。
      if (state.status === "pending" && restored?.status !== "pending") {
        gui?.settleReviewHold(PLAN_REVIEW_SURFACE_ID);
      }
      state = restored ?? createInitialPlanState(sessionId);
      publishAll();
    };

    if (gui) {
      const isCurrentReview = (params: any) => params?.planId === state.planId;

      gui.onModeChange((active: boolean, modeId: string | null) => {
        modeActive = Boolean(active && modeId === PLAN_MODE_ID);
        publishAll();
        syncPlanTools();
        submittedThisTurn = false;
        if (!modeActive && state.status === "pending") {
          // 外部手动退出计划模式时释放审阅挂起，避免会话保持阻塞
          gui.settleReviewHold(PLAN_REVIEW_SURFACE_ID);
        }
      });

      gui.onCall("approve", async (params: any) => {
        if (!isCurrentReview(params) || !canApprovePlan(state, params?.revision)) {
          return {
            ok: false,
            alreadySettled: true,
            status: state.status,
            revision: state.revision,
          };
        }
        const notes = typeof params?.notes === "string" ? params.notes : "";
        // 同步更新状态，防止双击或桌面/手机双端并发批准重复发送用户消息
        const approvedState = approvePlan(state, notes);
        state = approvedState;
        submittedThisTurn = false;
        persist();
        publishAll();
        gui.settleReviewHold(PLAN_REVIEW_SURFACE_ID);
        const exitedPlanMode = await gui.requestModeChange(null);
        if (exitedPlanMode) {
          modeActive = false;
          publishAll();
        }
        // Keep plan_progress reachable for the implementation even if the host does not echo onModeChange.
        syncPlanTools();
        pi.sendUserMessage?.(buildApprovalMessage(approvedState, notes));
        return {
          ok: true,
          status: approvedState.status,
          revision: approvedState.revision,
          exitedPlanMode,
        };
      });

      gui.onCall("requestChanges", async (params: any) => {
        if (!isCurrentReview(params) || !canRequestPlanChanges(state, params?.revision)) {
          return {
            ok: false,
            alreadySettled: true,
            status: state.status,
            revision: state.revision,
          };
        }
        const feedbackMarkdown = typeof params?.feedbackMarkdown === "string" ? params.feedbackMarkdown : "";
        const annotationCount = typeof params?.annotationCount === "number" ? params.annotationCount : 0;
        if (!feedbackMarkdown.trim()) {
          return { ok: false, error: "feedbackMarkdown is required" };
        }
        const nextState = requestPlanChanges(state, feedbackMarkdown);
        state = nextState;
        submittedThisTurn = false;
        persist();
        publishAll();
        gui.settleReviewHold(PLAN_REVIEW_SURFACE_ID);
        pi.sendUserMessage?.(buildChangesRequestedMessage(nextState, feedbackMarkdown, annotationCount));
        return {
          ok: true,
          status: nextState.status,
          revision: nextState.revision,
        };
      });

      gui.onCall("dismiss", async (params: any) => {
        if (!isCurrentReview(params)) return { ok: false, alreadySettled: true };
        if (!canDismissPlan(state, params?.revision)) {
          // 仅当当前并非待审状态时安全释放 review hold，避免过期 revision 误解除新版本的挂起
          if (state.status !== "pending") {
            gui.settleReviewHold(PLAN_REVIEW_SURFACE_ID);
          }
          return {
            ok: true,
            alreadySettled: true,
            status: state.status,
            revision: state.revision,
          };
        }
        state = dismissPlan(state);
        submittedThisTurn = false;
        persist();
        publishAll();
        gui.settleReviewHold(PLAN_REVIEW_SURFACE_ID);
        return {
          ok: true,
          status: state.status,
          revision: state.revision,
        };
      });
    }

    const restoreCurrentBranch = (_event: any, ctx: any) => {
      submittedThisTurn = false;
      restoreFromContext(ctx, true);
      refreshModeActive();
      syncPlanTools();
    };
    pi.on?.("session_start", restoreCurrentBranch);
    pi.on?.("session_tree", restoreCurrentBranch);

    pi.on?.("before_agent_start", (event: any, ctx: any) => {
      submittedThisTurn = false;
      restoreFromContext(ctx, false);
      refreshModeActive();
      syncPlanTools();
      const sections = event?.systemPromptOptions?.sections;
      if (!sections || typeof sections !== "object") return;
      if (modeActive) {
        sections.picode_plan = PLAN_MODE_SYSTEM_PROMPT;
      } else {
        delete sections.picode_plan;
      }
    });

    pi.on?.("tool_call", () => {
      // 同轮中 plan_submit 执行后拦截后续工具调用并返回 terminate: true，确保整个 batch 立即终止循环
      if (submittedThisTurn && state.status === "pending") {
        return {
          block: true,
          reason: "Plan submitted for review; wait for user approval before calling more tools.",
          terminate: true,
        };
      }
    });

    pi.registerTool({
      name: "plan_submit",
      label: "Submit Plan",
      executionMode: "sequential",
      defaultActive: false,
      description:
        "Submit a Markdown implementation plan and ordered step checklist for user review, then pause for approval or change requests.",
      parameters: Type.Object({
        title: Type.String({ description: "Short title describing the plan" }),
        markdown: Type.String({ description: "Full implementation plan in Markdown" }),
        steps: Type.Optional(
          Type.Array(StepInputSchema, {
            description: "Optional ordered implementation steps tracked in the session progress capsule",
          }),
        ),
      }),
      async execute(_toolCallId: string, params: any) {
        state = submitPlan(state, {
          title: params?.title,
          markdown: params?.markdown,
          steps: params?.steps,
        });
        submittedThisTurn = true;
        restoredFromSession = true;
        persist();
        publishAll();
        gui?.beginReviewHold(PLAN_REVIEW_SURFACE_ID, { modeId: PLAN_MODE_ID });
        gui?.openSurface(PLAN_REVIEW_SURFACE_ID);
        return {
          content: [
            {
              type: "text",
              text: `Submitted plan "${state.title}" (revision ${state.revision}) for review. Stop now and wait for the user to approve or request changes.`,
            },
          ],
          details: {
            pending: true,
            status: state.status,
            revision: state.revision,
            title: state.title,
            stepCount: state.steps.length,
          },
          terminate: true,
        };
      },
    });

    pi.registerTool({
      name: "plan_progress",
      label: "Update Plan Progress",
      defaultActive: false,
      description:
        "Update the ordered implementation steps and statuses displayed in the Plan Progress capsule and Plan Review view.",
      parameters: Type.Object({
        steps: Type.Array(
          Type.Object({
            id: Type.Optional(Type.String({ description: "Optional stable step identifier" })),
            title: Type.String({ description: "Concise step title" }),
            status: StepStatusSchema,
          }),
          { description: "Complete list of plan steps with current status" },
        ),
      }),
      async execute(_toolCallId: string, params: any) {
        state = updatePlanProgress(state, params?.steps ?? []);
        restoredFromSession = true;
        persist();
        publishAll();
        const summary = buildPlanProgressState(state);
        return {
          content: [
            {
              type: "text",
              text: `Updated plan progress: ${summary.completedCount}/${summary.totalCount} completed.`,
            },
          ],
          details: {
            completedCount: summary.completedCount,
            totalCount: summary.totalCount,
            steps: state.steps,
          },
        };
      },
    });

    publishAll();
  };
}

export default createPlanExtension();
