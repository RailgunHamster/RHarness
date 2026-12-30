# 部署 RTeam

当用户希望从这个目录部署或更新 RTeam 时，先看 README。只部署本机协调服务，不发布到上游设备组。不要假定已登录，不能把读取到会话等同于可以控制原对话。

1. 检查 Node.js 24 或更新版本。源码需要按 package.json 的 packageManager 安装 pnpm。预构建服务包仅需 Node。使用实际运行原生客户端的桌面用户，在项目根目录操作。
2. 先说明 Windows 可选桥接权限。Codex 安装当前用户的登录任务，设置 CODEX_APP_SERVER_WS_URL 并在本机转发桌面连接。Grok Build 允许有权限的客户端通过 Windows 辅助功能操作可见的原对话。仅对用户明确同意的项目启用。不要擅自退出客户端、覆盖已有配置、发送测试消息或中断任务。
3. 执行 `node scripts/rteam.mjs setup`。无人交互时传 `--no-bridges`，或只传已获同意的 `--enable=codex`、`--enable=grok`、`--enable=codex,grok`。使用 pnpm 时请保留 `run`，写成 `pnpm run setup` 和 `pnpm run doctor`，以免调用 pnpm 自带的同名命令。源码自动锁定依赖并构建。已有桥接应复用。
4. 按输出执行启动命令或在 setup 加 `--start`。保持服务运行，优先复用兼容节点。未检测到平台时先帮用户定位缺失的客户端、登录或 CLI，不安装无关工具。
5. 另开终端执行 `node scripts/rteam.mjs doctor --json`。对明确要求的 Windows 桥接附加 `--require=codex,grok` 或单个名称。核实网页与本机各运行时，区分未安装、等待接入、已连接、受限。启动用户和客户端用户须一致。需要时请用户在任务结束后重新打开 Codex，或在 Grok Build 显示未归档对话。重新运行检查，报告具体缺项。不可索取或输出令牌、配置正文、会话内容。
