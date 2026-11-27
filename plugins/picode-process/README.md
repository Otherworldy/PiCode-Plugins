# picode-process

Standard PiCode native plugin for background shell process management using:
- **Pi Extension** (`extensions/processes.ts` + `src/process-manager.mjs`): registers `process_start`, `process_list`, `process_output`, and `process_stop` tools in the Pi agent loop. Prefers `bash` (Git Bash on Windows when available) so POSIX shell scripts and loops run directly without wrapper scripts.
- **PiCode Unified GUI Bridge** (`pi.gui`): publishes live process counts/lists, streams bounded stdout/stderr chunks to the full-height log panel, and handles `stop` / `selectProcess` / `clearFinished` actions without interrupting the active conversation turn.
- **Multilingual Support (`zh-CN` & `en-US`)**: localized manifest metadata (`displayNameI18n`, `descriptionI18n`), extension tool card labels (`toolLabels`), contribution/action titles (`titleI18n`), and dynamic `$i18n` view/status text.

## Mounted GUI Surfaces

- `session.row.badge`: shows active session running process count badge in the sidebar task list (hidden when 0 running).
- `session.composer.toolbar`: shows compact background-process count trigger next to composer controls (hidden when 0 running; opens `process-logs`).
- `session.capsule.section`: compact inline running-process rows inside the expanded top-right status capsule with live elapsed timer and Stop button (hidden when 0 running).
- `workspace.sidePane.tab`: full-height monospace log panel (`process-logs`) in the Side Pane, placing active-highlighted process switcher chips above the selected process command/controls and streaming logs.

## Development

```bash
npm test
npm run pack
```
