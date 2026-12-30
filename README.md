# RHarness (`dsh-superagent`)

## 只使用 RTeam

先在自己的电脑安装 Git、Node.js 24 和 pnpm 11，登录要使用的原生编程工具。[让 AI 部署](apps/rteam-source/AGENTS.md) 时也请让它完成接入检查。以下命令自动安装依赖、构建并启动或复用 RTeam。Windows 桌面控制需本人同意。

```sh
git clone --depth 1 https://github.com/RailgunHamster/RHarness.git
cd RHarness
node scripts/rteam.mjs setup --start
```

在另一个终端运行 `node scripts/rteam.mjs doctor`，打开打印的地址，通常是 [http://127.0.0.1:4328/rteam/](http://127.0.0.1:4328/rteam/)。更新时先运行 `git pull --ff-only`，然后重新执行 setup，重启自己管理的服务后再检查。若旧克隆提示历史已分叉，请保留本地工作并重新克隆。

[使用与部署说明](apps/RTeam.md) · [反馈问题或建议](https://github.com/RailgunHamster/RHarness/issues/new/choose)

## Windows、macOS 和 Android 客户端

Windows 运行对应的 `*-Setup.exe`，Android 安装对应的 APK。macOS 13 及以上安装 Apple 命令行工具后，在源码根目录执行 `bash apps/macos/build.sh --install-system` 安装到 `/Applications`。只为当前用户安装时使用 `bash apps/macos/build.sh --install`，应用安装到 `~/Applications`，使用本机临时签名。首次连接填写可信节点的源地址。桌面端可通过“节点设置”更改地址。Android 端在 RHarness 的“更多 → 客户端设置”或 RTeam 右上角的设置图标中更改节点和刷新页面。长按消息正文可选择并复制文字。RHarness 打开完整工作区，RTeam 打开 `/rteam/`，两者在同一节点共用一套协调中介、原生会话和审计记录。安装任一客户端都不会在设备上启动新的协调中介。Windows 使用 Edge WebView2，Android 使用系统 WebView。按返回键或从屏幕左侧向右滑，依次退出弹层、审计面板和当前对话。

* 执行 `pnpm build:clients` 生成 Windows x64 和 Android 安装包。可单独运行 `node apps/build.mjs windows` 或 `node apps/build.mjs android`。
* 执行 `pnpm pack:rteam` 生成独立的协调中介服务包和可单独构建的源码包。`pnpm start:rteam` 优先复用本机在运行的节点。
* 构建产物位于 `.artifacts/apps/release`。Android 签名材料保存在独立的私有目录，发布前请备份。详见 [RTeam 部署、端口与构建](apps/RTeam.md)。

### 客户端热更新

在 RHarness 的“客户端设置”（手机上先打开“更多”）或 RTeam 顶部的设置按钮中切换“自动热更”。默认开启，当前设备按节点地址和应用分别保存，同一浏览器的多个标签页会同步。关闭后停止自动检查和切换，仍可点“检查页面更新”再选“立即更新”。重新打开页面时会加载节点提供的最新版本。

启用后，页面回到前台、恢复联网或在前台每隔 45 秒检查一次入口文件版本。发现更新后会在空闲时预取新版，确认下载完整后自动刷新当前地址。正在输入、发送、上传、选择文字、打开弹窗或播放视频时会延后。只更新后端不会触发页面刷新。

安卓外壳的变更需要安装同签名 APK。“自动热更”仅控制页面更新。旧版可以从“客户端设置”选择“升级安卓客户端”。新版会在连接节点和返回前台时检查，自动检查间隔至少 15 分钟，也可打开“节点与安卓客户端设置”手动检查。升级包通过校验后点击“安装更新”，按系统提示确认。没有升级包时仍可使用页面热更新。

发布新外壳时，用原签名执行 `node apps/build.mjs android`，将 `.artifacts/apps/release` 下两个产品各自的 `.apk` 和同名 `.json` 复制至发布机同一路径。后续 `pnpm exec tsdown` 自动校验并放入 `lib/client-updates`，随节点版本一起签名分发。仅更新页面时复用发布机上已有的包。自动检查只从当前节点的 `/client-updates/RHarness.json`、`/client-updates/RHarness.apk` 或对应 RTeam 地址读取，拒绝重定向、降级、异签及包名或摘要不符的文件。不要同步私钥目录。

新版安卓壳支持在“客户端设置”或离线时的“节点设置”中选择“从链接更新 APK”。填写可信的 HTTP(S) 文件直链后点“下载并更新”，系统安装器会要求确认。直链允许最多三次跳转，禁止 HTTPS 降级，限制为 16 MB。每个节点单独记住不含查询参数的地址。安装前校验应用 ID、签名和版本。可点“恢复默认”切回节点地址。

### 报告问题

“持续追踪”和“记录对话输入正文”默认开启，在“客户端设置”中可分别关闭。已保存的关闭选择会保留。网页记录最近 15 分钟的操作、请求耗时与结果、对话运行状态和消息变化等，最多 1,800 条或 512 KB。追踪记录按节点网址和产品保存在当前浏览器或客户端的本机存储中。刷新或崩溃后重新打开同一节点，会恢复时间范围内已写入的记录，并标记新页面的开始。过期记录在运行期间定期清理，页面关闭期间的过期记录在下次启动时清理。点击“清空记录”或关闭任一追踪选项可清除已有追踪缓存。存储不可用或空间不足时可能只能在本页保留记录。输入正文包含未发草稿，连续输入会合并，每条截取前 4,096 个字符。没有原生系统日志、文件内容或网络响应正文。

在对话工具栏的“报告问题”（窄屏在“⋯”中）或客户端设置打开报告，填写一句说明。检查 JSON 中是否有遗漏的敏感内容，可取消附带输入正文。页面会显示接收节点。点“提交报告”后，由当前节点通过设备组签名通道转交给接收节点。接收端确认落盘才算成功。如果未确认，可在弹窗内重试、复制 JSON 或在浏览器保存文件。不会因数据中心离线而改存到其他节点。重复提交同一份报告保留首次接收时间。

默认使用已配对设备组中唯一标记为“数据中心”的节点。没有数据中心时默认保存在当前节点。可在服务端配置环境变量 `RHARNESS_REPORT_TARGET`，重启服务生效。可选 `auto`（默认）、`local`（仅本机）、`hub`（必须有唯一数据中心），或指定已配对设备 ID、唯一设备名称。指定其他接收节点时在各节点使用相同的目标设置。目标缺失或不唯一时无法提交。包含私密输入的报告请通过可信专网或 HTTPS 传输。

报告默认写到接收节点的 `<stateDir>/bug-reports/bug-<id>.json`，可用 `RHARNESS_REPORT_DIR` 指向接收端的专用存储目录。每次提交清理超过 30 天或最近 100 份以外的记录。不提供报告读取或列表 HTTP 接口。在接收端仓库根目录执行 `node scripts/latest-report.mjs` 查看最新摘要，按接收时间排序。可用 `--state-dir` 指定服务状态目录，`--file` 锁定报告文件名，`--full` 查看完整内容。

对话先显示最新消息，上拉或点击“加载更早的消息”读取旧记录。顶部的提问导航和对话搜索按需查询原生历史，可直接跳到未加载的消息。旧版节点只支持近期快照时，界面保留提示。

视频完全移出可视区后暂停。对话里的本地 HTML 文件、资源选择器中的 HTML 和带语言标记的 HTML 代码块可在沙箱内静态预览。


## 节点服务组合

服务端共用一个 Cordis 根上下文。默认按本机在已签名设备组里的角色选择组合，支持在状态目录写入 `server-profile.json`，重启后生效。命令行 `--profile` 优先于文件。配置不进入发布包，节点升级时保留。

| 配置 | 用途 |
| --- | --- |
| `auto` | 工作站使用可裁剪的工作区，普通执行节点使用 worker。带 cloud 和 rhtoolkit 标签的节点也使用 worker。未配对或无法确认角色时保留完整工作区。 |
| `full` | 启动完整工作区、个人助理、主动发现、存储、浏览器、思源和工具箱适配。数据中心始终用此组合，原有插件开关继续生效。 |
| `custom` | 保留工作区，按 include 选择可选模块。省略 include 时保留全部适配，集中发现交给指定节点。 |
| `worker` | 保留设备组、签名更新、远程执行、原生对话和协调界面，根页面转到 RTeam。默认启用存储监测并按标签加载专属适配，无个人助理和项目工单调度。 |
| `rteam` | 独立前台入口 `node lib/standalone.js --profile rteam`，仅加载协调中介、精简界面和 HTTP 服务。优先复用本机服务，沿用 RTeam 的连接与认证规则。 |

比如工作站只使用存储监测和浏览器插件，可写入 `{"preset":"custom","include":["storage","browser"]}`。其他可选项有 `assistant`、`discovery`、`toolkit` 和 `siyuan`。工具箱仍需本机私有扩展。worker 不接受 assistant。配置只控制服务组合，不授予额外权限。使用带同源请求头的 `GET /orchestrator/standalone/server-profile` 检查已挂载模块，集群更新状态也会显示各节点组合。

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

## 协作空间与原生智能体中枢（Agent Federation）

打开任意设备节点的 `http://<node>:4318/#federation`（顶栏「协作空间」，已完全替代原旧工作组）。RHarness 以一等公民 Cordis 插件（`dsh-federation`）运行，不替代任何厂商的原生 Agent，而是将跨设备、跨平台的真实原生会话连接为一个协作网络：

- **多平台原生连接器**：
  - **DSH**：通过本仓库 `connectors/dsh` 原生 Cordis 插件连接本机 DSH Web 主会话（不侵入 DSH 内部子智能体与工具审批）。
  - **Codex**：通过 `codex app-server` JSON-RPC 发现与双向操作真实 Codex Desktop / CLI 线程（支持历史、流式输出、即时引导与中断）。
  - **Antigravity CLI (`agy`)**：自动发现本地会话与模型，支持读取公开对话与流式发送（原生查看 `agy agentview`）。
  - **Claude Code**：检测到本机 `claude` CLI 时自动发现与连接原生会话。
  - **Grok Build（原 Cursor）** [接入说明](apps/RTeam.md)。支持新版桌面目录和迁移历史。Windows 节点可选择启用原窗口桥接。通过 Agent CLI 新建的会话支持续聊和模型选择，沙箱、信任工作区和自动批准 MCP 服务器可独立设置。
  - **会话权限** 可在创建时选择，已有对话可点输入框下方的盾牌。预设仅用于当前对话，切换设备或平台会清空创建表单中的权限选择。只读会话不提供权限开关。
    - DSH 直接读写目标设备上原生会话的权限预设。更新会话桥后需在 DSH 中重载插件或重启 DSH。
    - Codex 可选审批策略、人工审批或自动审查、沙箱。人工审批时，点输入框下方的待审批按钮查看请求，允许一次、仅允许本轮或拒绝。权限预设不改变运行中任务的权限。
    - Antigravity 的 Auto 与 Turbo 分开。Turbo 对应 `--dangerously-skip-permissions`，会自动批准所有工具调用。沙箱可独立开启。
    - Codex、Antigravity、Claude Code 与 Cursor 的选择从 RHarness 发起的下一轮生效，不修改厂商全局配置。具体可用性取决于执行端版本和账户策略。
  - **ChatGPT Workspace Agents**：支持配置官方 Workspace Agents API（`POST /v1/workspace_agents/{id}/trigger`），触发后保留官方 `conversation_url` 一键直达，不以普通 API 冒充个人网页版。
- **跨设备组协同**：通过设备组 ECDSA P-256 签名 RPC（`POST /orchestrator/standalone/federation/peer`），从 数据中心、工作站、服务器或云端任一 4318 面板即可统一查看和操作全组在线设备上的原生会话，并自动同步协作空间与持久智能体身份。
- **对话与空间**。直接打开任意设备上的原生对话即可工作。用「多选 → 加入或创建空间」或右键「加入或创建协作空间」，取个名字即可分组。一个对话可加入多个空间。分组、移出和解散只改变组织关系，保留原生会话、历史与审计绑定。
  - **执行者**负责实施。单击组内对话直接聊天，单击空间名查看全组。执行者可通过 MCP 的 `rh_get_participants` 获取其他成员的 `sessionRef`，用 `rh_send_message` 点对点沟通。
  - **审计员**跟随原生对话已有的审计绑定。可在对话内设置手动送审、`[RH:DELIVER]` 自动验收和返工限制。
  - **项目总负责人**可选。在组内对话的「…」中指定、替换或取消。需要统筹时可直接和该对话交流，或在空间菜单中选「请总负责人查看进展」。普通分组和指定角色都不会自动发消息。
  - 需要隔离工作树、自举或显式任务线时，可选「新建协作空间 → 高级创建」。日常 RHarness 助理保持独立。
- **智能体与连接**。查看设备与运行时的能力、登记智能体、配置 ChatGPT Workspace Agents 和接入 RHarness MCP。
- **RHarness MCP Server**。提供 `/orchestrator/standalone/mcp`（Streamable HTTP + Bearer Token）与 `node lib/cli.js mcp`（Stdio 桥接）。可用 `rh_get_progress` 查看进展。普通分组默认关闭对话历史共享。开启「空间设置 → 允许 MCP 按需读取历史」后，持有节点 MCP 令牌的客户端可通过 `rh_read_session` 分页读取显式加入的对话，包括入组前的消息。此权限不限于总负责人，随执行者显示的审计员不会因此共享历史。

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
