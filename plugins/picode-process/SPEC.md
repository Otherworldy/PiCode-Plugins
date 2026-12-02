# picode-process Specification

## Overview

`picode-process` replaces host-hardcoded `pi-process-bridge` integration with a zero-host-patch standard PiCode native plugin package.

## Contracts

1. **Manifest (`.picode-plugin/plugin.json`)**:
   - Declares `piExtensions: ["extensions/processes.ts"]`.
   - Declares `displayName` / `displayNameI18n` / `descriptionI18n` and `toolLabels` (`process`) with `zh-CN` and `en-US` localization so Settings and chat tool call rows localize seamlessly.
   - Declares 4 native GUI contributions matching PiCode's native operational surfaces, all carrying `titleI18n` and `{ $i18n }` localized view labels/buttons/counters (`zh-CN` & `en-US`):
     - `session.composer.toolbar` — compact background-process count trigger next to composer controls (hidden when 0 running; opens the Side Pane log view).
     - `session.capsule.section` — `collapsible` (`variant: "section"`, open by default) process list inside the expanded top-right status panel: running rows first, then up to five most recent finished rows (`$item.displayStatus`, e.g. 用户已停止 / 已完成 / 已失败) with their final duration and no stop control. Running rows keep the live elapsed timer and subtle ghost stop control. Clicking a row opens the Side Pane log view. The section is hidden only when no process exists (running or finished). Collapsing it leaves the header count visible.
     - `session.capsule.badge` — running-process count chip on the collapsed (mini) top-right capsule, so the composer trigger and the top-right capsule always agree.
     - `workspace.sidePane.tab` — clean full-height monospace log stream view in the Side Pane (`process-logs`), placing the process switcher chips (with clear active-selection highlight via `active: { $bind: "$item.selected" }`) above the selected process command/actions bar (`activeTitle`, Stop, Clear), followed by the full-height log viewport.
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
   - `selectProcess({ id })` — switches the active `streamId` shown in `workspace.sidePane.tab` and updates `selected` flags.
   - `clearFinished()` — removes exited processes from the Side Pane process switcher.
5. **Lifecycle & State Convergence**:
   - Every process reaches a finished state on `exit`, `close`, spawn `error`, forced stop, or shutdown. `exit` schedules a short drain window (400 ms) and then finalizes without waiting for `close`, so a background grandchild holding inherited stdio can never leave a row stuck in `running` / `terminating`.
   - `stop` is idempotent: concurrent calls share one termination promise, escalate to a forced tree kill after the grace window, and finalize the row regardless of whether `close` arrives.
   - Platform caveat: once the shell has exited, Windows can no longer enumerate its reparented descendants, so such a row is finalized with the shell's real status instead of claiming a tree kill. POSIX keeps signalling the process group, which survives its leader.
   - On `session_shutdown`, all active processes spawned by the session are cleanly terminated and finalized.
   - Terminal states are reported back to the model as a `picode_process_finish` custom message with `display: false`, carrying the id, name, status, reason, origin, exit code and timing. It stays in the conversation transcript context (appended when the agent is idle, steered into a running turn) but renders nothing in the chat, so stop events never masquerade as assistant prose. Tool-initiated `process stop` results and `session_shutdown` finalization emit no notice, since the tool result already reports the former and the latter has no session left to inform.
   - Every terminal state also appends one `[process] …` marker line to the process log stream (`stopped by user after 15s`, `exited after 3s exit=0`, …), so the Side Pane log shows the outcome in place and in order.
   - Process rows display the label only (`displayTitle` = name); the full command is shown as a separate subtle line in the Side Pane header (`activeCommand`), never concatenated into the name.
   - `session.tool.renderer` is still not mounted: the native tool card cannot render per-call state (the native view DSL only binds `$state`/`$item`, and `initialStateActionId` is restricted to `app.dialog`), so taking it over would show identical session-wide content on every `process` card.
