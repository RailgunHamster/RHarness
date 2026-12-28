# 009 Standalone Deployment & Plugin Guide (独立部署与全套插件指南)

## 协作空间与原生智能体中枢（Agent Federation）

### 跨节点审计与汇总

新建托管任务线时，创建空间的节点负责调度审计。其他节点同步进度，重启后不会重复派发。调度节点离线时，自动审计等待该节点恢复。原生对话组继续沿用每个对话自身的审计绑定。

- 自动送审按交付序号和正文核对版本。所有审计员都通过同一版交付，任务线才会通过。多份修改意见合成一条返工请求，修订版重新送给全体审计员。巡检、紧急暂停和人工确认仍可单独触发。
- 原生 Target 默认每完成 5 项有效工作巡检一次。宽松、均衡、严格分别为 10、5、3 项，也可自填 1 至 100。DSH 优先使用原生轮次。没有轮次时优先使用 Codex 的补丁与成功验证批次，缺少这些事件时再识别公开的阶段成果。不会因第一条进度播报自动送审。重复读取、思考、工具日志、流式草稿和纯等待不累计工作量。重启后继续计数。
- 工作量巡检开启时，耗时检查填 0 表示默认 30 分钟，也可单独设置 1 至 240 分钟。长时间没有巡检时，即使没有新消息，也会请审计员核对原因。正常的编译、下载或等待应静默继续。持续无进展时复查间隔逐步延长至初始值的 4 倍。两项均为 0 时仍响应风险、阶段标记和最终交付。
- Codex 历史按原始记录的字节位置定位，后台巡检和分页读取使用相同的序号。升级后按上次检查时间在可读窗口中重新定位旧序号。
- 每次巡检附带上次检查以来的关键公开变化，最多 12 条，每条不超过 540 字符。优先保留风险、失败和验收条件变化。公开消息或原生补丁提示删除、跳过测试或修改断言时，优先核对修改理由和等效验证，允许讨论。
- 审计记录中可展开「待复核问题」。明确的测试失败、验收变更和纠偏意见在同一目标内持续跟踪。正常进展不会自动销项。有验收编号的问题和具名未实测组分别建档。审计员可用 issues 补报单项原文，用 resolved 逐项提交编号和本轮公开材料、用户答复或独立取证中的验证原文。引用须对应单一问题，拒绝跨编号和重复引用。证据是否充分仍需审计员判断。存在待复核项时不能最终通过。
- 风险预告、连续失败、大范围改动、重复操作和原生待批请求可以提前送审。常规巡检由一人跟进，紧急风险出现时可由空闲审计员接手，旧巡检结论失效。中介只传递公开消息、匿名事件标识和计数。巡检有延迟，也可能漏报，不能代替原生权限与操作审批。
- 普通 `suggest` 留在审计记录。同一项具名验证有两份不同的公开进展表明仅完成准备或实测未能启动时，系统请审计员主动判断。审计员可向仍在运行且支持插话的执行者发送一次验证建议。正常等待时应返回 `continue`，不催促、不排队。建议和复议不占用返工额度。遇到严重偏差仍请求暂停并交给用户决定。修改、清除、暂停或完成目标会使在途的巡检意见失效。
- 执行者收到纠偏或建议后，可按消息提供的格式单独公开回复 `[RH:APPEAL:原反馈编号]`，下一行写含 `reason` 和 `evidence` 的 JSON 对象。原审计员核对原意见和反证，决定撤回、修订、维持或请用户裁定。每条意见最多自动复议两轮，第二轮需补充新证据。复议不代替正式交付、逐项销项和最终会签。普通阶段抽检仍可在回复末尾单独写 `[RH:CHECKPOINT]`。
- 遇到验收标准冲突、权限边界或不可逆取舍，审计员可立即用 `ask_user` 请求裁定。第二次复议仍维持相反意见时自动请求裁定。点击对话列表里的「需要你决定」查看双方主张和证据。提交后，决定会送达执行者并纳入后续审计。等待裁定期间停止自动讨论，无需由中介擅自恢复暂停的目标。
- 两轮之间即使短暂空闲也不算交付。目标从运行转为完成后，等执行者正常结束且清空待办，再将该目标的新最终回复交给全体审计员。建议不计为通过。普通对话仍需明确交付。
- 在审计设置中展开「原生取证与候补审计」。同一设备、同一工作目录的审计员可以使用原生只读工具检查 Git 差异、源码和测试。适用的预设包括 Codex 只读、DSH 只读和禁用 MCP 自动批准的 Cursor Ask。支持单轮设置的 Antigravity CLI 在默认或计划模式下可用原生文件读取与搜索，本轮禁止写文件、命令、MCP 和网页访问，不扩展目录授权。缺少本轮成功回执或取证摘要时标记为「仅核对材料」。RTeam 不另建命令执行器，不自动提权或拷贝工作区。
- 勾选「通过前必须独立取证」后，每次通过、继续或返工都需要本轮原生工具记录和审计员的证据摘要。工具记录证明调用发生过，具体结论仍由审计员判断。无法取证时可转候补或请求人工核实，紧急暂停无需等待取证。
- 主审忙碌、离线、报告额度不足或超时时，可由候补接手同一份材料。超时默认 10 分钟，可设 1 至 240 分钟。转交时换用新请求编号，主审迟到的回复不再计票。同一候补在同一版交付中最多代投一票。若发送后未收到确认，系统会等待原生对话回显，避免向同一会话重复发消息。无可用人选或超时后仍无法确认时，检查权限和连接并手动重试。
- 开启「会签意见不一致时询问我」时，通过和返工并存会暂停会签，答复后由提出异议的审计员复核。相同修改意见合并发送。可配置连续无进展轮数，重复发现同一问题时暂停等待人工处理。
- 通过 MCP 提交交付时，多个任务线须指定 `track_id`。多人会签时，`rh_submit_verdict` 和 `rh_request_rework` 需携带本次审计消息里的 `request_id`。重复投票和上一版的编号无效。
- 点击「请总负责人查看进展与已通过的交付」后，系统重新核对原生交付，只附上能确认版本的已通过正文。每条最多 8,000 字符，合计最多 24,000 字符。原生对话组还须开启历史共享。普通引用仍只发送链接。
- 节点只监听 Tailscale IPv4 地址时，已配对节点可通过该地址和实际端口直接使用同源协调面板。回环管理接口的访问限制保持不变。

