import { readFile, stat } from "node:fs/promises";
import { getPluginGui } from "@picode/plugin-sdk";
import { Type } from "@sinclair/typebox";
import {
  UI_DESIGN_ENTRY_TYPE,
  UI_DESIGN_MAX_HTML_BYTES,
  UI_DESIGN_MODE_ID,
  UI_DESIGN_NUDGE,
  UI_DESIGN_REVIEW_SURFACE_ID,
  UI_DESIGN_SYSTEM_PROMPT,
  approveUiDesign,
  buildUiDesignApprovalMessage,
  buildUiDesignChangesMessage,
  buildUiDesignReviewState,
  canApproveUiDesign,
  canDismissUiDesign,
  canRequestUiDesignChanges,
  createInitialUiDesignState,
  dismissUiDesign,
  extractToolPath,
  isUiDesignWritePathAllowed,
  messageHasToolCall,
  requestUiDesignChanges,
  resolveUiDesignHtmlPath,
  restoreUiDesignStateFromBranch,
  serializeUiDesignEntry,
  submitUiDesign,
  uiDesignShouldContinue,
  uiDesignStartMessage,
} from "../src/ui-design-state.mjs";

const UI_DESIGN_TOOL_NAMES = new Set(["ui_design_submit"]);

export function createUiDesignExtension() {
  return function uiDesignExtension(pi: any) {
    const gui = getPluginGui(pi);
    let state = createInitialUiDesignState();
    let restoredFromSession = false;
    let lastCwd = "";
    // 标记本轮已提交原型，用于拦截同轮内跟在 ui_design_submit 之后的额外工具调用
    let submittedThisTurn = false;
    let lastToolSyncSignature = "";
    let loadoutResolved = false;

    const isOwnUiDesignMode = (
      active: { pluginId?: string; modeId?: string } | null | undefined,
    ): boolean => {
      if (!active || active.modeId !== UI_DESIGN_MODE_ID) return false;
      if (!gui?.pluginId) return true;
      return active.pluginId === gui.pluginId;
    };

    const isModeActive = (): boolean => {
      if (gui?.getActiveMode) {
        return isOwnUiDesignMode(gui.getActiveMode());
      }
      return modeActive;
    };

    let modeActive = isOwnUiDesignMode(gui?.getActiveMode?.());

    // Tools stay registered for the session but only reach the model while UI Design Mode is on.
    const syncUiDesignTools = () => {
      if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
      const current = pi.getActiveTools();
      if (!Array.isArray(current)) return;
      // An empty list is ambiguous: the host may not have resolved its tool loadout yet, or every
      // tool may legitimately be disabled. Only trust it once a resolved loadout has been seen.
      if (current.length > 0) loadoutResolved = true;
      else if (!loadoutResolved) return;
      const desired = isModeActive() ? ["ui_design_submit"] : [];
      const next = [...current.filter((name: string) => !UI_DESIGN_TOOL_NAMES.has(name)), ...desired];
      if (next.length === current.length && next.every((name, index) => name === current[index])) return;
      // Do not retry when the host filters the tool out through its own allowlist: the same
      // observation and requirement would otherwise rewrite an identical loadout every turn.
      const signature = `${current.join("\u0000")}|${desired.join("\u0000")}`;
      if (signature === lastToolSyncSignature) return;
      try {
        pi.setActiveTools(next);
      } catch {
        // Keep the last signature untouched so a later turn retries the write.
        return;
      }
      lastToolSyncSignature = signature;
    };

    // Per-turn tracking for single automatic continuation nudge (NUDGE_LIMIT = 1).
    let htmlWritten = false;
    let reviewOpened = false;
    let nudges = 0;

    const publishAll = () => {
      if (!gui) return;
      const payload = buildUiDesignReviewState(state, { modeActive });
      gui.publishState(UI_DESIGN_REVIEW_SURFACE_ID, payload);
    };

    const persist = () => {
      pi.appendEntry?.(UI_DESIGN_ENTRY_TYPE, serializeUiDesignEntry(state));
    };

    const captureCwd = (ctx: any): string => {
      if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) {
        lastCwd = ctx.cwd.trim();
      }
      return lastCwd || process.cwd();
    };

    // Re-read the authoritative host mode before publishing, e.g. after a cold session start.
    const refreshModeActive = () => {
      if (typeof gui?.getActiveMode !== "function") return;
      const next = isOwnUiDesignMode(gui.getActiveMode());
      if (next === modeActive) return;
      modeActive = next;
      publishAll();
    };

    const restoreFromContext = (ctx: any, force = false) => {
      captureCwd(ctx);
      if (restoredFromSession && !force) return;
      const branch = ctx?.sessionManager?.getBranch?.();
      if (!Array.isArray(branch)) return;
      const restored = restoreUiDesignStateFromBranch(branch);
      restoredFromSession = true;
      if (restored) {
        state = restored;
      }
      publishAll();
    };

    if (gui) {
      const parseExpectedRevision = (params: any): number | null =>
        typeof params?.revision === "number" && Number.isFinite(params.revision)
          ? params.revision
          : null;

      gui.onModeChange((active: boolean, modeId: string | null) => {
        const nextActive = Boolean(active && modeId === UI_DESIGN_MODE_ID);
        modeActive = nextActive;
        if (!nextActive && state.status === "pending") {
          // 外部手动退出模式时释放审阅挂起，避免会话保持阻塞
          submittedThisTurn = false;
          gui.settleReviewHold(UI_DESIGN_REVIEW_SURFACE_ID);
        }
        publishAll();
        syncUiDesignTools();
      });

      gui.onCall("approve", async (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        if (!canApproveUiDesign(state, expectedRevision)) {
          return {
            ok: false,
            alreadySettled: true,
            status: state.status,
            revision: state.revision,
          };
        }
        const comment =
          typeof params?.comment === "string"
            ? params.comment
            : typeof params?.notes === "string"
              ? params.notes
              : typeof params?.feedback === "string"
                ? params.feedback
                : "";
        const implement = params?.implement !== false;

        // 同步提交批准状态，确保双击或桌面/手机双端并发点击只执行一次退出与发消息
        const approvedState = approveUiDesign(state, comment);
        state = approvedState;
        submittedThisTurn = false;
        persist();
        publishAll();
        gui.settleReviewHold(UI_DESIGN_REVIEW_SURFACE_ID);

        const exitedUiDesignMode = await gui.requestModeChange(null);
        if (exitedUiDesignMode) {
          modeActive = false;
          publishAll();
        }
        // Drop the tool even if the host does not echo onModeChange after the mode exit.
        syncUiDesignTools();

        const approvalMessage = buildUiDesignApprovalMessage(approvedState, {
          comment,
          implement,
        });
        if (approvalMessage) {
          pi.sendUserMessage?.(approvalMessage);
        }

        return {
          ok: true,
          status: approvedState.status,
          revision: approvedState.revision,
          exitedUiDesignMode,
          implemented: implement,
        };
      });

      gui.onCall("requestChanges", async (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        if (!canRequestUiDesignChanges(state, expectedRevision)) {
          return {
            ok: false,
            alreadySettled: true,
            status: state.status,
            revision: state.revision,
          };
        }
        const feedback =
          typeof params?.feedback === "string"
            ? params.feedback
            : typeof params?.feedbackMarkdown === "string"
              ? params.feedbackMarkdown
              : "";
        const annotationCount =
          typeof params?.annotationCount === "number" && Number.isFinite(params.annotationCount)
            ? params.annotationCount
            : 0;
        if (!feedback.trim()) {
          return { ok: false, error: "feedback is required" };
        }

        // 同步更新状态，保持 UI 设计模式开启以便模型继续在 designs/ 迭代同一份 HTML
        const nextState = requestUiDesignChanges(state, feedback);
        state = nextState;
        submittedThisTurn = false;
        persist();
        publishAll();
        gui.settleReviewHold(UI_DESIGN_REVIEW_SURFACE_ID);
        pi.sendUserMessage?.(buildUiDesignChangesMessage(nextState, feedback, annotationCount));

        return {
          ok: true,
          status: nextState.status,
          revision: nextState.revision,
        };
      });

      gui.onCall("dismiss", async (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        if (!canDismissUiDesign(state, expectedRevision)) {
          if (state.status !== "pending") {
            gui.settleReviewHold(UI_DESIGN_REVIEW_SURFACE_ID);
          }
          return {
            ok: true,
            alreadySettled: true,
            status: state.status,
            revision: state.revision,
          };
        }

        state = dismissUiDesign(state);
        submittedThisTurn = false;
        persist();
        publishAll();
        gui.settleReviewHold(UI_DESIGN_REVIEW_SURFACE_ID);

        return {
          ok: true,
          status: state.status,
          revision: state.revision,
        };
      });
    }

    pi.on?.("session_start", (_event: any, ctx: any) => {
      submittedThisTurn = false;
      refreshModeActive();
      restoreFromContext(ctx, true);
      syncUiDesignTools();
    });

    pi.on?.("before_agent_start", (event: any, ctx: any) => {
      submittedThisTurn = false;
      restoreFromContext(ctx, false);
      htmlWritten = false;
      reviewOpened = false;
      nudges = 0;

      const active = isModeActive();
      modeActive = active;
      syncUiDesignTools();
      const sections = event?.systemPromptOptions?.sections;
      if (sections && typeof sections === "object") {
        if (active) {
          sections.picode_ui_design = UI_DESIGN_SYSTEM_PROMPT;
        } else {
          delete sections.picode_ui_design;
        }
      }

      const startMessage = uiDesignStartMessage(active, event?.messageType);
      if (!startMessage) return;
      return { message: startMessage };
    });

    pi.on?.("tool_result", (event: any, ctx: any) => {
      const cwd = captureCwd(ctx);
      if (!isModeActive() || event?.isError || event?.parentToolCallId) return;
      const name = typeof event?.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
      if (name === "ui_design_submit") {
        reviewOpened = true;
        return;
      }
      if (name === "write" || name === "edit") {
        const targetPath = extractToolPath(event?.input);
        if (targetPath && isUiDesignWritePathAllowed(targetPath, cwd)) {
          htmlWritten = true;
        }
      }
    });

    pi.on?.("turn_end", (event: any) => {
      const active = isModeActive();
      const toolResults = Array.isArray(event?.toolResults) ? event.toolResults : [];
      if (
        !uiDesignShouldContinue({
          enabled: active,
          htmlWritten,
          reviewOpened,
          nudges,
          outcome: event?.outcome,
          hasToolCall: messageHasToolCall(event?.message),
          toolResultCount: toolResults.length,
        })
      ) {
        return;
      }
      nudges += 1;
      const entries = Array.isArray(event?.entries) ? event.entries : [];
      return {
        continue: true,
        entries: [
          ...entries,
          {
            type: "custom_message" as const,
            customType: UI_DESIGN_ENTRY_TYPE,
            display: false,
            content: UI_DESIGN_NUDGE,
          },
        ],
      };
    });

    pi.on?.("tool_call", () => {
      // 同轮中 ui_design_submit 执行后拦截后续工具调用并返回 terminate: true，确保整个 batch 立即终止循环
      if (submittedThisTurn && state.status === "pending") {
        return {
          block: true,
          reason: "UI prototype submitted for review; wait for user approval before calling more tools.",
          terminate: true,
        };
      }
    });

    pi.registerTool({
      name: "ui_design_submit",
      label: "Submit UI Prototype",
      defaultActive: false,
      executionMode: "sequential",
      description:
        "Submit a self-contained HTML prototype file under workspace designs/ for offline preview and user element-level annotation, then pause for user review.",
      parameters: Type.Object({
        path: Type.String({
          description:
            "Workspace-relative path under designs/ ending in .html or .htm (e.g. designs/landing.html)",
        }),
        title: Type.Optional(
          Type.String({ description: "Short human-readable title for the prototype" }),
        ),
        summary: Type.Optional(
          Type.String({ description: "Optional brief summary of design changes in this revision" }),
        ),
      }),
      async execute(
        _toolCallId: string,
        params: any,
        _signal?: AbortSignal,
        _onUpdate?: unknown,
        ctx?: any,
      ) {
        const cwd = captureCwd(ctx);
        const rawPath = typeof params?.path === "string" ? params.path : "";
        const resolved = resolveUiDesignHtmlPath(rawPath, cwd);
        if (!resolved) {
          throw new Error(
            "Invalid UI prototype path: must resolve strictly inside workspace designs/ and end with .html or .htm.",
          );
        }

        let fileInfo;
        try {
          fileInfo = await stat(resolved.absolutePath);
        } catch {
          throw new Error(`UI prototype file does not exist: ${resolved.relativePath}`);
        }
        if (!fileInfo.isFile()) {
          throw new Error(`UI prototype path is not a regular file: ${resolved.relativePath}`);
        }
        if (fileInfo.size === 0) {
          throw new Error(`UI prototype file is empty: ${resolved.relativePath}`);
        }
        if (fileInfo.size > UI_DESIGN_MAX_HTML_BYTES) {
          throw new Error(
            `UI prototype exceeds the 1.8 MiB preview limit (${fileInfo.size} bytes): ${resolved.relativePath}`,
          );
        }

        const html = await readFile(resolved.absolutePath, "utf8");
        if (!html.trim()) {
          throw new Error(`UI prototype file contains only whitespace: ${resolved.relativePath}`);
        }

        state = submitUiDesign(state, {
          filePath: resolved.relativePath,
          title: params?.title,
          summary: params?.summary,
          html,
        });
        submittedThisTurn = true;
        restoredFromSession = true;
        reviewOpened = true;
        persist();
        publishAll();

        gui?.beginReviewHold(UI_DESIGN_REVIEW_SURFACE_ID, { modeId: UI_DESIGN_MODE_ID });
        gui?.openSurface(UI_DESIGN_REVIEW_SURFACE_ID);

        return {
          content: [
            {
              type: "text",
              text: `Submitted UI prototype "${state.title}" (${state.filePath}, revision ${state.revision}) for review. End your turn now and wait for the user to annotate, request changes, or approve.`,
            },
          ],
          details: {
            pending: true,
            status: state.status,
            revision: state.revision,
            filePath: state.filePath,
            title: state.title,
            bytes: Buffer.byteLength(html, "utf8"),
          },
          terminate: true,
        };
      },
    });

    publishAll();
  };
}

export default createUiDesignExtension();
