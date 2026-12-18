# 009 Standalone Deployment & Plugin Guide (独立部署与全套插件指南)

## 工作组（Teamwork）

已配对的设备会自动补齐彼此的工作组历史。打开任一节点的「工作组 → 历史对话」，带设备名的条目来自该节点。对话消息、标题、工单进度和审计结果增量保存在本机，来源节点离线时仍可阅读，重连后继续同步。外部 AI 也可以通过统一对话接口的 `teamwork` 来源读取这些历史，沿用工程读取权限。

打开任意已配对节点的工作组，可以直接发消息、查看各角色的实时活动、重命名、暂停或恢复对话。页面标明执行节点，每个操作都由持有原 Git 工作目录的节点处理。执行节点离线时，页面显示已同步的历史，输入框保留草稿，重连后可以发送。角色模型配置和原始执行日志保存在执行节点。

进入工作台「工作组」，在「角色与模型」中可以分别设置协调员、执行员和审计员的提供商、模型与推理强度。Antigravity 的强度体现在模型名称中。此节点的所有工作组对话共用这三项设置。每次新调用读取最新选择，执行记录保留该次调用的实际设置。

点击对话标题旁的「重命名」即可修改历史列表和外部对话目录中的名称。每个正在工作的角色都有自己的进度卡，显示实际模型、耗时和当前动作。支持流式文本的驱动还会显示正在生成的公开回复。「角色活动」可以单独查看协调员、执行员或审计员的记录；并行派工时，选择工单即可只看该工单的进度说明、工具调用、答复及审计结果。完成后仍可回看。执行员遇到缺失文件时会收到仓库中的同名候选路径，可以在原工单内核对并继续。

新对话中点击「选择文件夹」，浏览当前节点上的目录，打开项目后点击「选择此仓库」。在手机上也能选择节点上的仓库，已有绝对路径则可以直接粘贴。协作从该仓库的当前提交开始。协调员可以直接回答、追问、派工或修改未完成工单的要求。每份工单有自己的执行员和私有克隆。每个对话同时执行的执行员数取工程执行器设置与 2 的较小值。审计员逐一审查与团队分支最新版本合并后的候选提交。验收失败会将意见发回原执行员，合并冲突也交回对应执行员。审计通过后，宿主将同一提交发布到对话中的本地团队分支。

派工前，协调员可在项目内查找交接文档和目标文件，读取固定版本的说明及其相对链接。宿主按各仓库 Git 提交中的文件归属选择工单仓库，包括外层 Git 忽略的独立子仓库。存在同名文件时可提供完整路径；要修改多个仓库时分别派工。仓库清点有目录预算，跳过隐藏目录及常见生成目录，明确给出的项目内路径能补充定位。工单在已经核实的版本上开始，执行员及审计员仍可读取外层交接文档。

每张新工单须声明验收方式。只读检查可以直接派发；可执行验收核对本机 Linux Docker 服务和所需的本地镜像。若验收要求 Windows、macOS 或当前工具无法提供的环境，对话会先显示「派工预检 · 未派发」，说明缺失条件。已指定容器验收的工单须提供该镜像对审计版本的成功运行回执。旧的待执行工单在继续时补做预检。已有审计记录的空候选仍可通过「工单选错了仓库？」切换。

Worker 通过宿主工具列出、搜索、读取和编辑项目文件。审计员只能读取固定版本、查看差异、运行核验并提交结论。可执行核验通过本机 Docker Linux 引擎和已缓存的镜像运行，使用只读容器、临时目录、无网络、无宿主挂载的环境。支持 `node:24`、`python:3`、`golang:latest`、`rust:latest`。依赖须已在候选文件或镜像中。审计缺少必要证据时可以暂停并说明原因。

暂停会取消当前调用并保留克隆与候选版本。服务重启后，有未完成工作的对话会等待点击「继续」。对话、实际模型、工单回执、审计结论及可见工具调用保存在节点状态目录的 `bridge-teams.sqlite`，在对应工单的「详细执行记录」中分页查看。用量按可见提示和答复估算，服务商的缓存、内部上下文、推理与订阅额度以账单为准。