### 插件与接口

RHarness 通过一等公民 Cordis 插件 `dsh-federation` 彻底替代旧工作组，提供跨设备、跨平台的原生智能体协作能力：

- **多运行时原生会话**：同时连接 DSH（`connectors/dsh` 原生 Cordis 插件）、Codex App Server、Antigravity CLI（`agy`）、Claude Code 与 ChatGPT Workspace Agents（官方 Workspace Agents API），保留各厂商原生客户端入口、原生子智能体与权限控制。
- **跨设备组协同**：基于设备组 ECDSA P-256 签名 RPC（`POST /orchestrator/standalone/federation/peer`）聚合全部在线设备的原生会话、实时状态与创建/发送/停止操作，并自动同步协作空间、验收标准与持久智能体身份。
- **内置 MCP Server**：`/orchestrator/standalone/mcp`（Streamable HTTP + Bearer Token）与 `node lib/cli.js mcp`（Stdio 桥接）向外部 Agent 暴露 13 项 `rh_*` 协作工具，实现双向主动协作与验收结论回传。

本文档面向希望在自己的电脑、内网服务器或云主机上独立部署 `RHarness`（`dsh-superagent`）的用户，详细介绍单机与多机集群部署、多提供商模型配置、内置通用插件矩阵、手机端 PWA 接入，以及如何通过外部私有扩展包（`~/.rharness/private-pack`）挂载你自己的私有工具而绝不污染源码仓库。

相关架构设计请先阅读 [000 Philosophy](000-philosophy.md)、[005 Panel](005-panel.md)、[006 Deployment](006-deployment.md) 与 [008 Cookbook](008-cookbook.md)。

---

