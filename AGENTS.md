# RHarness (`dsh-superagent`) 项目说明

本项目采用 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 架构，使用 TypeScript、Node.js 24、React、SQLite (`node:sqlite`) 与 `tsdown` 构建。

- 架构与设计原则遵循编号文档：[000 Philosophy](docs/000-philosophy.md) 至 [008 Cookbook](docs/008-cookbook.md)。
- 核心概念保持收敛：`Source` → `Trigger` → `Thread` → `Eval` (`Gate` + `Assessment` → `Decision` / `Mandate`) → `Ticket` → `Assignment` → `Executor` → `Outbox` / `Channel`。
- 双层角色架构：
  - **Main Session (`orchestrator`)**：只做路由与主动规则研判（`orchestrator_route`、`orchestrator_eval*`、`orchestrator_reply`），不写技术方案或执行计划。
  - **Executor Session (`worker`)**：在独立工单目录中自主调查、实现、验证并通过 `orchestrator_report` 汇报，自行处理所属线程的后续消息与交回（`orchestrator_trigger_handback`）。
- 多执行端抽象：工程角色（`eval.model` 与 `executor.model`）分别从本机模型目录选择已配置的 DSH 提供方、Ollama、Antigravity CLI、Cursor CLI 或人工 Session Console。
- 本仓库使用 Git 保存源码修改。开始修改前检查 `git status`，保留已有未提交工作。每批改动通过 `pnpm check` 后，执行 `git commit` 并 `git push` 到已确认的远端分支，提交说明写清改动和验证结果。不要用 reset、amend、强制推送或清理未跟踪文件覆盖历史或他人的工作。
- 每次推送后继续发布至 RHarness 设备集群。用户已持续授权提交、推送和发布，无需逐次询问。按 `pnpm release` 流程执行。若当前版本已通过 `pnpm check` 且构建输入未变，可直接依次运行 `node scripts/build-managed.mjs --install --cluster` 和 `node lib/standalone.js --publish-update`。发布后通过 `GET /orchestrator/standalone/cluster-update/status` 核对数据中心的最新版本和各节点状态，区分已生效、等待空闲、离线和失败。保留原有签名校验和空闲切换机制。
- Git 只保存源码、测试和文档，不提交 `.rharness*`、`.artifacts`、依赖、构建产物（`lib/`）、密钥、环境配置或运行日志。