三个角色都通过当前 RHarness 节点的模型驱动执行。某个角色的调用因额度耗尽、认证失败或连接中断而最终报错时，该对话暂停，同时取消它的其他在途调用。面板显示失败角色、当时的模型和错误信息。可以等额度恢复，或点「更换模型」选择可用配置，再点「继续」。协调员会重试待处理消息，执行员会从原工单及工作目录重试，待审候选会重新进入审计，已通过的工单保留。工作组没有自动跨模型或跨设备接管。如果承载对话的节点离线，需要等原节点和状态目录恢复后继续。

本文档面向希望在自己的电脑、内网服务器或云主机上独立部署 `RHarness`（`dsh-superagent`）的用户，详细介绍单机与多机集群部署、多提供商模型配置、内置通用插件矩阵、手机端 PWA 接入，以及如何通过外部私有扩展包（`~/.rharness/private-pack`）挂载你自己的私有工具而绝不污染源码仓库。

相关架构设计请先阅读 [000 Philosophy](000-philosophy.md)、[005 Panel](005-panel.md)、[006 Deployment](006-deployment.md) 与 [008 Cookbook](008-cookbook.md)。

---

## 外部 AI 读取对话

服务提供按节点访问的只读 HTTP 接口。个人助理、工程面板、工程执行会话和工作组共用一份目录。服务直接读取当前消息、历史会话 JSON 和工作组记录。所有请求都要带 `x-orchestrator-request: 1`。

| GET 接口 | 用法 |
|---|---|
| `/orchestrator/standalone/conversations` | 按最近活动列出对话。用 `q` 匹配标题、ID 或项目路径。用 `scope=personal\|engineering` 和 `source=assistant\|panel\|session\|teamwork` 筛选。每项给出 ID、标题、来源、最近活动时间、可用的项目路径及读取原文的 `href`。 |
| 目录项的 `href`，即 `/orchestrator/standalone/conversations/<编码后的ID>/messages` | 按时间顺序读取原文。用 `order=desc` 从最新消息开始，用 `q` 在该对话的正文内搜索，用 `format=markdown` 获取可直接阅读的文本。默认返回 JSON。 |

要跨对话搜索正文，向目录请求传入 `match=text&q=关键词`。返回的每个对话都有一个 `matchesHref`，沿此链接可从最新命中开始逐条阅读原文。搜索只覆盖调用者有权读取的范围。

两种接口的 `limit` 都默认为 50，上限为 200。JSON 响应中的 `next` 是同节点的下一页路径，读到 `null` 即为最后一页。Markdown 用 HTTP `Link` 响应头给出下一页。每次请求读取当时的数据，翻页期间如果消息被删除、游标失效，服务返回 409，此时从第一页重新读取。

在本机用 PowerShell 查目录，取最近有活动的工程对话并读最后十条消息：

```powershell
$nodeUrl = 'http://127.0.0.1:4318'
$headers = @{ 'x-orchestrator-request' = '1' }
$catalog = Invoke-RestMethod "$nodeUrl/orchestrator/standalone/conversations?scope=engineering&limit=1" -Headers $headers
if ($catalog.conversations.Count) {
  $href = $catalog.conversations[0].href
  (Invoke-RestMethod "$nodeUrl${href}?order=desc&limit=10" -Headers $headers).messages
}
```

消息提供本对话内的消息 ID、时间、角色、发言人、消息类型和原文。图片与表情包以附件描述表示。已关联的助理交接、工程派单可通过 `related` 路径追到对应对话。工程会话通过工具发起的答复和报告保留为 `tool/call`，与已送达消息可分别识别。工作组的 `jobs` 给出工单标题和阶段，执行报告和审计结论带同一 `jobId`。正式对话历史遵循各来源的编辑和删除行为，临时 `/btw` 旁问和删除恢复箱不纳入目录。

默认仅直连本机回环地址的客户端可在此接口读取全部对话。要分别授权，在服务进程的环境中设置独立的 `RHARNESS_CONVERSATIONS_PERSONAL_TOKEN` 和／或 `RHARNESS_CONVERSATIONS_ENGINEERING_TOKEN`。启用任一令牌后，本机和远程请求都须附带 `Authorization: Bearer <对应令牌>`。个人令牌可读个人助理，工程令牌可读工程面板、执行会话和工作组。向仅有只读权限的远程 AI 提供 HTTPS 入口时，将代理路径限定在 `/orchestrator/standalone/conversations` 及其子路径。这些令牌仅用于这组对话接口，节点其他管理接口沿用各自的访问规则。

