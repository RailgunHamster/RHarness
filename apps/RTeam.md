# RTeam

RTeam 用同一个界面管理不同原生客户端里的对话。直接给执行者发消息，按需把已有对话加入协作空间，指定审计员，跨任务线协调时再启用总负责人。需要先在服务器上安装和登录要使用的原生工具。

## Grok Build（原 Cursor）

RTeam 从 `~/.grok/agent-host-daemon` 读取新版桌面主会话和已迁移的记录。会话沿用原来的 `cursor` 编号，保留分组和审计绑定。只有旧目录里存在的记录不会列出。若缺少旧对话，请先在 Grok Build 中完成迁移。

桌面历史只读。需要双向对话时，先登录设备上的 Agent CLI，再在 RTeam 新建 Grok Build 会话。RTeam 通过 CLI 检查登录状态、读取可用模型并续聊自己创建的 CLI 会话。桌面会话与 CLI 会话可能分开保存。首次使用工作区时如提示未信任，请先核对目录和项目来源，再决定是否在权限设置中信任它。

## 从源码开始

在你平时使用编程工具的电脑上部署。先准备 Git 和 Node.js 24，在本机打开你打算使用的原生工具，登录并创建一条测试对话。

### 直接从 RHarness 仓库部署

使用 pnpm 11，若未安装可执行 `npm install --global pnpm@11.7.0`。这条路径会安装主仓库的依赖，只构建并启动 RTeam。

```sh
git clone --depth 1 https://github.com/RailgunHamster/RHarness.git
cd RHarness
pnpm install --frozen-lockfile
pnpm build:rteam
pnpm start:rteam
```

### 使用单独导出的 RTeam 源码

如果拿到的是 `RTeam-source.zip` 或独立的 RTeam 仓库，进入其根目录，确认 `package.json` 的 `name` 为 `rteam`。此版本使用 pnpm 10，可执行 `npm install --global pnpm@10.33.2` 安装。以下命令会检查类型、运行测试、构建并启动服务。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm start
```

### 第一次使用

打开终端打印的地址，独立启动时通常是 [http://127.0.0.1:4328/rteam/](http://127.0.0.1:4328/rteam/)。如果本机已有兼容的 RHarness 节点，RTeam 会打印该节点的地址并退出，这是正常的。浏览器就能使用，无需再安装客户端。

1. 在会话列表里找到刚才的测试对话，直接给执行者发消息。
2. 要分组时，点「新建协作空间」，添加已有对话。默认不启用审计。
3. 需要互审时再为任务线指定审计员，跨任务线协调时按需添加总负责人。

独立服务运行时保留终端。按 Ctrl+C 停止，再次启动时运行所选部署方式的最后一条命令。个人状态默认保存在用户主目录的 `.rteam`，更新源码时保留该目录。用 Git 部署的用户可停止独立服务，在仓库内执行 `git pull --ff-only`，然后重新执行对应的三条 pnpm 命令。

## 反馈和贡献

请在 [GitHub Issues](https://github.com/RailgunHamster/RHarness/issues/new/choose) 选择「RTeam 问题反馈」或「RTeam 功能建议」。应用内「报告问题」只提交到配置的接收节点，不会自动创建 GitHub Issue。请只提供脱敏的复现步骤和报错，勿公开原始诊断包、对话、草稿、项目路径、凭据或节点地址。

提交代码时请从自己的分支发起 Pull Request，说明解决的问题、复现方法和 `pnpm check` 的结果。

## 连接已有节点

在 Windows、macOS 或 Android 客户端中填入可信节点的源地址，例如 `https://node.example.org`。浏览器可直接打开该地址下的 `/rteam/`。客户端加载节点提供的界面，所以更新节点后刷新即可。Windows 上首次运行会优先使用同一用户的 RHarness 客户端保存的地址，随后探测本机默认端口。各端分别保存节点。桌面端在“节点设置”里更改地址。

Android 首次连接时，如果两个应用签名相同，RTeam 会预填 RHarness 保存的节点地址。点“连接”后才使用该地址。之后点右上角的设置图标，保留当前地址可刷新页面，编辑地址后可切换节点。点输入框右侧的 × 可以清空地址，点“取消”回到原会话。长按正文使用系统选字，长按对话列表中的会话可打开操作菜单。

RHarness 节点同时提供完整界面和 RTeam 界面，两个入口共用协调服务、原生会话、协作空间和审计任务。客户端不启动后台代理。精简页面本身不构成权限隔离，给其他人开放使用时请单独部署服务。

## macOS

