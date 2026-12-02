# picode-process

Standard PiCode native plugin for background shell process management using:
- **Pi Extension** (`extensions/processes.ts` + `src/process-manager.mjs`): registers a single `process` tool (`action`: `start` / `list` / `output` / `stop`) in the Pi agent loop, so the session injects one tool entry rather than one per operation. Prefers `bash` (Git Bash on Windows when available) so POSIX shell scripts and loops run directly without wrapper scripts. The model is asked to name every process it starts: UI rows show that name instead of the raw command.
- **Session Notifications**: every terminal state (GUI stop, unexpected or normal exit, spawn failure) reaches the model as a `picode_process_finish` custom message with `display: false` — kept in context (appended when idle, steered into a running turn) but never rendered as chat text. The user-facing trace lives in the status capsule and the process log stream (`[process] stopped by user after 15s`). The model's own `process stop` result and `session_shutdown` stay silent.
- **PiCode Unified GUI Bridge** (`pi.gui`): publishes live process counts/lists, streams bounded stdout/stderr chunks to the full-height log panel, and handles `stop` / `selectProcess` / `clearFinished` actions without interrupting the active conversation turn.
- **Multilingual Support (`zh-CN` & `en-US`)**: localized manifest metadata (`displayNameI18n`, `descriptionI18n`), extension tool card labels (`toolLabels`), contribution/action titles (`titleI18n`), and dynamic `$i18n` view/status text.

## Mounted GUI Surfaces

- `session.composer.toolbar`: shows compact background-process count trigger next to composer controls (hidden when 0 running; opens `process-logs`).
- `session.capsule.section`: collapsible process list inside the expanded top-right status capsule — running rows with live elapsed timer and Stop button, followed by up to five recent finished rows labelled with their outcome (用户已停止 / 已完成 / 已失败).
- `session.capsule.badge`: running-process count chip on the collapsed (mini) top-right capsule, so the count stays visible when the list is folded away.
- `workspace.sidePane.tab`: full-height monospace log panel (`process-logs`) in the Side Pane, placing active-highlighted process switcher chips above the selected process name (with its command on a subtle second line) and controls, followed by the streaming log.

Sidebar session rows never show a process count (`session.row.badge` is intentionally not mounted).

## Development

```bash
npm test
npm run pack
```
