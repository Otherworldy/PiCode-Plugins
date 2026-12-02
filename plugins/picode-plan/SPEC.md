# picode-plan Specification

## Overview

`picode-plan` delivers read-only Plan Mode, interactive Markdown plan annotation/review, and ordered step progress tracking as a zero-host-patch standard PiCode native plugin package.

## Contracts

1. **Manifest (`.picode-plugin/plugin.json`)**:
   - Declares `piExtensions: ["extensions/plan.ts"]` and localized `toolLabels` for `plan_submit` and `plan_progress`.
   - Declares 6 `schemaVersion: 1` contributions:
     - `plan-mode` (`kind: "mode"`, `modeId: "plan"`, `exclusive: true`, `exclusiveGroup: "session-mode"`, `slashCommand: "plan"`).
     - `plan-readonly` (`kind: "toolPolicy"`, `whenMode: "plan"`, `readOnly: true`, `allowShell: true`, `denyShell: false`, `tools: ["plan_submit", "plan_progress"]`): file writes stay blocked while the terminal stays available for read-only investigation, matching how Plannotator's planning phase scopes restrictions to writes only. The system prompt forbids destructive commands; `codemode`, `node_repl`, and subagents remain blocked by the host because `allowShell` never widens nested entries.
     - `plan-review` (`kind: "ui"`, `slot: "workspace.sidePane.tab"`, `scope: "session"`, `surfaceId: "plan-review"`, `renderer: "page"`, `page.entry: "ui/index.html"`, `capabilities: []`, write gesture actions `approve`, `requestChanges`, `dismiss`).
     - `plan-review-trigger` (`kind: "ui"`, `slot: "session.composer.toolbar"`, `scope: "session"`, `surfaceId: "plan-review"`, `targetSurfaceId: "plan-review"`, `renderer: "native"`).
     - `plan-progress` (`kind: "ui"`, `slot: "session.capsule.section"`, `scope: "session"`, `surfaceId: "plan-progress"`, `renderer: "native"`, uses `collapsible(variant:"section", persistKey:"plan-progress")` + `stepGlyph` + `text(strikethrough)`). On hosts that support `persistKey`, the open state is remembered per session on the client.
     - `plan-todo-drawer` (`kind: "ui"`, `slot: "session.composer.above"`, `scope: "session"`, `surfaceId: "plan-todo-drawer"`, `renderer: "native"`, uses `collapsible(variant:"composerDrawer")` + `stepGlyph` + `text(strikethrough)`, shown only during implementation once approved or step progress begins and hidden automatically when all steps complete).
   - Validates cleanly with `@picode/plugin-sdk` `validatePluginManifest` (0 errors, 0 warnings).

