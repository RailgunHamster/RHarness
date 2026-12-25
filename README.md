# RHarness (`dsh-superagent`)

> **迈向更自主的智能体系统（Towards a More Autonomous Agent System）。** 基于 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 架构构建，支持独立常驻服务、全模块化插件架构（涵盖 **个人助理 Claw**、**工程对话**、**长期记忆**、**前端 UI 视图插槽 `ctx.slots`**、**RHFiles/RHRemote 多路径分布式设备组** 与 **角色分时模型配置组**），并支持在 **DSH**、**Antigravity CLI**、**Cursor** 与 **Human（人工控制台）** 之间按角色独立选型。

`RHarness`（`dsh-superagent`）是一套主动式研发与日常协同智能体系统：

1. **双域隔离与单向原话流转（`个人助理 → 工程对话`）**：
   - **个人助理（Tab 1，`@rharness/plugin-claw-assistant`）**：负责日常问答、随手记、图文交流与长期记忆（`memory_save` / `memory_search` / `memory_list` / `memory_delete`）。当个人助理判断某段对话需要推进工程代码研发时，助理会生成简短总结，并将**助理总结 + 用户发给助理的一字不改原话 + 全部原始图片**打包单向递交至「工程对话」。
   - **工程对话（Tab 2，`dsh-superagent`）**：工程评估主会话（`orchestrator` / `Eval`）100% 保持原生的 `complete: true` 严苛契约，零个人助理工具污染。工程 `Eval` 模型对所有请求（含个人助理递交的请求）拥有**独立研判与拒收权**：确认属于明确研发需求则建立带不可变授权（`Mandate`）的独立 Git Worktree 工单（`Ticket`）；若属日常备忘或方向未定则直接拒收（`ignore`）并给出理由。
