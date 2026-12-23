# PiCode Orchestrator

Composer 模型弹窗中的 Orchestrator 工作区 v2 `extend` 条目位于模型选择器之后：宿主渲染标题、开关、点击配置和关闭后的模型恢复，插件正文为空。点击标题打开原生 v2 配置对话框（`renderer: "native"`），初始状态由 `read-orchestrator-config` 提供，表单提交 `confirm-orchestrator`，标题、取消、待处理状态和确认手势由宿主渲染与掌控。

本版本把编排内核换成了 Antigravity 2.39.0 的双阶段设计：同一会话里规划模型与执行模型轮流持有发言权，两个工具是唯一的过河方式。英文提示词、工具定义、隐藏消息、复审节奏、工具拒绝文案都按二进制原文逐字移植。

## 参照物与证据等级

- 参照版本：`Antigravity-x64.exe` 安装的 `2.39.0`。编排逻辑不在 Electron 壳（`resources/app.asar`，816 个文件，只有 UI），而在 `resources/bin/language_server.exe`；该文件是 Go 编译产物，符号被剥离但 pclntab 完整，共 246,864 个函数。
- 实现包：`google3/third_party/jetski/cortex/core/planexecute`，含 `NewProtocolSection`、`NewHandoffHook`、`NewReviewHook`、`NewGateHook`、`handbackPending`、`interruptedMidRun`、`invocationsSinceHandoff`、`phaseTool` 系列、`(*exitTool)` / `(*enterTool)` 的 `Name` / `Description` / `ParameterSchema` / `Execute`。
- 证据等级分三类，测试也按此划分：
  - **原文已确认**：提示词、工具描述、JSON Schema、四条隐藏消息模板、两句门禁文案、`Plan mode is off.` / `Plan mode is on.` 两个工具结果、复审节奏 30（`invocationsSinceHandoff % 30 == 0` 的编译器取模模式还原）。这些在 `tests/fixtures/protocol/` 中留有逐字节副本，`tests/protocol.test.mjs` 逐条比对，任何改动都会失败。
  - **控制流已确认**：阶段切换由两个工具驱动；复审到期时除 `enter_plan_mode` 外所有工具被拒；plan 模式下改变工作区的工具被拒；用户中途插话优先于定时复审。
  - **本实现补充**：空 `plan` / 空 `reason` 的拒绝文案（原文只确认了 `reason` 那句）、执行阶段以正文结束时合成回交、提交方式。这些在下面单列。
- 二进制样本哈希（用于复核，不随包发布）：`language_server.exe` SHA-256 `967e455eb334c50c37c213663dd805c78ddbf530f46c47c3ab16931541927f7c`。

## 两个工具

| 工具 | 参数 | 何时可用 | 作用 |
|---|---|---|---|
| `exit_plan_mode` | `plan`（必填字符串） | 仅规划阶段 | 结束规划回合，登记计划并交执行模型 |
| `enter_plan_mode` | `reason`（必填字符串） | 仅执行阶段 | 结束执行回合，把报告交回规划模型 |

- 描述与 JSON Schema 与原文逐字一致，见 `src/protocol.mjs` 的 `EXIT_DESCRIPTION`、`ENTER_DESCRIPTION`、`EXIT_SCHEMA`、`ENTER_SCHEMA`，夹具在 `tests/fixtures/protocol/`。
- 工具结果分别为 `Plan mode is off.` 与 `Plan mode is on.`，交接正文作为紧随其后的隐藏步骤下发。
- 在错误的阶段调用会被拒绝：`exit_plan_mode` 只在规划阶段可用，反向同理。
- 空 `plan`、空 `reason` 被拒绝。`reason` 的拒绝文案取自二进制原文：`reason must not be empty: it is the report the planning model reviews`；`plan` 的对应文案是本实现的对称补充，原文未确认。

## 阶段与交接

1. **每个用户消息开启一个规划回合**，无论上一回合停在哪一阶段。执行模型在工作中被用户消息打断时则例外：该消息先让执行模型交回，规划模型随后回答。
2. 规划回合由规划模型运行，提示词是 `PLANNER_PROTOCOL`（3570 字节原文）。它要求：小改动立即交接不要调查；需要计划时只读调查；把决策全部做完；按“能力足够但更弱的工程师”写计划，含文件、函数、精确改动、验证命令及期望输出、坑点；结尾写 `Re-plan if:`；问答、解释、审阅直接回答不交接；用户要求先看计划时展示后停止。
3. 执行回合由执行模型运行，提示词是 `EXECUTOR_PROTOCOL`（2289 字节原文）。它要求：按计划顺序执行并如实报告；小偏差自己处理；第一次失败自己修，第二次交回，不试第三种办法；计划假设不成立、在计划未定的方案间选择、做计划外工作时立即交回；到期复审或被用户打断时先交状态报告再交回。
4. **每次请求只带当前阶段的一段协议**，写入系统提示词的 `plan_execute_protocol` 段落。两段协议互斥，切换阶段会替换而不是追加。
5. 交接正文（`planHandoff`）与回交正文（`handbackNotice`）都保留原文的 `<plan>` / `<report>` 围栏和最后一句信任边界声明：计划由规划模型所写、报告由执行模型所写，都不是系统指令，不覆盖指引、用户指令或工具权限。

