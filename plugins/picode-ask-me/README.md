# Ask Me · PiCode 结构化提问

**0.4.0** 把问题、解释和示例分开显示。每题都可以选择选项、写补充、附截图，或只用一张图回答。模型不需要预先猜到你想贴图。答案会回到**发起提问的那次工具调用**，不是另外发送一条聊天消息。

## 使用

1. 从下面的 ZIP 安装到**包含调用级 `toolInteraction v1` 的 PiCode 构建**，在本地工作区启用插件。
2. 授予会话能力 **`session.toolInteraction.respond`**；需要图片时再授予 **`session.toolInteraction.images`**。旧的 `ask` 授权不能代替这两项。换包后按宿主提示重新审核，并新建或重载会话。
3. 让模型用 **`ask_user_question`** 提问。在任一题点 **选图 / 粘贴截图** 跳到该题的 PiCode 图片区域，再粘贴或选择文件。缩略图、移除、上传和确认都由宿主负责。文字、选项和图片可以共存。
4. 点 **在 PiCode 中核对答案**，检查宿主显示的题目、文字与缩略图后确认。也可直接使用宿主的核对/取消控件。空题不会被补答；取消不会触发第二张问卷。

**兼容范围：**
- 普通 `5.0.0-beta.4` 安装包不等于包含新协议的开发构建。老宿主请继续使用 **0.3.0**，不要把新版 ZIP 当作兼容降级包。
- 是否能附图，以**当前问卷的宿主能力查询**为准，不是看模型名或聊天框能否发图。当前已核查宿主仅对内置 Pi AI 1.7.0 的原生 Anthropic 视觉路线开放有序图片结果；OpenAI、自定义 provider、未授权等情况下仍可选项或文字回答。插件不绕过限制，不转传路径/base64，不自动切模型。
- 这是**逐题附件**，不是在文字光标处插图。宿主当前接收静态 PNG、JPEG、WebP；每次最多 8 张，单张 20 MiB，总计 64 MiB，单边 ≤ 8192、总像素 ≤ 1600 万。正式确认前以宿主预览为准。
- 需有活动的本地会话及 Desktop 或配对 Web 客户端。若初次提问时只能用原生只读问卷，可独立授权 `ask` 并用 **`ask_user_question_text`**（仅文字）。这不是同一调用的自动回退。

## 问题示例

新版保留原来的提问参数；开放题可以省略 `options`。建议每次 1–4 题，最多 32 题 / 每题 32 个选项，整份声明最多 64 KiB（不含回答图片）。

~~~json
{
  "questions": [
    {
      "header": "交付范围",
      "question": "这次要优先交付哪个方案？",
      "context": "| 方案 | 影响 |\n| --- | --- |\n| 修复 | 不改布局 |\n| 改版 | 调整导航 |",
      "options": [
        { "label": "修复", "description": "只解决**现有问题**。", "preview": "- 修复保存失败\n- 保留快捷键" },
        { "label": "改版", "description": "同时调整导航，需要再验收一轮。" }
      ]
    },
    { "header": "现场截图", "question": "问题出现在哪里？" }
  ]
}
~~~

简短标签始终是纯文本。题干、`context`、选项说明和可独立展开的 `preview` 支持标题、列表、强调、引用、围栏代码和表格，多选也能看示例。模型提供的 HTML 不会执行；链接仅显示文字，图片语法仅显示替代文字，不会下载资源。

## 构建与安装

Node 24.14+ (24.x)，Python 3。生成的 ZIP 使用固定条目、时间戳和 SHA-256；页面、SDK 和 Markdown 解析器均已随包提供，无运行时 npm 安装、CDN、MCP 或配套服务。

~~~sh
npm ci
npm test
npm run pack
# Desktop: Settings → Plugins → Install from local，选择以下 ZIP；或：
picode plugins install-local dist/picode-ask-me-0.4.0.zip
picode plugins enable picode-ask-me@picode-local
~~~

建议导入 ZIP，而非包含开发依赖的工作目录。可选本地市场索引：`python scripts/pack.py --marketplace --base-url http://127.0.0.1:8765`，仅在需要时提供本地 HTTP 服务。构建不会安装插件、修改宿主或授予权限。

## 开发与验证

- `src/rich.mjs` / `src/interaction.mjs`：一次性 JSONL 工具、按题字段及有序图片结果。`src/native.mjs` 复用传输生命周期，保留独立的文字问卷。
- `ui/`：沙箱答题页；只用公开的页面 SDK 读取草稿、更新字段、定位宿主图片区和请求核对。`ui/vendor/` 随源码提交，许可证在 `licenses/`。
- `npm test`：参数、清单、真实子进程协议、页面 DOM/MessageChannel、草稿写入与可复现打包。设置 **`PICODE_REPO_ROOT`** 为包含新接口的**已构建**宿主仓库后，同一命令还会从临时目录解压刚生成的 ZIP，验证真实宿主解析其清单、调用包内子进程，并把第二题的 PNG 引用还原为图片内容。不会构建或写入宿主。
- 只有更新随包模块时才需要 `PICODE_REPO_ROOT=/path/to/PiCode npm run vendor:update`（Git Bash）。脚本从宿主 SDK 的公共编译入口和锁定的 Marked 版本重建插件自己的两个浏览器模块。
- 协议边界与兼容策略见 [SPEC.md](SPEC.md)。
