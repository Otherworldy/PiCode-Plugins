# picode-process Specification

## Overview

`picode-process` replaces host-hardcoded `pi-process-bridge` integration with a zero-host-patch standard PiCode native plugin package.

## Contracts

1. **Manifest (`.picode-plugin/plugin.json`)**:
   - Declares `piExtensions: ["extensions/processes.ts"]`.
   - Declares `displayName` / `displayNameI18n` / `descriptionI18n` and `toolLabels` (`process_start`, `process_list`, `process_output`, `process_stop`) with `zh-CN` and `en-US` localization so Settings and chat tool call rows localize seamlessly.
   - Declares 4 native GUI contributions matching PiCode's native operational surfaces, all carrying `titleI18n` and `{ $i18n }` localized view labels/buttons/counters (`zh-CN` & `en-US`):
     - `session.row.badge` — live count badge on sidebar session rows (hidden when 0 running).
     - `session.composer.toolbar` — compact background-process count trigger next to composer controls (hidden when 0 running; opens the Side Pane log view).
     - `session.capsule.section` — compact inline running-process rows inside the expanded top-right status panel (icon + command title + live elapsed timer + subtle ghost stop control; clicking a row opens the Side Pane log view; completely hidden when 0 processes are running). Does NOT inject a tag into the collapsed capsule (`session.capsule.badge`).
     - `workspace.sidePane.tab` — clean full-height monospace log stream view in the Side Pane (`process-logs`), placing the process switcher chips (with clear active-selection highlight via `active: { $bind: "$item.selected" }`) above the selected process command/actions bar (`activeTitle`, Stop, Clear), followed by the full-height log viewport.
   - Does NOT override `session.tool.renderer` so `process_start` / `process_list` / `process_output` / `process_stop` render through PiCode's native collapsible tool call cards.
   - Requests zero privileged host business capabilities (`requires: []`); GUI <-> Extension communication uses self-communication over `PluginGuiSessionHandle`.
2. **Process Execution Shell (`src/process-manager.mjs`)**:
   - Prefers `bash` (Git Bash on Windows via `SHELL`, `ProgramFiles\Git\bin\bash.exe`, `ProgramFiles(x86)\Git\bin\bash.exe`, `git.exe` relative path, or `bash.exe` on `PATH`; `/bin/bash` or `bash` on `PATH` on POSIX) so POSIX shell syntax (`while ...; do ...; done`, pipelines, etc.) runs directly without requiring wrapper scripts.
   - Falls back to system shell (`cmd.exe` / `sh`) only when no bash executable is found.
3. **Tools**:
   - `process_start(command, name?, cwd?)`
   - `process_list(status?)`
   - `process_output(id, tailLines?)`
   - `process_stop(id)`
4. **GUI Actions (`gui.onCall`)**:
   - `stop({ id })` — terminates the specified process tree cleanly without aborting the active conversation turn.
   - `selectProcess({ id })` — switches the active `streamId` shown in `workspace.sidePane.tab` and updates `selected` flags.
   - `clearFinished()` — removes exited processes from the Side Pane process switcher.
5. **Lifecycle**:
   - On `session_shutdown`, all active processes spawned by the session are cleanly terminated.