## 1. 环境准备与快速启动

### 1.1 运行环境要求

- **Node.js**：`22.19+` 或 `24+`（使用内置 `node:sqlite`，无需安装外部数据库）
- **包管理器**：`pnpm 10+`
- **Git**：`2.32+`（用于工单独立 `git worktree` 分支隔离与跨节点合入）
- **可选模型运行时（按需任选其一或多个）**：
  - `@deepseek-ai/dsh`（DeepSeek Harness 本地 Profile）
  - Google Antigravity CLI（`agy models` 列出账户可选的模型与强度组合，可在个人助理、工程主控和工单执行器的默认模型或时段里选择。自定义可执行文件使用绝对路径 `RHARNESS_ANTIGRAVITY_COMMAND`）。宿主通过标准输入传递文本，并在当前会话内执行注册的工具。
  - `cursor` Agent CLI
  - `human`（无需任何模型 API，直接通过面板 Session Console 人工扮演评估或执行角色）

### 1.2 三步本地启动

```sh
git clone <your-repo-url> RHarness
cd RHarness
pnpm install
pnpm build
pnpm start
```

- 默认启动后台守护进程并监听 `http://127.0.0.1:4318`（所有状态持久化在 `.rharness-dev/superagent/orchestrator.sqlite`）。
- 常用启动参数与环境变量：
  - `--port <number>` 或 `DSH_SUPERAGENT_PORT=4318`：自定义 HTTP 端口。
  - `--host 0.0.0.0` 或 `DSH_SUPERAGENT_HOST=0.0.0.0`：允许局域网或 Tailscale 内网设备访问。
  - `--state-dir <path>` 或 `DSH_SUPERAGENT_STATE_DIR=/path/to/state`：指定独立的 SQLite 与会话状态目录。
  - `pnpm stop`：优雅停止后台常驻进程。

---

## 2. 生产环境常驻守护（Windows / Linux）

### 2.1 Linux (`systemd` 服务)

创建 `/etc/systemd/system/rharness.service`（建议绑定到 `127.0.0.1` 或你的 Tailscale 私网 IP，避免直接裸露公网）：

```ini
[Unit]
Description=RHarness Standalone Agent Workbench
After=network-online.target tailscaled.service
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/RHarness
Environment="DSH_SUPERAGENT_HOST=0.0.0.0"
Environment="DSH_SUPERAGENT_PORT=4318"
ExecStart=/usr/bin/node /opt/RHarness/lib/standalone.js --host 0.0.0.0 --port 4318
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

> 说明：若 `--host` 绑定特定虚拟网卡（如 Tailscale IP），设置 `StartLimitIntervalSec=0` 可确保机器重启瞬间即使虚拟网卡尚未分配好 IP，`systemd` 也会每 5 秒持续重试直到网卡就绪，绝不触发 `start-limit-hit` 放弃启动。

启用并启动：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now rharness.service
```

### 2.2 Windows（开机自启 + 双重看门狗常驻计划任务）

切勿长期依赖在 IDE 终端（如 Cursor / VS Code 内置终端）里手动跑子进程，因为终端关闭或 Windows Job Object 内存回收时会连带强杀子进程。生产或主力机推荐注册系统级计划任务 **`RHarnessGateway`**：

- **服务器 / 管理员权限（推荐 `S4U` Session 0 零窗口开机自启 + 15 分钟周期巡检兜底）**：

```powershell
$action = New-ScheduledTaskAction -Execute "C:\Program Files\nodejs\node.exe" `
  -Argument "D:\RHarness\lib\standalone.js --supervisor --host 0.0.0.0 --port 4318" `
  -WorkingDirectory "D:\RHarness"
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Highest
$triggerBoot = New-ScheduledTaskTrigger -AtStartup
$triggerWatch = New-ScheduledTaskTrigger -Once -At (Get-Date).Date `
  -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -DontStopOnIdleEnd -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "RHarnessGateway" -Action $action -Principal $principal `
  -Trigger @($triggerBoot, $triggerWatch) -Settings $settings -Force
Start-ScheduledTask -TaskName "RHarnessGateway"
```

