# picode-plan

Standard PiCode native plugin implementing read-only **Plan Mode** with interactive Markdown plan review, inline annotations, and session progress tracking using:

- **Pi Extension** (`extensions/plan.ts` + `src/plan-state.mjs`): registers `plan_submit` and `plan_progress` tools with `defaultActive: false` so they only reach the model during the plan workflow (both in Plan mode, `plan_progress` only while an approved plan is being implemented), injects planning guidance that keeps the terminal for read-only investigation while blocking writes, persists session-scoped plan state in `picode-plan` entries (every plan carries a `planId` so decisions cannot settle a different plan with the same revision), stops the agent loop as soon as a plan is submitted, and coordinates review holds & mode transitions through `@picode/plugin-sdk` (`getPluginGui(pi)`).
- **Manifest Contributions** (`.picode-plugin/plugin.json`): declares the exclusive `plan` session mode (`/plan`), write-blocking tool policy that keeps the shell available for read-only research (`whenMode: "plan"`), isolated review page (`workspace.sidePane.tab`), composer trigger badge (`session.composer.toolbar`), and compact progress checklist (`session.capsule.section`).
- **Isolated Review Page** (`ui-src/` -> built static `ui/`): React review UI powered by `@plannotator/ui` (Apache-2.0) communicating over PiCode's `picode-native-plugin-page` v1 `MessageChannel` `guiBridge` under strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'`).
- **Multilingual Support (`zh-CN` & `en-US`)**: localized manifest metadata, tool card labels, native UI nodes, and bilingual review page controls.

## Mounted Contributions

- `plan-mode` (`mode`): exclusive session mode (`plan`, `/plan`).
- `plan-readonly` (`toolPolicy`): blocks file writes while `plan` mode is active but leaves the terminal available for read-only research (`allowShell: true`, `denyShell: false`), allowing `plan_submit` and `plan_progress`.
- `plan-review` (`workspace.sidePane.tab`, `renderer: "page"`): interactive Markdown review & annotation tab (`ui/index.html`) with `approve`, `requestChanges`, and `dismiss` actions.
- `plan-review-trigger` (`session.composer.toolbar`, `renderer: "native"`): compact trigger badge next to composer controls opening `plan-review`.
- `plan-progress` (`session.capsule.section`, `renderer: "native"`): inline step checklist in the session status capsule with `{completed}/{total}` counter; clicking a step opens `plan-review`.
- `plan-todo-drawer` (`session.composer.above`, `renderer: "native"`): collapsible checklist above the composer while the plan has unfinished steps.

## Development

```bash
npm install
npm run build:ui
npm test
npm run pack
```
