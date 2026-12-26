# 012 C# 全量迁移

本文件记录按 [011 原生运行时](011-native-runtime.md) 把仓库内全部 TypeScript 实现迁移到 C# 的路线、阶段与验收方式。011 定义的原生微核（Rust）与插件进程协议保持不变；被替换的是 TypeScript 宿主、业务插件、CLI 与网页面板实现。

## 目标形态

- Rust 微核仍是进程宿主与 HTTP 路由层，`profile.json` 与热更协议不变。
- 领域核心、应用服务、来源、协调中介（federation）、独立宿主与 CLI 全部由 C# 程序集实现，经微核以进程插件或同进程依赖暴露路由。
- 网页面板由 C# 插件提供静态资源（HTML/CSS/JS，参考 `native/plugins/Assistant/UI` 的纯静态方式），不再有 TSX 构建链。
- `node_modules` 仅保留驱动兼容期所需的最小部分；最终 `pnpm check` 改为委托 `dotnet`/`cargo` 的等价检查，TypeScript 源文件数量为 0。
- 状态数据库（`orchestrator.sqlite`、`workspace-records.sqlite`、`federation-mcp.token` 等）格式与语义保持兼容，迁移期间 TS 与 C# 可读取同一份数据。

## 迁移清单

按依赖顺序分批迁入。每批完成后新增 C# 测试，并保持既有 TypeScript 产品 `pnpm check` 通过，直到最后一批移除 TS。