- **个人桌面电脑 / 普通用户权限（登录自启 + `wscript.exe` 零黑框闪烁包装）**：
  若未使用管理员 `S4U`（即 `InteractiveToken` 模式），直接启动 `node.exe` 会在登录桌面时弹出控制台黑框；可用两行 VBS 交由 `wscript.exe`（Windows GUI 子系统）静默托管 `--supervisor`，既彻底消除黑框，又保持任务计划程序准确追踪 `Running` 状态。

### 2.3 节点崩溃四层自愈体系与排障速查

`RHarness` 内置从内到外的 4 层故障恢复能力：

1. **进程内防崩护栏（`[CRASH-GUARD]`）**：自动捕获未处理的异步异常（`unhandledRejection`）及远端断流/重置等瞬态 Socket 异常（`ECONNRESET` / `EPIPE` / `ETIMEDOUT`），只记录日志而不中断 HTTP 服务。
2. **父子进程秒级看门狗与死锁自清（`--supervisor` + `recoverStaleStateLock`）**：
   - `--supervisor`（以及 `pnpm start` / `--daemon`）以零业务负载父进程监控工作子进程；一旦子进程异常退出（如 OOM 强杀），看门狗会在 **2 秒内**（连续崩溃时指数退避至最高 30 秒）自动核对死 PID、清理残留的 `<stateDir>.lock` 目录并重新拉起新进程，彻底杜绝崩溃后报 `ELOCKED` 无法重启。
   - 所有看门狗与子进程输出统一写入 **`<stateDir>/standalone.log`**（单文件超过 10 MB 自动轮转归档为 `standalone.log.1`）。
3. **操作系统级守护与巡检兜底**：Linux `systemd`（`Restart=always`）与 Windows 计划任务（开机触发 + 15 分钟 `IgnoreNew` 巡检触发）确保即使看门狗父进程本身被人为结束，系统也会自动重新拉起。
4. **数据库与执行中工单断点续跑（SQLite WAL + `assignmentInterrupted`）**：
   - 状态库 `orchestrator.sqlite` 全程运行在 WAL 事务模式；
   - 若崩溃瞬间有工程 `Ticket` 正在执行，重启后 `DshExecutor` 会自动触发 `assignmentInterrupted` 恢复流程，保留独立 Worktree 已有改动并重新投递未读消息继续推进。

常用排障与手动重启命令：

```powershell
# 查看最新运行与自愈日志
Get-Content .rharness-dev\superagent\standalone.log -Tail 50

# Windows 手动重启常驻节点
Stop-ScheduledTask -TaskName "RHarnessGateway"; Start-ScheduledTask -TaskName "RHarnessGateway"
```

---

## 3. 手机端访问与全屏 PWA 安装

`RHarness` 内置了完整的移动端竖屏适配、Web App Manifest（`/manifest.webmanifest`）与原生 Tailscale HTTPS 监听：

1. **配置免端口 HTTPS（基于 Tailscale）**：
   在常驻节点生成你的 Tailscale 域名证书：
   ```sh
   tailscale cert <your-node>.<your-tailnet>.ts.net
   ```
   将生成的 `.crt` 和 `.key` 放入 `<stateDir>/tls/`（或 `~/.rharness/tls/`）。重启 `RHarness` 后，服务会自动同时监听 `:443`（免输端口号）与 `:8443` HTTPS。
2. **安装到手机主屏幕**：
   - **iOS (Safari)**：打开 `https://<your-node>.<your-tailnet>.ts.net` → 点击底部分享图标 → **「添加到主屏幕」**。
   - **Android (Chrome / Edge)**：打开上述 HTTPS 地址 → 右上角菜单 → **「安装应用」**。

---

## 4. 内置通用一等公民插件矩阵

