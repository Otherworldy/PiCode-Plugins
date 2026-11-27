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

export function createPlanExtension() {
  return function planExtension(pi: any) {
    const gui = getPluginGui(pi);
    let state = createInitialPlanState();
    let restoredFromSession = false;
    // 标记本轮已提交计划，用于拦截同轮内排队跟在 plan_submit 之后的额外工具调用
    let submittedThisTurn = false;

    const isOwnPlanMode = (active: { pluginId?: string; modeId?: string } | null | undefined): boolean => {
      if (!active || active.modeId !== PLAN_MODE_ID) return false;
      if (!gui?.pluginId) return true;
      return active.pluginId === gui.pluginId;
    };

    let modeActive = isOwnPlanMode(gui?.getActiveMode?.());

    const publishAll = () => {
      if (!gui) return;
      gui.publishState(PLAN_REVIEW_SURFACE_ID, buildPlanReviewState(state, { modeActive }));
      gui.publishState(PLAN_PROGRESS_SURFACE_ID, buildPlanProgressState(state));
      gui.publishState(PLAN_TODO_DRAWER_SURFACE_ID, buildPlanTodoDrawerState(state));
    };

    const persist = () => {
      pi.appendEntry?.(PLAN_ENTRY_TYPE, serializePlanEntry(state));
    };

    const restoreFromContext = (ctx: any, force = false) => {
      if (restoredFromSession && !force) return;
      const branch = ctx?.sessionManager?.getBranch?.();
      if (!Array.isArray(branch)) return;
      const restored = restorePlanStateFromBranch(branch);
      restoredFromSession = true;
      if (restored) {
        state = restored;
        publishAll();
      }
    };

    if (gui) {
      const parseExpectedRevision = (params: any): number | null =>
        typeof params?.revision === "number" && Number.isFinite(params.revision)
          ? params.revision
          : null;

      gui.onModeChange((active: boolean, modeId: string | null) => {
        const nextActive = Boolean(active && modeId === PLAN_MODE_ID);
        modeActive = nextActive;
        if (!nextActive && state.status === "pending") {
          // 外部手动退出计划模式时释放审阅挂起，避免会话保持阻塞
          submittedThisTurn = false;
          gui.settleReviewHold(PLAN_REVIEW_SURFACE_ID);
        }
        publishAll();
      });

      gui.onCall("approve", async (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        if (!canApprovePlan(state, expectedRevision)) {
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
        pi.sendUserMessage?.(buildApprovalMessage(approvedState, notes));
        return {
          ok: true,
          status: approvedState.status,
          revision: approvedState.revision,
          exitedPlanMode,
        };
      });

      gui.onCall("requestChanges", async (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        if (!canRequestPlanChanges(state, expectedRevision)) {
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
        const expectedRevision = parseExpectedRevision(params);
        if (!canDismissPlan(state, expectedRevision)) {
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

    pi.on?.("session_start", (_event: any, ctx: any) => {
      submittedThisTurn = false;
      restoreFromContext(ctx, true);
    });

    pi.on?.("before_agent_start", (event: any, ctx: any) => {
      submittedThisTurn = false;
      restoreFromContext(ctx, false);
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
