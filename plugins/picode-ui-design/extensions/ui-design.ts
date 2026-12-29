import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { getPluginGui } from "@picode/plugin-sdk";
import { Type } from "@sinclair/typebox";
import { UI_DESIGN_NUDGE, UI_DESIGN_SYSTEM_PROMPT } from "../src/prompts/index.mjs";
import {
  UI_DESIGN_ENTRY_TYPE,
  UI_DESIGN_MAX_SOURCE_BYTES,
  UI_DESIGN_MAX_TITLE_BYTES,
  UI_DESIGN_MAX_SUMMARY_BYTES,
  sourceSizeError,
  pageDirectoryChunk,
  UI_DESIGN_MODE_ID,
  UI_DESIGN_REVIEW_SURFACE_ID,
  approveUiDesign,
  buildUiDesignChangesMessage,
  buildUiDesignReviewState,
  canApproveUiDesign,
  canDismissUiDesign,
  canRequestUiDesignChanges,
  createInitialUiDesignState,
  dismissUiDesign,
  extractToolPath,
  getUiDesignPage,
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
import { bundleUiDesignPrototype } from "../src/ui-design-bundle.mjs";

const UI_DESIGN_TOOL_NAMES = new Set(["ui_design_submit"]);

export function createUiDesignExtension() {
  return function uiDesignExtension(pi: any) {
    const gui = getPluginGui(pi);
    let state = createInitialUiDesignState();
    let restoredFromSession = false;
    let lastCwd = "";
    // 标记本轮已提交原型，用于拦截同轮内跟在 ui_design_submit 之后的额外工具调用
    let submittedThisTurn = false;
    let filteredToolSignature = "";
    let modeEpoch = 0;
    let reviewKey = randomUUID();
    let holdActive = false;
    let exitingRevision: string | null = null;
    const drafts = new Map<string, { annotations: unknown[]; globalComment: string; changeNote: string }>();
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
      const want = isModeActive();
      if (current.includes("ui_design_submit") === want) {
        filteredToolSignature = "";
        return;
      }
      const next = want ? [...current, "ui_design_submit"] : current.filter((name: string) => !UI_DESIGN_TOOL_NAMES.has(name));
      const signature = JSON.stringify([want, current]);
      if (signature === filteredToolSignature) return;
      try {
        pi.setActiveTools(next);
        const observed = pi.getActiveTools();
        // Suppress repeat writes only if the host actually filtered this request out.
        filteredToolSignature = Array.isArray(observed) && observed.includes("ui_design_submit") !== want ? signature : "";
      } catch {
        filteredToolSignature = "";
      }
    };

    // Per-turn tracking for single automatic continuation nudge (NUDGE_LIMIT = 1).
    let prototypeWritten = false;
    const writtenHtml = new Set<string>();
    const warnedHtml = new Set<string>();
    let reviewOpened = false;
    let nudges = 0;

    const surfaceState = (next: typeof state, key = reviewKey) => buildUiDesignReviewState(next, { modeActive, reviewKey: key });
    // Until session_start supplies the branch, an empty in-memory state is not an empty review.
    const publishAll = () => {
      if (restoredFromSession) gui?.publishState(UI_DESIGN_REVIEW_SURFACE_ID, surfaceState(state));
    };
    const commit = (next: typeof state, snapshot = false) => {
      const key = snapshot ? randomUUID() : reviewKey;
      const payload = surfaceState(next, key); // Validate before changing state or appending history.
      pi.appendEntry?.(UI_DESIGN_ENTRY_TYPE, serializeUiDesignEntry(next, snapshot));
      reviewKey = key;
      state = next;
      gui?.publishState(UI_DESIGN_REVIEW_SURFACE_ID, payload);
    };
    const beginHold = () => {
      if (!holdActive) gui?.beginReviewHold(UI_DESIGN_REVIEW_SURFACE_ID, { modeId: UI_DESIGN_MODE_ID });
      holdActive = true;
    };
    const settleHold = () => {
      if (holdActive) gui?.settleReviewHold(UI_DESIGN_REVIEW_SURFACE_ID);
      holdActive = false;
      submittedThisTurn = false;
    };

    const captureCwd = (ctx: any): string => {
      if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) {
        lastCwd = ctx.cwd.trim();
      }
      return lastCwd || process.cwd();
    };

    const reconcileReview = () => {
      if (!modeActive && (state.status === "pending" || state.exitPending)) {
        settleHold();
        drafts.clear();
        commit(state.status === "pending" ? dismissUiDesign(state) : { ...state, exitPending: false });
      } else {
        if (modeActive && state.status === "pending") beginHold();
        publishAll();
      }
    };

    const changeMode = (next: boolean) => {
      if (modeActive !== next) {
        modeEpoch++;
        filteredToolSignature = "";
        modeActive = next;
      }
      reconcileReview();
      syncUiDesignTools();
    };

    const restoreFromContext = (ctx: any, force = false) => {
      captureCwd(ctx);
      if (restoredFromSession && !force) return;
      const branch = ctx?.sessionManager?.getBranch?.();
      if (!Array.isArray(branch) && !force) return;
      modeEpoch++;
      reviewKey = randomUUID();
      drafts.clear();
      writtenHtml.clear();
      warnedHtml.clear();
      settleHold();
      exitingRevision = null;
      state = restoreUiDesignStateFromBranch(branch) ?? createInitialUiDesignState();
      restoredFromSession = Array.isArray(branch);
      modeActive = isModeActive();
      reconcileReview();
    };

    if (gui) {
      const parseExpectedRevision = (params: any): number | null => {
        if (params?.reviewKey !== undefined && params.reviewKey !== reviewKey) return NaN;
        return params?.revision === undefined ? null : Number.isSafeInteger(params.revision) ? params.revision : NaN;
      };
      const stale = () => ({ ok: false, alreadySettled: true, status: state.status, revision: state.revision });

      gui.onModeChange((active: boolean, modeId: string | null) => changeMode(Boolean(active && modeId === UI_DESIGN_MODE_ID)));

      gui.onCall("approve", async (params: any) => {
        const expected = parseExpectedRevision(params);
        const retry = state.status === "approved" && state.exitPending && (expected === null || expected === state.revision);
        if (!isModeActive() || exitingRevision || !(retry || canApproveUiDesign(state, expected))) return stale();
        const key = reviewKey;
        const revision = state.revision;
        const epoch = modeEpoch;
        exitingRevision = key;
        try {
          if (!retry) {
            const comment = params?.comment ?? params?.notes ?? params?.feedback ?? "";
            commit(approveUiDesign(state, comment));
            drafts.clear();
            settleHold();
          }
          let exited = false;
          try { exited = await gui.requestModeChange(null); } catch { /* The recorded approval can retry exit. */ }
          if (key !== reviewKey || (modeEpoch !== epoch && isModeActive())) return stale();
          if (typeof gui.getActiveMode === "function" ? isModeActive() : !exited && modeActive) {
            return { ok: false, code: "mode_exit_failed", status: "approved", revision, exitedUiDesignMode: false };
          }
          // Hosts need not echo the mode notification.
          if (modeActive || state.exitPending) changeMode(false);
          return { ok: true, status: "approved", revision, exitedUiDesignMode: true };
        } finally {
          if (exitingRevision === key) exitingRevision = null;
        }
      });

      // Scoped by the host's session handle. Read metadata only; never reopen or resubmit a review.
      gui.onCall("getReviewState", () => restoredFromSession ? surfaceState(state) : null);

      gui.onCall("getPages", (params: any) => {
        if (parseExpectedRevision(params) !== state.revision) return stale();
        const offset = params?.offset;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > state.pages.length) return { ok: false, error: "Invalid directory offset" };
        return { ok: true, pages: pageDirectoryChunk(state.pages, offset), total: state.pages.length };
      });

      gui.onCall("getDrafts", (params: any) => {
        if (parseExpectedRevision(params) !== state.revision || !isModeActive() || state.status !== "pending") return stale();
        return { ok: true, pages: Object.fromEntries(drafts) };
      });
      gui.onCall("saveDraft", (params: any) => {
        if (parseExpectedRevision(params) !== state.revision || !isModeActive() || state.status !== "pending") return stale();
        const { path, draft } = params;
        if (!state.pages.some((p: { path: string }) => p.path === path)) return { ok: false, error: "Unknown draft page" };
        if (draft === null) drafts.delete(path);
        else {
          if (!Array.isArray(draft?.annotations) || typeof draft.globalComment !== "string" || typeof draft.changeNote !== "string") return { ok: false, error: "Invalid page draft" };
          let bytes = Buffer.byteLength(JSON.stringify(draft));
          for (const [other, value] of drafts) if (other !== path) bytes += Buffer.byteLength(JSON.stringify(value));
          if (bytes > 512 * 1024) return { ok: false, code: "draft_storage_full", error: "Draft storage is full for this revision" };
          drafts.set(path, draft);
        }
        return { ok: true };
      });

      gui.onCall("getPage", (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        const page = getUiDesignPage(state, params?.path, expectedRevision);
        if (!page) {
          return {
            ok: false,
            hasPrototype: state.pages.length > 0,
            alreadySettled:
              expectedRevision !== null && expectedRevision !== state.revision,
            status: state.status,
            revision: state.revision,
          };
        }
        return {
          ok: true,
          status: state.status,
          revision: state.revision,
          path: page.path,
          title: page.title,
          html: page.html,
        };
      });

      gui.onCall("requestChanges", async (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        if (!isModeActive() || !canRequestUiDesignChanges(state, expectedRevision)) {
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

        if (typeof pi.sendUserMessage !== "function") return { ok: false, error: "Feedback delivery is unavailable" };
        const previous = state;
        const nextState = requestUiDesignChanges(state, feedback);
        state = nextState; // guard concurrent decisions during delivery
        try {
          await pi.sendUserMessage(buildUiDesignChangesMessage(nextState, feedback, annotationCount));
        } catch (error) {
          if (state === nextState) {
            state = previous;
            reconcileReview();
          }
          throw error;
        }
        if (state === nextState) {
          commit(nextState);
          drafts.clear();
          settleHold();
        }

        return {
          ok: true,
          status: nextState.status,
          revision: nextState.revision,
        };
      });

      gui.onCall("dismiss", async (params: any) => {
        const expectedRevision = parseExpectedRevision(params);
        if (!isModeActive() || !canDismissUiDesign(state, expectedRevision)) {
          return stale();
        }
        commit(dismissUiDesign(state));
        drafts.clear();
        settleHold();

        return {
          ok: true,
          status: state.status,
          revision: state.revision,
        };
      });
    }

    const restoreBranch = (_event: any, ctx: any) => {
      filteredToolSignature = "";
      loadoutResolved = false;
      restoredFromSession = false;
      lastCwd = "";
      restoreFromContext(ctx, true);
      syncUiDesignTools();
    };
    pi.on?.("session_start", restoreBranch);
    pi.on?.("session_tree", restoreBranch);

    // Hidden turn orders and nudges persist in session history after mode exit.
    pi.on?.("context", (event: any) => {
      if (isModeActive()) return;
      const messages = event.messages.filter((message: any) =>
        !(message.role === "custom" && message.customType === UI_DESIGN_ENTRY_TYPE && message.display === false),
      );
      if (messages.length !== event.messages.length) return { messages };
    });

    pi.on?.("before_agent_start", (event: any, ctx: any) => {
      submittedThisTurn = false;
      restoreFromContext(ctx, false);
      prototypeWritten = false;
      writtenHtml.clear();
      warnedHtml.clear();
      reviewOpened = false;
      nudges = 0;

      const active = isModeActive();
      if (active !== modeActive) changeMode(active);
      else syncUiDesignTools();
      const options = event?.systemPromptOptions;
      const sections = active && options ? (options.sections ??= {}) : options?.sections;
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

    pi.on?.("tool_result", async (event: any, ctx: any) => {
      if (!isModeActive() || event?.isError) return;
      const name = typeof event?.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
      if (name === "ui_design_submit") {
        if (!event.parentToolCallId) reviewOpened = true;
        return;
      }
      if (name !== "write" && name !== "edit") return;
      const path = extractToolPath(event.input), cwd = captureCwd(ctx);
      if (!path || !isUiDesignWritePathAllowed(path, cwd)) return;
      if (!event.parentToolCallId) prototypeWritten = true;
      const html = resolveUiDesignHtmlPath(path, cwd);
      if (!html) return;
      writtenHtml.add(html.relativePath);
      if (warnedHtml.has(html.relativePath)) return;
      const epoch = modeEpoch;
      const bytes = name === "write" && typeof event.input.content === "string"
        ? Buffer.byteLength(event.input.content)
        : (await stat(html.absolutePath).catch(() => null))?.size;
      if (bytes === undefined || bytes < UI_DESIGN_MAX_SOURCE_BYTES * 0.75 || epoch !== modeEpoch) return;
      warnedHtml.add(html.relativePath);
      const text = `${html.relativePath} now uses ${bytes} bytes (64 KiB HTML source limit). Put the next distinct screen in a linked sibling HTML and share its CSS/JS rather than expanding this file.`;
      return {
        content: [...(event.content ?? []), { type: "text", text }],
        ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
      };
    });

    const takeNudge = (message: unknown, outcome: string, toolResultCount: number) => {
      if (!uiDesignShouldContinue({
        enabled: isModeActive(), prototypeWritten, reviewOpened, nudges, outcome,
        hasToolCall: messageHasToolCall(message), toolResultCount,
      })) return;
      nudges += 1;
      return { customType: UI_DESIGN_ENTRY_TYPE, display: false, content: UI_DESIGN_NUDGE };
    };

    // Native hosts accept only metadata at turn_end. Queue a follow-up while the
    // assistant message is still in this turn, so the mode's system section applies.
    if (typeof pi.sendMessage === "function") {
      pi.on?.("message_end", ({ message }: { message: { role: string; stopReason?: string } }) => {
        if (message.role !== "assistant" || message.stopReason !== "stop") return;
        const nudge = takeNudge(message, "completed", 0);
        if (nudge) pi.sendMessage(nudge, { deliverAs: "followUp" });
      });
    } else {
      // Compatibility for hosts that deliver custom messages via boundary drafts.
      pi.on?.("turn_end", (event: any) => {
        const nudge = takeNudge(event.message, event.outcome, event.toolResults?.length ?? 0);
        if (!nudge) return;
        const entries = Array.isArray(event?.entries) ? event.entries : [];
        return { continue: true, entries: [...entries, { type: "custom_message", ...nudge }] };
      });
    }

    pi.on?.("tool_call", async (event: any, ctx: any) => {
      // 同轮中 ui_design_submit 执行后拦截后续工具调用并返回 terminate: true，确保整个 batch 立即终止循环
      if (submittedThisTurn && state.status === "pending") {
        return {
          block: true,
          reason: "UI prototype submitted for review; wait for user approval before calling more tools.",
          terminate: true,
        };
      }
      if (!isModeActive() || (event?.toolName !== "write" && event?.toolName !== "edit")) return;
      const input = event.input ?? {};
      const path = extractToolPath(input);
      if (!path || !/\.html?$/i.test(path)) return;
      const page = resolveUiDesignHtmlPath(path, captureCwd(ctx));
      if (!page) return; // The host's path policy remains authoritative.
      let size: number;
      if (event.toolName === "write" && typeof input.content === "string") {
        size = Buffer.byteLength(input.content);
      } else if (event.toolName === "edit") {
        const edits = Array.isArray(input.edits) ? input.edits : [input];
        if (!edits.every((e: any) => typeof e?.oldText === "string" && typeof e?.newText === "string")) return;
        const delta = edits.reduce((n: number, e: any) => n + Buffer.byteLength(e.newText) - Buffer.byteLength(e.oldText), 0);
        if (delta <= 0) return; // Allow a legacy oversized page to be reduced in stages.
        try { size = (await stat(page.absolutePath)).size + delta; } catch { return; }
      } else return;
      if (size > UI_DESIGN_MAX_SOURCE_BYTES) return { block: true, reason: sourceSizeError(page.relativePath, size) };
    });

    pi.registerTool({
      name: "ui_design_submit",
      label: "Submit UI Prototype",
      defaultActive: false,
      executionMode: "sequential",
      description:
        "Submit a prototype under workspace designs/ for offline preview and user element-level annotation, then pause for user review. After source self-review and any corrections, submit the entry once as your final tool call. Use separate HTML files for distinct screens, relative <a href> navigation and shared CSS/JS. Each source HTML must be <= 64 KiB; smaller single pages are allowed.",
      parameters: Type.Object({
        path: Type.String({
          description:
            "Workspace-relative entry HTML path under designs/ ending in .html or .htm (e.g. designs/index.html)",
        }),
        title: Type.Optional(
          Type.String({ description: "Short title, at most 512 UTF-8 bytes" }),
        ),
        summary: Type.Optional(
          Type.String({ description: "Brief revision summary, at most 4096 UTF-8 bytes" }),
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

        if (!gui || !isModeActive()) throw new Error("UI Design Mode must be active to submit a prototype.");
        const epoch = modeEpoch;
        for (const [field, limit] of [["title", UI_DESIGN_MAX_TITLE_BYTES], ["summary", UI_DESIGN_MAX_SUMMARY_BYTES]] as const) {
          if (typeof params[field] === "string" && Buffer.byteLength(params[field]) > limit) {
            throw new Error(`Prototype ${field} exceeds ${limit} UTF-8 bytes. Shorten it before submitting.`);
          }
        }

        let bundled;
        try {
          bundled = await bundleUiDesignPrototype({
            entryPath: resolved.relativePath,
            cwd,
            signal: _signal,
          });
        } catch (error) {
          throw new Error(
            `Cannot bundle UI prototype: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!bundled.pages.length) {
          throw new Error(`UI prototype produced no reviewable pages: ${resolved.relativePath}`);
        }

        _signal?.throwIfAborted();
        if (epoch !== modeEpoch || !isModeActive()) throw new Error("UI Design Mode or session changed during submission; no review was opened.");
        const next = submitUiDesign(state, {
          filePath: resolved.relativePath,
          title: params?.title,
          summary: params?.summary,
          pages: bundled.pages,
        });
        if (next === state) {
          throw new Error(`UI prototype could not be submitted: ${resolved.relativePath}`);
        }
        commit(next, true);
        settleHold(); // A superseded pending revision can belong to a different turn.
        drafts.clear();
        submittedThisTurn = true;
        restoredFromSession = true;
        reviewOpened = true;
        beginHold();
        gui?.openSurface(UI_DESIGN_REVIEW_SURFACE_ID);

        const pagePaths = bundled.pages.map((page) => page.path);
        const included = new Set(pagePaths);
        const unlinked = [...writtenHtml].filter(path => !included.has(path));
        const warning = unlinked.length ? ` HTML edited this run but not reachable from the entry: ${unlinked.join(", ")}. Link intended screens with relative <a href> links.` : "";
        return {
          content: [
            {
              type: "text",
              text: `Submitted UI prototype "${state.title}" (${state.filePath}, revision ${state.revision}, ${pagePaths.length} page${pagePaths.length === 1 ? "" : "s"}) for review.${warning} End your turn now and wait for the user to annotate, request changes, or approve.`,
            },
          ],
          details: {
            pending: true,
            status: state.status,
            revision: state.revision,
            filePath: state.filePath,
            title: state.title,
            pages: pagePaths,
            unlinked,
            bytes: bundled.totalBytes,
          },
          terminate: true,
        };
      },
    });
  };
}

export default createUiDesignExtension();