在 macOS 13 及以上安装 Apple 命令行工具，在源码根目录运行 `bash apps/macos/build.sh --install-system` 安装到 `/Applications`。只为当前用户安装时使用 `bash apps/macos/build.sh --install`。当前用户的安装目录为 `~/Applications`。脚本为当前 CPU 架构构建客户端，使用本机临时签名。同名应用升级前会先检查标识并保留上一版。分发包未经过 Apple 公证。首次运行输入节点地址，按 ⌘L 切换节点，⌘[ 返回，⌘R 刷新。

## 独立服务

运行环境为 Node.js 24 或更新版。解压服务端包，执行 `node rteam.js`，Windows 可双击 `Start.cmd`。浏览器打开终端打印的地址。停止时按 Ctrl+C。服务包包含 Cordis、协调中介、连接与界面适配依赖，无需安装 RHarness 或运行 npm install。

默认先尝试本机 RHarness 端口 4318，再尝试 RTeam 端口 4328。已有兼容服务时打印地址并退出。连接被拒绝时才会尝试下一项。已有服务超时、协议不匹配、或插件停用时请先检查该服务。独立服务使用自己的状态目录，不合并两台服务的空间或审计记录。先启动独立服务后再安装 RHarness 时，应先停止独立服务，再将客户端切到 RHarness 节点。

| 环境变量 | 用途 |
| --- | --- |
| RHARNESS_PORT | 本机已有节点的监听端口 |
| RTEAM_PORT | 独立节点的监听端口，默认 4328 |
| RTEAM_STATE | 私有状态目录，默认用户主目录下的 .rteam |
| RTEAM_INDEPENDENT | 仅在明确需要独立实例时设为 1，跳过复用探测 |
| RTEAM_ORIGIN | 启用外部访问时填入唯一源地址，包含协议和非标准端口，结尾不加斜线 |
| RTEAM_TOKEN | 启用外部访问时指定至少 20 字符的随机访问口令，通过环境安全注入 |

默认仅监听 127.0.0.1，适合同一用户的可信设备。配置外部地址和口令后才监听 0.0.0.0。远程使用建议将 HTTPS 反向代理放在服务前面，保留 Host，关闭事件流缓冲，防火墙限制后端端口。远端需要在登录页输入口令，浏览器会话有效期为一天，服务重启后需重新登录。MCP 使用自己的令牌。访问者可以操作本机原生会话、调用工具和读写该用户可访问的文件，请勿直接公开到互联网，勿与不受信任的用户共用。

## 界面与返回

Android 支持系统返回、左侧边缘右滑和顶部返回按钮。Windows 支持 Alt + 左箭头、鼠标后退键和顶部返回。返回优先关闭弹层，然后关闭审计面板、返回会话列表。在列表根部，Android 系统返回将应用置于后台。视频完全滚出可视区后暂停，重新可见时可从原时间继续。HTML 文件和 HTML 代码块支持静态预览与源码查看，预览不运行脚本、提交表单或加载外部资源。

## 构建可选客户端

核心由 `@deepseek-ai/cordis` 提供，服务入口 `src/server/rteam.ts` 只注册协调插件和 HTTP 界面适配插件。原生会话、权限、审计、空间协议在 federation 系列文件中实现。客户端入口为 `src/client/rteam-web.tsx`。

* Windows x64 使用 .NET 10 SDK 和 WebView2，运行 `npm run clients -- windows`。安装程序按当前用户写入本地应用目录并创建开始菜单快捷方式。卸载时先退出客户端，删除该快捷方式和当前用户本地应用目录内的 RTeam/Client 文件夹。
* Android 使用 JDK 21、ANDROID_HOME、Android SDK Platform 35 和 Build Tools 35.0.0，运行 `npm run clients -- android`。支持 Android 8 及更新的系统，建议使用最新系统 WebView。可通过 CLIENT_KEYSTORE 和 CLIENT_PASS 指定自有的 PKCS12 签名。没有指定时自动生成本地签名，妥善备份 .artifacts/apps/private，后续升级需使用相同签名。切勿把私钥、密码或服务状态目录上传到仓库。
* 客户端输出位于 `.artifacts/apps/release`。源码包仅构建 RTeam 客户端。

## 热更新

点击对话列表顶部的设置按钮，在“客户端设置”里切换“自动热更”。默认开启，按当前设备和节点地址保存。页面会在恢复联网、返回前台和前台每隔 45 秒检查节点的界面版本。新版下载完成后，等输入、选择、发送、视频播放等操作结束再自动刷新当前页面。关闭后可点“检查页面更新”再选“立即更新”。重新打开页面仍会加载最新版。此开关只控制页面更新，部署新版界面无需重装客户端。

要同时提供安卓原生更新，先用原签名运行 `npm run clients -- android`，再运行 `npm run build`，将生成的 `lib/client-updates` 与服务文件一同部署。也可将 `.artifacts/apps/release` 里的 `RTeam.apk` 和 `RTeam.json` 放到服务器入口文件同级的 `client-updates` 目录。认证节点沿用当前登录会话。安卓客户端连接节点或返回前台时自动检查，另可在节点设置中手动检查。通过版本、包名、摘要和已安装签名核对后，点击“安装更新”并在系统安装器中确认。旧版首次需覆盖安装一次。密钥和密码只在签名机保留。

新版安卓壳也可在“节点设置”选“从链接更新 APK”，输入 RTeam 的 HTTP(S) 安装包直链。校验同包名、同签名和更高版本后由安卓确认安装。

“持续追踪”和“记录对话输入正文”默认开启，保留手动关闭的选择。最近的记录（含未发草稿）保存在当前节点和产品对应的本机存储中，最多 15 分钟、1,800 条或 512 KB。刷新或崩溃后重新打开同一节点即可恢复未过期的记录。可在客户端设置中清空记录，关闭任一追踪选项也会清空已有追踪缓存。对话工具栏和客户端设置均有“报告问题”，可在提交前预览或移除输入正文。报告仅在手动提交后上传。共用 RHarness 时自动使用其接收节点，默认集中到设备组中唯一的数据中心。可在各 RHarness 服务端设置 `RHARNESS_REPORT_TARGET` 为已配对设备 ID、唯一设备名、`local` 或 `hub`。独立 RTeam 默认在自己的 `<stateDir>/bug-reports` 接收，也可以通过 `RHARNESS_REPORT_DIR` 指定目录。配置后重启服务。每次提交清理超过 30 天或最近 100 份以外的报告。接收端用 `node scripts/latest-report.mjs --state-dir <stateDir>` 查看最近收到的报告摘要，增加 `--full` 可查看详细内容。

## 许可

沿用仓库的 MIT 许可。第三方组件归各自权利人所有，见 LICENSE 和 THIRD-PARTY.txt。