| 批次 | 范围 | 现状 |
| --- | --- | --- |
| 0 | 计划与工程脚手架：`native/core` 库、C# 测试工程、脚本入口 | 完成：`native/core/RHarness.Core.csproj`、`native/tests/core/RHarness.Core.Tests.csproj`、`pnpm native:core:test` |
| 1 | 领域核心：`src/core/*`（Model、Ports、Engine 及五部件、MemoryRepositories、Stage、Reasons、Errors、Ids） | 完成移植：Engine 行为与 TS 1:1 对齐，55 个 xUnit 用例覆盖准入、Eval 期限/暂停、票据生命周期、回传、回复、策略变更；`memory.ts` 等价移植为 `MemoryRepositories` |
| 2 | 共同值：`src/kv.ts`、`src/limits.ts`、`src/admission.ts`、`src/setup.ts`、`src/deployment.ts`、`src/policy.ts`、`src/navigation.ts` | 完成（`navigation.ts` 除外）：`Limits.cs`、`Admissions.cs`、`TextUtil.cs`、`Setup.cs`、`Kv.cs`、`Settings.cs`（SettingsSchema 等价解析）与 `Policy.cs`（SettingsPolicy、gate、revalidate、policyVersion、policyEffects、assessmentOutcome、bots/观察模式）已迁入；`deployment.ts` 随基础设施层迁入（`Deployment.cs`）；`navigation.ts` 是 DeepSeek Harness 客户端会话目录交互，随网页面板在批次 9 迁入 |
| 3 | 应用存储与基础设施：`store`、`store-read`、`migration`、`effects`、`versions`、`cache`、`health`、`commands`、`environment`、`paths`、`text`、`posix-win32` | 基本完成：`PosixPath`/`PackagePaths`、`WorkerEnvironment`（shim、隔离 git 配置、环境变量、校验）、`ProcessRunner`/`Commands`/`CliError`（含 Windows shell shim 解释与 GitHub 路径限制）、`Deployment`（机器配置、CLI 探测、GitHub/Feishu 账号解析）、`HealthBoard`、`TextCache`、`Versions`/`IKvStore`、`Store`（SQLite schema 11、生成列/索引、savepoint 原子事务与 `afterCommit`、仓储、KV、设置版本、outbox 回执）、`StoreReads`、`Effects`（持久队列、并发限制、有序种类、指数退避、健康报告）、领域 JSON（camelCase、null 省略、`Strength`/`ReplyStatus`/`TicketInput` 联合转换器、`MandateBasis.observation`）已迁入；剩余仅 `migration.ts`（schema 10→11，依赖尚未迁入的 prompts/context/notices/sources 迁移辅助），`Store` 构造函数已提供 `migrateTo11` 注入点，默认对 schema 10 库报错提示尚未实现，待这些模块迁入后补上 |
| 4 | 应用服务：`settings`、`prompts`、`context`、`outbox`、`notices`、`passes`、`assessment`、`executor/dsh`、`background`、`sessions`、`local-drivers`、各模型驱动适配 | 部分完成：`skill-files`/`context`/`execution-environment`（`PromptFiles.cs`：内置提示词与技能资产加载、channels、handoff、transcript 投影、执行环境变量声明/渲染）、`prompts`（`Prompts.cs`：版本化配置、校验与 override 归一化、内置部分、提示词/技能合成、preview、history、defaultChanged、savePrompts 通知）、`notices` 的提示词/设置/回执/订阅通知与 `changedPaths`（`Notices.cs`）、`passes`（`Passes.cs`：定时与按需 pass、合并并发 pump、失败/恢复健康报告）、`outbox`（`Outbox.cs`：回执 + reply effect、暂停/撤回/排序/丢弃、飞书 IM 字数校验）、`settings`（`SettingsService.cs`：块校验与合并、origin 守卫、乐观并发、模型解析校验、保存/暂停、policyChanged 通知与 engine 联动、blockedCommands shim 更新、restart/pass 触发、策略同步与失败重试、标签刷新；以 `ISettingsSetup`/`ISessionsPort`/角色模型解析委托接入尚未迁入的运行时部分）、`assessment`（`Assessment.cs`：`MasterAssessor` 实现 `IAssessor`，候选卡片 assessment effect、初始线程窗口加载与超时、`context` 载荷、`read` 的消息/线程/图片/仓库文件读取、`decide` 经策略校验后交 Engine；`GithubReads.ReadRepositoryPathAsync`）、`cards`（`Cards.cs`：trigger/ticket/thread/decision 卡片、`textPage`、`inputLine`/`assignmentLine`/`newestPage`/`ticketDetails`、`relatedTickets`、`batchLine`）、`setup`（`SetupService.cs`：部署解析与探测、飞书问题记录、worker 环境写入/应用/校验、命令屏蔽重写、账号块校验、延迟重启；`WorkerEnvironment.ApplyEnvironment`）、`retry-health`（`RetryHealth.cs`：会话事件回放、预算失败识别、重试等待状态与结算）、`model-queue`（`ModelQueue.cs`：按端点并发额度、FIFO 老化、429 共享冷却、工具期间释放槽位与可取消等待）、`executor/dsh` 的纯辅助（`ExecutorDsh.cs`：worker 会话 ID、`transient` 判定、worktree 名校验与执行元数据、`triggerMessage`/`batchOf`/`policyMessage`/`inputResource`/`inputMessage`、`WorkerSlots` 槽位记账）；`DshExecutor` 本体（依赖 DSH Cordis 会话/代理事件）、`sessions`（实现）、`local-drivers` 与模型驱动尚未迁入，留待后续批次 |
| 5 | 来源：`src/sources/*`（GitHub、Feishu、Local Panel、图片与准入上下文） | 进行中：来源基础已迁入——`SourceKind.cs`（SourceKind、SourceChannel、SourceThreadContext、SourcePolicyPart、字段/环境/上下文模型）、`SourceHost.cs`（Health 模板与 `SourceHealth`、`ISourceHost`/`ISourceContext` 及 state/threads/tickets/triggers 端口）、`SourceRegistry.cs`（注册与健康占用、实例解析与降级、Policy 校验/回读、作用域、频道 ACL/发送/链接、查找与回复、线程上下文、环境声明）、`SourcePoll.cs`、`AdmissionContext.cs`、`PanelImages.cs`（面板内容校验、内容寻址存储、读取/校验与 wire 转换、触发图片提取），并为 `Store` 补 `DescribeThread`；`panel` 来源已迁入（`PanelSource.cs`：配置解析/默认值、面板 Trigger、回复落 KV 去重、频道链接、线程上下文、回复映射、Policy 准入行与环境变量）；`github` 来源已迁入（`GithubSource.cs`：Issue/PR/评论/评审/分支 CI Trigger 归一化、地址与频道、人工/机器人判定、CI 计数/摘要/失败/事实、`PullChecksAsync` 检查与状态快照、`ReadGithubAsync` 资源读取、`ThreadContext` 会话/评审线程/分支 CI 分页）；`ProcessRunner` 对 Windows `.cmd` 参数按 cmd 规则加引号（避免 `&page=` 被当作命令分隔）；`feishu*`、`github` 轮询与频道（`github.ts`/`github-trigger` 的拉取循环）、`feishu-loops` 及各具体来源与 SourceContext 运行时实现待后续轮次 |
| 6 | 协调中介：`federation-*`、`device-group`、`worker-nodes`、`pull-worker`、`turn-receipts`、`node-connectivity`、`server/federation*`（含 MCP 与自举预览验证） | 待办 |
| 7 | 个人助理插件：`memory-plugin`、`claw-assistant`、`assistant-persona-and-ambient`、`personal-skills`、`personal-notices`、`discovery-*`、`proactive-discovery`、`sticker-sync`、`runtime-guard-plugin`、`lossless-and-learning`、`research-and-ux-plugins`、`private-pack` | 待办 |
| 8 | 独立宿主与配置：`server/standalone`、`standalone-host`、`layered-config`、`cluster-update-and-backup`、`model-profiles`、`workspace-records`、`worktree-merge`、`scheduled-reviews`、`report-files`、`storage-*`、`session-events`、`cli` | 待办 |
| 9 | 网页面板：`src/client/*` 全部 TSX → C# 插件承载的静态页面与交互（含协调中介、独立工作台、个人助理、设置、Markdown/媒体、草稿与目录选择） | 待办 |
| 10 | 测试与构建迁移：`tests/*.spec.ts(x)` → xUnit 或浏览器回归脚本；`scripts/*.mjs|ts` → C#/PowerShell 入口；移除 `tsdown`/`vitest`/`tsc` 依赖与配置 | 待办 |