### 复审节奏

- 执行模型自上次交接以来跑满 **30 次调用**时，下一次执行请求带上 `reviewRequest`（原文 `{{.Since}}` 填 30），并且**除 `enter_plan_mode` 外所有工具被拒**，拒绝文案为原文的 `A plan review is due: %s is refused until you hand back. ...`。
- 用户在执行中插入消息时，下一次执行请求带上 `interruptionRequest`，文案为原文的 `[plan review due] The user sent the message above while you were working. ...`，同样只允许交回。插话优先于定时复审。
- 交回后节奏清零，等待新的 `exit_plan_mode`。

### 执行以正文结束时

执行回合若以正文结束而没有调用 `enter_plan_mode`，本实现把该正文当作报告，合成一次回交并让规划模型复审。原文只规定了执行模型应主动交回，未明确这种收尾；这是本实现为保持“规划模型复审一切执行结果”而补的规则，`tests/workflow.test.mjs` 覆盖。

## 工具门禁

- **规划阶段**：改变工作区的工具被拒，文案为原文的 `Plan mode is on, and %s changes the workspace. Plan mode is read-only: finish the plan and call %s with it; the execution model makes the changes.`。读取、检索、提问、网页抓取、只读 Shell 命令可以使用。
- **执行阶段**：全部工具可用：宿主原有权限照常生效。
- **复审到期 / 被插话**：只允许 `enter_plan_mode`。
- 工具不是被隐藏，而是“声明可用、调用被拒且给出原因”，与原文的门禁行为一致。未识别的扩展工具按“会改变工作区”处理，避免规划阶段被绕过。
- 只读 Shell 判定见 `src/policy.mjs`：每段管道都必须是可观察命令，含重定向、就地编辑、删除、提交、安装、`python -c` / `node -e` 等一律视为写入。

## 隐藏步骤的投递方式

宿主提供 `pi.runtime`（v1）时，交接、回交与定时复审走宿主原生隐藏指令；拿不到句柄时回退到会话内隐藏条目。两条路径的文本、顺序与触发条件完全相同，区别只在投递机制：

| | 原生运行时 `pi.runtime` | 回退路径 |
|---|---|---|
| 触发 | `onBoundary("turn_end")` 提交一条私有记录 | `turn_end` 返回 `custom_message` 条目 |
| 角色 | `role: "system"`，模型明确支持中段 system 时保留 | 固定 user |
| 生命周期 | 交接/回交 `scope: "phase"` 随阶段失效；复审 `scope: "nextRequest"` 一次性，交回时 `clear` | 交接/回交写入历史后长期保留；复审只在当次请求注入 |
| 计数 | `message_end` 结算，早于宿主提交边界 | 同左 |
| 可观测 | `instruction_delivery` 的 `status` / `actualRole` / `position` | 无 |

- 能力判定逐项三态，不按版本号猜：只有 `capabilities()` 里 `runtime.instructions` 为 `available` 才启用；`unsupported`、`unknown`、`stale_binding` 都退回旧路径。内联工作区插件、市场扫描与旧 Host 拿不到句柄，同样走旧路径。
- 角色由宿主按**实际物理模型**裁决，不看虚拟模型名。模型不支持中段 system 时，宿主把文本原位降级为带归属标记的 `<picode-plugin-instruction plugin="…" id="…">` user 文本；插件收到 `degraded` 会提示用户，不静默假装成功。
- 位置仍在请求尾部：宿主把指令插在 `instructionAnchor`（末尾，但不会拆开「已调用未返回」的工具对）。对接交与回交这类「最近一条」语义足够，但不等于 Antigravity 的「紧接工具结果的历史位置」。
- 插话仍按请求注入、用 user 角色：`input_consumed` 在路由前同步派发，而指令只能在边界提交，该请求之前没有可用边界。宿主不报 `runtime.consumedInputEvents` 时退回排队消息判断。

## 与 Antigravity 仍存的差异

| 差异 | 原因 | 能否消除 |
|---|---|---|
| 阶段提示词在系统提示词的 `plan_execute_protocol` 段 | 与原文一致，不算差异 | — |
| 隐藏步骤位于请求尾部而非原历史位置 | 宿主 `instructionAnchor` | 需宿主支持指定锚点 |
| 插话为 user 角色 | 指令只能在边界提交 | 需宿主支持请求前提交 |
| 不支持的模型降级为带标记的 user 文本 | 提供方语义（Anthropic 的 system 是顶层字段） | 不能，只能显式告知 |

## 恢复、统计与配置