打开顶部导航栏的 **「🧩 插件中心」**，所有内置插件均支持**实时热插拔启停**，且每个插件都提供独立的 **「🎛 状态与设置」** 面板。长期记忆库与思源双实例知识库已拆到独立的 **「记忆与知识库」** 标签栏下（内含「🧠 长期记忆库」与「📚 思源知识库」两个子视图）。顶栏采用可扩展的**标签栏分组**机制：多个 UI 视图只要注册同一个标签栏名字（`tabBarId`），就会合并为一个顶栏入口并在栏内按注册顺序自行分配位置，避免标签页无限膨胀：

| 插件 ID | 分类 | 默认状态 | 核心能力说明 |
| --- | --- | --- | --- |
| `dsh-claw-assistant` | 个人助理 / UI | 启用 | 顶栏「个人助理」独立对话窗；支持图文问答、交互式提问卡，并在需要改代码/查机器时携**一字不改的用户原话**单向递交至工程引擎 |
| `dsh-assistant-persona` | 个人助理 / UI | 启用 | **仅挂载个人助理**的人设·表情·自学习与环境感知：人设预设与风格旋钮、颜文字库、用户上传表情包图库（`~/.rharness/stickers/`，Web 预览/增删 + 助理工具增删 + 飞书真实图片；支持多选与**整文件夹递归扫描上传**——按文件名命名、子文件夹名作标签、重复/超限/非图片自动跳过，PNG/JPG/WebP/GIF 原图直存、动图不转码；删除先进 **1 天回收站**可恢复，过期自动彻底删文件）、自动生效可审计的相处默契学习、农历/节气/工作日节律、**常驻地址**（可存多个：每条 = 称呼 + 详细地址原文 + 解析出的所在城市，主要地址的城市作天气基准，详细地址会注入助理背景上下文；Open-Meteo 零 Key）、**高德导航**（可选 Web 服务 Key：名称类目的地走 POI 关键字搜索并按匹配度评分、门牌类地址校验地理编码 level、多候选歧义时停下让用户确认而非默默用第一个点、支持粘贴经纬度坐标直存、同标签重存地址视为替换；驾车实时路况时长/公交地铁/骑行/步行四模式路线规划与高德 QPS 限流自动退避重试，未配置 Key 时自动降级为高德/百度导航深链接，助理 `navigation_route` 与 UI 查询面板共用同一编排）与新闻热点。**个人数据（常驻地址/人设/学习/高德 Key）以设备组中带「数据中心」标签的唯一节点为权威源（专用标签认定，不按机器名/角色标签，一组仅允许一台，可通过 `device-group/retag` 在线迁移）**：数据中心本地落库并向各节点广播，其它节点只做本地缓存、变更上推数据中心、启动与每 15 分钟拉取对账，离线编辑恢复后按 id/更新时间合并回推（删除以墓碑同步），无数据中心时退化为单机本地存储；表情图片文件仍各节点独立。**两档持久化变更审计与撤回（Web + 飞书一致）**：助理对记忆库、相处默契、表情包的修改立即生效并在当轮回复末尾附带醒目变更记录与「↩ 撤回」按钮；对常驻地址与人设配置的修改只生成待确认提案（`pendingApproval`），必须由用户点击「✓ 同意」（或在飞书/聊天直接回复 `同意` / `拒绝` / `撤回 [#编号] [原因]`，同意/拒绝/撤回均可附带一句话原因也可留空，备注会永久记录并注入后续助理上下文）才正式落库，同意后同样可随时撤回，所有变更记录永久保留在对应对话气泡下可追溯；同时个人助理最近一条用户消息支持「✏️ 编辑」重发（原子删除原提问及后续回复、回滚该轮自动变更、归档进 30 天恢复箱后重新提问）。维护 UI 在顶栏 **「🧠 记忆与知识库」→「🎭 人设·表情·城市」子标签页**（整页工作台，与个人助理标题栏的 🎭 快捷入口弹窗内容完全一致、双向同步）：标题栏实时显示常驻城市/天气/农历胶囊，地址、人设、表情与学习条目既可在 UI 修改，也可直接对助理说「记住我家在上海市徐汇区…」「把常驻城市改成上海」「把我刚发的图存为表情包」「记住闲聊简短一点」，助理会调用 `ambient_save_address` / `ambient_set_home_city` / `sticker_*` / `persona_learning_*` 工具自己改好 |
| `ui-workbench` | UI 插槽 | 启用 | 顶栏「工程对话」研发工作台（话题侧栏 + 全宽内联工单回执对话区）；实时执行检视器已独立为顶栏专属标签页（回执点击直达），不再出现在其他页面下方 |
| `dsh-memory` | 记忆引擎 | 启用 | 高信噪比长期记忆库（初始为空白库），支持常驻置顶（Pinned）、混合语义自动召回、30 天防误删备份箱与多阶段纪念日倒计时（`milestone`）。条目可**直接编辑**（UI 行内编辑或助理 `memory_update` 工具）：编辑等价于删除旧条目 + 新建修改后的条目，旧版本自动以「✏️ 编辑替换的前版本」进入 30 天反悔恢复箱，随时可一键恢复，绝不丢字 |
| `dsh-lossless-context` | 记忆引擎 | 启用 | 无损分层摘要树（`lossless-claw` 模式）：滑出活跃窗口的历史对话自动构建 L1/L2 DAG 摘要树，可通过 `lcm_grep` 与 `lcm_expand` 100% 无损展开原文 |
| `dsh-self-improving` | 记忆引擎 | 启用 | 复利纠错经验账本（安全受控的 Propose 审阅晋升模式，绝不暗改系统 Prompt）+ `/btw` 零上下文污染旁路快问 |
| `dsh-runtime-guard` | 安全护栏 | 启用 | Tokenjuice 工具输出脱水压缩、连续重复报错死循环熔断器（Loop Breaker）、以及外部网页/文本防提示注入清洗 |
| `dsh-model-usage` | 观测与调度 | 启用 | 按角色（`Assistant` / `Eval` / `Worker`）、模型与日期统计本地输入/输出 Token、耗时与估算费用账单 |
| `dsh-model-profiles` | 观测与调度 | 启用 | 顶栏 `组1 / 组2 / 组3` 一键切换，支持为每个角色独立配置默认模型与任意 $N$ 段高低峰自动切换时间窗（含法定节假日/调休识别） |
| `dsh-web-research` | 助理与研发工具 | 启用 | 多源实时联网搜索（Tavily → SearXNG → DuckDuckGo 零 Key 自动降级）+ `web_readability` 网页去广告正文提取 |
| `dsh-browser-bridge` | 助理与研发工具 | 启用 | 连接本机已登录 Chrome（`:9222` CDP 或 `:18799` 扩展中继），保留登录态检视或打开标签页 |
| `dsh-data-sql` | 助理与研发工具 | 启用 | 基于内存只读 SQLite 的精确数据表/CSV SQL 聚合分析工具（`data_sql_query`），杜绝大模型心算误差 |
| `dsh-progress-card` | UI 与体验 | 启用 | 单会话原地刷新步骤进度条卡片（`progress_card_update`），长任务不刷屏 |
| `dsh-tool-search` | 核心底座 | 启用 | 跨插件工具关键词检索与 JSON Schema 参数自省（`tool_catalog_search` / `tool_catalog_describe`） |
| `dsh-device-group` | 分布式集群 | 启用 | `ECDSA P-256` 一次性签名邀请码多机配对 + 四重地址自动容灾回退（LAN IP → Hostname → Tailscale MagicDNS → Tailscale IP） |
| `dsh-worktree-merge` | 分布式集群 | 启用 | 每个工单自动检出独立 `agent/<slug>` Worktree 分支，汇报 `ready` 时自动无冲突快进合入主分支 |
| `ui-pipeline` / `ui-management` | UI 插槽 | 启用 | 顶栏「管线追踪」全链路视图与「系统管理」策略/来源/Prompt 版本审计套件 |

