# picode-memory

PiCode 原生项目记忆插件（Workspace Memory），将 `<workspace>/.pi/memory/` 的 Markdown 记忆管理、会话自动抽取与预览确认式整理能力从宿主中解耦出来。

## 功能概览

- **无会话侧栏管理（`workspace.sidePane.tab`）**：可从工作区菜单（`workspace.menu`）或命令面板（`app.commandPalette`）打开，支持搜索、分类筛选（`project | todo | extension | ui | protocol`）、过期/更新时间标签、Markdown 预览/新建/编辑/删除。
- **全局默认 + 项目覆盖（`userConfig` + `plugin.config.*`）**：可在全局设置修改默认开关，在工作区覆盖开关、自动抽取、抽取模型（`app.models.read` 动态列表）与闲置清理天数；兼容单次导入旧 `.pi/picode.json` `features.memory*` 配置。
- **会话集成（`piExtensions` + `session.capsule.*`）**：每轮按开关热注入 `MEMORY.md`，`write`/`edit` 直写即时归一，回合后门禁自动抽取并持久化游标至会话历史，支持 `/memory` 及胶囊按钮立即抽取。
- **预览确认式整理（`Consolidate`）**：通过长时异步作业生成增/改/删结构化变更预览与 SHA-256 并发令牌，经用户明确确认后原子批量落盘。

## 开发与打包

```bash
npm install
npm run build
npm test
npm run pack
```