已由 C# 实现的模块（011 记载，不在上表重复）：`native/plugins/Assistant`（对话、资讯发现、草稿确认、网页控制台）、`EventReader`、`ModelProfiles`、`Shared`。

## 领域核心移植约定

- 模型类保持 011/007 的类型语义：可空字段区分「未提供」与 `null`；`TicketInput` 用 `Kind` 判别，触发类输入用 `HasReadAt` 区分未记录与 `null`。
- `Ids.Key(...)` 必须与 TypeScript 的 SHA-256(JSON.stringify(values)) 前 32 位十六进制一致，保证同一状态库中引擎派生的 id 不漂移。
- 时间比较沿用 ISO 文本序；时间解析按 JS `Date.parse` 的常见形态处理，`IsoTime` 输出 `yyyy-MM-ddTHH:mm:ss.fffZ`。
- `MemoryRepositories` 在读写时深拷贝，`Atomic` 失败回滚，行为与 TS 版本对齐，供领域测试使用；SQLite 实现随后在批次 3 接入。

## 验证

- 每批：`dotnet build native/core/RHarness.Core.csproj`、`dotnet test native/tests/core/RHarness.Core.Tests.csproj`。
- 兼容期每批结束：`pnpm check` 必须保持全绿（TypeScript 0 错、全部 TS 测试通过）。
- 影响运行时的批次：`pnpm native:check`；网页相关批次在交付前调用 MCP `rh_verify_preview`（4319 隔离预览的真实浏览器视觉与布局回归）。
- 最终批次删除 TS 构建链后，`pnpm check` 脚本改为调用等价的 dotnet/cargo 检查与测试，并保留一条验证记录。