---

## 5. 多机分布式集群配对

如果你有多台电脑（例如一台 24 小时开机的轻量主机做入口，一台高性能台式机做重型代码编译）：

1. 在每台机器上分别启动 `RHarness`（`--host 0.0.0.0 --port 4318`）。
2. 在主控机点击顶栏 **「节点」** → **「创建设备组 / 生成一次性邀请码」**，复制 `rharness-group-invite:v1:...` 邀请串。
3. 在另一台机器点击顶栏 **「节点」** → 粘贴邀请码并点击 **「验证签名并加入设备组」**。
4. 配对完成后，主控机可根据工单标签或上下文自动将 `Worker` 会话派发到目标机器执行，并在完成后通过 Git Bundle 自动同步合入代码。
5. **全端自动更新（`pnpm release` / 节点弹窗一键发布）**：将常开中枢节点设为 **「数据中心」** 标签后，在任意开发机执行 `pnpm release`（或点击「节点」弹窗中的「🚀 打包本机并发布全网」），系统自动打包 `git bundle + lib/` 上传至数据中心留存并广播给所有在线节点；各节点静默下载校验后，空闲时立即以退出码 `75` 由单实例守护进程（或 `systemd`）1 秒原地拉起，正在对话或跑工单时自动挂起至 `idle` 再切换；离线节点下次开机自动追平；手机/电脑已打开的网页检测到后端 `buildId` 变更后在未输入/未流式输出时自动无感刷新。
6. **数据中心全量备份、动态分层配置与导入导出（`.rhbak.gz`）**：支持 6 层配置覆盖链（`default < global (~/.rharness/config.json) < cluster (数据中心 KV) < local (<stateDir>/config.json) < env < runtime`），备份目录、调度周期/每日固定时间（`dailyAt`）、无变化去重（`skipIfUnchanged`）、按模块裁剪内容、按数量/天数/容量/磁盘剩余/分类保护/GFS 分级淘汰，以及记忆/聊天/表情包回收站与磁盘健康快照的保留策略全部可动态热修改；可通过「节点」弹窗的可视化配置与覆盖链面板，或通过 `rharness config trace/set/unset` 与 `rharness backup status/now/prune --dry-run` CLI 管理；导入恢复支持「智能合并」与「全量覆盖恢复」并在导入前自动留存 `pre-import` 保护快照。

