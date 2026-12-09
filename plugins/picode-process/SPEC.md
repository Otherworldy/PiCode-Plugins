# picode-process Specification

## Overview

`picode-process` replaces host-hardcoded `pi-process-bridge` integration with a zero-host-patch standard PiCode native plugin package.

## Contracts

1. **Manifest (`.picode-plugin/plugin.json`)**:
   - Declares `piExtensions: ["extensions/processes.ts"]`.
   - Declares `displayName` / `displayNameI18n` / `descriptionI18n` and `toolLabels` (`process`) with `zh-CN` and `en-US` localization so Settings and chat tool call rows localize seamlessly.
   - Declares 3 GUI contributions (2 native + 1 page) matching PiCode's operational surfaces, all carrying `titleI18n` and, where used, `{ $i18n }` localized labels/buttons/counters (`zh-CN` & `en-US`):
     - `session.composer.toolbar` — compact background-process count trigger next to composer controls. It shows the running count and is hidden entirely when nothing is running (history alone does not keep it visible); opens the `process-logs` side pane tab.
     - `session.capsule.section` — a session-scoped root `collapsible` with a stable `persistKey`, open by default. Its title and chevron share the host's local toggle; neither dispatches an action nor opens a surface. PiCode persists the preference per workspace and session. Running rows still open their logs and offer Stop; use the side pane or composer for the full list. The header counts only running processes; zero running processes hide the entire section even if history exists. There is no footer or collapsed-capsule badge.
     - `workspace.sidePane.tab` — one session-scoped `process-logs` page with two in-document pages. The list page shows segmented filters (全部 / 运行中 / 已结束), a clear menu (confirm before stopping running processes) and two-line rows: status node, name, status pill and live elapsed time above, command and exit code below, with a hover stop control. Selecting a row opens the detail page: a single-line header (back, status node, name, status pill, elapsed, PID, copy/stop) and a console whose title bar carries the command, line count, live indicator and wrap toggle, with bounded streaming output plus auto-scroll and jump-to-latest. Back (or Esc) returns to the list and preserves the filter and scroll position. Both follow `hostAppearance`.
       - One document, one handshake and one session-bound surface. PiCode 5.0.0-beta.4 keeps inactive side pane tabs mounted; a second page frame's transferred port can be closed by the first frame's message listener. Switching views must not mount an iframe, navigate to another document or open another surface.
       - The panel state contains raw rows, counts and `detailId` (null = history). Log text uses `guiState.streams` and `guiStream` for the selected stream. Read-only `refresh` can recover a missing snapshot or recent log on a **working** port; it is not an alternative transport. Silence is not proof of an unbound session.
   - Does NOT mount `session.row.badge`: sidebar session rows never show a process count.
   - Does NOT override `session.tool.renderer` so `process` renders through PiCode's native collapsible tool call cards.
   - Requests zero privileged host business capabilities (`requires: []`); GUI <-> Extension communication uses self-communication over `PluginGuiSessionHandle`.
2. **Process Execution Shell (`src/process-manager.mjs`)**:
   - Prefers `bash` (Git Bash on Windows via `SHELL`, `ProgramFiles\Git\bin\bash.exe`, `ProgramFiles(x86)\Git\bin\bash.exe`, `git.exe` relative path, or `bash.exe` on `PATH`; `/bin/bash` or `bash` on `PATH` on POSIX) so POSIX shell syntax (`while ...; do ...; done`, pipelines, etc.) runs directly without requiring wrapper scripts.
   - Falls back to system shell (`cmd.exe` / `sh`) only when no bash executable is found.
3. **Tools**:
   - Exactly one registered tool, `process(action, ...)`, so the session injects a single tool entry instead of one per operation.
   - `process(action: "start", command, name?, cwd?)` — `name` is the process identity in the GUI and in session notices; prompt guidelines require a short descriptive name, and when it is omitted the fallback label is only the command's program token (never the full command).
   - `process(action: "list", status?: "all" | "running" | "exited")`
   - `process(action: "output", id, tailLines?)`
   - `process(action: "stop", id)`
   - Carries a short `promptSnippet` plus three `promptGuidelines` (prefer action start over shell `&`/`nohup`; always give the process a short name; do not sleep after start, read output on demand) so the single tool stays discoverable after the merge.
4. **GUI Actions (`gui.onCall`)**:
   - `stop({ id })` — terminates the specified process tree (POSIX process group / Windows `taskkill /T /F`) without aborting the active conversation turn. Always resolves: a shell that already exited is finalized with its real exit status (`alreadyExited`) instead of being relabelled, and a stop whose tree refuses to exit is force-finalized as `killed` after the grace window. GUI stops are tagged with origin `user`; tool stops keep origin `tool`.
   - `openProcess({ id })` / `openList()` — select the log/history view, publish it, then focus `process-logs` through the extension's session handle.
   - `selectProcess({ id })` / `backToList()` — change views inside the existing tab without opening a surface. Invalid IDs do not change the selection.
   - `refresh()` — returns the current panel snapshot and selected process's recent output, without publishing state.
   - `clearFinished()` — removes exited processes from the history list and clears the log tab's active row if it was removed.
   - `clearAll()` — stops every running process (origin `user`), then clears the whole list and resets the active row.
5. **Lifecycle & State Convergence**:
   - Every process reaches a finished state on `exit`, `close`, spawn `error`, forced stop, or shutdown. `exit` schedules a short drain window (400 ms) and then finalizes without waiting for `close`, so a background grandchild holding inherited stdio can never leave a row stuck in `running` / `terminating`.
   - `stop` is idempotent: concurrent calls share one termination promise, escalate to a forced tree kill after the grace window, and finalize the row regardless of whether `close` arrives.
   - Platform caveat: once the shell has exited, Windows can no longer enumerate its reparented descendants, so such a row is finalized with the shell's real status instead of claiming a tree kill. POSIX keeps signalling the process group, which survives its leader.
   - On `session_shutdown`, all active processes spawned by the session are cleanly terminated and finalized.
   - Terminal states are reported back to the model as a `picode_process_finish` custom message with `display: false`, carrying the id, name, status, reason, origin, exit code and timing. It stays in the conversation transcript context (appended when the agent is idle, steered into a running turn) but renders nothing in the chat, so stop events never masquerade as assistant prose. Tool-initiated `process stop` results and `session_shutdown` finalization emit no notice, since the tool result already reports the former and the latter has no session left to inform.
   - Every terminal state also appends one `[process] …` marker line to the process log stream (`stopped by user after 15s`, `exited after 3s exit=0`, …), so the Side Pane log shows the outcome in place and in order.
   - Process rows display the label only (`displayTitle` = name); the full command is shown as a separate subtle line under the name (list and log detail) and never concatenated into the name.
   - `session.tool.renderer` is still not mounted: the native tool card cannot render per-call state (the native view DSL only binds `$state`/`$item`, and `initialStateActionId` is restricted to `app.dialog`), so taking it over would show identical session-wide content on every `process` card.