## 网页接续桌面 Codex 对话

**自动发现**。打开对话时，RHarness 会检查当前用户的 Codex 原生控制套接字。如果存在，RHarness 通过官方 `codex app-server proxy` 查询持有这条对话的服务。只有对话已加载且服务确认当前轮次正在执行时，网页才显示“原生服务已连接”，允许即时引导和停止。此过程不会启动守护服务、修改 Codex 设置或接管对话。

**Windows 原图标启动**。Windows 桌面版 26.1218.6710.0 默认使用独占标准输入输出。要让原图标也能使用网页实时控制，可在运行 Codex 的电脑上安装一次独立桥接。需要商店版 Codex、Node.js 24、标准安装位置的 PowerShell 7 和已构建的 RHarness。安装仅对当前用户生效，集群发布不会替其他用户修改启动配置。

```powershell
pwsh -NoProfile -File .\scripts\codex-bridge.ps1 -Action Install
pwsh -NoProfile -File .\scripts\codex-bridge.ps1 -Action Status
```

等当前任务结束后完全退出 Codex（包括托盘），再用原图标打开。已经启动的客户端无法中途更换后端。首次连接时需等待数秒。状态应显示 `Configured` 和 `Listening` 均为 `True`，连接后 `DesktopConnections` 大于零。打开正在执行的原对话，网页显示“原生服务已连接”即可使用“即时引导”和“停止”。如果原有启动进程仍使用旧环境，退出并重新登录 Windows 后再试。

安装器在 `%LOCALAPPDATA%\RHarness\CodexBridge` 保存独立副本，在任务计划程序中创建当前用户的登录任务，在本机健康检查通过后设置用户级 `CODEX_APP_SERVER_WS_URL`。已有连接设置会阻止安装。桥接只监听回环地址，依据连接两端端口核对 Windows 用户、登录会话和已安装的官方程序路径，拒绝带浏览器 Origin 的升级请求。它使用 `codex app-server proxy`，需要时启动本机 `unix://` 服务。RHarness 退出不影响桥接。监督进程在桥接异常退出后会尝试重启，断线中的任务需在原客户端核实，未确认的指令不会自动重放。

**恢复默认连接**。如果桥接或官方程序升级后无法建立连接，完全退出桌面端，再执行下列命令。卸载只清除仍指向本桥接的用户设置和本安装创建的任务及文件。重新打开原图标即可恢复独占模式。升级独立副本时先卸载，再安装。

```powershell
pwsh -NoProfile -File "$env:LOCALAPPDATA\RHarness\CodexBridge\codex-bridge.ps1" -Action Uninstall
```

**单次共享启动**。未安装独立桥接时，也可完全退出桌面客户端后在 RHarness 目录运行 `node lib/cli.js codex-desktop`。用命令行启动时请保留该终端。此方式只影响本次启动。

打开原对话并开始一轮任务。网页显示“桌面已连接”时，选择“即时引导”并发送可向当前轮追加指令，“停止”会请求中断该轮。两者均沿用桌面本轮模型、权限和原生审批流程。网页携带看到的轮次 ID，执行节点核对会话和轮次后才操作。切换轮次或连接中断时，网页不会自动转成排队、分支或新一轮。回执不明确时请先查看原对话。

共享启动器使用当前用户安装的 Codex 及其配套 app-server，只在回环地址监听。它为本次桌面进程设置 `CODEX_APP_SERVER_WS_URL`，并在 `CODEX_HOME/rharness/desktop.json` 保存临时连接凭据。请勿分享该文件。桌面和本机 RHarness 须使用同一用户及同一 Codex 主目录。远程访问仍通过已配对的 RHarness 节点。该启动配置依赖桌面端版本，未收到共享连接确认时请按普通模式使用。

**普通启动与排队**。桌面端仍持有对话时，RHarness 通过 Codex App Server 的 `thread/queue/add` 将排队消息交给原客户端。空闲时客户端可能需要几秒钟取走消息，正在运行时会在当前轮完成后继续。页面展示原生队列，网页提交且尚未被取走的普通消息可以撤回。旧版 Codex 缺少队列接口时，草稿会保留，可以等待原对话可写，或手动选择分支。