---

## 6. 挂载你自己的私有扩展包（Private Pack 机制）

如果你有自己私有的服务器工具（例如自建下载器、私有脚本路径、个人飞书 OpenID 或专属初始记忆），**请不要直接硬编码进 `RHarness` 源码仓库**，而是放在仓库外的 `~/.rharness/private-pack/` 目录（或通过环境变量 `RHARNESS_PRIVATE_PACK_DIR` 指定路径）。

- 当 `~/.rharness/private-pack/manifest.json` **不存在**时（任何人 `git clone` 后的默认状态）：`RHarness` 运行在 100% 纯净通用模式，不包含任何个人路径、私有 IP 或私有插件。
- 当你在自己的机器上创建 `~/.rharness/private-pack/manifest.json` 时：`RHarness` 启动时会自动发现并挂载你的私有配置、初始种子记忆与自定义 ESM 插件模块，升级公共仓库代码（`git pull`）时永远不会产生冲突或泄露隐私。

## 7. 个人助理工具与归档

网页对话、编辑重发、飞书私聊和聊天整理提取的长期记忆，默认仅对个人助理可见。打开「记忆与知识库」中的「长期记忆库」，可以查看写入方式、访问范围和可用的来源消息，或在「编辑」里调整谁能读取。已确认由旧版自动提取的条目按原有 ID 修正范围。无法确定写入方式的旧条目支持逐条核对。

个人助理和临时追问（`/btw`）使用宿主为该会话注册的工具。DSH 采用只读沙箱和工具白名单，Ollama 通过宿主调用工具。Antigravity 在独立临时目录启动个人助理，关闭 CLI 的原生工具，并将业务工具调用交给宿主。个人助理模型可在模型配置中独立选择。Cursor CLI 可用于工程角色。个人助理处理的 PDF、音视频放在连接器的 `~/.rharness/media`，也可以用 `RHARNESS_ASSISTANT_MEDIA_DIR` 指定媒体目录。

需要发送表情包时，助理通过 `sticker_list` 查找条目，再调用 `sticker_send` 将原图附在本轮回复上。网页展示图片，飞书私聊会另外收到图片消息。单独引用图库 ID 只显示文字。

思源检索和阅读可以直接使用。归档时先指定共享库 `siyuan` 或私有库 `siyuan-rh`，选择笔记本和文档路径。在「草稿与确认」核对新建或追加操作及完整正文，点击确认后执行。确认时会重新检查目标。成功后可点击结果打开思源笔记。