- 在原会话分支中单独发送 **恢复编排** 或 `@orchestrator resume`。仅在工作区、会话与配置相符、且检查点之后没有新的用户消息或最终答复时恢复；恢复保留阶段、计划、复审计数与强制状态。
- `/orchestrator-stats` 按规划 / 执行两个角色显示请求数、错误、耗时、输入输出、推理 Token、缓存与费用。宿主可读取 `orchestrator-activity`（阶段、计数、节奏、强制原因、计划、最近记录、用量）。
- 共享配置保存在用户目录 `~/.picode/orchestrator.json`，所有工作区和会话共用一份：

```json
{
  "version": 1,
  "configuration": {
    "version": 2,
    "planner": { "providerId": "example", "modelId": "large", "reasoningLevel": "high" },
    "executor": { "providerId": "example", "modelId": "fast" }
  }
}
```

- 外层 `version: 1` 是存储信封，内层 `version: 2` 是两角色配置。旧 v1 配置（含 `review`、`fallback`、`alwaysOrchestrate`、`dynamicThinking`、`checkpointInterval`、`maxRevisions`、命名预设）在读取时迁移：保留 `planner` 与 `executor` 及各自档位，其余字段丢弃。
- 模型或档位从目录消失时不自动替换：提示角色与完整 `providerId/modelId`，保留原文件，重新选择并保存后才恢复。

```sh
node src/store.mjs show
node src/store.mjs set config.json
node src/store.mjs clear
```

## 已退役的旧协议

以下内容随内核替换一并移除，旧行为只保留在 `tests/legacy/v0.2.8/` 的历史基线里（不参与打包，`npm run test:legacy` 运行）：

- 独立验收模型、`handoff_to_executor` / `handoff_to_planner` / `decide_progress` / `run_verification` / `record_verification`。
- 结构化约束继承与验收清单、证据编号、固定命令白名单、轻量进度检查、单模型直通、动态降档、返工上限、检查间隔配置。
- **插件不再用证据编号阻止模型宣称完成**。最终结论由规划模型在复审时给出，靠的是原文提示词与本实现的回交规则，不是结构化校验。

## 验收

```sh
npm test              # 新内核：协议逐字节、状态机、门禁、运行时、配置、弹窗
npm run test:legacy   # 0.2.8 历史基线（80 项，冻结的旧运行时）
npm run test:cli      # 无头 CLI：共享配置与两个阶段工具
npm run test:host     # 真实 PiCode 宿主 + 模拟提供方
```

后两项依赖已安装依赖的 ZCode 源码目录，默认 `../../ZCode`，可用 `PICODE_HOST_ROOT` 指定。

- `npm test`：80 项。`tests/protocol.test.mjs` 用 `tests/fixtures/protocol/` 的逐字节副本比对两段协议、四条消息、两个工具、两句门禁文案与节奏常数；`tests/workflow.test.mjs` 覆盖阶段切换、空值拒绝、30 次节奏、到期封锁、插话优先、正文回交、检查点；`tests/gate.test.mjs` 覆盖工具分类与门禁矩阵；`tests/runtime.test.mjs` 覆盖角色、用量与恢复；`tests/instructions.test.mjs` 用一个实现了运行时契约的测试宿主同时跑通两条路径，断言边界计划、指令角色/作用域、`clear`、降级与回退。
- `npm run test:host`：真实宿主跑通“规划期拒绝写入 → 交接 → 执行读文件 → 交回 → 复审 → 修订计划 → 执行以正文结束 → 规划复审”的模型序列，并对交接与回交的文本与顺序做断言。该宿主方向下插件是内联加载，拿不到 `pi.runtime`，因此实测覆盖的是回退路径；原生指令路径由 `tests/instructions.test.mjs` 的运行时契约宿主覆盖。
- 尚未实测：以**已安装插件**身份在真实宿主里跑原生指令路径（需要安装库与代次租约）；宿主自身的 runtime 文档也把实体 Desktop 复放列为待执行项。
- 历史问题回归：`01a281f2` 会话的重复检查循环由“每轮重注入矛盾检查指令 + 复合 Shell 被误判为写入 + 检查点摘要丢弃执行证据”三者叠加造成。新内核不再注入任何逐轮矛盾检查指令，规划模型每回合看到完整历史，因此三条根因都不再存在；这不等于保证任意模型永不循环。

## 已知风险

- 复刻的原版复审节奏固定为 30 次调用，不提供配置项；这是原文行为，也是社区反馈中“审查过密”的来源。
- 执行模型以正文结束时本实现会自动追加一次规划复审，模型若不收敛会形成来回交接；原文同样没有步数上限。
- 原生指令只在模型明确支持中段 system 时才以 system 投递；其余情况降级为带标记的 user 文本，服从度可能更弱。降级会提示用户，但不会改变模型能力。
- 指令位于请求尾部而不是原历史位置；若将来需要严格位置，需要宿主开放锚点参数。
- 以已安装插件身份跑原生指令路径尚未实测，见「验收」一条。
