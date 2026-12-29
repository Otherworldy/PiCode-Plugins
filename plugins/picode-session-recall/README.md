# picode-session-recall（会话回溯）

Pi 的上下文压缩只改变模型当前看到的上下文，原始会话记录仍保留在 Pi Session 中。本插件注册一个只读工具 `session_recall`，让模型按需取回当前会话分支里**已被压缩省略**的早期用户、助手、工具调用与工具结果。

它不接管、不修改 Pi 的压缩流程，不写会话记录，不建立额外索引，也不调用额外模型。

## 安装

```sh
npm ci
npm test
npm run package:zip
```

`npm run package:zip` 生成 `dist/picode-session-recall-0.2.0.zip` 与对应 `.sha256`，在 PiCode 插件页通过“本地导入”选择 ZIP 即可。`SPEC.md` 记录了数据范围、接口与验收场景。

## 工具用法

| action | 用途 | 主要参数 |
| --- | --- | --- |
| `overview` | 查看压缩次数、可回溯数量（含工具调用/结果）、各压缩段落与早期用户消息锚点 | `limit`、`includeTools` |
| `search` | 关键词搜索被压缩的正文、工具调用与工具结果 | `query`、`includeTools`、`role`、`kind`、`order`、`limit`、`cursor` |
| `list` | 按顺序浏览被压缩的正文、工具调用与工具结果 | `includeTools`、`role`、`kind`、`order`、`limit`、`cursor` |
| `read` | 读取指定条目原文与相邻回溯条目 | `entryId`、`includeTools`、`before`、`after`、`offset` |

示例：

```json
{ "action": "search", "query": "不允许修改", "role": "user", "limit": 5 }
```

```json
{ "action": "read", "entryId": "a8f291bc", "before": 2, "after": 2 }
```

## 数据范围

回溯候选 = `ctx.sessionManager.getBranch()`（当前分支完整记录）− `buildContextEntries()`（压缩后仍然生效的条目）。

因此：

- 只包含被压缩折叠掉的 `user` / `assistant` 正文、assistant 的工具调用和工具结果；仍在当前上下文里的消息不会重复返回。
- 默认包含工具调用与工具结果；四个动作都支持 `includeTools=false`。此时，助手同一条消息中的正文仍可回溯，工具调用和工具结果不返回。
- 其他分支、已删除（`context_edit` 置空）、思考内容、系统提示词、插件私有状态都不返回。
- 当前分支上最后一次 `context_edit` 生效，读到的是修订后的正文。
- `session_recall` 自己的历史结果属于工具结果，不会被再次回溯。

## 输出上限

| 项目 | 默认 | 上限 |
| --- | --- | --- |
| 每次列出条目 | 5 | 20 |
| 单条预览 | 300 字符 | — |
| 单次输出预算（四个动作） | 8,000 字符 | 20,000 字符 |
| 原文分页 | 4,000 字符/页 | — |
| 相邻消息 | 各 2 条 | 各 6 条 |

内容被截断或仍有剩余时，工具会返回 `cursor` 或 `offset`，模型可继续读取；分页只在真正返回的条目上计数，续读参数始终保留。概览不回显压缩摘要正文。

## 已知边界

- 首版只做关键词匹配（多词需同时命中），不做语义或跨会话检索。
- 模型仍可能意识不到自己缺信息；插件通过工具描述与 `promptGuidelines` 提示在引用旧讨论、核实约束或准备重复已尝试的做法时调用。
- 回溯内容是历史证据，应以较新的用户指示为准。

## 目录

```text
.picode-plugin/plugin.json   插件清单（piExtensions + toolLabels）
extensions/recall.ts         注册 session_recall 的 Pi Extension
src/recall.ts                候选构建、四个动作与输出预算
src/text.ts                  正文提取、片段与分页
tests/                       基于 Pi 1.7.0 真实 SessionManager 的用例
scripts/pack.py              可复现的本地导入 ZIP
```
