# picode-process

Standard PiCode native plugin for background shell process management using:
- **Pi Extension** (`extensions/processes.ts` + `src/process-manager.mjs`): registers a single `process` tool (`action`: `start` / `list` / `output` / `stop` / `watch`) in the Pi agent loop, so the session injects one tool entry rather than one per operation. Prefers `bash` (Git Bash on Windows when available) so POSIX shell scripts and loops run directly without wrapper scripts. The model is asked to name every process it starts: UI rows show that name instead of the raw command.
- **Log keyword watch**: `process start` accepts `watch: ["error", "ready in"]` and `process watch` arms keywords on a process that is already running. Matching is a case-insensitive literal substring over the live stdout/stderr (no regex, so brackets and `*` are literal), carrying the previous 256 chars so a keyword split across two chunks still fires. Only output produced after arming can match, at most 20 keywords per process. Each keyword reports once, then disarms; arm it again with another `process watch` call.
- **Session Notifications**: every terminal state (GUI stop, unexpected or normal exit, spawn failure) reaches the model as a `picode_process_finish` custom message with `display: false` — kept in context (appended when idle, steered into a running turn) but never rendered as chat text. The user-facing trace lives in the status capsule and the process log stream (`[process] stopped by user after 15s`). The model's own `process stop` result and `session_shutdown` stay silent.
- **Automatic reply on a log hit**: a watch hit is delivered as a `picode_process_watch` custom message with `display: false` and `{ triggerTurn: true }`, so an idle session starts one reply by itself (a streaming turn receives it as a steer) instead of the model polling `process output`. The content names the keyword, elapsed time, running/finished state, the matched line and up to 7 preceding lines; the log stream records `[process] watch matched "error"` in place, and the row pill flips from `watch` to `matched`. A hit inside the exit drain window is reported as already exited, so the model is not told to re-arm a dead process.
- **PiCode Unified GUI Bridge** (`pi.gui`): publishes live process counts/lists, streams bounded stdout/stderr chunks to the full-height log panel, and handles process selection, stopping, and clearing without interrupting the active conversation turn.
- **Multilingual Support (`zh-CN` & `en-US`)**: localized manifest metadata (`displayNameI18n`, `descriptionI18n`), extension tool card labels (`toolLabels`), contribution/action titles (`titleI18n`), and dynamic `$i18n` view/status text.

## Mounted GUI Surfaces

- `session.composer.toolbar`: compact running-process count trigger next to composer controls (hidden when nothing is running; opens `process-logs`).
- `session.capsule.section`: live-process list inside the expanded top-right status capsule, mirroring the subagent list — running rows only (status node, name, command, live elapsed timer, ghost Stop), no footer row. Click the title or chevron to fold the list locally, without sending a plugin request. PiCode remembers this choice per session. Open history from the side pane or composer, or click a running row for its log. The heading counts only running processes. When the last one finishes, the whole section disappears; history remains in the side pane. The collapsed capsule has no process tag (`session.capsule.badge` is not mounted).
- `workspace.sidePane.tab` — **one session-scoped Processes tab** (`process-logs`) with two in-document pages. The list page has status filters, a clear menu and two-line rows (status node, name, status pill, live elapsed; command and exit code below, hover Stop). Selecting a row opens the detail page: a single-line identity header (back, node, name, status, elapsed, PID, copy/stop) and a console whose title bar carries the command, line count, live indicator and wrap toggle, plus auto-scroll and jump-to-latest. Back (or Esc) returns to the list and preserves the filter and scroll position. Native entries use the extension handle to focus this tab on the list or a particular process. Both pages share a MessagePort; no second page opens.

Sidebar session rows never show a process count (`session.row.badge` is intentionally not mounted).

## Development

```bash
npm test
npm run pack
```
