# Agent Workbench 开发机连接器

独立连接 Agent 工作台，支持远端任务执行、历史会话同步、原会话续聊、上下文交接和 Git 分支管理。开发机无需下载工作台项目源码，也无需安装 PostgreSQL、React、Vite 或 tsx。

需要 Node.js 22.16+，并在开发机安装、登录所需 Agent。Git 分支管理需要 Git。

## 安装与启动

接入前先确认[历史同步范围](#历史同步范围)和目标空间。连接器默认允许远程执行并同步历史正文与图片。

推荐在工作台“设备与 Agent → 连接设备”点击“生成并复制部署命令”，在开发机终端粘贴运行。页面默认生成 macOS 常驻命令，使用 Node.js 自带的 `npm` 将连接器安装到用户目录。Linux、Windows PowerShell 或临时接入可选择“普通后台”，使用 Node.js 自带的 `npx`。两种模式均兑换一次性临时令牌，Google 登录账号也适用。

macOS 直接连接内网 HTTPS 工作台时，如果 Node.js 无法建立证书信任链，连接器会用钥匙串验证该连接的证书、有效期和访问地址。只要工作台 CA 已受钥匙串信任，普通后台和 macOS 常驻都可以直接运行页面命令，无需手动导出证书。此校验也用于 HTTPS API 和安全 WebSocket 重连，以及停止常驻服务时撤销授权。显式启用 Node.js 环境代理时，连接器沿用 Node.js 的代理和 CA 设置。

不带 `--service` 的 `--connect` 启动普通后台进程，在服务器确认设备上线后返回命令提示符，可以关闭终端。终端会显示连接标识、日志路径及停止命令。

```bash
npx --yes agent-workbench-connector@latest --status
# 需要停止时，将下方占位符替换为 --status 显示的连接标识
npx --yes agent-workbench-connector@latest --stop '<连接标识>'
```

日志和本机控制信息位于 `~/.workflow-data/connectors/`，仅当前用户可读；控制信息不包含工作台登录凭据或设备会话令牌。停止会取消同步、关闭连接并保留待核对的执行状态，不会自动重发 Agent 指令。重新启动普通后台或切换连接模式前，请先正常停止同一设备的旧连接器。前台进程用 Ctrl+C 退出。普通后台进程在退出系统登录、进程崩溃或电脑重启后需要重新接入。普通设备会话在 24 小时后过期。

排查时选择“普通后台”并在部署命令末尾添加 `--foreground`，保持前台输出并用 Ctrl+C 停止；配置文件启动方式仍默认保持前台运行。后台启动失败会显示原因和日志路径，不会自动重试令牌兑换或切换连接方式。本机控制通道仅监听 `127.0.0.1`，通过独立随机密钥校验状态与停止请求，不根据持久化 PID 杀进程。控制端口由设备状态目录确定并由操作系统独占，异常退出会释放；若与其他本机程序端口冲突，会明确失败，需先检查并释放提示的端口。

`--connect <页面生成的参数>` 携带工作台地址、一次性临时令牌和有效期，不包含浏览器会话或账号密码。令牌最长 10 分钟有效，重新生成后旧命令失效。命令包含接入凭据，请勿分享；跨设备使用 HTTPS，回环地址可用 HTTP。普通模式兑换独立的 24 小时受限设备会话，仅保存在进程内存中。退出浏览器不影响已接入设备；账号停用、重置密码或撤销执行权限会使设备会话失效。退出普通连接器或授权失效后需在网页重新生成命令。

兑换不会跟随重定向、自动重试或回退到密码登录。网络失败会提示结果未知并停止，不启动替代连接。该模式不读取默认配置文件，不使用环境中的旧账号密码或令牌，不能与 `--env-file` / `--once` 混用；其他高级环境变量仍保留。普通后台的设备会话通过父子进程的私有 IPC 通道传递，不放入后台进程的命令参数、环境变量、日志或控制文件。

维护者需先发布支持令牌版 `--connect` 的连接器，再部署带临时令牌接口、数据库迁移 008 及新版网页的工作台。两种部署命令都从 npm 官方源 `https://registry.npmjs.org` 获取 `latest`。未发布时，可先安装维护者提供的 tgz，再使用 `agent-workbench-connector` 运行页面命令中的 `--connect` 及后续参数。

高级用户仍可使用配置文件：

```bash
pnpm add -g agent-workbench-connector
agent-workbench-connector --env-file ./agent.env
```

手动创建 `agent.env`，填写 `WORKBENCH_URL`、`WORKBENCH_USERNAME` 和 `WORKBENCH_PASSWORD`。macOS/Linux 使用 `chmod 600 agent.env`，Windows 将文件权限限制为当前用户可读。

也可以把配置保存为 `~/.bugflow/agent.env`，然后直接运行 `agent-workbench-connector`。已有环境变量优先于文件；不自动加载当前目录的 `.env`。令牌登录仍支持 `WORKBENCH_TOKEN`。不要把密码或令牌放入命令行参数。

配置文件方式的进程需要保持前台运行，按 Ctrl+C 正常退出。仅同步模式配置 `WORKBENCH_EXECUTE_CODEX=false` 后，可以使用 `agent-workbench-connector --env-file ./agent.env --once` 单次同步。`agent-workbench-connector --help` 查看参数，`agent-workbench-connector --version` 查看版本。

执行模式主动连接工作台 `/api/realtime` 的 WebSocket 设备控制通道，令牌通过首条消息认证。收到任务、审批、停止、目录或 Git 请求变化后立即读取状态，并每 3 秒补查。执行输出、审批请求和执行状态先保存到本地日志，再通过同一条 WebSocket 回报，等待服务端保存确认。断线时会提示、继续补查并自动重连；未确认回报保留待重连重报，命令仍通过原有领取和持久回执处理，不会自动重发已提交的 Agent 指令。历史及图片同步独立每轮等待 30 秒，另有每 30 秒心跳；慢同步或目录选择器等待不会阻塞已有执行的停止与审批。退出时取消通知、在途请求和目录选择器，通过 HTTP 回报最后状态，并保存未结束执行供核对。使用这些能力需先更新工作台，再重新打包、升级并重启连接器，无需新增环境变量或数据库迁移；HTTPS 反向代理须允许 `/api/realtime` 的 WebSocket Upgrade。

工作台重启或重新部署后，只要地址、数据库和设备授权保持有效，运行中的连接器会自动重连，失败后的重试间隔最长 30 秒。执行模式重连成功后立即补发心跳，恢复设备在线状态；无需重新兑换部署令牌。若连接器已退出或 24 小时授权已过期，仍需在网页生成新命令接入。

持续连接时，启动阶段的身份检查与首次心跳遇到断网、超时、HTTP 408 / 429 或 5xx 也会自动重试，包括反向代理返回的非 JSON 错误页。启动重试和实时通道重连从约 1 秒开始指数退避，带随机间隔且最长 30 秒；通道稳定 30 秒后才重置间隔，避免抖动时反复快速重连。执行回报 15 秒未确认会关闭旧通道并重连，保留回执，不重发 Agent 指令。恢复后立即核对控制状态、补报心跳并记录连接日志。401 / 403 会停止连接器；临时令牌兑换、密码登录和 `--once` 不自动重试。后台首次接入仍限时 90 秒，超时取消并退出；停止时也会取消在途启动请求和重连等待。升级并重启连接器后生效，无需新增配置。

### macOS 常驻连接

工作台应用迁移 010 后，设备页面可直接生成 macOS 常驻命令。登录目标 Mac 的桌面，以普通用户运行页面生成的命令。安装目录为 `~/.workflow-data/connector-install/`，无需配置 pnpm 或修改 PATH。

```bash
npm install --global --prefix "$HOME/.workflow-data/connector-install" --registry=https://registry.npmjs.org agent-workbench-connector@latest && "$HOME/.workflow-data/connector-install/bin/agent-workbench-connector" --connect '<页面生成的部署参数>' --service
"$HOME/.workflow-data/connector-install/bin/agent-workbench-connector" --status
```

服务由当前用户的 launchd 管理。电脑重启后，登录 macOS 桌面即可自动上线。进程异常退出后会由系统重新拉起，继续使用原设备标识和执行记录。状态命令会显示是否已上线及日志路径。服务使用安装时的 Node 和连接器路径，移动安装位置前请先停止常驻连接。

常驻凭据保存在 `~/.workflow-data/connectors/<连接标识>.service.json`，权限为 `0600`。凭据只适用于设备连接，启动时和运行中每 12 小时检查续期，距上次续期满 30 天后过期。服务保留安装时的 `PATH`、设备名称、执行和摘要开关、`CODEX_WORKSPACE_DIR`、`CODEX_EXECUTABLE` 及历史目录配置。

常驻配置还会保存 `ACP_ENABLED`、`ACP_AGENTS` 和已配置 Agent 的 `ACP_<ID>_ENABLED`、`ACP_<ID>_EXECUTABLE`、`ACP_<ID>_ARGS`。带斜杠的相对可执行文件路径按安装时所在目录解析。其他环境变量中的模型密钥不会随安装保存，请用同一系统用户在 Agent 中完成认证。启动参数会写入配置文件，**不要在参数中填写令牌或密钥**。

**升级、调整配置或授权失效时**，先确认没有任务正在执行，再到「设备与 Agent → 连接设备」生成并运行新的 macOS 常驻命令。工作台地址、空间、账号和状态目录都相同时，`--connect … --service` 会自动停用旧常驻连接，使用新授权和本次终端设置重新接入，保留设备标识和执行记录。无需先运行 `--stop`。

重新部署时，连接器会等待 macOS 移除旧服务并确认控制端口已释放，再写入新配置。等待最长 90 秒。若卸载超时或无法确认状态，连接器会保留原配置文件并停止接入。请先用 `--status` 核对目标连接，再生成新的常驻命令。

新服务注册成功后，连接器会请求撤销旧授权。若服务端未确认撤销，终端会显示警告，新配置仍然生效。注册失败时，连接器会尝试恢复原配置。若提示“已恢复原配置文件，但无法重新加载原服务”，请用 `--status` 核对状态。若显示“未连接（常驻）”，请保留设备状态目录，重新生成并运行常驻命令。

如需移除常驻连接，运行 `npx --yes agent-workbench-connector@latest --stop <连接标识>`。该命令会停止服务、移除登录启动项和本机凭据，并请求服务端撤销授权。若网络故障导致撤销未确认，命令会明确提示。

## 状态与迁移

包名与命令名统一为 `agent-workbench-connector`。为兼容已有安装，默认配置目录仍保留 `~/.bugflow/agent.env`，设备状态目录也不变；无需迁移凭据或重建设备。若安装过旧命令，先停止旧进程，再使用新命令启动，避免两个连接器同时工作。

默认工作目录是当前用户主目录，可通过 `CODEX_WORKSPACE_DIR` 设置代码仓库。默认设备状态位于 `~/.workflow-data/devices/` 下的独立目录，按工作台地址、租户和账号隔离，从不同目录启动仍使用同一设备身份。安装目录不保存密码、会话或执行日志，升级 npm 包不会清除设备状态。

从源码版连接器迁移时，先正常停止旧进程，在配置中将 `WORKBENCH_DEVICE_DIR` 设置为旧状态目录的**绝对路径**，再启动新命令。保留该目录才能继续核对旧执行，不要同时运行两个连接器处理同一设备。显式相对状态目录仍相对于启动目录解析。

其他配置沿用源码版。`WORKBENCH_DEVICE_NAME` 设置设备名，`WORKBENCH_SYNC_EXCERPTS=false` 关闭摘要、逐条历史记录和图片预览同步，`IDE_HISTORY_*` 配置历史来源。连接器不包含 Agent 可执行程序，也不复制用户业务仓库。

### 在手机上查看 Mac 的 Agent 窗口

macOS 14+ 的执行连接器支持个人账号的单窗口授权。需要登录桌面，并安装提供 Swift 和 macOS 14+ SDK 的 Xcode 命令行工具。用同一账号在手机打开 HTTPS 工作台，点「设备 → 目标电脑 → 窗口投屏 → 查看 Codex → 请求电脑授权」。在 Mac 上核对账号和来源，按系统提示选择一个应用窗口。电脑无需保持网页打开。

授权最长一小时。若无人查看，连接器暂停发送画面。在 Mac 菜单栏点「窗口共享 → 停止共享窗口」，或在手机点「停止电脑共享」即可结束。将 `WORKBENCH_WINDOW_SHARING=false` 写入配置并重启连接器可以关闭此类请求。常驻模式在部署命令前设置该变量并重新部署。Windows 和 Linux 可从目标电脑的桌面浏览器手动共享窗口。

### 接入更多 Agent

默认探测 Codex 和 Claude Code。要额外启用 Pi（`pi-acp`）和 DeepSeek Harness（`dsh --profile acp`），请在开发机安装所需的 Agent 和适配器并完成登录。生成命令前展开“额外启用 Agent”，勾选这两个工具。页面会追加 `--acp-agents=pi,deepseekharness`，仅与 `--connect` 一起使用。连接器将所选预设合并到终端已有的列表中，保留明确的禁用设置。

也可以手动设置环境变量，再在同一终端运行部署命令。

```bash
export ACP_AGENTS=pi,deepseekharness
```

也可以在连接器配置文件中写入 `ACP_AGENTS=pi,deepseekharness`。若适配器不在 `PATH`，请指定可执行文件，如 `ACP_PI_EXECUTABLE=/opt/bin/pi-acp`。参数单独配置为 JSON 字符串数组，如 `ACP_DEEPSEEKHARNESS_ARGS=["--profile","acp"]`。接入后在「设备详情」核对可执行项目。新增执行目标不会自动扫描对应 Agent 的外部历史。

还可按需添加 `gemini`、`opencode`、`qwen`、`kimi` 和 `copilot`，详见 [Agent 配置](https://autoworkflow.top/docs/devices#agents)。共享设备时，团队中有执行权限的成员也能使用这些执行目标。

### 群聊文件交付

在群组聊天室中被 @ 的 Agent 可以把本轮成品放入工作目录下独立的 `.agentflow-delivery-*` 目录。执行成功后，连接器会把其中的普通文件附在 Agent 回复中，团队成员可以下载。每次最多 10 个文件，单个最多 5 MB，合计最多 10 MB。含隐藏文件、链接或子目录时，整批文件都不会上传。

连接中断时，连接器保留本次回传的临时副本供重试。工作台确认后删除临时副本，工作目录中的成品保留。此功能独立于历史同步，已有设备需更新并重启连接器。旧任务中的文件不会自动补传。

### 历史同步范围

默认扫描所有工作区。若只想同步一个仓库，请在启动前同时设置 `CODEX_WORKSPACE_DIR` 为仓库绝对路径、`IDE_HISTORY_SCOPE=workspace`。直接接入团队空间时，已同步的历史对该空间成员可见。

- 当前版本按变化同步结构化正文，包含用户与助手消息、工具记录和轮次信息。源文件读取上限为 64 MiB、10,000 条记录，单份同步正文的 JSON 上限为 64 MiB。历史详情可以向前翻页。最近 30 条、合计 23,000 字符的预览限制适用于旧版格式。
- 新增或发生变化的会话会单独同步嵌入的 PNG、JPEG、GIF、WebP 原图，单张最多 12 MiB，每个会话最多 50 MiB、1,000 张。不会读取远程地址或任意本地路径。上传失败时保留待同步状态，重试只补传缺失图片。
- 设为 `WORKBENCH_SYNC_EXCERPTS=false` 后，下一次同步会清除相应的服务端历史正文和图片预览。会话标题、工作目录等元数据仍会同步。更多细节见[设备与 Agent](https://autoworkflow.top/docs/devices#config)。

## 维护者打包

日常发布可在 GitHub **Actions → Release Agent → Run workflow** 选择 main 和 `patch` / `minor` / `major`。流程自动更新本包版本、提交并打标签，再启动现有 CI / CD 检查和 npm 发布；最终发布状态查看 CI / CD，而非仅看 Release Agent。main / 标签保护必须允许该机器人的推送，否则继续使用版本 PR 和手动标签，不绕过仓库规则。现有 npm Trusted Publisher 仍是 `ci-cd.yml`，无需更换。

在工作台仓库运行 `pnpm agent:pack`，生成 `dist/device-agent/agent-workbench-connector-<版本>.tgz`。包内包含编译后的连接器、Mac 单窗口采集脚本、说明、许可证和包元数据。上下文工作区代码已打包，无 `workspace:*` 运行时依赖，ACP SDK 和 Undici 由包管理器安装。源码改动后必须重新打包。

CI / CD 在 `agent-vX.Y.Z` 标签推送后执行完整检查，再发布同一次构建的 tgz。标签版本必须与本包版本一致，提交必须已合入 main；PR 和普通 main 提交只打包不发布。发布使用独立的 GitHub `npm` Environment 和 npm Trusted Publisher（`Gausons/auto-workflow`、`ci-cd.yml`、Environment `npm`），首次发布也可配置临时 `NPM_TOKEN` Secret。具体初始化步骤见[连接器 npm 发布](https://github.com/Gausons/auto-workflow/blob/main/docs/operations.md#连接器-npm-发布)。本机 npm 登录状态不会传递给 CI；包版本一旦发布不能覆盖。安装或构建本身不会自动发布，也不会要求用户在安装机器上构建。
