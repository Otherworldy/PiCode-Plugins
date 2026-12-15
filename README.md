# PiCode Official Plugins

Official native plugins and marketplace index for [PiCode](https://github.com/Otherworldy/PiCode).

## Marketplace URL

PiCode v5.0.0+ pre-registers this marketplace (`picode-plugins-official`) automatically. To add it manually in **Settings → Plugins → Add Marketplace**:

```text
https://raw.githubusercontent.com/Otherworldy/PiCode-Plugins/main/marketplace.json
```

## Included Plugins

| Plugin | Display Name | Category | Description |
| --- | --- | --- | --- |
| `picode-plan` | 计划模式 / Plan Mode | Productivity | Read-only planning mode with interactive Markdown plan review and session task progress. |
| `picode-ui-design` | UI 设计 / UI Design | Developer Tools | Build and annotate self-contained HTML UI prototypes under `designs/` in an isolated offline preview. |
| `picode-memory` | 项目记忆 / Workspace Memory | Productivity | Persistent project-scoped memory with layered settings, automatic extraction, and diff-reviewed consolidation. |
| `picode-process` | 后台进程 / Background Processes | Developer Tools | Run and monitor background shell processes with live log streaming and lifecycle controls. |
| `picode-ask-me` | 结构化提问 / Ask Me | Utilities | Ask questions in the native dialog with Markdown comparisons, bulleted option details, and single-choice previews. |
| `picode-orchestrator` | 模型编排 / Orchestrator | Productivity | Coordinate planner, executor, and review models in one session with stage-aware routing and handoff tracking. |
| `picode-acceptance` | 需求验收单 / Acceptance Sheet | Developer Tools | Confirm expected behavior per scenario, link tests, and review observed evidence before signing off. |
| `picode-session-recall` | 会话回溯 / Session Recall | Productivity | Read earlier conversation text that context compaction removed from the current session branch. |

## Local Packaging & Verification

```bash
# Pack all plugins and regenerate marketplace.json
npm run pack:all

# Run all plugin test suites
npm run test:all

# Verify marketplace.json, local zip sha256, and plugin manifests
npm run verify
```

## Releasing a Plugin Update

1. Bump `version` in `plugins/<name>/.picode-plugin/plugin.json` and `plugins/<name>/package.json`.
2. Run `npm run pack:all` and `npm run verify` to update `marketplace.json`.
3. Commit and push to `main`, then push tag `<name>-v<version>` (e.g. `picode-plan-v0.1.1`) to trigger the release workflow.
