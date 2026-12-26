# RHarness (`dsh-superagent`) 项目说明

本项目采用 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 架构，使用 TypeScript、Node.js 24、React、SQLite (`node:sqlite`) 与 `tsdown` 构建。

- 架构与设计原则遵循编号文档：[000 Philosophy](docs/000-philosophy.md) 至 [008 Cookbook](docs/008-cookbook.md)。
- 核心概念保持收敛：`Source` → `Trigger` → `Thread` → `Eval` (`Gate` + `Assessment` → `Decision` / `Mandate`) → `Ticket` → `Assignment` → `Executor` → `Outbox` / `Channel`。
- 双层角色架构：
  - **Main Session (`orchestrator`)**：只做路由与主动规则研判（`orchestrator_route`、`orchestrator_eval*`、`orchestrator_reply`），不写技术方案或执行计划。
  - **Executor Session (`worker`)**：在独立工单目录中自主调查、实现、验证并通过 `orchestrator_report` 汇报，自行处理所属线程的后续消息与交回（`orchestrator_trigger_handback`）。
- 多执行端抽象：工程角色（`eval.model` 与 `executor.model`）分别从本机模型目录选择已配置的 DSH 提供方、Ollama、Antigravity CLI、Cursor CLI 或人工 Session Console。
- 本仓库使用 Git 保存源码修改。开始修改前检查 `git status`，保留已有未提交工作。每批改动通过 `pnpm check` 后，执行 `git commit` 并 `git push` 到已确认的远端分支，提交说明写清改动和验证结果。不要用 reset、amend、强制推送或清理未跟踪文件覆盖历史或他人的工作。
- 每次推送后继续发布至 RHarness 设备集群。用户已持续授权提交、推送和发布，无需逐次询问。**本设备组固定由 `claw`（Hub / 数据中心）签名发布**。本机完成验证和推送后，通过 `ssh claw` 确认 Hub 身份、当前版本及工作区状态。将 `C:\AI\RHarness` 快进到已验证的提交，可用 Git bundle 同步。保留已有工作和未跟踪文件。
- 在 `claw` 上按现有部署方式构建（Web / TypeScript 改动执行 `pnpm exec tsdown`，涉及原生组件时一并准备目标平台构建），确认提交和构建产物后，在 **claw 本机**执行 `node lib/standalone.js --publish-update`。不从其他开发机签名发布，不改动信任配置。通过 `GET /orchestrator/standalone/cluster-update/status` 核对 Hub 留存版本和各节点实际运行的 `buildId`，包括 Hub 自身。保留空闲切换机制，说明待切换、离线或失败节点。
- Git 只保存源码、测试和文档，不提交 `.rharness*`、`.artifacts`、依赖、构建产物（`lib/`）、密钥、环境配置或运行日志。