2. **插件核心与网页扩展**
   - 4318 网页通过 Rust 宿主使用 [rh-cordis v0.1.1](https://github.com/RailgunHamster/rh-cordis/tree/v0.1.1) 装配 C# 资讯、对话读取和草稿插件。插件依赖、按次调用及热替换由上游实现。节点状态接口可查看活动版本、进程及装配错误。详见 [原生运行时](docs/011-native-runtime.md)。
   - 顶栏各功能窗口（`个人助理`、`工程对话`、`记忆与知识库`、`🧩 插件中心`、`管线追踪`、`系统管理`）及后台扩展能力共 **13 个一等公民插件**，均可在「🧩 插件中心」实时启停与审计。顶栏支持标签栏分组：多个视图注册同一标签栏名字即合并为一个入口（如长期记忆库、思源知识库与「🎭 人设·表情·城市」维护页同属「记忆与知识库」），栏内自行分位。
3. **分布式设备组与四重地址容灾（`@rharness/plugin-device-group`）**：
   - 融合 `ECDSA P-256` 签名一次性邀请码入组与四重网络地址自动容灾回退（`局域网 IP` → `不变机器名 Hostname` → `Tailscale MagicDNS 域名` → `Tailscale IP`），支持跨机器派发 Worker 工单并通过 Git Bundle 自动快进合入 `main` 分支。
4. **可视化模型配置组与角色 N 段分时调度（`@rharness/plugin-model-profiles`）**：
   - 与系统设置共享同一套双栏可视化模型选择器（点选提供商、模型与推理强度，无需手填字符串），支持配置组（`组1` / `组2` / `组3`）一键切换，以及每个角色（`Eval` 与 `Worker`）独立配置任意 $N$ 段高低峰时间窗口。

核心设计原则：**尽可能少地占用人的注意力，尽可能多地交付确定性价值。** 详见 [docs/000-philosophy.md](docs/000-philosophy.md)。

## 快速开始（独立服务模式）

```sh
pnpm install
pnpm build
pnpm start
```

默认监听 `http://127.0.0.1:4318`（可通过 `--port` / `DSH_SUPERAGENT_PORT`、`--host 0.0.0.0` 与 `--state-dir` / `DSH_SUPERAGENT_STATE_DIR` 覆盖；停止后台服务可执行 `pnpm stop`）。完整的单机/多机部署、手机端 PWA 接入与全套插件说明请直接阅读 **[009 Standalone Deployment & Plugin Guide（独立部署与全套插件指南）](docs/009-standalone-and-plugins.md)**。

- **内置消息源（Sources）**：默认启用本地面板源（`panel`），支持文字与多图粘贴/拖拽；飞书源（`feishu`）与 GitHub 仓库源（`github`）可在「系统管理 → 设置 → 来源」或「🧩 插件中心」中随时启用。
- **角色模型与分时配置组**：通过顶栏「配置组」或「系统管理 → 设置 → 评估 / 执行」，采用统一的可视化列表为 `Eval`（主控评估）和 `Worker`（工单执行器）选择 `dsh`、`antigravity`、`cursor` 或 `human` 模型及高低峰自动切换时段。

## 原生会话（第一版：同机 DSH）

在本机打开 `http://127.0.0.1:4318/#federation`。这里连接的是正在运行的 DSH Web 主会话，和 DSH 里的同一条对话共用历史与模型，不会新开一个后台模型来模拟它。已有工程对话和工作组照常使用。

1. 在 DSH Web 的「插件 → 添加本地插件」中选择本仓库的 `connectors/dsh` 目录并启用「RHarness 原生会话桥」（以 DSH 0.3.0-rc.2 验证）。本地安装链接源码，勿随意移动。不要将 RHarness 仓库根目录当成此连接器安装。
2. 在「原生会话」点击“从已登录的 DSH 获取一次性配对码”，用已登录本机 DSH 的浏览器打开。将 16 位码粘回 RHarness，码两分钟有效且只能用一次。配对仅在本机同源浏览器生效，24 小时或 RHarness 重启后重新配对。不要分享配对码或本机连接描述文件。
3. 选择已有主会话，或新建并指定模型和推理强度。即时引导和排队由 DSH 处理。断开页面同步不取消任务，也不暂停已启用的自动审计；如需停止审计，先点“暂停”或解除绑定。取消浏览器配对只撤销该浏览器的读取与操作权限。要关闭整个连接，在 DSH 禁用连接器。
4. 在执行会话的“协作”栏选择另一个独立主会话，建议新建专用审计会话。填写要求，可通过“与审计员交流”直接补充标准，再返回执行会话。每个会话只能参加一组配对，不能自审。手动模式只在点击“提交验收”时送审，不自动返工。
5. 开启自动审计后，连接器在被绑定执行者的后续模型请求里提示：仅在真正交付时末尾单独写 `[RH:DELIVER]`。只有回合正常完成、最终文本带标记且没有待处理输入时才自动送审。没有标记时可以手动提交最新完成的回答。如果执行时才绑定，已发出的请求可能还没有提示。审计员可通过、要求返工（每个新目标最多 0～5 次）或请用户决定。遇到不确定的发送回执不会自动重发；先在原生会话核实，再按需解除并重新绑定。

**范围与数据**：首版为本机 DSH → DSH，显示最近一段主会话公开文字和流式文字快照。完整旧历史、图片、工具授权、子智能体与队列明细请在 DSH 查看。审计只传本轮用户文本（含中途引导）、交付正文、补充标准及必要的答复，不自动附带源文件和工具日志；不是独立运行测试的证明。两端在各自原生模型和权限环境中运行。审计执行时的私聊不自动转发，若影响本轮正式结论请重新送审。绑定和最近审计日志保存在本节点的 `federation-audit.sqlite`，不参与设备组同步。当前不会把 DSH 内的 GPT 模型当作 ChatGPT 网页或 Codex 官方会话。

## 工作组（Teamwork）

工作台的「工作组」提供独立的工程协作模式。在该页分别选择协调员、执行员和审计员的模型与推理强度，输入已有 Git 项目的绝对路径和目标即可开始。每个执行员在私有克隆中工作。审计通过的版本保存在目标仓库的 `rharness/team-…` 分支，分支名可在对话中查看。

外部 AI 可通过 `GET /orchestrator/standalone/conversations` 查找当前节点上的个人助理、工程聊天、执行会话及工作组，并沿返回的链接读取 JSON 或 Markdown 原文。[接口说明与示例](docs/009-standalone-and-plugins.md#外部-ai-读取对话)

## 初始化配置（Setup）

如需配置完整的 DSH Profile 或外部 CLI（`lark-cli` / `gh`），可直接对你的编码智能体说：

> 请阅读本仓库的 SETUP.md 并协助我完成 dsh-superagent 配置。

智能体会按 [SETUP.md](SETUP.md) 逐步提问、展示完整方案并自动完成安装与验证。

## 架构与设计文档

请按编号顺序阅读；每篇文档仅依赖其前面的编号文档：

- [000 Philosophy（设计哲学）](docs/000-philosophy.md)
- [001 Domain model（领域模型）](docs/001-domain.md)
- [002 Authorization（准入与授权）](docs/002-authorization.md)
- [003 Execution（执行与生命周期）](docs/003-execution.md)
- [004 Prompts（提示词体系）](docs/004-prompts.md)
- [005 Panel（管理面板规范）](docs/005-panel.md)
- [006 Deployment（部署、升级与排障）](docs/006-deployment.md)
- [007 Architecture（代码架构与模块索引）](docs/007-architecture.md)
- [008 Cookbook（扩展新消息源指南）](docs/008-cookbook.md)
- [009 Standalone & Plugins（独立部署、通用插件矩阵与私有扩展包指南）](docs/009-standalone-and-plugins.md)

## 开发与校验

运行 `pnpm check` 将依次执行 TypeScript 类型检查（`pnpm typecheck`）、全量单元与集成测试（`pnpm test`）以及生产构建（`pnpm build`）。

## 许可证

[MIT](LICENSE)

---

# dsh-superagent (English)

> **Towards a More Autonomous Agent System.** Redesigned from [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) with standalone service support, a built-in Local Panel Source alongside Feishu (and optional GitHub), and multi-provider role selection across **DSH**, **Antigravity CLI**, **Cursor**, and **Human-in-the-loop**.

`dsh-superagent` is a proactive coding agent system. It listens to Sources (**Local Panel**, **Feishu**, and optionally **GitHub**). When someone allowed asks the agent for work, or when a written Policy rule matches an observed event, it opens a **Ticket** with an immutable **Mandate**, assigns it to an isolated **Executor Session** and worktree directory, and answers in the original conversation. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Quick Start (Standalone Service)

```sh
pnpm install
pnpm build
pnpm start
```

By default, the standalone server listens on `http://127.0.0.1:3082` (override with `--port` / `DSH_SUPERAGENT_PORT` and `--state-dir` / `DSH_SUPERAGENT_STATE_DIR`).

- **Built-in Sources**: `panel` (Local Panel direct requests & threads) and `feishu` are enabled out of the box; `github` is also registered and can be enabled in **Settings → Source** whenever needed.
- **Role-specific Actors / Models**: In **Settings → Eval** (Main Session / Orchestrator) and **Settings → Execution** (Worker Executor Session), each role can independently choose a model from `dsh`, `antigravity`, `cursor`, or `human` (manual human-in-the-loop via the Session Console).
- **DSH Plugin Bundle**: Also exports the standard DeepSeek Harness bundle entries (`.`, `./client`, `./feishu-watch`, `./github-watch`, `./panel-watch`) and `cordis.patch.yml`.

## Setup

For full DSH profile or external CLI setup (`lark-cli` / `gh`), ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source
- [009 Standalone & Plugins](docs/009-standalone-and-plugins.md): standalone deployment, mobile PWA, built-in plugin suite, and external private packs

## Proactive discovery

在个人助理右侧打开「助理提示 → 主动发现资讯」。Codex、Antigravity、DSH、Claude Code 和 Cursor 支持自动定位，也可分别选择本机目录。「其他对话目录」读取通用 JSON/JSONL，「笔记目录」读取 Markdown 或文本，每种都可添加多个目录。点击来源旁的「检查来源」即可在本机查看读到的文件数、记录数和读取限制，无需启用模型。启用查找并保存后，每六小时运行一次，也可以点「立即查找」。结果显示文章来源和推荐原因。勾选「在助理提示显示新资讯」后，新结果会出现在右栏。本机保存的选择优先于环境变量。

Opt in on one standalone instance with RHARNESS_PROACTIVE_DISCOVERY=1. Every six hours, RHarness takes a bounded slice of recent human messages in the selected conversations (up to 20 messages overall within 30 days; Personal Assistant also respects its last context reset). The configured evaluation model proposes up to three public topics. RHarness searches using its existing web research providers, checks dated results and any cached headlines, and asks the model which, if any, provide a concrete reason to act. No topics are built in. The worker has no tools for taking actions.

Enabling this sends selected excerpts to your evaluation model provider; use a local Ollama model if you do not want them to leave this machine. Common secret markers and private path/address lines are filtered, but that is not a privacy guarantee. Only derived public-topic queries are passed to the search provider. Configure Tavily or SearXNG if your search provider does not supply dates. Results without a usable date are skipped.

The default is a local dry run. GET /orchestrator/standalone/discovery (local panel header x-orchestrator-request: 1) shows the retained candidates. The notification option (or RHARNESS_PROACTIVE_DISCOVERY_NOTIFY=1) puts new matches in the app inbox and the assistant notice sidebar. SQLite remembers seen events across restarts. Remove the discovery flag and restart to stop future runs.

### Choose whole conversation platforms

Optionally create discovery-sources.json in the standalone state directory (the directory passed via --state-dir). Missing configuration keeps Personal Assistant only. Enable each local provider once; existing and future threads are found automatically without supplying a thread ID.

    {
      "includePersonalAssistant": true,
      "includeRharnessConversations": true,
      "noteFolders": ["D:/path/to/curated-notes"],
      "platforms": [
        { "provider": "codex" },
        { "provider": "antigravity" },
        { "provider": "claude" },
        { "provider": "cursor" },
      { "provider": "dsh" }
      ]
    }

- Codex checks local sessions/ and archived_sessions/ under CODEX_HOME (or ~/.codex). Claude Code checks project JSONL transcripts under CLAUDE_CONFIG_DIR (or ~/.claude). Antigravity checks the App, CLI, and IDE brain transcript directories. Cursor checks locally available agent-transcripts JSONL; transcripts must be enabled/present. Where Cursor has no message timestamp the latest human turn uses the file modification time. It does not read Cursor internal databases.
- DSH sessions stored in RHarness are covered by includeRharnessConversations. Standalone DSH defaults to ~/.dsh/sessions and reads completed frames in session.v4.jsonl.zstd as well as JSON/JSONL exports. A custom root can point to a dedicated transcript directory for DSH or another tool. Known format values are messages, codex, claude, dsh and antigravity. Generic format messages accepts one JSONL row per message or a JSON array (optionally under messages), e.g. {"role":"user","at":"2026-12-01T12:30:00Z","text":"A user-authored message"}. Keep real timestamps.
- Discovery considers recent conversations across each enabled platform, not the entire archive as a single prompt. Runs only sample the recent 30 days, up to four human prompts per recent local thread or conversation, and combine the latest 20 total for evaluation. Local inventories are bounded; status reports incomplete coverage and unavailable sources. Unchanged file reads are reused in memory during a process lifetime, not copied into SQLite. Cloud-only and inaccessible histories are not included.
- noteFolders lets you add your curated summaries as background independently from raw chats. Discovery reads bounded excerpts from Markdown and text files, skips instructions, indexes, root README, hidden or bookkeeping directories, assets and snippets in code blocks, and selects up to eight recent-by-update summaries without requiring new chat. No automatic scan command or note write-back. As with chat, choose a local evaluation model if the selected excerpts must stay on the machine.
- Individual session IDs and exact files can still be provided as optional sources for exceptional cases. Do not add the same history twice. Remove a platform to exclude it on future scans; saved news is retained. Configuration stays local; never commit it. Enabling a platform while using a cloud evaluation model can send bounded filtered chat excerpts to that model provider.

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
