# 011 原生运行时

RHarness 的目标是独立运行。插件核心直接依赖 [rh-cordis v0.1.1](https://github.com/RailgunHamster/rh-cordis/tree/v0.1.1)，Cargo.lock 锁定提交 `46c747fc7c64960e043c0be09e1186cb2db5ab39`。上游负责服务注册、版本匹配、依赖解析、按次调用和事务式热替换。RHarness 负责 HTTP 路由、子进程通信、整组发布与重启恢复。业务逐项迁入 C#，其他语言也可以提供插件。节点保管自己的数据库、配对身份和模型凭据。使用 RHarness 无须安装到 DeepSeek Harness 面板。

在现有节点上安装或维护原会话服务，见 [009 独立部署指南](009-standalone-and-plugins.md)。

## 当前可用的功能

| 功能 | 执行位置 |
| --- | --- |
| 原生网页、文字对话记录、助理提示、插件状态 | 独立的网页插件提供页面，Rust 分发请求。C# 直接读取当前节点的 SQLite。接入原会话服务后，刷新还会合并原工作台的飞书简报、待办、K 线报告和节点提示，来源不可用时标出部分结果。 |
| 发送个人助理文本消息 | 可选的本机会话适配器。C# 核对服务的设备 ID 后，把消息交给原个人助理入口。现有角色、工具授权、模型驱动和消息 ID 继续生效。 |
| 接收助理事件 | C# 以原格式写入 `assistant-events.sqlite`，相同节点、来源和事件键只写一次。严重事件进入原投递队列。飞书投递和跨节点同步仍由现有服务负责。 |
| 助理事件读取 | C# 进程插件与 Rust 动态库均可提供同一接口。 |
| 读取模型选择 | C# 从 `orchestrator.sqlite` 读取配置、时段和角色的模型引用。接口仅列出提供商 ID、模型及推理强度等选项。 |
| 对外读取对话 | C# 读取个人助理、工程面板、执行会话和工作组。两个入口均沿用现有只读令牌、个人与工程权限、分页链接、正文搜索和 Markdown 导出。读取工作组副本时核验所属设备组。 |
| 主动发现资讯 | 两个网页均使用 C# 扫描来源、选择模型、检索、筛选并保存资讯。支持 Codex、Antigravity、DSH、Cursor、Claude、自定义 JSON/JSONL 对话目录和笔记目录。本机可预览可读文件数和消息数。SQLite 租约协调两个入口，热更会等待在途扫描写完。 |
| 草稿与确认 | C# 直接读写 `workspace-records.sqlite` 中的历史修订。支持新建和编辑草稿、查看待确认事项、取消并保留记录。关联消息显示可点击的提示。确认执行需要连接本机会话服务，由原连接器核对权限并投递。 |
| 完整管理网页、工作组、工程工单、工具执行、设备签名同步 | 当前由原 TypeScript 服务提供。原生能力通过同一个生产网页入口访问。 |

原生网页显示最近 50 条文字消息，每条预览最多 3000 个字符。完整记录、附件和工作组仍可在原工作台访问。事件列表最多 50 条。

4318 的现有网页网关通过匿名管道连接节点上的 Rust 微核。资讯发现、对外对话读取、草稿及确认记录均经上游服务绑定路由到 C# 进程。确认涉及外部写入时，C# 先锁定对应修订，网关调用已授权的连接器，最后由 C# 保存回执。可在本机请求 `GET /orchestrator/standalone/native/status` 查看微核与插件的 PID 和正在使用的版本。插件图与已验证版本保存在状态目录的 `native-runtime/web-gateway` 下，重启后可以恢复。

`pnpm build` 构建本平台发行包。`pnpm build:cluster` 为 Windows x64 和 Linux x64 生成带微核、C# 自包含插件和模型驱动的签名发布材料。跨平台构建机需要安装目标 Rust 标准库及相应链接器。在这两个平台安装更新时，节点可直接启动插件。构建机需要 .NET 10 SDK 和 Rust 编译器。Ollama 直接使用节点已有服务，DSH 模型通过节点已有账号驱动调用。来源选择、扫描结果和通知仍使用原节点的配置文件及数据库。

## 从源码启动

开发机需要 Rust、.NET 10 SDK 和 Python 3。先确认正在运行的节点使用哪个状态目录。其中应有 `orchestrator.sqlite`。资讯发现可独立运行。若要从新网页给助理发消息，还需提供**同一节点**已启动的独立会话服务的 HTTP 端口。

```powershell
pnpm native:start --state-dir D:/example/RHarness/.rharness-dev/superagent --port 4328 --session-port 4318
```

打开 [本机原生网页](http://127.0.0.1:4328/)。省略 `--session-port` 可以独立查看历史、模型配置和提示，接收事件需要该节点已初始化设备身份。传入 `--profile <文件>` 可直接使用自己维护的插件组合。上述默认端口仅侦听本机回环地址。

### 运行发布包

在与目标平台、架构相同的构建环境执行以下命令。输出应是一个新目录。

```powershell
pnpm native:pack --output .artifacts/runtime-v1 --session-port 4318
cd .artifacts/runtime-v1
.\rharness-kernel.exe profile.json D:/example/RHarness/.rharness-dev/superagent 4328
```

发布包包含 Rust 可执行程序、本平台 C ABI 插件、C# 插件及其依赖。目标机安装 .NET 10 运行时即可启动，无须 Python、Rust 编译器或 .NET SDK。使用原会话服务的模型驱动时，原服务的运行环境仍然需要。Linux 上的微核文件名为 `rharness-kernel`。本次发布包在 Windows x64 上验收。

## 插件契约和热更

在本地组合文件 `profile.json` 声明 `version: 1` 和 `plugins`。每个插件声明唯一的 `id`、`revision`、`program`、路由到方法的对应关系，可附加 `args`、`requires`。可执行文件相对组合文件定位，标记 `native: true` 的文件按 C 动态库加载。仅在可信目录中放置组合文件和插件。进程隔离用来隔开崩溃，插件具有启动用户的操作系统权限。

1. 将新插件及其依赖放入单独的版本目录。保留旧目录，以便正在使用它的进程和回退版本继续运行。
2. 先写临时组合文件，再在同一文件系统内原子替换 `profile.json`。例如将 `assistant.events` 的 `program` 指向发布包的 `abi/rharness_event_reader.dll`，设定 `native: true` 并更改 `revision`。保留其 ID、路由和方法名。
3. 宿主检查路由冲突及实际方法声明，调用上游 Runtime 装配服务并诊断缺失和循环依赖。每次调用通过上游 Binding.with 进入当前提供者。候选组通过检查后，Updates 暂停变更服务的新调用，等待已受理的请求返回；这段时间新调用收到 HTTP 503。全部提供者就绪后宿主一次发布新路由。其他服务继续响应，切换失败时恢复原组。
4. 网页「节点运行状态」和 `GET /orchestrator/standalone/native/status` 可查看版本、健康和装配错误。失败的候选保留诊断，现役组合继续服务。微核在组合文件旁保存 `.last-good`，重新启动时也能从有效版本恢复。组合文件所在目录须可写，回退版本的程序仍须存在。

独立进程以标准输入输出交换单行 UTF-8 JSON，日志写标准错误。微核先发送 `{"method":"describe","params":{}}`，响应包含 `{"result":{"protocol":1,"id":"assistant.events","methods":["events.recent"]}}`。随后每个调用返回一个 `result` 或 `error`。C# 插件可直接引用 [PluginSdk](../native/sdk/PluginHost.cs)。其他语言可以实现同样的进程协议，或实现 [rh-cordis v0.1.1 的 C99 接口](https://github.com/RailgunHamster/rh-cordis/blob/v0.1.1/abi/include/cordis.h)。从 v0.1.0 升级的原生动态库需要使用 v2 头文件重新编译，导出 `cordis_plugin_v2`，同步调用期间通过上游 ABI 的回调传递结果。动态库在单独的加载进程中运行。

v1 用于短请求，每个插件的请求按序执行，等候接收和执行各限 12 秒，单帧限 2 MiB。进程失联后微核按退避间隔拉起上次有效版本。微核不重放结果不明的写操作。模型长任务由会话服务持有，普通消息提交后可刷新增量结果。工具流、取消与回执应在角色驱动迁移时保留完整语义。

声明 `lifecycle: true` 的后台插件须提供 `lifecycle.tick` 和 `lifecycle.drain`。只有已发布的实例会接收 tick。旧实例退役后停止接单，等已接受的任务结束才退出。

现有业务插件通过节点数据库交接持久状态。自定义进程插件若持有需要保留的内存状态，应自行保存并恢复；进程隔离边界不会复制其内存。

## 接口与验证

业务接口要求本机同源请求带 `x-orchestrator-request: 1`，拒绝转发头。下列路径都位于 `/orchestrator/standalone/`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `native/status` | 已装配插件、进程 ID、版本和错误 |
| GET | `workspace` | 列出草稿与确认、按 ID 读取详情或指定修订 |
| POST | `workspace/save`、`workspace/decide` | 保存修订、取消事项或确认执行，编辑与决策均校验修订号 |
| GET | `discovery`、`discovery/config` | 查看资讯结果、来源设置和服务可用状态 |
| POST | `discovery/inspect`、`discovery/config`、`discovery/run` | 本机检查单个来源的读取数、保存设置或立即查找。检查返回计数，无需启用模型。 |
| GET / POST | `assistant/events` | 查看或发布通用助理提示 |
| GET | `personal-notices` | 通过同节点适配器读取完整工作台提示，需配置会话服务端口 |
| GET | `native/model-profiles` | 查看当前配置和历史格式的角色选项 |
| GET | `native/assistant/messages` | 读取本机的文字消息预览 |
| POST | `native/assistant/messages` | 向原个人助理提交 `{"text":"消息内容"}`，要求启用同节点会话适配器 |

`pnpm native:check` 构建原会话服务及两种语言的实现，并在临时数据库验证事件去重、严重事件投递状态、C# 与 Rust 互换、第三种语言的在途请求、故障恢复和冷启动回退。对话集成测试使用真实的会话服务与离线测试驱动，在模型调用期间替换插件，校验两端能读到同一消息 ID 和回复。`pnpm check` 继续验证现有 TypeScript 产品。

## 后续切换边界

DeepSeek Harness（DSH）是当前产品的一种宿主和模型运行环境。原插件入口向它申请会话、工具、网页等服务，现有独立服务保留了与 DSH 会话和模型驱动兼容的 JavaScript Context；部分模型账号仍经本机 DSH 配置和运行时调用。更换 RHarness 宿主不要求迁移或复制这些账号的密钥。新微核启动和本地数据插件均不加载 DSH。

后续迁移按能力替换。角色会话与驱动须先对齐流式事件、取消、额度错误、工具授权和幂等回执，再切换调用入口。工单与工作组须验证在途任务、原节点归属、跨版本签名和断线重连。完整管理网页迁移还须核对表情包原件、待确认草稿和手机交互。四节点默认入口的切换以这些功能的验收和可回退的分节点发布为准。
