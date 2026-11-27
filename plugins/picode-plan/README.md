# picode-plan

Standard PiCode native plugin implementing read-only **Plan Mode** with interactive Markdown plan review, inline annotations, and session progress tracking using:

- **Pi Extension** (`extensions/plan.ts` + `src/plan-state.mjs`): registers `plan_submit` and `plan_progress` tools, injects concise read-only planning guidance while Plan mode is active, persists plan state in session entries (`picode-plan`), and coordinates review holds & mode transitions through `@picode/plugin-sdk` (`getPluginGui(pi)`).
- **Manifest Contributions** (`.picode-plugin/plugin.json`): declares the exclusive `plan` session mode (`/plan`), read-only + deny-shell tool policy (`whenMode: "plan"`), isolated review page (`workspace.sidePane.tab`), composer trigger badge (`session.composer.toolbar`), and compact progress checklist (`session.capsule.section`).
- **Isolated Review Page** (`ui-src/` -> built static `ui/`): React review UI powered by `@plannotator/ui` (Apache-2.0) communicating over PiCode's `picode-native-plugin-page` v1 `MessageChannel` `guiBridge` under strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'`).
- **Multilingual Support (`zh-CN` & `en-US`)**: localized manifest metadata, tool card labels, native UI nodes, and bilingual review page controls.

## Mounted Contributions

- `plan-mode` (`mode`): exclusive session mode (`plan`, `/plan`).
- `plan-readonly` (`toolPolicy`): read-only + deny-shell policy while `plan` mode is active, allowing `plan_submit` and `plan_progress`.
- `plan-review` (`workspace.sidePane.tab`, `renderer: "page"`): interactive Markdown review & annotation tab (`ui/index.html`) with `approve`, `requestChanges`, and `dismiss` actions.
- `plan-review-trigger` (`session.composer.toolbar`, `renderer: "native"`): compact trigger badge next to composer controls opening `plan-review`.
- `plan-progress` (`session.capsule.section`, `renderer: "native"`): inline step checklist in the session status capsule with `{completed}/{total}` counter; clicking a step opens `plan-review`.

## Development

```bash
npm install
npm run build:ui
npm test
npm run pack
```
