# 部署与运维指南

首次运行请从 [README 的本地启动](../README.md#本地启动)开始。自托管实例可按[部署指南](https://autoworkflow.top/docs/self-hosting)设置 HTTPS 和 WebSocket。环境变量及空间配置见[配置参考](./configuration.md)。

| 我要做什么 | 从这里开始 |
| --- | --- |
| 日常开发或使用远端数据库 | [本地开发数据库](#本地开发数据库) |
| 在本机检查 Docker 镜像 | [本地验证镜像](#本地验证镜像) |
| 升级服务或恢复数据 | [数据、升级与备份](#数据升级与备份) |
| 排查 CI 或发布条件 | [持续集成与发布条件](#持续集成与发布条件) |
| 维护本项目的生产实例 | [工作台网站部署](#工作台网站部署) · [Docker 部署与维护](#docker-部署与维护) |
| 发布开发机连接器 | [连接器 npm 发布](#连接器-npm-发布) |

## 本地开发数据库

[Compose 文件](../compose.postgres.yaml)仅启动 PostgreSQL 17 和 pgvector 0.8.6。宿主机通过 `127.0.0.1:15432` 连接，数据库和普通应用账号均为 `auto_workflow`，数据保存在卷 `auto-workflow-postgres-dev-data`。

### 日常启停

完成首次初始化后，在仓库根目录运行下面的命令。先确认 4173 端口没有其他需要保留的服务，`pnpm dev` 的前置脚本会尝试结束占用这个端口的进程。

```bash
docker compose -f compose.postgres.yaml up -d --wait &&
pnpm dev
```

按 Ctrl+C 退出应用后，可停止数据库并保留数据。

```bash
docker compose -f compose.postgres.yaml stop
```

[数据库初始化脚本](../scripts/database/postgres-init/001-app.sh)只在创建新库时运行，负责创建普通应用账号并启用 `vector` 扩展。应用使用 `.workflow-data/postgres-dev/app-password` 中的密码。已有卷沿用原账号密码，重写密码文件不会修改数据库密码。不要用 `down -v` 排查连接问题，这会删除数据卷。

前端构建先写入独立临时目录，再依次发布带内容哈希的静态资源、站点页面和入口清单。原地重建保留旧资源，方便已打开的页面继续加载。长期开发环境可在停服且停止构建后清理旧产物，生产镜像应从干净的构建目录生成。入口清单缺失或损坏时，工作台页面会返回 HTTP 503 并提示稍后刷新。检查构建日志并重新运行 `pnpm build:client`。

服务日志出现「请求审计写入失败」时，原请求可能已成功。核对日志中的空间、操作者和响应状态，检查数据库可用性并核实业务结果。普通请求的响应结束审计失败不会自动补写。ACP 人工核对的专用审计记录与状态更新在同一事务内，写入失败会一并回滚。

PostgreSQL 迁移 015 给每个空间和数据源范围的缺陷快照增加版本号，已有记录从 1 开始。升级时先停止旧版写入实例，再启动新版工作台。旧程序关闭时可能回写过期快照。新版在关闭服务或切换数据源时不再回写内存快照，分批写入和版本检查在同一事务内完成。遇到 409 请刷新页面并核对当前缺陷，若已提交分配，先到 Jira 核实经办人。

工作台启动租户运行时后会检查一次待处理的群聊与会话。此后由相关任务变更唤醒检查，约 1.5 秒内的通知会合并。空闲期间每 30 秒再次检查，补偿其他进程的提交和遗漏通知。

### 检查数据库初始化

Compose 的健康检查只确认 PostgreSQL 开始接受连接。首次启动出现 `28P01` 或缺少 `vector` 时，在仓库根目录查看容器日志。等数据库完成初始化并稳定运行后再查询账号与扩展。

```bash
docker compose -f compose.postgres.yaml logs --tail 80 postgres
docker compose -f compose.postgres.yaml exec -T postgres \
  psql -U postgres -d auto_workflow -Atc \
  "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auto_workflow' AND rolcanlogin),
          EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector');"
```

查询结果的第一列表示存在允许登录的应用账号，第二列表示已启用 `vector`。

- **`t|t`** 说明两者都已创建。仍有认证错误时，核对连接的宿主机、端口和应用密码，包括可能覆盖 `.env` 的进程环境变量。
- **`f|f`** 可能是初始化脚本未执行。容器重启后可能跳过已存在的数据目录，即使健康检查通过也缺少应用账号。
- 只有一项缺失或数据库已有业务数据时，保留原卷和凭据，核对备份及初始化日志后再处理。

仅当这是**刚创建且没有业务数据的本地开发库**、查询为 `f|f`，且日志明确显示 `001-app.sh` 因 `bad interpreter: Permission denied` 未执行时，可用容器内的 Bash 从标准输入读取原脚本。该操作会用原应用密码创建账号、授权并启用扩展。

```bash
docker compose -f compose.postgres.yaml exec -T -u postgres postgres \
  bash -s < scripts/database/postgres-init/001-app.sh
```

再次运行上面的查询。确认返回 `t|t` 后再[配置并启动工作台](../README.md#本地启动)。初始化脚本包含 `CREATE ROLE`，已有该角色时不要重复运行。

### 通过 SSH 连接远端开发库

`pnpm dev:remote` 使用独立配置启动本机服务。它可以执行数据库迁移和业务写入，请先核实目标数据库和备份。

1. 将 `PGHOST`、`PGPORT`、`PGDATABASE`、`PGUSER`、`PGPASSWORD` 写入 `.env.server-db`。使用隧道时填本机转发地址和端口。如需指定 schema，可设置 `PGSCHEMA`。
2. 在 `.workflow-data/dev-server-db.sh` 中实现 `--prepare` 模式。脚本从环境变量读取连接参数，建立或复用 SSH 隧道，确认数据库可连通后退出并保持隧道可用。准备失败应返回非零状态。
3. 停止当前开发进程，再运行 `pnpm dev:remote`。该命令绑定 `127.0.0.1`，并设置 `IMPORT_LEGACY_DATA=false`。切回本地时停止进程，使用 `pnpm dev` 读取 `.env`。两者默认都使用 HTTP 端口 4173。

[开发启动脚本](../scripts/dev.ts)会在准备失败时停止启动。不要提交连接文件、隧道脚本或其中的凭据。远端延迟较高时可在 SSH 命令中使用 `-C` 压缩传输。会话后台检查只取待处理记录，群聊先检查是否有进行中的讨论，任务中心心跳只读取同步版本，首屏仍需加载完整快照。

## 本地验证镜像

下面的 Bash 示例使用前面初始化的**本地开发库**，会实际执行应用迁移。先确认使用可写的开发数据库，停止连接同一库的工作台进程。应用容器通过 Compose 网络访问 `auto-workflow-postgres-dev:5432`，只读挂载应用密码文件。容器不挂载宿主机 `.env`，也不在容器中启动 Agent。

```bash
(
  set -eu
  docker compose -f compose.postgres.yaml up -d --wait
  docker build -t auto-workflow:local .
  network=$(docker inspect --format '{{range $name, $info := .NetworkSettings.Networks}}{{println $name}}{{end}}' auto-workflow-postgres-dev)
  docker run --rm --name auto-workflow-local \
    --network "$network" -p 127.0.0.1:4174:4173 \
    --env DATABASE_DRIVER=postgres --env PGHOST=auto-workflow-postgres-dev \
    --env PGPORT=5432 --env PGDATABASE=auto_workflow --env PGUSER=auto_workflow \
    --env LOCAL_EXECUTION_ENABLED=false --env IMPORT_LEGACY_DATA=false \
    --mount "type=bind,src=$PWD/.workflow-data/postgres-dev/app-password,dst=/run/secrets/app-password,readonly" \
    --mount type=volume,src=workflow-local-data,dst=/var/lib/auto-workflow \
    --mount type=volume,src=workflow-local-runtime,dst=/app/.workflow-data \
    auto-workflow:local sh -ec '
      PGPASSWORD=$(cat /run/secrets/app-password)
      export PGPASSWORD
      exec node --import tsx --import ./src/issueSources/preload.ts server.ts
    '
)
```

示例假设数据库只接入 Compose 默认网络。如果数据库有多张网络，手动将 `network` 设为工作台与数据库共用的网络名。在另一个终端执行检查。

```bash
curl --fail http://127.0.0.1:4174/api/health
docker exec auto-workflow-local node scripts/deploy/container-health.mjs
```

第一条应返回 `{"status":"ok"}`。第二条检查数据库、公开页面、工作台静态资源，以及未登录请求 `/api/auth/session` 是否返回 401，成功时退出码为 0。回到第一个终端按 Ctrl+C 结束验证。`--rm` 会移除应用容器，命名卷和数据库会保留。

## 数据升级与备份

源码运行、生产部署和自动测试使用 PostgreSQL + pgvector。即使关闭向量搜索，数据库也要启用 `vector` 扩展。

1. **升级前**，确认当前镜像或提交版本、数据库版本和未结束的 Agent 执行。停止应用写入，用 `pg_dump -Fc` 备份数据库，并保存环境文件、租户配置、上下文文件、附件和远端连接器状态。保护这些备份，避免提交凭据、数据库、会话记录或日志。
2. **启动时**，[数据库工作线程](../src/storage/postgres-worker.ts)使用事务和 advisory lock，按[迁移编号](../migrations/postgres/)应用缺失的变更。版本 2 删除历史导入回执表。应用拒绝打开高于自身支持版本的数据库。
3. **验证时**，检查 `GET /api/health` 是否返回 200，再核对登录、空间切换、任务状态、设备连接及历史记录。数据库不可用时健康检查返回 503。同步数据库接口单次等待上限为 30 秒。连接失效后，下一次独立操作会尝试重连并校验数据库版本。若重连失败，至少间隔 5 秒才会再次尝试。已发送的操作不会自动重放，中断的事务不能在新连接上继续。恢复后请核对未确认的写入和执行。
4. **需要恢复时**，先停服并核对备份时间、应用版本和数据库兼容性。用 `pg_restore` 在隔离环境验证备份，再决定恢复范围。应用回退不会回退数据库。新库开始接收写入后，不要直接切回旧库。若执行结果不确定，先[核对原执行](https://autoworkflow.top/docs/troubleshooting#unknown)，不要重发 Agent 指令。

升级到数据库版本 13 时，迁移会保留已有 v3 清单，并约束每个空间的每次执行只能封存一份 v3 或 v4 清单。变更主键需要锁定清单表，请预留维护时间。先升级工作台，再升级并重启来源和目标连接器。验证一次含图片的跨设备交接，并检查旧任务的读取和待核对状态。保留原连接器状态目录，避免丢失未完成的上传或执行回报。

数据库版本 14 为远端分支读取记录增加 `refs_only` 字段，已有请求保留完整统计。升级前请备份，旧版工作台无法直接使用版本 14 的数据库。先升级工作台，再更新并重启连接器，才能在远端跳过首次工作区扫描。

数据库版本 16 将已同步的远程会话元数据与文本片段存入 `task_center_history_sessions`，任务中心按原顺序保存引用。升级前备份数据库并停掉旧版写入实例。每个空间首次成功写入时在同一事务中拆分旧记录，历史较多时这一次写入会较慢。回退旧程序需要配套的旧版数据库备份，恢复前请核对升级后的新增数据。

网页读取 `GET /api/task-center`、增量 `/changes` 和 `/api/agent-sessions` 列表及详情时发送 `X-Task-Center-View: compact`，省略已有同步正文的远程会话片段。展开会话时通过详情接口读取正文。仅有片段的旧会话仍显示原文。未带该请求头的客户端继续获取完整字段。

在测试环境运行 `node --import tsx scripts/testing/run.ts node scripts/testing/taskCenter.bench.ts` 可用 1,000 条模拟会话比较心跳、增量和快照的耗时及字节数。计时覆盖本机服务逻辑和隔离的 PostgreSQL，未计入公网传输与浏览器渲染。

## 分支读取性能验证

安装 Playwright Chromium 后，单独运行以下测试，避免与其他高负载测试争用资源。

```bash
pnpm build:client
node --import tsx scripts/testing/run.ts node scripts/testing/gitBranchLatency.ts
```

测试使用临时 PostgreSQL、两个本地分支和已连接的测试设备。它在首次心跳时模拟 700 毫秒的项目探测，再分别模拟 0、120、200 毫秒的设备网络往返延迟。浏览器与工作台在同一台机器上。每次重新加载「新建任务」后，从浏览器发出分支请求到显示当前分支应少于 1 秒。另行输出页面加载到显示分支的总耗时。首次设备连接、网络重连和展开菜单后的改动统计不计入读取耗时。

## 持续集成与发布条件

[CI / CD 工作流](../.github/workflows/ci-cd.yml)使用 Node.js 22.23.3 和 [package.json](../package.json) 指定的 pnpm 10.33.2。每次运行先安装锁定依赖，执行类型检查、组件及 Node 测试、连接器打包、Chromium 回归、脚本检查和 Docker 镜像验证。检查失败会阻止后续发布。

| 触发方式 | 通过检查后的动作 |
| --- | --- |
| Pull Request | 仅验证构建和测试，无法取得生产环境凭据，不推送镜像或发布包。 |
| 推送到 `main` 或手动选择 `main` 运行 | 推送已验证的提交镜像。部署任务只发布仍为 `main` 最新提交的版本。 |
| 推送 `agent-v*` 标签或手动在该标签上运行 | 仅本仓库的正式版本标签通过校验后可发布连接器，不部署网站。 |

`pnpm test` 的[连接器安装回归](../test/deviceAgentPackage.test.ts)使用空缓存，从 `registry.npmjs.org` 下载运行时依赖。安装失败时先查看依赖解析诊断。CI 中的 `TEST_PGHOST`、`TEST_PGPORT`、`TEST_PGUSER`、`TEST_PGPASSWORD` 和 `TEST_PGDATABASE` 仅用于临时的 `workflow_test` 服务，禁止指向业务库。

## 工作台网站部署

本节对应本仓库的**已有生产实例**。[发布脚本](../scripts/deploy/release.sh)要求已有的 `auto-workflow` 容器或正在运行的 `auto-workflow.service`、独立数据库和已验证的迁移标记。首次自托管请使用[自托管部署指南](https://autoworkflow.top/docs/self-hosting)。

### PostgreSQL 生产部署与迁移

生产数据库容器名为 `auto-workflow-postgres`，通过 Docker 网络 `auto-workflow` 连接，无需向公网发布端口。首次配置时，在服务器加载 `pgvector/pgvector:0.8.6-pg17-bookworm` 镜像，再由 root 在仓库根目录执行以下命令。

```bash
bash scripts/deploy/setup-postgres.sh scripts/database/postgres-init/001-app.sh
```

[初始化脚本](../scripts/deploy/setup-postgres.sh)拒绝覆盖已有容器、数据或配置。它创建随机密码、普通应用账号和 `vector` 扩展，设置 `shared_buffers=128MB` 和 `max_connections=30`，最后验证健康状态和向量查询。失败时保留数据供排查。

生产容器固定使用 `DATABASE_DRIVER=postgres`、`PGHOST=auto-workflow-postgres`、`PGPORT=5432`、`PGDATABASE=auto_workflow`、`PGUSER=auto_workflow`。将服务器 `/etc/auto-workflow-postgres/app-password` 中的实际密码写入 `/etc/auto-workflow/auto-workflow.env` 的 `PGPASSWORD`。

数据库初始化、必要的数据迁移和业务校验都完成后，由管理员创建 `/var/lib/auto-workflow/POSTGRES_MIGRATED` 标记。日常发布会检查此标记、数据库健康状态和网络，首次数据导入需单独安排。

### 配置 GitHub 与受限 SSH

GitHub 的 `production` Environment 仅允许 `main` 分支。配置以下四项。

| 类型 | 名称 | 用途 |
| --- | --- | --- |
| Secret | `DEPLOY_SSH_KEY` | 专用部署账号的 SSH 私钥 |
| Secret | `DEPLOY_KNOWN_HOSTS` | 通过可信渠道核对的服务器主机公钥 |
| Variable | `DEPLOY_HOST` | 生产服务器地址 |
| Variable | `DEPLOY_USER` | 受限账号 `workflow-deploy` |

CI 使用内置 `GITHUB_TOKEN` 的 `packages: write` 权限将镜像推送到 GHCR。首次推送后，由管理员在 Package settings 中将 `auto-workflow` 设为 Public，并在服务器确认匿名拉取指定提交的镜像成功。先将 `COMMIT_SHA` 设为对应镜像的完整提交 SHA。

```bash
docker pull "ghcr.io/gausons/auto-workflow:${COMMIT_SHA:?请指定已验证镜像的提交 SHA}"
```

部署密钥只允许执行 `capabilities` 和 `deploy <40 位提交 SHA> [sha256:<digest>]`，不能打开交互式 shell 或转发端口。部署账号无需加入 Docker 用户组。脚本归 root 所有，普通镜像发布不会替换它们。

升级服务器助手时，先核对来源提交和脚本内容，确认服务器可以匿名拉取精确镜像，再以 root **依次安装**兼容旧调用的发布脚本和声明 `registry-v1` 的 [SSH 入口](../scripts/deploy/ssh-entrypoint.sh)。颠倒顺序可能导致工作流提前发送旧脚本无法识别的 digest。

```bash
install -o root -g root -m 0755 scripts/deploy/release.sh /usr/local/sbin/auto-workflow-deploy &&
install -o root -g root -m 0755 scripts/deploy/ssh-entrypoint.sh /usr/local/bin/auto-workflow-ci-ssh
```

### 发布与验收

1. 推送到 `main`，或在 [Actions → CI / CD](https://github.com/Gausons/auto-workflow/actions/workflows/ci-cd.yml) 选择 **Run workflow → main**。CI 用[多阶段 Dockerfile](../Dockerfile) 构建镜像，验证页面、资源、认证边界和重启。[构建上下文](../.dockerignore)只包含指定源码和构建文件，排除环境文件和运行数据。
2. CI 推送同一镜像到 `ghcr.io/gausons/auto-workflow:<commit SHA>` 并导出 `release.tar.gz`。若服务器声明 `registry-v1`，通过 SSH 发送提交 SHA 和不可变 digest，由服务器直接拉取。旧助手使用同次构建的压缩包。确认服务器连续成功使用新模式后，再考虑移除旧协议和压缩包导出。
3. 服务器取得文件锁，检查镜像的提交标记、`linux/amd64` 平台和模块加载能力。停服前，发布脚本用数据库大小、运行目录、租户目录和环境文件的占用估算备份空间。若无法取得有效读数，或备份盘可用空间不大于估算值，发布会中止，旧应用继续运行。检查通过后才会停止旧应用、备份并启动新容器。首次从 systemd 迁移时，验证成功后禁用旧服务的开机启动。后续由 Docker 的 `unless-stopped` 策略管理重启。
4. [容器健康检查](../scripts/deploy/container-health.mjs)通过后，CI 请求 [公网设备页](https://www.autoworkflow.top/devices)，最多跟随 5 次 HTTPS 跳转，验证证书有效期、域名和信任链。该检查始终启用，无需 `DEPLOY_VERIFY_PUBLIC_HTTPS`。
5. 公网检查通过后，CI 才将已验证镜像提升为 `ghcr.io/gausons/auto-workflow:latest`。可以用 `docker pull ghcr.io/gausons/auto-workflow:latest` 获取该镜像。正式发布和故障定位用提交 SHA 或 digest 锁定版本。

## Docker 部署与维护

工作台容器 `auto-workflow` 使用宿主机同名用户的 UID/GID，根文件系统只读，不挂载 Docker socket。Node 通过 tsx 直接运行 TypeScript，跳过 `pnpm start` 的端口清理。服务器关闭本机 Agent 执行，连接器运行在开发机。

容器监听 `0.0.0.0:4173`，宿主机仅发布到 `127.0.0.1:4173`。Nginx 提供 HTTPS 和 WebSocket 代理。`www.autoworkflow.top` 跳转到 `autoworkflow.top`，证书应覆盖两个域名。80 端口用于证书验证和 HTTPS 跳转，`auto-workflow-cert-renew.timer` 负责续期。

| 宿主机路径 | 容器位置 | 内容 |
| --- | --- | --- |
| `/var/lib/auto-workflow` | 原路径 | 租户配置和工作目录 |
| `/var/lib/auto-workflow/runtime` | `/app/.workflow-data` | 上下文、附件和其他运行数据 |
| `/etc/auto-workflow` | `/run/config`，只读 | 工作台环境配置 |
| `/var/lib/auto-workflow-postgres` | 数据库的 `/var/lib/postgresql/data` | PostgreSQL 持久化数据 |
| `/etc/auto-workflow-postgres` | 密码文件单独只读挂载到 `/run/secrets` | 管理员和应用密码，宿主机父目录仅 root 可访问 |

Node 使用 `--env-file-if-exists=/run/config/auto-workflow.env` 解析带引号的配置值。发布脚本固定的环境变量优先于文件，涉及监听地址、数据库主机与账号、服务器 Agent 开关等。CI 不覆盖配置文件。容器内 `localhost` 指容器自身，模型服务或本机代理需使用服务器可达的地址。

### 日常检查

```bash
docker ps --filter name=auto-workflow
docker logs --tail 100 auto-workflow
docker inspect --format '{{.State.Health.Status}}' auto-workflow
curl --fail http://127.0.0.1:4173/api/health
systemctl status docker nginx
systemctl list-timers auto-workflow-cert-renew.timer
```

修改宿主机上的配置后，核对运行中的任务并安排维护时间，执行 `docker restart auto-workflow` 使配置生效，再重复健康检查。

### 健康检查持续返回 503

先检查数据库容器状态和宿主机磁盘。若 PostgreSQL 日志出现 `No space left on device`，确认数据、备份与 Docker 是否共用同一分区。

```bash
docker inspect --format '{{.State.Status}} {{.State.Health.Status}}' auto-workflow-postgres
df -h /var/lib/auto-workflow-postgres /opt/auto-workflow/backups /var/lib/docker
df -i /var/lib/auto-workflow-postgres
du -sh /opt/auto-workflow/backups
```

优先扩容或将旧备份转存到独立存储，核实保留的恢复点后再按备份策略清理。不要删除 PostgreSQL 数据文件或 WAL。确认数据库恢复健康后，再检查 `/api/health`。若旧版工作台仍提示“需重启服务”，核对运行中的任务后只重启工作台容器。下一次发布前，为新备份、镜像及数据库增长预留空间。

### 发布失败与恢复

| 失败位置 | 当前状态和处置 |
| --- | --- |
| 镜像验证、迁移标记或数据库前置检查 | 旧服务尚未停止。先核对镜像、数据库与部署助手。 |
| 已停止旧服务，新容器启动或健康检查失败 | 脚本尝试恢复旧容器或原 systemd 服务。核对应用和数据库版本，若迁移不兼容，停服后按[恢复流程](#数据升级与备份)处理。 |
| 公网 HTTPS 检查失败 | 已启动的新容器会保留，`latest` 不前移。先检查线上版本、代理和证书，再决定后续处理。 |

每次生产发布在 `/opt/auto-workflow/backups/` 下建立独立备份目录，保存 `postgres.dump`、`auto-workflow.env` 和 `runtime-and-tenants.tar.gz`。`PREVIOUS_IMAGE` 记录上一镜像，首次迁移时 `PREVIOUS_RELEASE` 记录旧服务目录。`/opt/auto-workflow/DOCKER_IMAGE` 记录通过容器检查的版本。

备份含敏感数据，仅供 root 访问，不上传到 GitHub。远端连接器状态需要在开发机另行保存。旧容器会停机并关闭自动重启，旧镜像、容器和备份保留在服务器，需定期检查磁盘与备份可恢复性。

已有部署需要[更新服务器上的发布脚本](#配置-github-与受限-ssh)才能启用容量检查。估算使用压缩前的磁盘占用，实际转储大小和备份期间其他进程的写入量可能不同。脚本不会自动清理历史备份。

### 定时清理发布备份与回滚容器

[清理脚本](../scripts/deploy/retention.py)由独立的 systemd 定时器每 15 分钟运行一次。按发布目录名中的 UTC 时间保留最近 5 份完整发布备份和最近 3 个已停止的回滚容器。回滚容器对应的备份也受保护，因此特殊情况下会多留几份。仅清理被移除容器对应、无其他容器引用且只有原发布镜像引用的镜像。不会清理运行中的容器、卷、数据库、WAL、专项迁移备份和含额外文件的目录。

有待清理项时，脚本检查线上镜像、数据库容器及本机 `/api/health`，用 `tar -tzf` 和 `pg_restore -f /dev/null` 读取保留的 5 份归档。该检查不执行恢复 SQL。检查结果按文件元数据缓存在 `/opt/auto-workflow/.retention-verified.json`，首次校验可能需要几分钟。校验期间释放发布锁，删除前重新加锁并核对清单。发布占锁或清单变化时跳过本轮，校验失败时停止并记录错误。备份与生产库共用磁盘时，仍需监控磁盘增长、保留异地备份并定期演练恢复。

在部署主机上以 root 从仓库根目录执行。需要 Python 3.6+、Docker、curl、tar 和 systemd，发布脚本应使用相同的 `/run/lock/auto-workflow-deploy.lock`。先预演并核对清单。

```bash
install -m 0700 scripts/deploy/retention.py /usr/local/sbin/auto-workflow-retention.py
/usr/bin/python3 -I /usr/local/sbin/auto-workflow-retention.py
```

确认保留策略后安装并启用，服务文件中的 `--apply` 会执行真实删除。

```bash
install -m 0644 scripts/deploy/auto-workflow-retention.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now auto-workflow-retention.timer
systemctl list-timers --all auto-workflow-retention.timer
journalctl -u auto-workflow-retention.service -n 30
```

暂停后续调度用 `systemctl disable --now auto-workflow-retention.timer`。已经开始的清理会继续执行。任务仅轮换已有备份，不创建新备份。空间不足时仍会按发布脚本的容量检查阻止发布，不会突破保留数量。

## 连接器 npm 发布

[连接器](../packages/device-agent/README.md)通过独立的 `publish_agent` 任务发布到 npm 的 `latest`。所用标签必须为 `agent-vX.Y.Z`，对应提交已合入 `main`，且标签、[包清单](../packages/device-agent/package.json)和打包产物中的版本一致。普通 `main` 提交不会发布连接器，连接器标签不会部署网站。

### 首次配置

1. 在 GitHub 创建独立的 `npm` Environment，仅允许 `agent-v*` 标签。建议指定审核人，并用 Ruleset 限制此类标签的创建、更新和删除。
2. 在 npm 的 `agent-workbench-connector` 包设置中添加 GitHub Actions Trusted Publisher。Owner 填 `Gausons`，Repository 填 `auto-workflow`，Workflow 填 `ci-cd.yml`，Environment 填 `npm`，允许直接执行 `npm publish`。字段大小写须一致。改名后需给新包单独配置。参见 [npm 可信发布](https://docs.npmjs.com/trusted-publishers/)。
3. 如果包尚未创建，维护者可先发布已验证的首个 tgz，或仅为首次标签发布在 `npm` Environment 中配置临时 `NPM_TOKEN` Secret。使用具备创建该包权限、可非交互发布、权限最小且短期有效的 granular token，遵循账号的 2FA 策略。
4. 配好 OIDC 后删除临时 Secret。发布任务使用 `id-token: write` 获取短期凭据。本机登录状态不会授权 Runner，切勿提交 `.npmrc` 或分享令牌。

### 日常发布

1. 将改动合入 `main`。打开 [Actions → Release Agent](https://github.com/Gausons/auto-workflow/actions/workflows/release-agent.yml) → **Run workflow**，分支选 `main`。
2. 选择 `patch`（如 0.3.0 → 0.3.1）、`minor`（0.3.0 → 0.4.0）或 `major`（0.3.0 → 1.0.0），然后运行。
3. [准备脚本](../scripts/npm/prepare-release.sh)只更新连接器包的 `version`，创建版本提交和标签并原子推送。工作流随后显式在该标签上触发 `ci-cd.yml`，见 [GitHub 令牌触发规则](https://docs.github.com/en/actions/concepts/security/github_token)。
4. 打开后续 **CI / CD → publish_agent**，完成可能需要的环境审核。**以该任务的发布及安装验证结果为准。** 等本次发布结束再开始下一个版本。

[Release Agent](../.github/workflows/release-agent.yml) 的准备步骤需要 `GITHUB_TOKEN` 的 `contents: write` 和 `actions: write` 权限，组织策略与分支、标签保护需允许机器人推送。它不安装项目依赖、不读取 npm 凭据、不部署网站。可信发布仍绑定 `ci-cd.yml`。

若仓库要求所有修改经 PR 合入，保留保护规则，通过 PR 更新连接器版本。合入后确认版本尚未发布、标签不存在。将 `RELEASE_COMMIT` 设为已合入的提交 SHA，将下例的版本号替换为实际值再执行。

```bash
git tag agent-v0.3.1 "${RELEASE_COMMIT:?请指定已合入 main 的提交 SHA}" &&
git push origin agent-v0.3.1
```

### 发布验证与失败处理

`publish_agent` 下载同次 CI 已验证的 `agent-workbench-connector` Artifact。[校验脚本](../scripts/npm/validate-release.sh)检查标签、包名、仓库地址和归档元数据。发布任务串行运行，使用 pnpm 在隔离目录安装 npm 11.5.1，直接发布已验证的 tgz，不重新构建。

发布后，CI 从公共 registry 安装精确版本，禁用安装脚本，检查 CLI 版本和帮助中的 `--status`，不启动 Agent。若 registry 尚未同步，只重试安装，最多 12 次、每次间隔 10 秒。

- **准备任务中断。** 重新运行同一任务会校验并复用它创建的标签。若 `main` 已前进、标签属于其他任务或推送权限不足，准备脚本不会强推或覆盖标签。
- **已创建标签，后续检查失败。** 先确认 npm 上的版本状态。尚未发布且无需修改源码时，可在同一标签重新运行 CI / CD。需要修改源码时使用下一版本，保留失败标签供核对。
- **发布结果不明或安装验证失败。** 公共 registry 可见性可能延迟。先核对已发布版本，避免重复发布。已发布的版本不可覆盖，工作流不会自动重发、撤回、递增版本或移动旧标签。