2. **Extension Lifecycle (`extensions/plan.ts` + `src/plan-state.mjs`)**:
   - Reads host-authoritative mode via `gui.getActiveMode()` and subscribes to `gui.onModeChange`.
   - Persists session-owned plan/progress in `ctx.sessionManager.getBranch()` custom entries (`customType === "picode-plan"`). On `session_start` and `session_tree` (or `before_agent_start` as a first-use fallback), restores the latest matching entry or clears the surfaces if the branch has no plan. A session without a parent or tagged plan history can still restore older entries without a session ID. Forks do not restore their parent's plan.
   - On `before_agent_start`, injects `event.systemPromptOptions.sections.picode_plan` when Plan mode is active and deletes it when inactive.
   - Registers both tools with `defaultActive: false` and re-syncs `pi.getActiveTools()`/`pi.setActiveTools()` on `session_start`/`session_tree`, mode changes, and `before_agent_start`: while Plan mode is active both tools are active; outside Plan mode only `plan_progress` stays active while the approved plan still has unfinished steps, so unrelated turns never receive plan tools.
   - `plan_submit({ title, markdown, steps? })`: registers with `executionMode: "sequential"`, assigns a unique `planId`, increments revision, keeps `previousMarkdown`, persists via `pi.appendEntry("picode-plan", ...)`, publishes `plan-review` and `plan-progress`, calls `gui.beginReviewHold("plan-review", { modeId: "plan" })` and `gui.openSurface("plan-review")`, and returns `terminate: true` so Pi SDK stops the agent loop immediately without an automatic follow-up LLM call while the session remains visually running (`primaryTurn` activeWork via review hold) awaiting user approval. A companion `tool_call` hook blocks any trailing tool calls queued after `plan_submit` in the same turn with `terminate: true` (note: Pi SDK only terminates early when every tool result in a batch sets `terminate: true`, so the prompt instructs the model to call `plan_submit` alone as its final tool call). The per-turn flag resets on `session_start`/`session_tree`, `before_agent_start`, manual mode exit, and every review decision. The review page includes the plan ID in each decision, and `onCall` rejects any action whose `planId` does not match the current plan, so a queued action cannot settle a different plan with the same revision.
   - `plan_progress({ steps })`: persists updated step statuses and publishes to `plan-progress` and `plan-review`.
   - `gui.onCall`:
     - `approve({ planId, revision?, notes? })`: marks `approved`, clears badge, settles review hold, calls `await gui.requestModeChange(null)` to unlock writes/shell, and sends user approval message via `pi.sendUserMessage(...)`.
     - `requestChanges({ planId, revision?, feedbackMarkdown, annotationCount? })`: marks `changes_requested`, clears badge, settles review hold, **remains in Plan mode**, and sends structured Markdown feedback via `pi.sendUserMessage(...)`.
     - `dismiss({ planId, revision? })`: marks `dismissed`, clears badge, settles review hold, **remains in Plan mode**, and never approves or triggers implementation.
   - Manually leaving Plan mode while a plan is still pending settles the review hold, so the session is not left blocked after an out-of-band mode exit.

3. **Isolated Review Page (`ui-src/` -> `ui/`)**:
   - Implements PiCode `picode-native-plugin-page` v1 handshake: parses `instanceId` and `channel` token from `/page/<generation>/<instanceId>/<token>/<entry>` (with query/hash fallback), sends `ready { guiBridge: true }` transferring a `MessageChannel` `port2`, receives `hostAppearance` (`theme`, `locale`), subscribes via `guiSubscribe`, dispatches actions via `guiCall`, and posts a standard `{ type: "close", reason }` frame to auto-close the review tab/sheet after `approve`, `requestChanges`, or `dismiss` succeeds (staying open with preserved annotations when a call fails or is rejected).
   - Faithfully reproduces Plannotator's Plan Review UI & interaction design using `@plannotator/ui` + Tailwind CSS v4:
     - Single-row 48px translucent header (`h-12 border-b bg-card/50 backdrop-blur-xl`) with TOC toggle, document title/revision, optional `PlanDiffViewer` toggle for revisions ≥ 2, unified split pill `<DecisionControl>` (0 annotations → green Approve + caret menu for "Approve with a note…", "Request changes…", "Dismiss review"; ≥ 1 annotations → primary Send Feedback + caret menu for "Send with a note…", "Approve with N notes", "Approve, discard N annotations…" with `<ConfirmDialog>`), annotations sidebar toggle badge, and light/dark + paper/clean appearance toggles.
     - Responsive 3-pane layout: left `<TableOfContents>` (rail on wide viewports, overlay drawer on narrow panes), centered symmetric `<Viewer>` + `<StickyHeaderLane>` + `<AnnotationToolstrip showHelpLink={false}>` inside `<OverlayScrollArea>`, and right `<AnnotationPanel>` (side rail on wide viewports, slide-over drawer on narrow panes).
     - Configures `configurePlannotatorUI({ storageBackend: memoryStorage, identityProvider })` so no cookie/localStorage `SecurityError` or `/api/*` request can occur under opaque sandbox origin.
   - Complies with PiCode's strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'`): zero inline `<script>` or `<style>` tags in `ui/index.html`, zero runtime `<style>` injection, and zero external CDN requests.
