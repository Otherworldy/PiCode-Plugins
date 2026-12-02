# picode-ui-design

Standard PiCode native plugin implementing **UI Design Mode** with strict `designs/*.html` write isolation, offline sandboxed HTML prototype preview, element-level visual annotations, and an approval/revision loop via:

- **Pi Extension** (`extensions/ui-design.ts` + `src/ui-design-state.mjs`): registers the `ui_design_submit` tool with `defaultActive: false` and keeps it in the model's tool loadout **only while UI Design Mode is active** (re-synced through `pi.getActiveTools()` / `pi.setActiveTools()` on mode change, session start, and before each turn), enforces workspace `designs/` HTML path validation, injects UI Design Mode prompt constraints and single-turn automatic continuation (`NUDGE_LIMIT = 1`), persists design revisions to session branch entries (`picode-ui-design`), and coordinates non-blocking review holds and mode exits through `@picode/plugin-sdk` (`getPluginGui(pi)`).
- **Manifest Contributions** (`.picode-plugin/plugin.json`): declares exclusive `ui-design` session mode (`/ui-design`), strict `designs/**/*.html|htm` + `readOnly` + `denyShell` tool policy (`whenMode: "ui-design"`), isolated review page (`workspace.sidePane.tab`) declaring `platform.untrusted-html-preview` and `page.previewBridge: "ui/bridge-script.asset.js"`, and composer trigger (`session.composer.toolbar`).
- **Isolated Review Page** (`ui-src/` -> built static `ui/`): React review UI powered by `@plannotator/ui` (Apache-2.0) `HtmlViewer` + `AnnotationToolstrip` (`exportAnnotations`) communicating over PiCode's `picode-native-plugin-page` v1 `MessageChannel` `guiBridge` and `guiRegisterHtmlPreview` protocol under strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; frame-src <previewOrigin>`).
- **Strict Offline Preview Contract**: prototypes rendered in the child sandboxed `<iframe>` (`sandbox="allow-scripts allow-modals"`, zero network access `connect-src 'none'`, zero external `https:` images/scripts/fonts) MUST be 100% self-contained using inline CSS/JS/SVG or `data:` URIs.

## Compatibility Requirements

- Requires a PiCode host with **Session Mode Plugin Platform (M1+)** and **Controlled Untrusted HTML Preview Frame (`platform.untrusted-html-preview`, M2+)** support.
- Installing on older hosts without `whenMode` policy scoping or `platform.untrusted-html-preview` is unsupported: `whenMode` would fail closed as an always-on shell/write restriction, and HTML preview rendering will remain disabled.
- After installing `picode-ui-design`, grant the **"Isolated Offline HTML Preview"** (`platform.untrusted-html-preview`) capability in Settings -> Plugins to enable prototype rendering.

## Mounted Contributions

- `ui-design-mode` (`mode`): exclusive session mode (`ui-design`, `/ui-design`).
- `ui-design-html-only` (`toolPolicy`): `whenMode: "ui-design"`, `readOnly: true`, `denyShell: true`, allowing `write`, `edit`, and `ui_design_submit` strictly for `designs/**/*.html|htm`.
- `ui-design-review` (`workspace.sidePane.tab`, `renderer: "page"`): interactive HTML review & element annotation tab (`ui/index.html`, `previewBridge: "ui/bridge-script.asset.js"`) with `approve`, `requestChanges`, and `dismiss` write gesture actions.
- `ui-design-review-trigger` (`session.composer.toolbar`, `renderer: "native"`): composer toolbar button opening `ui-design-review` once a prototype is submitted (`hasPrototype`).

## Development

```bash
npm install
npm run build:ui
npm test
npm run pack
```
