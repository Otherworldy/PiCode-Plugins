# picode-memory 规范

## 定位与职责边界

`picode-memory` 是 PiCode 的独立可选原生插件，负责项目级持久化记忆（`<workspace>/.pi/memory/`），不依赖 MCP，也不需要 PiCode 宿主硬编码任何记忆逻辑。

- **唯一文件存储**：`<workspace>/.pi/memory/`，`MEMORY.md` 为索引，`*.md` 为单条事实记忆（8 字段 frontmatter：`name`、`description`、`category`、`type`、`source`、`confirmed`、`lastConfirmed`、`expires`）。
- **配置分层与兼容迁移**：
  - 使用 PiCode 插件分层配置 `userConfig`（`enabled` 默认 `false`、`autoExtract` 默认 `true`、`extractModel` 默认空、`expiryDays` 默认 `90`）；
  - User 层可修改全局默认开关，Workspace 层可逐项目覆盖或重置；
  - 首次读取无工作区覆盖且无哨兵键 `legacyConfigImportedAt` 的项目时，通过受限 `workspace.files.read` 单次读取 `.pi/picode.json`（及 `.pi/zcode.json`）`features.memory*` 并写入 Workspace 层，同时写入不可逆私有哨兵键防复活；
  - 不保留旧全局历史目录惰性迁移。
- **双模式后端协作**：
  - **工作区 Runner（`runner/index.mjs`）**：无活跃会话时通过受限宿主原语（`workspace.files.read`/`write` 限 `.pi/memory`、`plugin.config.read/write`、`plugin.settings.read/write`、`app.models.read`、`app.models.complete`）服务记忆 CRUD、配置读写与异步 `consolidatePreview` → 显式确认 `consolidateApply`（带 `expectedSha256` / `expectedMissing` 并发校验）。
  - **宿主 `hostWrite` 载荷上限**：宿主对单次 `hostWrite` 输入限 64 KiB（超出直接回 `denied`），且单次动作最多 8 次写。因此整理请求按 UTF-8 字节预算（`HOST_REQUEST_BUDGET_BYTES`）裁剪：清单按字节封顶、索引超限按行截断；未完整展示的文件（预览截断 / 预算裁剪 / 清单封顶丢弃）一律计入 truncated，阻止模型对未见内容的 `writes`（`deletes` 仍由预览人工确认）。`consolidateApply` 按预算把 ops 分批写；runner 对超限载荷先抛 `payload_too_large`，避免与“缺少授权”混淆。
  - **会话 Pi 扩展（`extensions/memory.ts`）**：`before_agent_start` 注入 `sections.workspace_memory`（超 200 行/25000 字符截断附 WARNING）；`tool_result` 拦截 `write`/`edit` 并在 `gui.withWorkspaceFileLock` 下即时归一与对账；`agent_end` 按 3 轮 / 10 分钟门禁通过 `gui.completeModel` 静默抽取，并将游标经 `pi.appendEntry("picode-memory-cursor", ...)` 持久化到会话树；支持 `/memory` 立即抽取；`session_shutdown` 清理过期条目；写入后调用 `gui.invalidateWorkspace()` 刷新双端面板。
- **远端工作区边界**：远端 SSH 工作区不支持本地项目记忆，面板展示清晰提示并禁用写操作。
