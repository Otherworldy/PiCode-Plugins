# picode-ui-design Specification

## Overview

`picode-ui-design` delivers **UI Design Mode**, interactive offline sandboxed HTML prototype preview, element-level visual annotation, and approval/iteration lifecycle as a zero-host-patch standard PiCode native plugin package.

## Compatibility

- Requires PiCode **M1+** (`kind: "mode"`, `whenMode` dynamic `toolPolicy`, `pi.gui` mode sync & `beginReviewHold` / `settleReviewHold`).
- Requires PiCode **M2+** (`platform.untrusted-html-preview` UI capability, `page.previewBridge`, `guiPreviewConfig` & `guiRegisterHtmlPreview` bridge messages, and third-origin isolated preview HTTP delivery).

## Contracts

1. **Manifest (`.picode-plugin/plugin.json`)**:
   - Declares `piExtensions: ["extensions/ui-design.ts"]` and localized `toolLabels` for `ui_design_submit`.
   - Declares 4 `schemaVersion: 1` contributions:
     - `ui-design-mode` (`kind: "mode"`, `modeId: "ui-design"`, `exclusive: true`, `exclusiveGroup: "session-mode"`, `slashCommand: "ui-design"`).
     - `ui-design-html-only` (`kind: "toolPolicy"`, `whenMode: "ui-design"`, `readOnly: true`, `denyShell: true`, `tools: ["write", "edit", "ui_design_submit"]`, `pathPatterns: ["designs/**/*.html", "designs/**/*.htm", "designs/**/*.HTML", "designs/**/*.HTM"]`).
     - `ui-design-review` (`kind: "ui"`, `slot: "workspace.sidePane.tab"`, `scope: "session"`, `surfaceId: "ui-design-review"`, `renderer: "page"`, `capabilities: ["platform.untrusted-html-preview"]`, `page: { entry: "ui/index.html", previewBridge: "ui/bridge-script.asset.js" }`, write gesture actions `approve`, `requestChanges`, `dismiss`).
     - `ui-design-review-trigger` (`kind: "ui"`, `slot: "session.composer.toolbar"`, `scope: "session"`, `surfaceId: "ui-design-review"`, `targetSurfaceId: "ui-design-review"`, `renderer: "native"`, button visible when `$bind: "hasPrototype"`).
   - Validates cleanly with `@picode/plugin-sdk` `validatePluginManifest` (0 errors, 0 warnings).

2. **Extension Lifecycle (`extensions/ui-design.ts` + `src/ui-design-state.mjs`)**:
   - Authoritative mode state comes from `gui.getActiveMode()` and `gui.onModeChange`.
   - `ui_design_submit` is registered with `defaultActive: false` and re-synced via `pi.getActiveTools()` / `pi.setActiveTools()` on mode change, `session_start`, `before_agent_start`, and after an approved mode exit: the tool is in the model's loadout **only while UI Design Mode is active**, so unrelated turns never receive UI Design Mode tools. The sync leaves an unresolved (empty) host loadout untouched until a resolved loadout has been seen, preserves unrelated tools, skips redundant writes, and retries after a failed `setActiveTools` call.
   - Restores revision & HTML state from `ctx.sessionManager.getBranch()` custom entries (`customType === "picode-ui-design"`).
   - On `before_agent_start`, manages `event.systemPromptOptions.sections.picode_ui_design` and injects a hidden `custom_message` (`display: false`) turn order while active; resets per-turn `htmlWritten`, `reviewOpened`, and `nudges`.
   - On `tool_result`, marks `htmlWritten = true` for top-level non-error `write`/`edit` under `designs/` `.html`/`.htm`, and marks `reviewOpened = true` on `ui_design_submit`.
   - On `turn_end`, auto-continues at most once (`UI_DESIGN_NUDGE_LIMIT = 1`) via hidden `custom_message` when the model ends a completed non-tool turn without submitting a prototype.
   - `ui_design_submit({ path, title?, summary? })`: registered with `executionMode: "sequential"`; strictly validates workspace `designs/` containment + realpath against symlinks, enforces non-empty and `<= 1.8 MiB`, increments revision, persists via `pi.appendEntry("picode-ui-design", ...)`, publishes `ui-design-review` state, calls `gui.beginReviewHold("ui-design-review", { modeId: "ui-design" })`, calls `gui.openSurface("ui-design-review")`, and returns `terminate: true` so the agent loop pauses immediately without issuing another LLM request while waiting for review.
   - On `tool_call`, if `ui_design_submit` has already executed in the current turn while `state.status === "pending"`, blocks trailing tool calls in the same turn with `{ block: true, terminate: true }`; the per-turn flag resets on `session_start`, `before_agent_start`, review settlement (`approve` / `requestChanges` / `dismiss`), and manual mode exit.
   - `gui.onCall`:
     - `approve({ revision?, comment?, implement? })`: synchronously transitions `pending -> approved` (idempotent guard against concurrent/duplicate clicks), persists, settles review hold, awaits `gui.requestModeChange(null)`, and sends implementation/completion message via `pi.sendUserMessage(...)`.
     - `requestChanges({ revision?, feedback, annotationCount? })`: validates non-empty feedback, marks `changes_requested`, settles review hold, **keeps UI Design Mode active**, and sends structured annotation feedback via `pi.sendUserMessage(...)`.
     - `dismiss({ revision? })`: marks `dismissed`, settles review hold, **keeps UI Design Mode active**.
   - Exiting mode externally (`gui.onModeChange(false, ...)`) settles any pending review hold.

3. **Isolated Review Page (`ui-src/` -> `ui/`)**:
   - Implements `picode-native-plugin-page` v1 `MessageChannel` `guiBridge` plus `guiPreviewConfig` and `guiRegisterHtmlPreview` / `guiRegisterHtmlPreviewResult`.
   - Renders `@plannotator/ui` `HtmlViewer` with `frameUrl` + `bridgeScriptUrl` (aliases `@plannotator/ui/components/html-viewer/bridge-script` to `bridge-script.lite` so inline fallback is disabled at bundle level) and `AnnotationToolstrip` (`showHelpLink={false}`) + `AnnotationPanel` + `exportAnnotations`.
   - Shows a clear capability prompt when `platform.untrusted-html-preview` is not granted (`guiState` arrived without `guiPreviewConfig` or `available === false`).
   - Supports responsive viewport presets (`full`, `desktop`, `tablet`, `mobile`), `Annotate`/`Interact` toggle, pinpoint element & text selection annotations, global comments, freeform change notes, bilingual (`zh-CN` / `en-US`) controls synced with `hostAppearance`, and `plannotator-frame-gone` self-healing re-registration.
   - Complies with PiCode's strict outer plugin page CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; frame-src <previewOrigin>`) and strict offline child preview CSP (`connect-src 'none'`).
