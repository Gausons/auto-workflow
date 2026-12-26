# AgentFlow · Agent 任务工作台

在浏览器里创建任务，让 Codex、Claude Code、Pi、DeepSeek Harness 等 Agent 在代码所在的开发机上执行。你可以从 Jira 导入缺陷，也可以直接写下目标。任务中心把每轮输出、提问和验收结果放在一起，方便自己接着做，或交给同事和另一台设备。

[官网](https://autoworkflow.top/) · [打开工作台](https://autoworkflow.top/tasks) · [官方文档](https://autoworkflow.top/docs) · [HTTP API](https://autoworkflow.top/docs/api) · [故障排查](https://autoworkflow.top/docs/troubleshooting)

| 使用场景 | 从这里开始 |
| --- | --- |
| 连接已有工作台，让 Agent 执行第一个任务 | [快速开始](#快速开始) |
| 在自己的电脑或服务器上运行工作台 | [本地启动](#本地启动) · [HTTPS 与跨设备访问](https://autoworkflow.top/docs/self-hosting#https) |
| 导入 Jira 问题、配置 AI 分配或向量搜索 | [配置说明](docs/configuration.md) |
| 邀请同事、共享开发机、让多个 Agent 分工 | [团队协作空间](docs/workspaces.md) |
| 接续会话、切换 Agent 或交接到另一台设备 | [任务与会话](docs/tasks-and-sessions.md) |
| 修改代码、文档或维护部署 | [开发](#开发) · [架构](docs/architecture.md) · [发布与运维](docs/operations.md) |

## 快速开始

已有工作台时，只需在开发机上准备 **Node.js 22.16+**、已登录的 Agent 和[对应适配器](https://autoworkflow.top/docs/devices#agents)。使用已有的团队设备可以直接从第 4 步开始。Jira 和 AI 分配均为可选功能。

工作台默认探测 Codex 和 Claude Code。使用 Pi 或 DeepSeek Harness 时，请先在开发机安装并登录相应工具，再到「设备与 Agent → 连接设备 → 额外启用 Agent」勾选，或在执行端设置 `ACP_AGENTS=pi,deepseekharness`。也可按需接入 Gemini CLI、OpenCode、Qwen Code、Kimi CLI、GitHub Copilot CLI 和自定义 ACP Agent。详见 [Agent 配置与命令](docs/configuration.md#agent-与历史会话)。

1. 进入[工作台](https://autoworkflow.top/tasks)或团队的自托管地址，注册或登录。先确认要在个人空间还是团队空间工作。
2. 选择一个含 `README.md` 的测试仓库。连接器默认使用用户主目录，允许远程执行，并同步历史会话正文和图片。建议先按[连接器配置](https://autoworkflow.top/docs/devices#config)限定工作目录与历史范围。
3. 在「设备与 Agent → 连接设备」选择「macOS 常驻」或「普通后台」，点「生成并复制部署命令」，在开发机终端运行。命令含一次性凭据，最长有效 10 分钟，请勿分享。等设备显示在线，确认存在可执行项目。
4. 打开「新建任务」，核对设备、Agent、项目、工作目录和分支。输入下面的示例，点击发送。

   > 请阅读仓库根目录的 README.md，不修改文件。用一句话概括项目用途，列出启动和测试命令，注明对应章节。没有写明的内容请标注“未说明”。

5. 在「任务中心」查看输出。对照 README 核对回答，符合要求后点「标记任务完成」。

手机和平板顶部导航使用短名称。点「设备」连接开发机，点「新建」创建任务，再到「任务」查看进展。「会话」可查看 Agent 的历史记录。

选好执行项目后，发送新任务会提交执行。从 Jira 缺陷点击「生成任务」只会创建或打开任务，需另行启动。遇到「结果待核对」，先[检查原执行](https://autoworkflow.top/docs/troubleshooting#unknown)，避免重复发送。

### 更换工作台背景

打开「设置 → 外观」，选择内置背景或选择本地 JPG、PNG、WebP 图片（最大 10 MB）。背景立即生效。工作台会将图片转换为 JPEG，最长边不超过 2560 像素，居中铺满屏幕，边缘可能被裁剪。

图片仅保存在当前浏览器的 IndexedDB 中，按账号和工作空间分别记录，不上传、不跨设备同步。切换预设会保留最近一张自定义图片。「更换图片」会覆盖该图片，「恢复默认」会删除保存的图片并切回「蓝紫流光」。清除站点数据也会清除背景。

### 在手机上查看电脑的 Agent 窗口

1. 手机登录同一账号的个人空间，进入「设备 → 在线电脑 → 窗口投屏」，点「查看 Codex」或其他 Agent。已有授权时直接显示画面，无需先建任务或找会话。
2. 首次查看时点「请求电脑授权」，在目标 Mac 上确认并选择一个应用窗口。需要 macOS 14+、Xcode 命令行工具和支持此功能的执行连接器。此后电脑无需打开工作台网页。
3. 手机可切换 Agent、全屏查看、放大后拖动阅读。关闭查看会暂停传输，授权最长一小时。点「停止电脑共享」或在 Mac 菜单栏停止可提前结束。

Windows、Linux 或旧连接器可在目标电脑的「窗口投屏 → 用这台电脑的浏览器共享」中选择窗口，保持共享页打开。手机使用相同的查看入口。「会话 → 远程模式」可按设备和 Agent 跟随会话。投屏只读，不会自动切换原生应用内的聊天。详见[授权与网络配置](docs/devices.md#跟随会话投屏)。

### 多设备执行

连接器主动访问工作台，开发机无需开放入站端口。跨设备交接可以传递会话快照和图片，目标设备要自行准备代码仓库、分支和普通附件。团队成员可以[共享个人设备](docs/workspaces.md#共享设备)，也可以在协作任务中让不同设备的 Agent 通过 Markdown 文档交接。

[设备接入与同步](docs/devices.md) · [连接器命令行](packages/device-agent/README.md) · [任务状态与验收](https://autoworkflow.top/docs/tasks#states)

## 本地启动

下例适用于 macOS 或 Linux 的 Bash 环境。工作台在宿主机运行，Docker Compose 提供 PostgreSQL 17 和 pgvector。准备 Git、Node.js 22.16+、pnpm 10.33.2、Docker Compose、OpenSSL 和 curl，确认端口 `15432` 和 `4173` 空闲。

### 1. 安装依赖

```bash
git clone https://github.com/Gausons/auto-workflow.git &&
cd auto-workflow &&
pnpm install --frozen-lockfile
```

### 2. 初始化数据库

在仓库根目录执行。已有独立数据库时，可跳到第 3 步，确保目标数据库已启用 `vector` 扩展，应用账号有权在目标 schema 中建表。

```bash
(
  set -eu
  umask 077
  dir=.workflow-data/postgres-dev
  mkdir -p "$dir"
  chmod 700 "$dir"
  for role in admin app; do
    file="$dir/$role-password"
    [ -f "$file" ] || openssl rand -hex 32 > "$file"
    test -s "$file"
  done
  chmod 644 "$dir/app-password"
  docker compose -f compose.postgres.yaml up -d --wait
)
```

容器单独挂载密码文件，初始化脚本需要读取应用密码。父目录只允许当前用户访问。已有数据卷会沿用原密码，请保留原密码文件。

首次启动后，检查应用账号和扩展是否已创建。预期返回 `t|t`。如果启动失败或结果不同，先看[数据库初始化排查](docs/operations.md#检查数据库初始化)。

```bash
docker compose -f compose.postgres.yaml exec -T postgres \
  psql -U postgres -d auto_workflow -Atc \
  "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auto_workflow' AND rolcanlogin),
          EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector');"
```

### 3. 配置工作台

新环境可直接执行下方命令。它读取**应用密码**并创建仅当前用户可读的 `.env`。已有 `.env` 时命令会拒绝覆盖，请按[配置示例](.env.example)手动核对 `PG*` 参数。自备数据库使用实际连接信息，连接已有业务库前先备份并按需设置 `IMPORT_LEGACY_DATA=false`。

```bash
(
  set -euC
  umask 077
  app_password=$(cat .workflow-data/postgres-dev/app-password)
  test -n "$app_password"
  cat > .env <<EOF
DATABASE_DRIVER=postgres
PGHOST=127.0.0.1
PGPORT=15432
PGDATABASE=auto_workflow
PGUSER=auto_workflow
PGPASSWORD=$app_password
HOST=127.0.0.1
PORT=4173
LOCAL_EXECUTION_ENABLED=false
EOF
)
```

示例关闭了服务端本地执行，所有空间通过开发机连接器执行任务。若希望服务器直接运行 Agent，请先配置[本地执行和工作目录](docs/configuration.md#agent-与历史会话)。进程环境变量优先于根目录 `.env`，改完配置需要重启。

### 4. 启动并检查

```bash
pnpm build &&
node --import tsx --import ./src/issueSources/preload.ts server.ts
```

另开终端执行 `curl --fail http://127.0.0.1:4173/api/health`。返回 `{"status":"ok"}` 表示工作台能访问数据库。

- 打开[本地工作台](http://127.0.0.1:4173/tasks)注册个人账号，按[快速开始](#快速开始)接入设备。根路径是[官网](http://127.0.0.1:4173/)，[文档](http://127.0.0.1:4173/docs)无需登录。
- 个人和团队空间各用独立配置。根目录 `.env` 的 Jira 和模型凭据只供 `default` 租户使用。新空间请按[配置说明](docs/configuration.md)设置。
- 跨设备接入请使用开发机可访问的 HTTPS 地址，并转发 `/api/realtime` 的 WebSocket 连接。服务开放个人注册，对外部署前请确认访问范围和备份策略。
- 停止服务用 Ctrl+C，再运行 `docker compose -f compose.postgres.yaml stop` 保留数据。下次启动用 `docker compose -f compose.postgres.yaml up -d --wait`，再执行上面的 Node 命令即可。

## 开发

**启动前先检查端口。** `pnpm dev`、`pnpm dev:remote` 和 `pnpm start` 的前置脚本会构建前端并尝试终止占用 `4173` 的进程，即使另设了 `PORT`。只想预览文档时，可以沿用上面的 Node 启动命令。

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 服务端自动重启，前端由 Vite 重建，完成后手动刷新 |
| `pnpm build:client` | 生成浏览器资源、官网、文档和站点地图 |
| `pnpm typecheck` / `pnpm build` | 检查类型与类型债务 / 构建前端并检查类型 |
| `pnpm test:web` / `pnpm test` | 运行组件测试 / 运行组件和 Node 测试 |
| `pnpm test:e2e` | 运行 Playwright 回归，首次可用 `pnpm exec playwright install chromium` 安装浏览器 |

Node 和浏览器测试脚本默认用 Docker 启动独立的 `workflow_test` 数据库。连接器安装回归还需要访问 npm registry。请勿将测试配置指向业务库。

官方文档正文在 [content.ts](web/src/site/content.ts)，模板、交互和样式在[同一目录](web/src/site/)。改动后运行 `pnpm build:client` 和 `node --import tsx --test test/publicSite.test.ts`，导航和布局改动再跑浏览器回归。不要手工修改或提交 `public/build/`。

[贡献指南](https://autoworkflow.top/docs/development) · [仓库约定](AGENTS.md) · [提交问题](https://github.com/Gausons/auto-workflow/issues)

## 许可证

[MIT](LICENSE)
