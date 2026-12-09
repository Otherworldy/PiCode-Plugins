# picode-memory

PiCode 原生项目记忆插件（Workspace Memory），将 `<workspace>/.pi/memory/` 的 Markdown 记忆管理、会话自动抽取与预览确认式整理能力从宿主中解耦出来。

## 功能概览

- **无会话侧栏管理（`workspace.sidePane.tab`）**：可从工作区菜单（`workspace.menu`）或命令面板（`app.commandPalette`）打开，支持搜索、分类筛选（`project | todo | extension | ui | protocol`）、过期/更新时间标签、Markdown 预览/新建/编辑/删除。
- **全局默认 + 项目覆盖（`userConfig` + `plugin.config.*`）**：可在全局设置修改默认开关，在工作区覆盖开关、自动抽取、抽取模型（`app.models.read` 动态列表）与闲置清理天数；兼容单次导入旧 `.pi/picode.json` `features.memory*` 配置。
- **会话集成（`piExtensions` + `session.capsule.*`）**：每轮按开关热注入 `MEMORY.md`，`write`/`edit` 直写即时归一，回合后门禁自动抽取并持久化游标至会话历史，支持 `/memory` 立即抽取。
- **预览确认式整理**：先生成计划，按文件查看变更前后，再一次确认。确认请求只带预览 ID，所以总量超过 64 KiB 的计划也可以分批执行；单项过大或无法在宿主配额内完成时，会在确认前报错。

## 文件与恢复

项目事实以 `.pi/memory/*.md` 为准。插件从条目的标题和描述维护 `MEMORY.md` 中的标准链接；手写段落、注释、代码示例可以保留。已确认的条目不会因闲置归档；明确的 `expires` 仍生效。过期条目移动到 `.pi/memory/.expired/`，不直接删除；需要恢复时可将文件拷回原名，并调整已过期的日期。

预览期间**不改记忆正文或索引**。变更前后内容分块暂存在工作区 `.pi/memory/.pending/`，工作区私有收据用于校验；这些是本地明文文件，不是加密存储。预览有效期 30 分钟。打开侧栏可找回仍有效的计划；放弃预览会清理草稿，过期和未发布的残留在之后生成预览时限量清理。不要将草稿提交到 Git，可自行忽略 `.pi/memory/.pending/`，插件不会修改你的 `.gitignore`。

分批写入**不是跨文件事务**。确认时若发现版本冲突会停止；若有批次已执行，不自动回滚或重放。侧栏按路径显示「与目标一致 / 仍为原版 / 内容已变化 / 无法核实」。可刷新核对磁盘，再重新生成计划。升级前生成的旧预览不能继续确认，请重新整理。

## 开发与打包

```bash
npm install
npm run build
npm test
npm run pack
```
