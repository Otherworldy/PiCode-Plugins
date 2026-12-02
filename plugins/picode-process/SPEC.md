# picode-process Specification

## Overview

`picode-process` replaces host-hardcoded `pi-process-bridge` integration with a zero-host-patch standard PiCode native plugin package.

## Contracts

1. **Manifest (`.picode-plugin/plugin.json`)**:
   - Declares `piExtensions: ["extensions/processes.ts"]`.
   - Declares `displayName` / `displayNameI18n` / `descriptionI18n` and `toolLabels` (`process`) with `zh-CN` and `en-US` localization so Settings and chat tool call rows localize seamlessly.
   - Declares 4 native GUI contributions matching PiCode's native operational surfaces, all carrying `titleI18n` and `{ $i18n }` localized view labels/buttons/counters (`zh-CN` & `en-US`):
     - `session.composer.toolbar` — compact background-process count trigger next to composer controls (hidden when 0 running; opens the Side Pane log view).
     - `session.capsule.section` — `collapsible` (`variant: "section"`, open by default) running-process list inside the expanded top-right status panel (icon + command title + live elapsed timer + subtle ghost stop control; clicking a row opens the Side Pane log view; completely hidden when 0 processes are running). Collapsing it leaves the header count visible.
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
   - `process(action: "start", command, name?, cwd?)`
   - `process(action: "list", status?: "all" | "running" | "exited")`
   - `process(action: "output", id, tailLines?)`
   - `process(action: "stop", id)`
   - Carries a short `promptSnippet` plus two `promptGuidelines` (prefer action start over shell `&`/`nohup`; do not sleep after start, read output on demand) so the single tool stays discoverable after the merge.
4. **GUI Actions (`gui.onCall`)**:
   - `stop({ id })` — terminates the specified process tree (POSIX process group / Windows `taskkill /T /F`) without aborting the active conversation turn. Always resolves: a shell that already exited is finalized with its real exit status (`alreadyExited`) instead of being relabelled, and a stop whose tree refuses to exit is force-finalized as `killed` after the grace window.
   - `selectProcess({ id })` — switches the active `streamId` shown in `workspace.sidePane.tab` and updates `selected` flags.
   - `clearFinished()` — removes exited processes from the Side Pane process switcher.
5. **Lifecycle & State Convergence**:
   - Every process reaches a finished state on `exit`, `close`, spawn `error`, forced stop, or shutdown. `exit` schedules a short drain window (400 ms) and then finalizes without waiting for `close`, so a background grandchild holding inherited stdio can never leave a row stuck in `running` / `terminating`.
   - `stop` is idempotent: concurrent calls share one termination promise, escalate to a forced tree kill after the grace window, and finalize the row regardless of whether `close` arrives.
   - Platform caveat: once the shell has exited, Windows can no longer enumerate its reparented descendants, so such a row is finalized with the shell's real status instead of claiming a tree kill. POSIX keeps signalling the process group, which survives its leader.
   - On `session_shutdown`, all active processes spawned by the session are cleanly terminated and finalized.