原生队列只携带消息内容。网页指定的模型、推理等级或权限与原对话不一致时，先核对设置，选择“按原对话设置发送”可让本次消息沿用原客户端的设置。执行节点在状态目录的 `federation-codex-receipts.sqlite` 中记录请求和队列标识，启动时清理超过 30 天的记录。回执库不存消息正文。网络中断时先核对队列与会话历史，原请求重试会复用回执。

当桌面端持有会话，另一个 App Server 可能只报告 `notLoaded`。RHarness 会从本机记录末尾分块回查最近的轮次开始或结束事件，列表和详情使用同一个状态。即使一个轮次写入了超过 8 MiB 的工具结果，重启后仍能识别。后续只检查追加的记录和上次未写完的尾行。

## 聊天视频播放

本机和跨节点的 `markdown/asset` 支持 `HEAD`、单段字节范围和 `If-Range`。播放器在接近可见区域时预读视频信息，拖动进度条只在松开时请求目标位置。跳转或关闭页面会取消上游读取。转发等待响应头的时限为 6 秒，接收数据时连续停滞 30 秒会断开，持续传输没有总时长限制。视频按原码率传输。

跨节点读取优先使用设备组中已签名的地址，只有首选线路不可用时才查询备用地址。Windows 独立网页进程如果继承了 `BelowNormal` 优先级，数据中心会在监听期间使用 `Normal`，以便高负载下也能及时接收首个播放请求。其他节点仅在视频传输期间使用 `Normal`，在最后一条视频流关闭 5 秒后恢复。中途手动设置的其他优先级会保留。此机制不修改启动任务、其他进程或系统配置。


## 外部 AI 读取对话

服务提供按节点访问的只读 HTTP 接口。个人助理、工程面板和工程执行会话共用一份目录。服务直接读取当前消息和历史会话 JSON。所有请求都要带 `x-orchestrator-request: 1`。

| GET 接口 | 用法 |
|---|---|
| `/orchestrator/standalone/conversations` | 按最近活动列出对话。用 `q` 匹配标题、ID 或项目路径。用 `scope=personal\|engineering` 和 `source=assistant\|panel\|session` 筛选。每项给出 ID、标题、来源、最近活动时间、可用的项目路径及读取原文的 `href`。 |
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

消息提供本对话内的消息 ID、时间、角色、发言人、消息类型和原文。图片与表情包以附件描述表示。已关联的助理交接、工程派单可通过 `related` 路径追到对应对话。工程会话通过工具发起的答复和报告保留为 `tool/call`，与已送达消息可分别识别。正式对话历史遵循各来源的编辑和删除行为，临时 `/btw` 旁问和删除恢复箱不纳入目录。

默认仅直连本机回环地址的客户端可在此接口读取全部对话。要分别授权，在服务进程的环境中设置独立的 `RHARNESS_CONVERSATIONS_PERSONAL_TOKEN` 和／或 `RHARNESS_CONVERSATIONS_ENGINEERING_TOKEN`。启用任一令牌后，本机和远程请求都须附带 `Authorization: Bearer <对应令牌>`。个人令牌可读个人助理，工程令牌可读工程面板与执行会话。向仅有只读权限的远程 AI 提供 HTTPS 入口时，将代理路径限定在 `/orchestrator/standalone/conversations` 及其子路径。这些令牌仅用于这组对话接口，节点其他管理接口沿用各自的访问规则。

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
5. **全端自动更新**。将常开中枢节点标为「数据中心」。在接收节点信任的发布机上构建并执行 `node lib/standalone.js --publish-update`，也可使用该机的节点弹窗发布。此设备组固定由 Hub（`claw`）签名发布。数据中心留存包含 `git bundle + lib/` 的签名包并通知在线节点。各节点校验后在空闲时切换，离线节点上线后追平。发布后通过 `GET /orchestrator/standalone/cluster-update/status` 对照最新发布版本与包括 Hub 在内的各节点运行版本。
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
