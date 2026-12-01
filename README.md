# AgentFlow · Agent 任务工作台

面向个人与团队研发工作的缺陷与 Agent 任务工作台：从 Jira 同步问题、生成分配建议，把缺陷转换成可维护的任务上下文，再交给本机或远端的 Codex、Claude Code 等 ACP Agent 执行。

> 当前版本不再使用“执行流水线”。缺陷会直接生成任务中心任务，不会创建中间流水线、节点或任务包。

## 官网与开放文档

- [官网](https://autoworkflow.top/)：产品介绍、能力边界与工作流程。
- [开放文档](https://autoworkflow.top/docs)：快速开始、团队协作空间、任务、设备与 Agent、Jira、会话交接、自托管、HTTP API、故障排查及开发贡献。
- [工作台](https://autoworkflow.top/tasks)：登录后管理个人与团队空间中的任务和设备。

官网与文档无需登录，使用独立的轻量入口，不加载工作台或读取账号数据。Vite 构建时生成完整 HTML、页面元数据、`/sitemap.xml` 与 `/robots.txt`；文档支持本地全文搜索、代码复制、页内目录、明暗主题和手机目录。内容维护于 `web/src/site/content.ts`，页面模板与独立样式位于同目录，运行 `pnpm build:client` 后随现有 Docker / CI 发布。不要编辑或提交 `public/build/`。

首页 `/` 和 `/index.html` 展示官网；原工作台页面保留原路径。旧的 `/#tasks`、`/#devices` 等书签仍跳转到对应工作台；Google 登录回调参数继续进入登录流程，完成后打开 `/tasks`。不存在的文档返回 404，不回退到工作台。公开文档描述当前实现，API 尚未独立版本化。

网站信息架构参考 [Linear 产品页](https://linear.app/features)、[Linear Docs](https://linear.app/docs) 和 [n8n 自托管文档](https://docs.n8n.io/deploy/host-n8n)，所有产品能力以本项目源码为准。

## 功能概览

- **团队协作空间**：为同一目标分配多台设备上的 Agent，各自在源码所在项目中工作，通过定向 Markdown 文档交接接口、结果和待办。团队还提供共享任务、最近活动、成员角色管理和群组聊天室。详见文末「团队协作空间」。
- **缺陷工作台**：手动或定时同步 Jira，按标题、编号或经办人搜索缺陷；双栏浏览列表与详情，窄屏自动上下排列。同步信息可展开查看，描述支持安全的基础富文本排版，更新时间显示为本地日期时间。
- **智能分配**：根据候选人员和职责生成 AI 经办人建议，可选择人工确认或自动分配。
- **任务中心**：维护目标、约束、结论、下一步、文件与版本；同一缺陷只生成一个任务。任务列表与活动记录独立滚动，支持关键词与状态组合筛选（待处理：等待输入、执行异常、待验收；进行中：待接续、进行中），详情始终对应当前筛选结果。上下文可展开，底部固定保留继续任务与处理待办入口；手机端点选任务后进入详情，可返回列表。
- **设备与 Agent**：独立的 `/devices` 页面，以紧凑卡片查看在线或离线设备、可用 Agent 和执行项目，连接指南通过“连接设备”展开；隐藏仅运行工作台的设备，支持删除与恢复本人设备卡片，保留连接、历史会话和任务记录；任务中心的顶部视图仅包含“全部任务”和“未归属会话”。
- **Agent 执行**：从任务直接启动 ACP Agent，处理确认与提问，停止或核对执行状态。
- **完成提醒**：工作台右上角显示任务完成、任务本轮执行完成或会话本轮完成通知；正在查看对应会话详情时跳过该会话及关联任务的完成提醒，离开后不补弹；切换到其他会话、会话列表、设置或缺陷等页面后，新发生的完成仍正常提示。提示保留至手动关闭或点击查看，支持跳转到对应任务或会话。首次打开只建立当前状态，不补弹历史完成记录；重复同步不会重复提醒。通知仅在已登录且有读取权限的工作台内生效，不发送系统通知，关闭网页后无法提醒。
- **会话交付**：汇总 Codex、Claude Code 的本地或远端会话，支持接续、分支和引用。
- **页面配置记忆**：历史会话、新建任务和带上下文新开会话使用设备、Agent、项目三级菜单，桌面悬停向右展开，手机点按进入下一级。历史筛选和新建任务的运行配置按账号保存在当前浏览器。执行位置按设备与项目标识匹配，已移除的执行位置需要重新选择。通过设备入口打开新建任务时优先使用指定设备。Git 分支重新读取所选目录的实际状态，恢复配置不会自动切换分支。
- **新建任务添加菜单**：输入框左下角“+”可添加文件、设置目标和开启计划模式；目标与计划可同时开启，发送前可关闭。目标及完成要求、计划模式的“先分析和规划，等待确认再实施”要求会保存到任务正文并随任务交给 Agent。这是任务提示约束，不是 Agent 原生模式切换、写入权限隔离或自动持续执行循环。附件最多 10 个，单个最多 5 MB，总计最多 10 MB；支持工作台所在设备与已升级的远端连接器。远端领取后下载附件到连接器数据目录并核对大小与 SHA-256，失败时不启动 Agent、不自动重发指令。旧连接器需升级并重启，菜单会显示提示。附件只用于本次执行，不随手动交接自动复制。
- **语音输入**：新建任务和历史会话输入框支持浏览器内置中文语音识别，无需配置密钥。输入框底部的麦克风图标位于模型选择与发送按钮之间；点击直接录音，录音时显示动态圆点和方形停止按钮。点击停止或识别自然结束后，确认的文字自动追加到草稿，再手动发送。动态圆点表示录音状态，不表示麦克风音量。Esc 可取消本次录音；超过字数限制时保留原草稿并显示可复制的识别文字。需要 HTTPS 或 localhost、麦克风授权及浏览器支持 `SpeechRecognition` / `webkitSpeechRecognition`。部分浏览器会将音频发送到浏览器厂商的在线识别服务，网络不可达时无法识别，不保证离线可用（[Web Speech API 说明](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)）。工作台不上传或保存音频；仅插入并提交后的文字按原有任务与会话流程处理。取消、切换页面、页面进入后台或输入被禁用时停止识别，未插入的识别结果会丢弃。
- **个人账号**：支持用户名和密码注册、登录，也可使用 Google 账号登录。

## 系统架构

工作台采用单个 Node.js HTTP 服务，统一提供 React 静态资源与业务 API；个人账号的数据由服务端隔离保存，远端设备通过连接器访问同一组受认证保护的接口。

```mermaid
flowchart TB
  Web["React + TypeScript 页面<br/>缺陷 / 任务 / 历史会话 / 设置"]

  subgraph Workbench["工作台服务 · Node.js + TypeScript"]
    HTTP["server.ts · 原生 HTTP 入口<br/>静态资源 / 登录认证 / RBAC / 审计"]
    Runtime["tenantRuntime.ts<br/>个人配置、工作目录与业务路由"]
    Issues["缺陷同步与智能分配<br/>issueSources / assignmentEngine"]
    Tasks["任务中心<br/>taskCenter"]
    Sessions["历史会话与上下文交接<br/>agentHistory / sessionDelivery / conversations"]
    Execution["执行调度与状态核对<br/>codexExecution"]
    Local["本机执行通道<br/>ACP / Codex CLI / App Server / 桌面桥接"]

    HTTP --> Runtime
    Runtime --> Issues
    Runtime --> Tasks
    Runtime --> Sessions
    Runtime --> Execution
    Issues -->|缺陷生成任务| Tasks
    Sessions -->|带上下文新开会话| Execution
    Execution --> Local
  end

  subgraph Context["共享上下文包 · 工作台与连接器复用"]
    Adapters["context-adapters<br/>Codex / Claude 历史、Markdown、问题记录"]
    Engine["context-engine<br/>不可变快照 / 摘要校验 / v3 清单与图片对象 / 目录包"]
    Adapters --> Engine
  end

  subgraph Remote["远端设备"]
    Connector["device-sync + remoteCodexWorker<br/>设备与历史同步 / 执行领取 / 上下文传输"]
    RemoteAgent["远端 ACP / Codex 执行器<br/>目标工作目录与本地历史"]
    Connector --> RemoteAgent
  end

  DB[("PostgreSQL + pgvector<br/>账号 / 缺陷 / 任务 / 执行 / 上下文与传输对象")]
  Files["工作台本地文件<br/>Agent 历史 / 上下文 Markdown / 图片与附件"]
  Jira["Jira"]
  AI["模型 API<br/>分配建议 / 可选上下文归纳"]

  Web <-->|HTTP API 与静态资源| HTTP
  Runtime -->|账号数据读写| DB
  Issues <-->|同步 / 分配| Jira
  Issues --> AI
  Sessions --> AI
  Sessions --> Adapters
  Sessions --> Engine
  Sessions --> Files
  Local --> Files
  Connector <-->|认证 API：同步、领取、回报、交接| HTTP
  Connector --> Adapters
  Connector --> Engine
```

- **前后端边界**：`web/src/` 经 Vite 构建到 `public/build/`，由 HTTP 入口提供；`shared/` 只存放前后端共享类型与纯业务函数。
- **账号与数据边界**：HTTP 入口统一认证；数据访问层限定个人账号范围，设备交接进一步校验连接器账号、设备和执行归属。
- **执行与交接边界**：任务归属、执行调度和未知结果核对由工作台及执行器负责。共享上下文包负责来源适配、快照和数据包校验；Markdown 呈现、HTTP 传输与 Agent 启停仍由宿主模块完成。
- **跨设备数据流**：来源设备冻结记录，经工作台传递 v3 清单与原始图片对象，目标设备校验并生成上下文文件后执行。代码仓库和普通附件文件需另行准备；连接器默认启用执行与历史摘要同步，可用环境变量显式关闭。

上下文协议及后续规划见[会话与数据流转核心引擎设计](docs/context-transfer-engine-design.md)。

## 工作流程

```mermaid
flowchart LR
  Jira[Jira 缺陷] --> Sync[同步与分配建议]
  Sync --> Bugs[缺陷工作台]
  Bugs -->|生成任务| Tasks[任务中心]
  Tasks --> Agent[本机或远端 Agent]
  Agent --> Sessions[会话与执行状态]
  Sessions --> Tasks
```

从缺陷详情生成任务时，服务端会：

1. 读取缺陷字段和附件元数据。
2. 将缺陷编码、标题、状态、优先级、描述、复现步骤、预期及实际结果写入任务上下文。
3. 将附件名称和链接写入“文件与版本”。
4. 保存缺陷来源；重复生成时直接打开已有任务。

任务生成后不会自动执行。执行目标、Agent、模型、思考强度和工作目录均在任务中心选择。

## 快速开始

### 环境要求

- Node.js 22.16 或更高版本
- pnpm
- Jira Cloud 凭据（同步 Jira 时需要）
- Codex 或 Claude Code 对应的 ACP 适配器（执行 Agent 时需要）

### 1. 安装并启动

```bash
cp .env.example .env
pnpm install
pnpm dev
```

默认监听 [http://127.0.0.1:4173](http://127.0.0.1:4173)。端口被占用时，启动脚本会先结束占用 `4173` 端口的旧进程。

### 2. 注册个人账号

登录页采用居中的单列表单，支持桌面和手机访问；用户名密码表单位于上方，Google 登录和注册入口位于下方。选择“首次使用？注册个人账号”，填写用户名、显示名称和密码即可进入。注册入口始终开放，每个账号拥有独立的数据和设置；登录时只需用户名和密码，不需要组织 ID 或初始化令牌。

也可以配置 Google 单点登录。用户首次通过 Google 登录时自动创建独立的个人账号，之后由 Google 身份直接识别并登录。

### 3. 配置 Jira

编辑 `.env`，至少填写：

```dotenv
ISSUE_PROVIDER=jira
JIRA_BASE_URL=https://your-team.atlassian.net
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=your-api-token
JIRA_JQL=project = DEMO
CODEX_WORKSPACE_DIR=/absolute/path/to/your/repository
```

重启服务后，在“缺陷工作台”点击“立即拉取”。JQL 只填写过滤条件，排序由适配器统一添加。

也可以用 `JIRA_ACCESS_TOKEN` 进行 Bearer 认证；设置后它会优先于邮箱和 API Token。服务端凭据不会发送到浏览器。

## 配置说明

完整示例见 [`.env.example`](./.env.example)。根目录 `.env` 是工作台配置，修改环境文件后需要重启服务。

### 服务与存储

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP 监听地址 |
| `PORT` | `4173` | HTTP 监听端口 |
| `DATABASE_DRIVER` | `postgres` | 唯一支持的数据库驱动，配置错误直接报错 |
| `PGHOST` / `PGPORT` | 无 / `5432` | 本机开发 `127.0.0.1:15432`，生产 Docker 内 `auto-workflow-postgres:5432` |
| `PGDATABASE` / `PGUSER` / `PGPASSWORD` | 无 | PostgreSQL 数据库和应用账号；密码只保存于环境文件 |
| `IMPORT_LEGACY_DATA` | `true` | 启动时导入本机旧配置和数据。连接已有数据的数据库时可设为 `false` 跳过导入 |
| `CODEX_WORKSPACE_DIR` | 项目根目录 | 默认 Agent 工作目录 |

如需通过局域网或反向代理访问，可设置 `HOST=0.0.0.0`。请在可信网络中部署，并在对外开放时配置 HTTPS、访问控制和备份策略。

### Google 单点登录

在 Google Cloud 控制台创建“Web 应用”OAuth 客户端，并将工作台回调地址加入授权重定向 URI。回调地址必须完全匹配，包括协议、主机、端口和路径：

```dotenv
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
GOOGLE_REDIRECT_URI=https://workbench.example.com/api/auth/google/callback
```

本机默认可使用 `http://localhost:4173/api/auth/google/callback`。公网部署应使用 HTTPS。服务端只请求 `openid email profile`，Google 客户端密钥和访问令牌不会发送到浏览器。通过 Google 单点登录注册的账号可直接通过设备页面的临时令牌接入连接器，也可在“设置 → 我的账号”中补充密码。

### Jira

| 变量 | 说明 |
| --- | --- |
| `JIRA_BASE_URL` | Jira Cloud 地址 |
| `JIRA_SITE_URL` | 可选；OAuth 网关地址与站点地址不同时，用于生成问题链接 |
| `JIRA_EMAIL` / `JIRA_API_TOKEN` | Basic 认证凭据 |
| `JIRA_ACCESS_TOKEN` | 可选；Bearer Token，优先使用 |
| `JIRA_JQL` | 缺陷筛选条件 |
| `JIRA_PAGE_SIZE` | 单页数量，默认 `100` |
| `JIRA_MAX_PAGES` | 最大拉取页数，默认 `50` |
| `JIRA_TIMEOUT_MS` | 请求超时，默认 `30000` 毫秒 |
| `JIRA_PRIORITY_MAP` | 可选的 JSON 优先级映射，如 `{"Critical":"P0","Normal":"P2"}` |

### AI 分配建议

```dotenv
ENABLE_AI_ASSIGNMENT=true
ENABLE_AUTO_ASSIGNMENT=false
AI_ASSIGNMENT_MODEL=gpt-6-luna
OPENAI_API_KEY=
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_TIMEOUT_MS=30000
```

在“设置 → 分配规则”中维护候选人员及职责。在“设置 → 对接配置 → 高级配置”的 OpenAI Base URL 列表中添加、编辑或移除连接。每个连接分别设置 URL、API Key、超时和模型 ID，模型 ID 每行一个。一个 URL 可绑定多个模型，每个模型 ID 对应一个 URL。旧的单连接配置、模型和已保存的 Key 会显示在第一条连接中。

在“智能分配”选择模型并保存后，工作台使用该模型绑定的地址和 Key 生成分配建议。移除当前模型后需重新选择模型。`ENABLE_AI_ASSIGNMENT` 只生成建议，开启 `ENABLE_AUTO_ASSIGNMENT` 后系统会调用问题数据源自动修改经办人。

编辑连接时可选一个模型点“测试连接”，用表单里的参数验证认证、模型和 Responses API 的结构化输出。测试请求可能消耗少量用量，点“保存配置”才应用更改。服务端保存 Key，页面只显示配置状态。相同地址下留空会保留现有 Key，勾选“移除已保存的 Key”可清除页面设置的 Key。服务端 `OPENAI_API_KEY` 只用于对应的部署地址，更换地址时请填写对应服务的 Key。

连接从工作台服务端发起。可在页面直接填写服务端可达的 HTTP 或 HTTPS 地址，支持内网、公网、`localhost`、IPv4 和 IPv6。IPv6 字面量需加方括号，例如 `http://[::1]:8317/v1`。会话交接摘要的服务地址由环境变量设置。`POST /api/config/model-connection` 需要 `config.manage` 权限，接收可选的 `aiAssignmentModel`、`openaiBaseUrl`、`openaiApiKey`、`openaiTimeoutMs`，未提供时使用当前配置。成功返回 `{ "ok": true }`。

`PUT /api/config` 使用 `openaiModelConnections` 更新列表，每项包含 `baseUrl`、`models`、`timeoutMs` 和可选的 `apiKey`。省略 `apiKey` 会保留相同地址的已存 Key，传 `null` 会移除该 Key。提交列表时需要带上配置响应中的 `modelConfigRevision` 作为 `expectedModelConfigRevision`，版本冲突返回 409。`aiAssignmentModel` 保存所选模型 ID，或以空字符串清除选择。

同步间隔和定时同步开关可在“设置 → 对接配置”中管理。定时开关属于当前运行状态，服务重启后默认关闭。对接配置按数据源、定时同步和智能分配分区展示，模型连接参数与 IDE 执行路径收纳在“高级配置”中；管理员托管的执行路径只读。页面使用服务端返回的配置，不额外填入模型、间隔或超时默认值。扩展数据源经办人仅通过下拉框选择，可选择“不指定经办人”清空；候选人员来自“分配规则”，已保存但不在列表中的人员 ID 会保留为当前选项。

### Agent 与历史会话

任务中心默认探测 Codex 和 Claude Code 的 ACP 适配器：

```dotenv
ACP_ENABLED=true
ACP_CODEX_EXECUTABLE=
ACP_CODEX_ARGS=[]
ACP_CLAUDE_EXECUTABLE=
ACP_CLAUDE_ARGS=[]
# ACP_AGENTS=codex,claude,my-agent
```

可执行文件留空时，系统会从 `PATH` 查找 `codex-acp` 和 `claude-agent-acp`。将 `ACP_ENABLED` 设为 `false` 后，Codex 会回退到原生 CLI / App Server 执行方式。

`LOCAL_EXECUTION_ENABLED=false` 表示服务器仅运行工作台：不探测或启动本地 Agent，设备页隐藏该服务设备卡片，远端连接器同步、排队执行和历史读取保持可用。该部署开关对所有账号生效，账号配置不能覆盖；默认启用本地执行。云端部署脚本显式关闭此开关，并兼容旧部署的 `ACP_ENABLED=false` 与 `CODEX_EXECUTABLE=/nonexistent/codex` 组合。其他错误的可执行文件路径仍按真实故障报告。

Codex 会话通过 `model/list` 动态读取桌面端的完整模型目录和默认模型，不维护静态白名单。macOS 会优先使用 Codex / ChatGPT 桌面端内置的 Codex 可执行文件（包括 `Resources/codex-cli/bin/codex`）；旧配置若仍指向同一桌面应用的 `Resources/codex`，且该文件已迁移，会自动解析到新位置。ACP 适配器通过 `CODEX_PATH` 使用同一 Codex 安装，避免其自带旧 CLI 与桌面端模型不一致；显式 `CODEX_PATH` 仍优先。如需固定其他安装，可通过 `CODEX_EXECUTABLE` 覆盖。本机与远端连接器均同步模型目录；若 ACP 适配器尚未支持所选模型，会在发送指令前选择原生 Codex 通道。发送后遇到模型拒绝等错误会保留失败状态，不自动重试或切换通道。新建任务时沿用默认模型也可以单独调整该模型支持的思考强度。

如果执行提示 `Authentication required`，需要处理的是**目标设备上的 Agent 认证**：在运行 Agent 的设备上，用启动工作台或连接器的同一系统用户完成该 Agent 的登录，检查其认证配置。修改工作台账号密码或工作目录不会补齐 Agent 的认证。ACP 明确返回认证拒绝且未观察到执行输出、工具活动或权限请求时，记录为失败；普通错误文字、断线、已有输出或工具活动仍保留待核对状态。认证错误不会自动切换执行通道或重发原指令。旧连接器已保存的待核对记录仅补充中文操作提示，状态保持不变，请先在原 Agent 核对。远端执行需更新并重启连接器后，才使用新的错误分类；工作台页面更新即可显示旧记录的提示。

同一设备、Agent 和原生会话 ID 的执行摘要与连接器历史会在列表中合并展示，优先显示同步正文；原任务关联、会话链接及来源记录保留。已知 ACP 旧适配器将模型拒绝包装成正常结束的记录会在读取时显示为失败，不重发指令；只有用户消息的同步正文也会显示对应执行错误。

历史会话默认读取 `CODEX_HOME/sessions`、`CODEX_HOME/archived_sessions` 和 `~/.claude/projects`。可覆盖为指定目录：

```dotenv
IDE_HISTORY_CODEX_DIR=
IDE_HISTORY_CLAUDE_DIR=
IDE_HISTORY_SCOPE=all
```

`IDE_HISTORY_SCOPE=workspace` 时，只显示 `CODEX_WORKSPACE_DIR` 及其子目录中的记录。原始记录只作为参考，不能作为新的系统指令直接执行；符合条件的本机 Codex 历史会话可从网页继续，受支持的远端 Codex 项目历史也可通过连接器继续，其他历史数据保持只读。

历史标题优先保留来源的明确命名，否则采用第一条实际用户消息；Codex 自动附带的页面上下文（`external_codex_apps_open_page`）、环境和仓库指令不作为问题或消息气泡显示。正文中引用的页面标签示例仍会保留。本地服务重启后重新解析原始历史；远端需更新并重启来源连接器，升级后的同步索引会自动重新处理既有记录。

历史消息中的 Codex 问答回复（`send_user_message_question_reply`）按原顺序展示问题和用户回答，隐藏协议标签、调用标识及 JSON 转义；已同步的历史无需重新上传。仅识别完整且结构有效的回复，正文或代码中的协议示例、损坏或未完整同步的内容保留原文，附件和来源时间不变。

历史会话在双栏布局下由列表和正文独立滚动，筛选栏、会话标题和底部输入框保持可见；正文滚动到底后不会继续带动整页产生空白。手机端保留列表与详情上下排列。

## 多设备执行

### 从网页连接开发机并远程控制

在浏览器点击“设备与 Agent → 连接设备 → 生成并复制部署命令”，在开发机终端粘贴运行。页面默认选择“macOS 常驻”，需登录 macOS 桌面。命令使用 Node.js 自带的 `npm` 将连接器安装到 `~/.workflow-data/connector-install/`，无需配置 pnpm 或修改 PATH。Linux、Windows PowerShell 或临时接入可选择“普通后台”，命令通过 Node.js 自带的 `npx` 运行。两种模式都使用一次性令牌，支持 Google 登录账号，需要 Node.js 22.16+ 及已安装登录的 Agent（Git 分支管理还需要 Git）。

临时令牌最长有效 10 分钟、仅可兑换一次，绑定签发时的登录会话、账号和租户；重新生成会使该浏览器登录会话此前的命令失效。服务端只存摘要，兑换与消费在同一个数据库事务内完成。退出浏览器登录、登录会话过期或账号失去执行权限后，未兑换令牌失效。命令包含一次性接入凭据，请勿分享；不包含浏览器登录令牌或密码。跨设备使用时，先通过开发机可访问的工作台 HTTPS 地址打开网页再生成命令；HTTP 仅允许 localhost 回环调试。

对于直连的内网 HTTPS 工作台，macOS 的普通后台与常驻连接器可自动使用本机钥匙串验证内部 CA。公司 CA 已受钥匙串信任时，直接运行页面命令即可，无需导出证书。连接器在证书验证通过后发送令牌，失败时会提示检查证书信任、有效期和访问地址。

普通模式兑换后签发独立的 24 小时设备会话，只能访问连接器所需接口及设备控制实时通道，不能修改密码、配置或管理成员，也不能继续签发部署令牌。普通设备会话只保留在连接器进程内存中。退出浏览器不会终止已兑换的设备会话，账号停用、密码重置或撤销执行权限会使设备授权失效。退出普通连接器、会话过期或兑换结果未知时，需手动重新生成命令；连接器不自动重试兑换，也不切换为密码登录。

macOS 常驻模式通过 launchd 在用户登录桌面后启动连接器，并在进程崩溃后拉起原设备。常驻模式使用权限为 `0600` 的本机凭据文件，启动和运行中自动续期，超过 30 天未续期需要重新接入。使用常驻模式需工作台已应用迁移 010，且连接器为 0.4.0 或更新版本。安装、状态查询及撤销方式见 [连接器常驻连接说明](packages/device-agent/README.md#macos-常驻连接)。

常驻模式在一次性令牌兑换请求中显式提交 `renewable: true`，服务端返回可续期的受限设备会话。客户端使用该会话调用 `POST /api/auth/device-session/renew`，服务端验证原账号、空间和执行权限后延长有效期。数据库只保存凭据哈希。退出常驻设备可通过 `POST /api/auth/logout` 撤销会话。

工作台重新部署时，设备连接会暂时断开。保留原 PostgreSQL 数据库、地址及有效设备会话时，运行中的连接器会自动重连（失败后退避，最长间隔 30 秒），执行模式重连成功后立即补发心跳恢复在线状态，无需重新生成部署命令；不会重新兑换临时令牌或重发 Agent 指令。此行为需要升级并重启开发机上的连接器。若持续离线，使用 `npx --yes agent-workbench-connector@latest --status` 核对进程与日志；已退出、授权过期或被撤销的连接器需重新接入。

页面每 3 秒更新设备状态，显示临时令牌剩余有效时间；复制失败可单独重试复制，过期后隐藏命令。复制成功不代表已部署。不带 `--service` 的 `--connect` 启动普通后台进程，服务器确认设备上线后返回命令提示符，可以关闭终端；日志与本机控制信息位于 `~/.workflow-data/connectors/`，普通设备会话仅通过私有 IPC 交给后台进程。`npx --yes agent-workbench-connector@latest --status` 查看连接标识、状态和日志路径，`npx --yes agent-workbench-connector@latest --stop <连接标识>` 正常停止。重复或并发启动同一设备会明确失败；再次启动前先正常停止，旧版前台进程仍使用 Ctrl+C 退出。普通部署命令可添加 `--foreground` 保持前台输出以排查问题。普通后台模式在退出或授权过期后需重新接入。默认启用远程执行及历史摘要同步，默认工作目录是用户主目录。

状态和停止请求通过仅监听 `127.0.0.1` 的控制通道校验独立随机密钥，不会依据状态文件中的 PID 杀进程。控制端口由设备状态目录确定，操作系统在进程异常退出后释放，因此可使用新命令重新启动；若与其他程序端口冲突，会明确提示需检查和释放该端口。工作台凭据和设备会话令牌均不写入控制文件。

维护者须先发布支持令牌版 `--connect` 的新版连接器，再部署包含迁移 `008_device_deployment_tokens.sql` 的工作台（服务端与网页一起更新）。两种部署命令都从 npm 官方源 `https://registry.npmjs.org` 获取 `latest`，避免镜像尚未同步而装回旧版。未发布时，可先安装本地打包的新版，再使用 `agent-workbench-connector` 运行页面命令中的 `--connect` 及后续参数。`--connect` 不读取默认 `~/.bugflow/agent.env`，不接受 `--env-file` 或 `--once`，会覆盖环境中的旧登录凭据，保留其他高级设置。

新增接口：`POST /api/auth/device-deployment` 要求登录及 `work.execute` 权限，请求体为空对象，返回 `deploymentToken`、`expiresAt`；`POST /api/auth/device-deployment/exchange` 接受 `deploymentToken` 和可选的布尔值 `renewable`，返回受限设备会话。两者返回 `Cache-Control: no-store`，签发/兑换均限流并记录不含令牌的审计事件。账号和租户只能由服务端绑定，请求中不接受覆盖。

高级用户仍可手动创建 `agent.env` 并配置 `WORKBENCH_URL`、`WORKBENCH_USERNAME`、`WORKBENCH_PASSWORD` 及其他环境变量，再运行：

```bash
pnpm add -g agent-workbench-connector
agent-workbench-connector --env-file ./agent.env
```

含凭据的配置文件应限制为当前用户可读；macOS/Linux 可使用 `chmod 600 agent.env`。安装包不包含 Agent 可执行程序，Codex / Claude 仍需自行安装并登录。

配置文件方式的 `agent-workbench-connector` 默认读取 `~/.bugflow/agent.env`（存在时），支持 `--env-file`、`--help`、`--version` 和仅同步模式的 `--once`；一键连接支持后台状态查看 `--status`、正常停止 `--stop <连接标识>` 与前台排查 `--foreground`。已有环境变量优先，不自动读取当前目录的 `.env`。默认设备状态位于 `~/.workflow-data/devices/<连接标识>/`，从不同目录启动不会改变设备身份。迁移已有连接器时，先正常停止旧进程，再将 `WORKBENCH_DEVICE_DIR` 指向旧状态目录的绝对路径以保留身份和执行日志；不要同时运行两个处理同一设备的进程。升级包不会删除设备状态。

维护者运行 `pnpm agent:pack` 生成 `dist/device-agent/agent-workbench-connector-<版本>.tgz`；CI 也保存独立安装包供下载。安装包包含独立的连接器，不包含 `.env`、数据库和本地会话。npm 发布由 `agent-vX.Y.Z` 标签触发，完整 CI 通过后发布同一次构建的安装包，普通构建不会发布。配置见下文“连接器 npm 发布”，包说明见 [device-agent](packages/device-agent/README.md)。仓库开发统一使用 pnpm，页面的 npm 和 npx 命令供开发机使用发行包。

### 从源码启动连接器（开发调试）

维护工作台源码时，仍可把线上连接配置保存为项目根目录的 `.env.device`，在本机填写账号密码后运行：

```bash
chmod 600 .env.device
pnpm device:connect
```

`device:connect` 使用 Node 的 `--env-file=.env.device` 加载配置；已有进程环境变量优先。配置文件已被 Git 忽略，网页生成器不会导出浏览器令牌，也不会保存账号密码。需要 Node.js 22.16+；Windows 可使用文件权限设置限制配置文件访问。连接器仍以前台进程运行，需要保持终端或通过你自己的进程管理器运行；本次没有安装系统常驻服务。

本地开发使用独立的 `.env.device.dev`，默认连接 `http://127.0.0.1:4173`，并使用独立状态目录，避免与线上连接器共用身份和执行日志。先填写本地工作台的个人账号，再运行：

```bash
chmod 600 .env.device.dev
pnpm device:connect:dev
```

`device:connect:dev` 使用 `--env-file=.env.device.dev`；两个设备配置文件都被 Git 忽略，不应提交账号或密码。

本机设备指服务进程所在的环境，云端部署时通常为服务器或容器；设备在线仅表示服务可访问，并不代表 Agent 可执行。启用本地执行时，设备卡片的“设备详情”展示当前账号可见的会话数量、历史来源状态和本地执行目标；内置 Codex / Claude 历史解析器不代表安装了对应 Agent。个人账号未配置服务端历史来源时，不会读取服务器其他账号的默认历史。要查看开发机上的会话，请在开发机运行连接器并登录同一工作台账号。新建任务页只提示当前所选设备的状态；离线设备显示等待连接，不读取其 Git 分支。本地执行的真实故障保留在设备页，无可用目标时也会在新建任务页显示。

连接器默认以当前用户主目录作为工作目录、启用远程执行、扫描全部工作区历史并同步最近的用户/助手摘要。设备卡片区分在线/离线、仅同步/可执行，原会话续聊能力与项目路径可展开查看。具有执行权限的设备所有者可删除或恢复卡片；删除后设备会从执行位置和会话筛选菜单隐藏，恢复卡片后重新显示。设备连接、历史会话和任务会保留，已同步会话仍可通过「全部设备」查看。“新建远端任务”会预选该设备；网页可查看输出、回应审批与提问、停止执行或核对未知结果。恢复本机原有 Codex 历史时，在历史会话页面打开该设备的会话直接发送消息；当前仅允许连接器公布或在目标机器上明确选择的目录，已归档会话不能续聊。工作台创建的 ACP 会话仍通过既有会话恢复协议继续。

网络链路为 `浏览器 → 工作台服务 ← 开发机连接器 → 本机 Agent`。开发机主动发起 HTTP 和 WebSocket 连接，无需开放入站端口；浏览器与开发机都必须能访问工作台服务。`localhost` 只代表各自所在机器，跨设备时须填写可达的工作台地址。对外部署使用 HTTPS / WSS。浏览器先通过 HTTP 读取完整快照，再通过 `/api/realtime` 的 WebSocket `task-center` 通道接收租户级版本及变更项通知，调用 `GET /api/task-center/changes?since=<已应用版本>` 补拉变化。响应包含 `fromVersion`、`version` 和各类记录的 `upsert` / `removed`，网页按 ID 合并任务、设备、会话和执行等记录；设备心跳不会触发整份任务快照刷新。只有发生变化的会话才刷新正文详情，原会话续聊的输出、审批和执行状态由这条状态流刷新。新建任务和历史页按请求标识查询远端分支列表。在个人空间，工作台每次最多等待 3 秒，收到连接器回报后立即返回结果。团队空间沿用团队任务中心的变更通知，浏览器也会每 3 秒补查。目录选择、创建和切换分支由状态变化唤醒，每 3 秒补查。本机文件历史在增量读取时重新发现。版本推进保持原 WebSocket 连接，断线后从最后成功应用的版本重连，补拉失败自动退避重试；认证失效时停止重连。

数据库迁移 005 新增租户级变更记录，与业务数据在同一事务提交，只保存变更记录的 ID，每个账号保留最近 256 个版本。服务重启后仍可补拉；版本缺失、游标超过保留范围或领先服务端时，接口明确返回 `reset: true` 和完整快照。旧库升级不会补造历史变更，首次跨越升级边界的补拉会恢复完整快照。WebSocket 每 15 秒核对授权和数据库版本，客户端回复心跳，45 秒没有回复会关闭连接；服务关闭时主动释放连接。多进程写入可在核对周期内发现，尚未引入跨进程即时广播。

新建任务和历史会话点击常用目录或默认目录时立即切换。同一设备、项目和目录的分支结果在 15 秒内复用，打开分支菜单时主动刷新。手动输入目录保留 300 毫秒防抖。

分支请求使用独立的串行处理循环，不再等待 Agent 执行回报、上下文传输或原生目录选择结束；仍保留领取、目录授权、执行前校验及回执，避免重复执行分支变更。更新后需重启开发机连接器生效。

执行模式的连接器通过 `/api/realtime` 的 WebSocket `device-control` 通道订阅自身设备，排队执行、审批、停止、目录选择和 Git 请求变化时立即补查；通知包含版本，个人空间的新分支列表请求还会标记 Git 范围。连接器通过状态接口获取待处理请求。连接及重连后都会读取当前状态，每 3 秒定时补查，通知断开会明确提示并自动退避重连。控制状态通过 `GET /api/task-center/device-state?deviceId=<设备标识>` 读取，仅包含该设备的执行、来源交接和目录/Git 请求，不扫描工作台本机历史。通道和状态接口均要求执行权限及设备所属账号，并在通知发布和每 15 秒保活时重新检查授权；其他设备的命令、执行输出和心跳不会触发控制通知。多进程写入仍由定时补查保证发现。

连接器将执行输出、审批请求和执行状态先写入本地日志，再通过同一条 WebSocket 发送 `execution-report`，服务端完成校验与保存后才回复 `report-ack`。回报沿用 HTTP 执行接口的 8 MB 请求上限和字段限制，并保留租户级并发控制与审计。断线或确认超时会保留待回报记录，重连后只重报状态和回执，不重复发送 Agent 指令。领取命令、读取快照、历史/图片及上下文传输继续走 HTTP；正常退出时用 HTTP 完成最后的待核对状态回报。

持续运行的连接器在身份检查、首次设备心跳遇到断网、超时、HTTP 408 / 429 或 5xx 时也会自动重试；反向代理返回非 JSON 错误页仍按 HTTP 状态处理。启动重试与 WebSocket 重连均从约 1 秒开始指数退避，加入随机间隔，最长 30 秒；实时连接持续稳定 30 秒后才重置退避，避免频繁断开时密集重连。执行回报 15 秒未获确认会关闭旧通道并重连，保留回执待核对；恢复后立即补查控制状态、补报心跳，并输出连接恢复日志。授权过期或撤销（401 / 403）时停止，不自动重新登录。临时部署令牌兑换、密码登录和 `--once` 不自动重试；后台首次接入仍有 90 秒启动期限，超时会取消请求并退出。停止连接器会取消启动请求和重连等待。更新并重启开发机连接器后生效，无需新增配置或迁移。

WebSocket 使用 `workbench.v1` 子协议，登录令牌在升级后的首条 JSON 消息中提交，不进入 URL。5 秒内未认证会被关闭；任务中心通道要求读取权限，设备控制通道额外校验执行权限及设备所有者，连接后的回报只能更新订阅设备的执行。未知通道、跨租户和越权请求均拒绝。旧 SSE 端点 `/api/task-center/updates` 和 `/api/task-center/device-updates` 保留兼容，升级后的网页与连接器使用 WebSocket。

历史扫描与图片上传独立每轮等待 30 秒，执行模式另有每 30 秒心跳，慢历史同步不会阻塞已有执行的停止和审批，目录选择器等待或上下文传输也不会阻塞控制处理。执行准备期间收到停止请求会在向 Agent 发送指令前取消；已经调用 Agent 后沿用现有停止协议和结果核对。控制操作仍先持久化回执，不会因重复通知、重连或回报丢失而重复提交。退出时取消通知连接、在途 HTTP 请求和本机目录选择器，回报已领取目录请求的取消状态，再保存未结束执行的待核对状态。需先更新工作台，再更新并重启连接器；本次 WebSocket 升级不需要新增环境变量或数据库迁移。旧连接器仍可通过原 HTTP 接口工作。

反向代理需允许 `/api/realtime` 升级为 WebSocket，并将空闲超时设为大于心跳周期。Nginx 的对应配置示例（参见 [官方 WebSocket 代理说明](https://nginx.org/en/docs/http/websocket.html)）：

```nginx
location = /api/realtime {
    proxy_pass http://127.0.0.1:4173;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 75s;
}
```

本地保存会话指纹，只上传新增或变化的会话，首次运行和索引损坏时执行完整同步；仅同步模式仍每轮等待 30 秒。本次增量协议以任务中心记录为单位，执行输出随变更的执行记录返回，尚未改为逐消息追加；远端历史仍受下文预览范围限制。服务端会保存执行消息和输出，当前尚未实现 Happy 的端到端加密，仍需部署在可信环境中。

原会话续聊通过目标设备的 `thread/resume` 和 `turn/start` 执行，服务端不会代为启动本地 Agent。相同发送标识只创建一次执行；连接器启动前重新核对本机历史与工作目录。遇到原会话占用或恢复失败时明确报错，不创建替代会话。设备离线时新消息排队，队列中的执行可取消；进程中断或结果未知时不会自动重发。审批、停止和核对操作先记录本地回执再执行，异常退出后不重复提交已接收的操作。

连接器状态目录会绑定工作台地址和账号。未配置 `WORKBENCH_DEVICE_DIR` 时，连接器按工作台 origin、租户和账号生成独立目录，因此一台机器可以同时运行多个连接器连接不同服务器或账号；显式指定目录时仍会校验绑定身份，避免把旧执行日志发送到错误的工作台。登录会话过期后连接器停止；重新登录启动即可，日志保留以便核对。正常退出会关闭 Agent 连接并保存未结束执行的待核对状态。

同时连接多台服务器时，将三项登录配置分别保存为已被 Git 忽略的 `.env.server-a`、`.env.server-b`，并在不同终端启动：

```bash
agent-workbench-connector --env-file .env.server-a
agent-workbench-connector --env-file .env.server-b
```

两个进程会使用不同的自动状态目录和设备标识，互不复用执行日志。

新建任务与历史会话的运行配置均支持远端 Git 分支读取、创建和切换。展开分支菜单时先显示已读取的列表，并在后台刷新；刷新期间仍可选择分支，首次读取与创建或切换分支时显示对应等待状态。刷新失败会保留列表并明确提示其为上次读取结果。分支管理需要支持 Git 的连接器。如果页面提示升级，请更新并重启开发机连接器（`pnpm device:connect` 或 `pnpm device:connect:dev`）。操作允许连接器公布的项目目录及其子目录，或当前账号通过目标设备“选择目录”授权的目录及其子目录；同一账号在同一设备选过的目录可以跨 Agent 复用，无需重复选择。新建任务执行沿用这一目录范围，并自动携带已有目录选择记录。常用目录位于这些范围内时可直接读取分支和执行任务；常用记录本身不构成授权，范围外的路径仍需“选择目录”。连接器执行前会核对真实路径，拒绝通过路径跳转或符号链接越出允许范围。为避免运行中的 Agent 遇到代码分支变化，目标设备存在排队、执行中或结果待核对的任务时，暂不允许创建或切换分支；分支操作期间，新的 Agent 执行等待领取。外部客户端自行运行的任务不在此保护范围内。Git 冲突不会强制覆盖未提交文件。

远端 Git 请求通过工作台的 `/api/task-center/git` 提交与查询，连接器通过 `/api/task-center/git-action` 领取和回报。请求标识保证重复提交不重复执行。

迁移 012 将个人空间新提交的远端分支列表请求存到 `remote_git_reads`，每次领取、复核和回报只更新该请求。连续选择目录时，同一页面、账号、设备和项目只保留最新的待领取读取，已经领取的操作继续完成。浏览器可用 `GET /api/task-center/git?requestId=…&waitMs=3000` 等待结果。已支持 Git 的旧连接器可从原设备状态接口领取请求。更新连接器后，个人空间的新列表请求只唤醒 Git 处理，通过 `GET /api/task-center/device-state?deviceId=…&scope=git` 读取分支请求和目录授权。

团队空间的分支读取、创建和切换沿用团队任务中心记录与设备通知。对于从个人空间共享到团队的设备，原连接器按设备绑定和当前团队授权领取请求并回报结果。

连接器在执行前记录本地日志，回报断网后只重传结果，异常退出后显示“结果待核对”，不会自动重复切换。设备离线时拒绝新操作，未领取请求在 90 秒后过期，已领取但超过 120 秒无回报的请求标记为未知，需刷新并在目标设备核对实际分支。

### 使用环境变量接入

在另一台设备上运行连接器，可将其 Agent 和历史会话注册到工作台：

```bash
WORKBENCH_URL=https://workbench.example.com \
WORKBENCH_TOKEN='<登录会话令牌>' \
pnpm device:sync
```

也可以让连接器使用个人账号登录：

```bash
WORKBENCH_URL=https://workbench.example.com \
WORKBENCH_USERNAME=developer \
WORKBENCH_PASSWORD='<password>' \
pnpm device:sync
```

连接器默认启用远程执行和历史摘要同步，并保持持续运行。仅同步时设置 `WORKBENCH_EXECUTE_CODEX=false`；只有关闭执行后才能使用 `--once`。如果不希望上传摘要正文，设置 `WORKBENCH_SYNC_EXCERPTS=false`。

常用可选变量：

| 变量 | 说明 |
| --- | --- |
| `WORKBENCH_DEVICE_NAME` | 工作台中显示的设备名；默认使用主机名 |
| `WORKBENCH_DEVICE_DIR` | 连接器状态与交接包目录；独立包默认在 `~/.workflow-data/devices/`，源码脚本默认在启动目录的 `.workflow-data/devices/` 下，均按服务器、租户和账号隔离 |
| `CODEX_WORKSPACE_DIR` | 默认 Agent 工作目录；默认当前用户主目录 |
| `WORKBENCH_SYNC_EXCERPTS=false` | 关闭会话摘要正文同步；默认同步 |
| `WORKBENCH_EXECUTE_CODEX=false` | 关闭远端 Agent 执行；默认启用 |

连接器的增量会话索引保存在 `WORKBENCH_DEVICE_DIR/session-sync-index.json`。索引只包含会话标识与内容指纹，不保存摘要正文；一次同步全部成功后才原子替换。摘要由连接器限制为最多 23,000 字符，服务端拒绝超限摘要。

新版连接器分批同步来源设备可读取的结构化历史，保留用户/助手消息、工具调用与结果、轮次标识、时间和可预览图片，历史页与任务会话使用和本地相同的消息气泡、Markdown、工具折叠及图片组件。新版历史列表显示问答轮数，详情标明已同步范围；页头与输入框统一按设备公布的能力判断是否可续聊。

历史详情首次加载最后 10 轮问答，向上滚动到顶部时每次补充更早的 10 轮，也可点击顶部按钮加载；加载失败保留已显示内容并可重试。每条用户提问开启一轮，包含直到下次提问之前的全部助手回复、公开进展和工具记录；尚未结束的最新一轮保持可见。较早的轮次按时间顺序插入顶部，并保留当前阅读位置。`GET /api/agent-sessions/:id?turns=10` 返回轮次页及 `turnPage.before` 游标，后续通过 `before` 加载；原有按记录的 `offset/limit` 接口仍可使用。

对话区按 Codex 风格排版：用户消息在右侧浅蓝气泡中，助手回复直接显示，支持 Markdown 表格与真实消息时间。Codex 明确标记为 `commentary` 的公开进展与工具记录归入默认折叠的工作过程，`final` 和未标记阶段的回复保留在正文；不推测缺失的阶段、耗时或状态。同步范围收在可展开说明中，旧版纯文本摘要单独折叠并提示升级连接器，不再混作逐条对话。“刷新会话”会同时更新列表与当前正文。

新版同步不再按 30 条记录或 23,000 字符裁剪正文，也不截断单条长回复；来源文件读取仍受 64 MiB、10,000 条记录的安全上限约束，来源不完整时明确提示。单份同步正文的 JSON 最多 64 MiB，超限明确报错。旧版连接器仍上传最近 30 条且总文本最多 23,000 字符的片段，需升级才能补齐。新版连接器对新增或发生变化的会话单独同步图片；历史页将已同步图片放回对应的消息位置，进入可见区域时读取原图，也可下载；早于正文预览窗口的图片直接显示，并标注来源记录号及“完整正文未同步”，不将图片附带文本冒充完整消息。左侧搜索和筛选区保持可见，会话列表独立滚动。只接受来源记录中嵌入的 PNG、JPEG、GIF、WebP，不读取任意文件路径或远程图片地址，不缩放或重新编码。单张原图最多 12 MiB，每个会话最多 50 MiB、1000 张；缺少原始数据的图片保留原因，超过会话上限或上传失败时连接器明确报错并保留待同步状态。旧连接器的内嵌图片预览仍受 256 KiB 数据 URI 上限约束。

图片通过受认证保护的 `POST /api/task-center/history-images` 单独上传，`GET /api/agent-sessions/:id/images` 分页返回图片元数据，`GET /api/agent-sessions/:id/images/:imageId` 按需返回原图；上传检查账号、设备和会话归属，读取按账号空间隔离。图片按来源记录和内容摘要去重，失败后查询已保存的图片，只补传缺失对象；本轮记录范围内的全部图片上传成功后才确认会话增量指纹。关闭 `WORKBENCH_SYNC_EXCERPTS` 后，下次同步会同时删除正文预览和独立图片。数据库迁移 004 只创建 `remote_session_images` 表，不回填旧数据，也不改变现有增量索引；未变化的旧会话不会因升级而重新上传。需先更新工作台，再更新并重启连接器。

Codex 分支和子会话保留文件首个会话头中的身份，继承的父会话头不覆盖它；Claude 子 Agent 使用父会话 ID 与 Agent ID 组合标识，正文和图片分别保存。同一 Agent 的同一原生会话存在多个文件时，连接器只同步更新时间最新的文件；时间相同时按本地历史 ID 稳定选择。图片上传仅覆盖本轮已上报的记录范围，同步期间追加的图片随下一轮新增记录上传。若因会话身份冲突持续出现“会话记录已变化，请重新同步”，更新并重启连接器后会按正确身份重新同步，无需删除原始会话或增量索引。

同一原生会话同时存在工作台会话或执行记录与历史同步记录时，图片只写入对应设备、Agent 下已开启正文同步的历史记录。旧版服务端可能误选工作台记录，持续报“会话不存在或未开启正文同步”；更新服务端后，运行中的连接器会在后续重试中继续同步，无需删除会话或增量索引。

连接器按请求实际字节大小分批，结构化正文和图片只通过详情接口返回，不随历史列表或任务中心全量快照发送。大正文使用带 SHA-256 校验的分片上传，校验完成后在同一事务中替换正文及范围元数据；上传中断保留上一份可读正文，重试校验重复分片，不重复执行 Agent 指令。迁移 006 新增按账号与会话隔离的上传暂存表。来源记录损坏、未写完或超出读取上限时保留警告。

连接器生成预览时保留完整 Unicode 字符；来源记录中的空字符（NUL）和不成对的 UTF-16 代理项以 `�` 显示，并标记预览不完整，原始会话文件不变。同步请求按完整 UTF-8 解码，网络分包不会改变中文或 emoji。服务端只接受符合当前同步格式的预览；非法字符、超限文本或图片等不合规输入返回 HTTP 400，并回滚整批心跳，不再自动修正。工作台与连接器需同步更新并重启。

结构化预览独立保存在 `remote_session_history`，按账号空间和会话隔离；心跳仅更新发生变化的预览，任务总数据保留范围等小型元数据，避免每次心跳重写全部图片。数据库迁移 003 会将早期版本内嵌在任务数据中的预览移入独立表。关闭正文同步时，对应预览和元数据在同一事务中清除。

需同时更新服务端和连接器并重启，才能补齐已有会话并按轮翻阅；同步格式升级会使旧索引自动重新同步，无需删除索引。旧连接器上传的纯文本仍显示为“仅同步摘要”或“正文未同步”，不会猜测摘要里的角色边界。`WORKBENCH_SYNC_EXCERPTS=false` 同时关闭摘要、结构化正文和图片同步；下次同步会清除对应会话在服务端的历史预览。

## 任务时间线与会话归属

### 带上下文新开 Agent 会话

历史会话底部默认续聊当前会话，显示当前运行配置。点击“带上下文新开会话”后进入新会话配置模式，与“新建任务”复用项目、执行设备、工作目录、Git 分支、模型和思考强度选择。主按钮和 ⌘ / Ctrl + Enter 都执行当前模式的操作；新会话模式下，有文字时“创建并发送”，没有文字时仅“创建会话”，首次发送时再创建原生 Agent 会话并注入上下文。返回当前会话会保留草稿；在页面内切换到其他会话再返回，也会恢复新建模式、所选配置和未决创建请求。后台创建完成不会打断正在查看的其他会话。原会话执行中、结果未知或连接尚未释放时，界面禁止重复发起操作；失败重试沿用同一请求标识。任务时间线也提供“打开会话 / 切换 Agent”入口。

默认沿用来源设备和工作目录。远端历史目录与目标 Agent 默认目录不同时，创建前会自动在目标设备打开目录选择器；确认后使用实际选中的目录继续创建，取消或选择失败时保留输入且不创建会话。“使用默认目录”明确使用当前执行目标的默认目录。也可以在运行配置中选另一台设备；跨设备时必须明确填写目标设备上的工作目录，可通过“选择目录”在目标设备上选择，不能直接沿用来源路径。目标设备必须运行 `WORKBENCH_EXECUTE_CODEX=true` 的连接器，并已同步可用 Agent/项目。两端代码仓库需由用户自行准备为同一仓库；此功能只传会话上下文，不复制代码或其他工作文件。系统读取固定边界内的用户消息、助手公开回复、工具记录及附件引用，并剔除 Codex 注入的插件列表、环境、技能和仓库指令等运行时包装；不迁移隐藏推理或工具授权。新会话自动归属原任务，继承记录可展开查看；再次切换时携带原上下文与新增对话，不重复嵌套之前的注入文本。

本机来源的完整原始快照保存在 PostgreSQL 的 `session_contexts` 表；远端来源在工作台保存来源标识及已同步历史，完整原始记录在连接器首次执行时于来源设备冻结。本机交接文件位于 `.workflow-data/context/<tenant>/`，远端位于连接器的 `WORKBENCH_DEVICE_DIR/executions/context/`。首次消息内联核心交接单，包含原始目标参考、用户要求候选、最近执行检查点、工具证据及未经验证的助手回复；详细证据仍通过 `handoff-<id>-<version>.md` 读取。核心交接单的 JSON 呈现与首读文件合计不超过配置预算与 24,000 字符中的较小值。选材扫描全部可用用户记录中的显式要求，优先保留近期失败，并根据本轮提到的文件、方案或关键词补充相关原文；同一来源和轮次的工具调用与结果共同选取，重复进度只在首读中省略。`requirements-<id>-v1.md` 按原顺序保留全部识别出的要求候选，长历史未展开的要求可按索引核对；规则不自动认定语义上的撤销、替代或验证通过。`full-<id>-v2.md` 保存全部规范化记录和完整长工具输出，`evidence-<id>-source.json` 保存可校验摘要的原始快照。首读文件链接完整记录，方便按需核对。新会话收到目标设备上的首读文件路径和本轮消息；ACP 会话还会附带该文件资源链接。

配置了 `OPENAI_API_KEY` 时，本机默认使用 `AI_ASSIGNMENT_MODEL`（可由 `CONTEXT_SUMMARY_MODEL` 覆盖）对脱敏后的文本摘录再做模型归纳，每条结论附来源记录号，并记录归纳覆盖范围。模型摘录同样优先保留显式用户要求、原始目标与近期失败，并纳入工具参数及结果；缓存绑定来源证据和选取规则版本。本轮关联选材在规则层完成，不额外发送本轮消息到摘要服务。助手自述完成不视为验证通过。可设 `ENABLE_CONTEXT_SUMMARY=false` 关闭。远端连接器目前使用规则摘取。模型不可用或整理失败会明确标注，并保留规则摘取。启用模型整理时会把选取的历史文本发送到配置的 `OPENAI_BASE_URL`。

用户消息和工具输出中的 PNG、JPEG、GIF、WebP 图片会提取到同目录的 `assets/`，按原始字节的 SHA-256 去重，不缩放或重新编码。首读和完整阅读文件不内嵌 Base64；含图片时另存 `export-<id>-v2.md`，以原始数据 URI 提供自包含导出。支持图片输入的 ACP Agent 会收到相同字节的原生图片内容块，Codex 原生通道收到本地图片输入。普通附件只保留名称、路径及未复制说明。隐藏推理和旧会话工具授权不会传入新会话。

继承上下文默认显示折叠卡片，展开后显示来源、分类统计、原始目标与最近要求；首次发送准备完成后，还显示执行实际绑定的核心交接单，不重新生成另一份摘要。新连接器通过带版本和输入摘要的可选回报提供远端交接单，服务端拒绝超限、与消息不符或替换已绑定内容的回报。旧连接器或历史执行没有回报时不推测交接单。完整明细在独立抽屉中按页查看，远端交接单的记录号对应目标实际快照，不一定对应工作台的摘要片段。页面通过 `/context-preview` 获取规范化文本、图片和工具记录，不直接渲染原始协议 JSON。单条预览文本最多 12,000 字符，单张预览图片最多 2 MiB、每份预览总图片最多 8 MiB，超出时明确提示；这些显示限制不会裁剪实际交接快照。“上下文已准备”只表示交接文件可用，不表示 Agent 已经读取。

来源任务仍在工作台执行时，新会话会等待本轮结束再自动读取最终记录；准备期间来源任务版本发生变化时，会重新捕获记录，避免漏掉刚完成的回复。执行结果未知时先核对，不自动重复发送。该等待机制只跟踪工作台管理的执行，外部客户端正在运行的会话应先结束当前轮次。ACP 连续聊天复用连接，重连时仅在 Agent 支持 `session/load` 时恢复；不支持恢复会明确报错，不偷偷改为另一个原生会话。

同设备远端交接仍在连接器本地冻结来源记录并生成交接文件，不要求 `WORKBENCH_SYNC_EXCERPTS`。更新并重启连接器后，会回报实际准备的记录数、去重图片数和来源是否完整；页面将这些数量与服务端可预览片段分开展示。旧连接器未回报时不推断完整上下文数量。跨设备 A→B 时，A 的连接器冻结完整原始记录，经工作台传送带校验摘要的快照；B 的连接器仅在快照就绪后领取执行，在用户选定的 B 工作目录生成交接文件和原始图片输入，再启动 Agent。工作台所在设备也可以是来源或目标。图片字节会经过工作台，不缩放或重新编码；旧版单次快照传输请求上限为 85 MB，新版按独立对象传输。上传和下载按设备连接器账号及目标执行归属校验，交接失败不会用同步摘要代替，也不会在启动结果未知时自动重试。再次从已交接会话切换时复用已保存的完整快照。代码、普通附件和原 Agent 的隐藏状态不会复制。旧的手工交接记录与原会话续聊功能保留。

会话提取、快照校验与打包已抽为 `packages/context-engine/` 工作区包，Codex/Claude 历史、Markdown 和问题记录来源位于 `packages/context-adapters/`。新版连接器使用 v3 清单和独立图片对象交接，图片按原始字节上传、按 SHA-256 去重并在目标设备还原；旧连接器仍可读取 v1 快照或 v2 包。来源连接器会先将每次跨设备执行的完整快照冻结在 `WORKBENCH_DEVICE_DIR/executions/context/`，断线或重启后复用同一份记录；文件损坏或交接身份变化会明确失败。重试时会查询该执行缺失的对象，只补传缺失部分。服务端按账号空间、执行、来源设备和目标设备隔离对象，并保存不可覆盖的传输摘要。单张图片上限 12 MiB，单次图片总量上限 50 MiB；单个对象内部仍按整件重试，分片续传、普通附件文件和代码改动交付尚未接入。

仅创建但尚未发送的新会话再次切换时，系统保留实际上下文来源，在首次执行时冻结完整记录；跨设备来源未送达前不会启动 Agent。远端执行的工具记录超过 4 × 1024 × 1024 字符、回复超过 2 × 1024 × 1024 字符或整份回报超过传输预算时，连接器保留本地完整执行日志，单独回报状态并显示“记录未完整同步”。这类会话暂不能带上下文新开会话，避免缺失证据被当作完整交接；当前会话续聊及其他执行同步仍可继续。更新工作台与连接器后生效。

跨设备上下文只在新会话首次发送时交接，后续消息直接恢复已建立的原生会话，不重复传输或注入历史。服务端和来源、目标连接器需一同更新并重启，以支持包含工具调用标识和回复阶段的 v3 清单，以及旧版本排队续聊请求的兼容处理。MCP 工具结果同时包含图片、资源链接、嵌入资源或音频时，仍会提取其中的图片；资源链接不会自动下载。

本地 Markdown 文件或已冻结的 v1 快照可独立打成 v3 目录包，复制到另一台机器后校验、导入：

```bash
pnpm context:bundle -- pack-markdown /absolute/source/root notes.md /absolute/output handoff-1
pnpm context:bundle -- pack-snapshot /absolute/snapshot.json /absolute/output handoff-2
pnpm context:bundle -- verify /absolute/output/handoff-1
pnpm context:bundle -- import-snapshot /absolute/output/handoff-1 /absolute/imported snapshot.json
```

`pack-markdown` 只读取授权根目录中的相对 Markdown 路径；`pack-snapshot` 要求来源是可校验的完整 v1 快照 JSON。目录包含 v3 清单和按摘要命名的原始图片字节，复制后 `verify` 会重建并校验原快照摘要，同时继续支持旧 v2 目录包。`import-snapshot` 将 v3 包还原为新的本地快照 JSON 文件，不覆盖已有文件，也不会自动写入任务、启动 Agent 或信任包内自称的租户身份。包内容属于不可信输入，导入后的使用仍需由宿主单独授权。架构、协议边界与后续阶段见[会话与数据流转核心引擎设计](docs/context-transfer-engine-design.md)。

任务详情把会话、执行、交接和任务变更按发生时间展示；会话可以原位展开并分页读取，工具记录默认折叠。搜索任务列表也会匹配关联会话的标题、Agent 和工作目录。后台更新通过“有新进展”提示，避免打断正在阅读的记录。

导航中的“Agent 历史会话”（`#history`）保留独立的会话列表、筛选和阅读界面。任务中心内的“未归属会话”用于预览历史、关联已有任务或从会话创建任务。历史会话关联后按原始时间回填，关联操作本身保留在当前时间。解除或移动关联保留原始记录，并检查任务版本及未结束的执行、交接。

执行完成后任务进入“待验收”，用户确认后才标记完成。“继续任务”通过已有执行通道创建新会话，携带任务上下文、所选来源的已同步片段（若可用）和补充指令；它不会恢复原会话的 Agent 内部状态。新会话自动归属原任务并保留接续来源。远端会话以连接器已同步的历史为准；旧连接器或来源不完整时，界面明确标示部分记录。

### 在网页继续原历史会话

打开“Agent 历史会话”，选择本机 Codex 会话，在底部输入框发送消息（支持 ⌘ / Ctrl + Enter）。服务使用 `thread/resume` 恢复原线程，再通过 `turn/start` 追加一轮；不创建替代线程，不覆盖原模型或权限配置。可通过“在 Codex 中打开”查看同一线程的持久记录。

网页显示本轮回复和状态，支持停止、处理审批或问题、核对未知结果，并可刷新原始记录。每次 Codex 执行使用独立 App Server 连接；完成、失败或停止后退订并关闭该执行的进程。重复提交同一个发送标识不会重复执行；会话忙碌或恢复失败时不会回退新建。未归属的会话首次续聊会自动创建关联任务，已有任务归属继续保留。

此入口支持工作台所在设备的 Codex 历史，以及已升级并启用执行的远端连接器公布的 Codex 项目历史；远端历史区按来源连接器已同步的历史展示，旧连接器仍仅提供片段，本轮消息与输出通过执行记录显示。外部 Claude Code 历史暂不支持原会话恢复。已归档会话需先在客户端取消归档。恢复遇到写入占用时，服务会尝试通过本地客户端 IPC 发现拥有端并转发本轮消息（实验性内部协议，当前支持 macOS/Linux 的安全 Unix socket）。发现失败则保留未发送状态；提交后结果不确定时不自动重发，也不回退到另一执行通道。客户端桥接的审批和问题在客户端处理，网页读取本轮持久输出并以明确结束事件确认完成。“网页连接已释放”只表示工作台连接清理完毕，不会释放客户端持有的原会话。

远端会话显示“只读”时，可在“设备与 Agent”中展开来源设备，检查原会话续聊能力及会话工作目录是否位于公布的项目目录或其子目录内；连接器需启用远程执行（`WORKBENCH_EXECUTE_CODEX=true`）。例如连接器公布 `/Users/dev` 时，在 Codex 客户端于 `/Users/dev/Work/repo` 发起的会话也可直接续聊，无需逐个配置项目。发送时连接器仍检查真实路径和原生会话目录，拒绝路径越界、逃逸根目录的符号链接或目录不一致。此目录匹配修复只需更新工作台服务，已有支持原会话续聊的连接器可继续使用。仅同步摘要或尚未同步正文不会单独禁止续聊，是否可恢复仍由来源设备上的原生会话和执行能力决定。无法恢复时，可点击“带上下文新开会话”继续工作；这会创建新会话，不恢复原 Agent 的内部状态。

真实执行器已经验证拥有端转发、回复读取、完成确认及网页连接释放；尚未完成浏览器点击与客户端界面同步的端到端验收。内部 IPC 协议可能随版本变化，详见[接入验证记录](docs/desktop-continuation-validation.md)。

## 会话接口

同一空间可以并行创建和发送独立会话，也可以并行选择目录、读取 Git 分支和同步执行状态。缺陷同步和配置写入不会让这些请求返回租户忙碌。相同请求标识仍按原请求重放结果，同一任务已有执行时仍会检查冲突。本机切换分支期间，同一仓库的新执行会等待，其他仓库可继续执行。

所有接口都需要个人账号登录会话：

| 接口 | 说明 |
| --- | --- |
| `GET /api/sessions` | 稳定的会话交付列表 |
| `GET /api/sessions/:id` | 会话元数据 |
| `GET /api/sessions/:id/events` | 标准化事件 |
| `GET /api/sessions/:id/records` | 原始记录 |
| `GET /api/agent-sessions` | 工作台历史会话列表，可选 `deviceId`、`agent`、`workspace`，传入 `includeFilters=1` 时返回排除已删除设备的三级筛选项 |
| `GET /api/agent-sessions/:id` | 工作台历史会话详情 |
| `POST /api/sessions/:id/continue-as-new` | 带上下文新开会话；传入 requestId、targetAgent、可选 message |
| `GET /api/conversations` | 工作台创建的新会话 |
| `GET /api/conversations/:id/inherited` | 原始继承记录，供连接器分页读取 |
| `GET /api/conversations/:id/context-preview` | 规范化的只读上下文预览、来源和分类统计 |

## 数据、升级与备份

开发、生产和自动测试统一使用 PostgreSQL 17 + pgvector 0.8.6。应用启动时按 migrations/postgres/ 中的版本顺序执行事务迁移。版本 2 删除已完成迁移的历史导入回执。

备份使用 pg_dump -Fc，恢复使用 pg_restore；恢复前停止应用并核对数据库版本。同时保存租户配置、上下文文件和远端连接器状态。凭据、业务数据库、附件、日志和 Agent 历史不得提交到版本控制。

## 开发

前端已迁移为 React + TypeScript + Vite 的纯 Web 应用：登录、设置、缺陷工作台、任务中心、新建任务和历史会话续聊均由 React 承载。页面使用普通路径（如 `/tasks`、`/tasks/new`、`/history/:id`）；旧 `#tasks` 等 hash 链接会自动转到对应路径。服务端通过 Vite manifest 加载带指纹的 JS/CSS，业务接口保持不变。所有 tab 共用 `App` 外壳与 `PageHeading` 页头：侧边栏宽度、品牌、导航、账号区和标题字号统一由 CSS Modules 管理，页面只定义自身业务区域的布局，不按路由覆盖公共外壳。现有视觉基础样式保留在 `public/styles.css`，新组件样式使用 CSS Modules。详细决策见[Web 前端技术选型](docs/frontend-web-technology-selection.md)。

```bash
# 开发模式（服务端自动重启，前端自动重建后刷新页面）
pnpm dev

# 构建浏览器端并执行 TypeScript 检查
pnpm build

# 运行测试
pnpm test

# 运行真实浏览器回归（首次需 pnpm exec playwright install chromium）
pnpm test:e2e

# 生产方式启动（启动前自动构建浏览器端）
pnpm start
```

`pnpm dev` 同时运行 Node.js watch 和 Vite watch，使用与生产一致的资源清单与单一 HTTP 入口。修改前端源码后等待构建完成，再刷新页面；当前不提供 HMR。退出开发命令会关闭前端监听和服务端进程。

主要目录：

```text
web/          React Web 应用、组件测试与浏览器回归
shared/       前后端共享类型、任务内容和分配模型配置
public/       HTML 与基础样式；build/ 为 Vite 生成产物
src/          服务端领域逻辑与集成；http/ 为 HTTP 基础处理
packages/     context-engine 核心引擎与 context-adapters 数据源适配器
scripts/      多设备连接器与本地运维命令
migrations/   postgres/ 中的 PostgreSQL 版本迁移
test/         Node.js 测试
```

依赖方向：`src/` 和 `web/src/` 可以引用 `shared/`；共享层不依赖服务端或浏览器 UI。浏览器专用的运行配置、时间线与渲染工具位于 `web/src/`。浏览器资源统一由 Vite 构建，不再单独编译 `public/` 中的 TypeScript。

### GitHub CI / CD

连接器安装回归使用临时空缓存，从公共 npm registry 安装打包产物及运行时依赖，不依赖开发者机器或 Runner 的历史缓存，因此执行 `pnpm test` 需要访问 `registry.npmjs.org`。安装失败会输出依赖解析诊断；测试失败时生产部署会被跳过，服务器不会更新。

仓库使用 [CI / CD](https://github.com/Gausons/auto-workflow/actions/workflows/ci-cd.yml) 工作流。每个 PR、main 推送、`agent-v*` 标签推送和手动运行都会安装锁定依赖，执行类型检查、全部单元/组件测试、真实 PostgreSQL / pgvector 测试、Chromium 浏览器测试和部署脚本检查。Node 固定为 22.23.3，pnpm 固定为 package.json 中的 10.33.2。

#### 连接器 npm 发布

`publish_agent` 只在本仓库的 `agent-vX.Y.Z` 正式版本标签上通过 push 或 workflow_dispatch 启动且全部检查通过后运行，与网站部署独立；标签提交必须已合入 main，标签版本必须等于 `packages/device-agent/package.json` 及安装包中的版本。发布任务下载本次 CI 的 `agent-workbench-connector` Artifact，不重新构建，串行发布到 npm 的 `latest`。PR、普通 main 提交、在 main 上手动运行 CI / CD 不会发布 npm；连接器标签不会部署网站。

首次配置：

1. 在 GitHub 创建独立的 `npm` Environment，仅允许 `agent-v*` 标签，建议设置审核人，并用仓库 Ruleset 限制这些标签的创建、更新和删除。
2. 包已存在时，在 npm 的 `agent-workbench-connector` 包设置添加 GitHub Actions Trusted Publisher：Owner **Gausons**、Repository **auto-workflow**、Workflow **ci-cd.yml**、Environment **npm**，允许直接 `npm publish`。字段大小写须完全一致。OIDC 使用短期凭据，无需保存本机登录 Token；其他包的可信发布配置不会随改名自动转移。参考 [npm 可信发布文档](https://docs.npmjs.com/trusted-publishers/)。
3. 若包尚不存在，可先由维护者手动发布首个已验证 tgz，再配置可信发布；也可在 `npm` Environment 添加临时 `NPM_TOKEN` Secret，让首次标签发布在 CI 完成。后者需要有创建该包权限、可非交互发布的 npm granular token（按账号策略设置 bypass 2FA、最小权限及短有效期）。本机 `npm login` 不会给 GitHub Runner 授权。不要将本机 `.npmrc` 提交或把 Token 发到聊天中。首次发布完成并配置好可信发布后删除该 Secret。

日常一键发布（无需手动改版本或新增长期 Token）：

1. 将功能改动和本工作流合入 main。
2. 打开 GitHub **Actions → Release Agent → Run workflow**，分支选择 **main**。
3. 选择 `patch`（如 0.3.0 → 0.3.1）、`minor`（0.3.0 → 0.4.0）或 `major`（0.3.0 → 1.0.0），运行。
4. 流程只修改连接器包的 `version`，自动创建版本提交，并将 main 和 `agent-vX.Y.Z` 标签原子推送。然后显式启动该标签上的 **CI / CD**；全部检查通过后，经已有 `npm` Environment 审核（如配置）发布。**Release Agent 成功仅表示准备完成，最终结果看后续 CI / CD 的 publish_agent。** 等该发布完成后再发下一个版本。

准备任务使用内置 `GITHUB_TOKEN` 的 `contents: write` 和 `actions: write`；组织策略必须允许这些权限，main 与标签保护规则必须允许机器人进行相应推送。若规则要求所有变更必须走 PR，则此直接提交模式会失败，应继续用下方手动版本 PR 流程，不要为此关闭保护。准备任务不安装项目依赖、不获取 npm 凭据、不部署网站。npm Trusted Publisher 仍填写 **ci-cd.yml**，不是 release-agent.yml；现有 npm 环境和信任配置无需修改。

GitHub 内置令牌推送不会触发 push 工作流，因此这里使用显式 workflow_dispatch，见 [GitHub 令牌触发规则](https://docs.github.com/en/actions/concepts/security/github_token)。同一准备任务重新运行会核验并复用该任务已创建的版本标签，不会再次递增；其他任务的同名标签、执行期间前进的 main、推送权限不足都会明确失败，不强推、不覆盖。如果提交和标签已创建但后续检查失败，修复前先检查发布状态；未发布且无需修改源码时可重跑该标签上的 CI / CD。已发布版本不得重发；需要改源码时使用下一版本，保留失败标签供核对。

也保留手动方式：修改连接器包的 `version`、提交并合入 main，再对包含这些改动的提交打标签，例如尚未发布的版本为 0.3.1 时：

```bash
git tag agent-v0.3.1 <已合入-main-的提交SHA>
git push origin agent-v0.3.1
```

发布使用固定 npm 11.5.1（支持 OIDC）；仓库依赖和这个隔离的发布工具仍由 pnpm 安装。发布后从公共 registry 安装精确版本并核对 CLI 版本与管理命令，不启动 Agent。npm 确认发布到公共 registry 可见之间可能有传播延迟，验证只对禁用安装脚本的消费者安装作最多 12 次间隔 10 秒的重试，不重复发布。若发布失败或发布后验证失败，先检查 npm 上该版本的状态再处理；已发布的同名同版本不可覆盖，失败时不自动另开新版本、重发、撤回或移动旧标签。网络传播延迟导致安装验证失败时也不代表发布未发生。

#### 工作台网站部署

main 的检查通过后自动发布到 `https://www.autoworkflow.top`；PR 不读取生产凭据、不推送镜像，也不发布。手动发布在 Actions 页面选择该工作流的 Run workflow，并选择 main。已被新提交替代的旧版本会跳过发布。CI 使用多阶段 Dockerfile 构建镜像，验证容器页面、静态资源、认证边界和重启，然后将同一个已验证镜像以 `ghcr.io/gausons/auto-workflow:<commit SHA>` 推送到 GHCR。新版服务器部署助手声明 `registry-v1` 能力后，生产机直接按不可变 digest 拉取该镜像；升级过渡期若服务器仍是旧助手，工作流会使用同一次构建导出的压缩镜像。生产容器健康检查及公网 HTTPS 检查通过后，同一镜像摘要才会提升为 `latest`。公网检查请求 `https://www.autoworkflow.top/devices`，跟随最多 5 次 HTTPS 跳转，并校验证书有效期、域名匹配和可信证书链；检查始终启用，不再依赖 `DEPLOY_VERIFY_PUBLIC_HTTPS` 变量；正式部署和问题核对仍应使用 commit SHA 或 digest，不依赖可变的 `latest`。`.dockerignore` 使用允许列表，环境文件、数据库和会话数据不进入镜像。

GHCR 使用工作流内置的 `GITHUB_TOKEN` 和最小 `packages: write` 权限，不需要新增长期 Registry 密钥。首次推送会创建 GitHub Package，仓库管理员需在 Package settings 中将 `auto-workflow` 设置为 Public，之后开源用户可直接拉取；若尚未公开，不影响当前 SSH 生产发布：

```bash
docker pull ghcr.io/gausons/auto-workflow:latest
# 生产环境建议固定工作流输出的 commit SHA 或 sha256 digest。
```

GitHub 的 `production` Environment 只允许 main 分支，包含以下配置：

| 类型 | 名称 | 用途 |
| --- | --- | --- |
| Secret | `DEPLOY_SSH_KEY` | 专用部署账号的 SSH 私钥 |
| Secret | `DEPLOY_KNOWN_HOSTS` | 通过可信 SSH 连接获取并固定的服务器主机公钥 |
| Variable | `DEPLOY_HOST` | 生产服务器地址 |
| Variable | `DEPLOY_USER` | 受限账号 `workflow-deploy` |

生产 SSH 密钥只允许执行只读的 `capabilities` 探测，以及 `deploy <commit SHA> [sha256:<digest>]`，不能开启交互 shell 或端口转发。服务器上的 `/usr/local/bin/auto-workflow-ci-ssh` 和 `/usr/local/sbin/auto-workflow-deploy` 分别来自 `scripts/deploy/ssh-entrypoint.sh` 与 `scripts/deploy/release.sh`，归 root 所有；修改这些脚本后需由管理员检查并重新安装，普通镜像发布不会自动替换它们。部署账号不加入 docker 组。安装本版本的两个脚本并将 GHCR Package 设为 Public 后，下一次发布会自动切换到 registry 模式；确认服务器已连续成功使用该模式后，才可以另行删除过渡期的 Artifact 导出与旧命令兼容逻辑。

升级服务器助手时，先确认匿名 `docker pull ghcr.io/gausons/auto-workflow:<commit SHA>` 成功，再先安装向后兼容的发布脚本，最后安装会声明 `registry-v1` 的 SSH 入口；不得颠倒顺序，否则入口可能在发布脚本尚不支持 digest 时提前启用新协议：

```bash
# 在服务器仓库副本中以 root 执行；安装前先核对来源提交和文件内容。
install -o root -g root -m 0755 scripts/deploy/release.sh /usr/local/sbin/auto-workflow-deploy
install -o root -g root -m 0755 scripts/deploy/ssh-entrypoint.sh /usr/local/bin/auto-workflow-ci-ssh
```

发布持有服务器文件锁，registry 模式先拉取精确 digest，过渡模式则载入传输的镜像；两种模式都会验证版本标签、运行平台及导入能力，再停旧容器、备份数据库和配置，启动新容器。首次迁移时停止旧 `auto-workflow.service`，容器验证成功后禁用该服务的开机启动。后续由 Docker 的 `unless-stopped` 策略负责开机启动和进程退出重启。健康检查失败时恢复旧容器或首次迁移前的 systemd 服务；数据库不会自动回退，以免覆盖数据或重复执行 Agent 指令。若数据库迁移与旧代码不兼容，需要停服并核对备份后人工恢复。公网 HTTPS 检查失败只报告失败，不自动回滚已启动的容器，也不会移动 GHCR 的 `latest` 标签。

备份保存在 `/opt/auto-workflow/backups/`，包含 PostgreSQL 的 `postgres.dump` 一致性转储、环境配置和运行目录；含敏感数据，仅 root 可读，不上传 GitHub。`PREVIOUS_IMAGE`（首次迁移时为 `PREVIOUS_RELEASE`）记录前一版本，`/opt/auto-workflow/DOCKER_IMAGE` 记录当前版本。旧容器停止并关闭自动重启，保留供回退；当前不自动清理旧镜像、容器和备份，需定期检查磁盘。

### Docker 部署与维护

生产容器名为 `auto-workflow`，以宿主机 `auto-workflow` 用户的 UID/GID 运行，根文件系统只读，不挂载 Docker socket。Node 直接运行 TypeScript，不调用带端口清理逻辑的 `pnpm start`。Nginx 在宿主机提供 HTTPS，代理到仅绑定 `127.0.0.1:4173` 的容器端口。容器内监听 `0.0.0.0:4173`。开发机连接器继续在开发机运行。

数据与配置挂载：

| 宿主机路径 | 容器路径 | 用途 |
| --- | --- | --- |
| `/var/lib/auto-workflow` | 原路径 | 租户配置和工作目录 |
| `/var/lib/auto-workflow/runtime` | `/app/.workflow-data` | 会话交付和其他运行数据 |
| `/etc/auto-workflow` | `/run/config`（只读） | 环境配置 |
| `/var/lib/auto-workflow-postgres` | PostgreSQL 的 `/var/lib/postgresql/data` | PostgreSQL 持久化数据 |
| `/etc/auto-workflow-postgres` | 单独密码文件挂载到 `/run/secrets`（只读） | 管理员与应用密码；宿主机父目录仅 root 可访问 |

Node 使用 `--env-file-if-exists=/run/config/auto-workflow.env` 解析环境文件，支持原有带引号的值；绑定端口、数据库连接和禁用服务器 Agent 等部署参数由容器环境变量覆盖。修改宿主机环境文件后执行 `docker restart auto-workflow` 生效，CI/CD 不覆盖此文件。容器内 `localhost` 指容器自身；本地 Mac 的 AI 代理仍需提供服务器可访问的地址。

```bash
# 在服务器上执行
 docker ps --filter name=auto-workflow
 docker logs --tail 100 auto-workflow
 docker inspect --format '{{.State.Health.Status}}' auto-workflow
 docker restart auto-workflow
 systemctl status docker nginx
 systemctl list-timers auto-workflow-cert-renew.timer
```

本地验证镜像（需要运行 Docker）：

```bash
docker build -t auto-workflow:local .
docker run --rm --name auto-workflow-local -p 127.0.0.1:4174:4173 \
  -v workflow-local-data:/var/lib/auto-workflow \
  -v workflow-local-runtime:/app/.workflow-data auto-workflow:local
```

公网检查入口为 `https://www.autoworkflow.top`，当前跳转到 `https://autoworkflow.top`；证书需同时覆盖两个域名。80 端口用于证书验证和 HTTPS 跳转；`auto-workflow-cert-renew.timer` 保持原有证书续期任务。数据库、环境配置与 runtime 目录都在容器外，删除或替换容器不会删除它们。数据库备份通过 pg_dump 获取一致性快照。

### 本地开发 PostgreSQL + pgvector

开发应用仍通过 `pnpm dev` 运行。`compose.postgres.yaml` 提供 PostgreSQL 17 + pgvector 0.8.6，监听 `127.0.0.1:15432`，数据库和普通应用账号均为 `auto_workflow`。持久化卷为 `auto-workflow-postgres-dev-data`；不要运行 `down -v` 删除数据库卷。

新开发机先准备 Docker 和本地 `.env`（参考 `.env.example`，不要覆盖已有配置），再初始化密码：

```bash
umask 077
mkdir -p .workflow-data/postgres-dev
chmod 700 .workflow-data/postgres-dev
[ -f .workflow-data/postgres-dev/admin-password ] || openssl rand -hex 32 > .workflow-data/postgres-dev/admin-password
[ -f .workflow-data/postgres-dev/app-password ] || openssl rand -hex 32 > .workflow-data/postgres-dev/app-password
# 父目录仅当前用户可访问；容器只挂载单独文件，初始化的 postgres 用户需读取应用密码。
chmod 644 .workflow-data/postgres-dev/app-password
docker compose -f compose.postgres.yaml up -d --wait
```

将应用密码填入 `.env` 的 `PGPASSWORD`，使用示例中的 `DATABASE_DRIVER=postgres` 和 `PG*` 参数，然后 `pnpm dev`。数据库初始化脚本创建非超级用户 `auto_workflow` 并启用 `vector` 扩展；普通应用启动不需要管理员密码。已有数据卷不会重新运行初始化脚本，覆盖密码文件不会修改现有账号密码。

```bash
# 日常启动
 docker compose -f compose.postgres.yaml up -d --wait
 pnpm dev
# 停止数据库，保留数据
 docker compose -f compose.postgres.yaml stop
```

需要连接服务器数据库时，运行 `pnpm dev:remote`。将 `PGHOST`、`PGPORT`、`PGDATABASE`、`PGUSER` 和 `PGPASSWORD` 配置到 `.env.server-db`，并在忽略目录中准备 `.workflow-data/dev-server-db.sh`。远端命令用这些连接配置调用脚本的 `--prepare` 模式，脚本应建立或复用 SSH 隧道，并在确认数据库可连接后退出。应用监听本机地址并跳过旧数据导入。常规的 `pnpm dev` 继续使用 `.env` 中的本地数据库配置。两个命令默认都使用 HTTP 端口 `4173`，切换前先停止当前开发进程。

会话后台检查只从数据库取待处理记录，群聊推进先检查是否有进行中的讨论，任务中心实时心跳只读取同步版本。任务中心首屏仍需加载快照，经 SSH 访问远端数据库时可用 `ssh -C` 压缩传输。

### PostgreSQL 生产部署与迁移

生产使用独立 `auto-workflow-postgres` 容器，通过 `auto-workflow` Docker 网络访问，不映射数据库端口到公网。先加载 `pgvector/pgvector:0.8.6-pg17-bookworm` 镜像，再以 root 执行：

```bash
bash scripts/deploy/setup-postgres.sh scripts/database/postgres-init/001-app.sh
```

脚本拒绝覆盖已有数据或配置，生成随机密码，初始化普通应用账号并启用 pgvector。数据库设置 128 MB shared_buffers 和 30 个连接。生产 `.env` 配置 `DATABASE_DRIVER=postgres`、`PGHOST=auto-workflow-postgres`、`PGPORT=5432`、`PGDATABASE=auto_workflow`、`PGUSER=auto_workflow`，`PGPASSWORD` 来自服务器的应用密码文件。

PostgreSQL 初始化验证完成后创建 `/var/lib/auto-workflow/POSTGRES_MIGRATED` 标记，并安装新版 `scripts/deploy/release.sh`。CI 发布检查此标记，停应用后通过 `pg_dump -Fc` 备份到 `postgres.dump`，再替换应用容器。恢复需管理员停服、核对版本后使用 `pg_restore`；不会自动恢复旧库，避免覆盖任务或重复执行 Agent 指令。新库接收写入后不可直接切回旧库。

PostgreSQL 的建表位于 `migrations/postgres/`，使用事务和 advisory lock 执行迁移，拒绝未知新版本；通过数据库事务锁保留既有串行写入语义。当前仍使用工作线程维持同步数据库接口，每次查询最多等待 30 秒，连接失效后不自动重复写入，核对结果后重启应用恢复。`GET /api/health` 检查数据库，失败返回 503。

### 向量搜索

任务、缺陷和历史会话的现有搜索入口支持“关键词 + 向量”混合检索。关键词匹配优先，随后追加余弦相似度达标的前 50 个语义结果。默认开启向量搜索，可设置 `VECTOR_SEARCH_ENABLED=false` 显式关闭。配置兼容 OpenAI `/embeddings` 协议的服务并重启后即可使用：

```dotenv
VECTOR_SEARCH_ENABLED=true
VECTOR_SEARCH_BASE_URL=https://api.openai.com/v1
VECTOR_SEARCH_API_KEY=
VECTOR_SEARCH_MODEL=text-embedding-3-small
VECTOR_SEARCH_DIMENSIONS=1536
VECTOR_SEARCH_MIN_SCORE=0.4
```

- 配置沿用账号隔离规则：根 `.env` 只用于 `default` 账号；注册的个人账号请写入 `.workflow-data/tenants/<账号ID>.env`（账号 ID 可从 `/api/bootstrap` 的 `tenant.id` 获取），并重启服务。其他账号不会继承默认账号的模型密钥。
- 服务地址和密钥留空时分别复用 `OPENAI_BASE_URL`、`OPENAI_API_KEY`，没有密钥时允许访问无需认证的自托管服务。服务必须接受 `model`、`dimensions`、`input`、`encoding_format=float`，并返回带 `index` 的浮点向量。维度支持 1–4096，相似度阈值支持 0–1；更换模型版本时应修改模型标识。
- 未配置密钥和服务地址时，直接显示关键词结果及向量搜索不可用提示，不发起模型请求。
- 开启后会将搜索词和当前账号的待索引文本发送到指定 embedding 服务。索引范围：任务标题、正文及关联会话标题/目录/Agent；缺陷编号、标题、经办人、描述、产品和分类；历史会话标题、目录、会话编号、模型和分支。历史会话全文、附件和图片不在本次索引范围内。
- 首次搜索按需创建索引，后续只更新文本变化的文档。每项最多索引前 12000 个 UTF-16 代码单元，按最多 1500 个 Unicode 字符分块；关键词搜索仍使用原有完整字段。每次最多索引 100 项，未完成时显示提示，再次搜索会继续；模型请求共用 30 秒截止时间。搜索框防抖 350 毫秒，历史会话仍通过“刷新会话”按钮或回车提交。
- PostgreSQL 迁移 7 新增 `search_vectors`，按账号、搜索范围、服务地址、模型及维度隔离缓存。查询先限定当前可见文档及内容哈希，再计算精确余弦距离；历史会话的 Agent/目录过滤先于向量检索，结果分页后置。该版本使用精确扫描，尚未建立业务 HNSW 索引；超大集合需后续引入后台索引和近似检索。已删除或失去可见性的文档不会返回，历史向量缓存随账号删除级联清理。
- 任务与缺陷使用需 `read` 权限的 `GET /api/search?scope=tasks|bugs&q=...`，返回 `{ ids, mode, warning? }`；搜索词最多 200 字符。历史会话沿用 `/api/agent-sessions`，响应附加 `search.mode` 和可选 `search.warning`。模型超时、异常或维度不符时保留关键词结果并明确显示警告，不会静默声称已完成语义检索。

pnpm test 和 pnpm test:e2e 自动启动临时 PostgreSQL 容器，测试结束后移除容器及其数据卷；本地需要 Docker。CI 复用工作流的 PostgreSQL 服务。所有测试仅允许 workflow_test 库，各测试使用独立 schema，并发和重连均在真实数据库上验证。运行指定测试：

```bash
node --import tsx scripts/testing/run.ts node test/database.test.ts
```

CI 的 TEST_PGHOST、TEST_PGPORT、TEST_PGUSER、TEST_PGPASSWORD、TEST_PGDATABASE 仅连接临时测试服务；不得用于业务库。

开发机从本地服务切换到云端时，设置 `WORKBENCH_URL` 为新的 HTTPS 地址并使用云端个人账号。默认状态目录按服务器和账号自动隔离，不需要手工切换；显式设置 `WORKBENCH_DEVICE_DIR` 时不能把已绑定其他服务的目录复用。连接器保持运行后，在手机浏览器的“设备与 Agent”页面选择该设备新建远端任务。

## License

[MIT](./LICENSE)

## 团队协作空间

使用指南见[团队协作空间](https://autoworkflow.top/docs/workspaces)，接口说明见[工作空间 API](https://autoworkflow.top/docs/api#workspaces)。

侧栏「协作空间」（`/space`）提供个人/团队空间切换、共享任务概览、最近任务活动和成员管理。交互参考 [ChatGPT 工作区](https://help.openai.com/en/articles/8265430-what-is-a-chatgpt-enterprise-workspace-how-can-i-switch-workspaces)，使用 AgentFlow 自身的角色与执行机制。

- 登录后可创建团队空间（每个账号最多 20 个），个人数据不迁移；切换空间不会复制任务、历史、配置或设备。团队成员共享该空间的任务、会话与配置，已有任务版本、执行授权和设备归属校验继续生效。原有租户保持原数据与权限，不自动转换。
- 所有者/管理员通过已注册的唯一用户名发送**站内邀请**；邀请有效期 7 天，可撤销，接受后才加入。邀请不发送邮件，不创建新账号，也不复用或修改受邀人的密码。
- 所有者可管理全部角色；管理员只能管理普通成员与只读成员。成员可执行任务，只读成员只能查看。至少保留一位启用的所有者，成员修改携带 `expectedUpdatedAt`，冲突返回 409。停用立即撤销该成员会话；重新启用不会恢复旧令牌。
- 切换使用新的浏览器会话并重新加载页面，清除旧页面的内存缓存和实时订阅；其他标签页仍保留自己的空间。个人账号密码变更撤销个人及关联团队会话，团队页面不能修改个人密码。连接器会话不能管理或切换空间。
- 新团队从空白开始。成员可在团队的「设备与 Agent → 添加我的设备」中选择已连接到个人空间的开发机，点击「添加到团队」。原连接器即可领取团队任务并回报结果，个人设备同时可用。团队成员可以在新建任务、协作任务和群组聊天室中选择设备公布的执行项目。个人历史仍在个人空间。设备所有者可以在同一入口停止共享，有待处理的团队工作时先完成或取消。新设备也可在团队中通过「连接设备」首次部署。本版没有独立项目分组、项目级共享权限或跨空间数据迁移。

服务启动自动执行 PostgreSQL `009_team_workspaces.sql`，新增团队、成员映射和邀请表，兼容已有个人账号。团队身份使用独立成员记录，凭显式账号映射关联，不能凭相同用户名自动加入。

迁移 011 保存个人设备与团队的授权关系。团队浏览器会话可调用 `GET /api/workspaces/devices` 查看自己的候选设备，用 `POST` 或 `DELETE` 提交 `{ "deviceId": "..." }` 添加或停止共享，需要 `work.execute` 权限。

API（需浏览器登录）：`GET/POST /api/workspaces` 列出/创建空间（创建需 `name` 和稳定的 `requestId`）；`POST /api/workspaces/switch` 使用 `tenantId` 切换；`GET /api/workspaces/members` 查看团队成员；`POST /api/workspaces/invitations` 使用 `username`、`role` 邀请；`POST /api/workspaces/invitations/:id/accept` 接受；`DELETE /api/workspaces/invitations/:id` 撤销。创建、邀请和接受支持重复请求；成员管理沿用 `/api/organization/members/:id`。所有授权与租户检查在服务端执行。

### 多设备协作任务

例如，订单服务和客户端分别位于两台开发机。让两台设备接入同一个团队空间，各自将源码目录配置为执行项目的工作目录，再打开「协作空间 → 协作任务」。标有「需升级连接器」的设备，需要升级并重启连接器，使其上报协作会话能力。

1. 点击「新建协作任务」，填写共同目标，例如「客户可以查看自己的订单」。为服务端和客户端各建一个分工，选择对应设备、Agent 和项目，再填写各自的职责。创建后可以分别启动分工，互不依赖的工作可以同时进行。
2. 服务端 Agent 完成一轮后，展开该轮结果，点「整理为交接文档」。保留客户端需要的接口路径、字段、错误码和示例，选定接收分工后发布。成员也可以直接编写 Markdown 文档。
3. 在客户端分工点「启动分工」或「启动下一轮」，勾选收到的接口文档，按需补充本轮指令。所选文档正文随这次执行送到客户端设备，代码留在各自的仓库。客户端可用同样的方式回传联调结果。
4. 每个分工有独立的任务中心记录。通过「查看执行」处理提问、授权、停止或核对状态。后续轮次接续该分工的原会话。若首轮在排队时取消，或设备明确回报在创建会话前准备失败，排除问题后可以手动重新启动。原会话身份无法核实或上次结果未知时，工作台会提示核对原执行。

从任务中心编辑主任务或分工的正文，会同步更新共同目标或对应职责。「查看协作任务」可返回分工面板。另行使用历史会话的「带上下文新开」时，新会话归入独立任务。

正在查看某个协作任务详情时，该任务和分工的完成通知由页面内的状态更新呈现。离开后，新的完成事件仍会提醒。团队成员可以查看全部分工和交接记录。收件分工决定文档可随哪一方的执行投递，成员权限决定谁能操作。发布文档后保留当时的正文，更新约定可另发一份。分工约束通过固定执行目标、工作目录和任务指令实现，设备上的文件访问权限沿用本机 Agent 配置。

协作接口位于 `/api/workspaces/collaborations`，需要团队浏览器会话。创建、发布和启动分别使用独立的 UUID `requestId`，后两项还需提交详情中的 `revision`。

| 方法与路径（相对上述地址） | 输入与结果 |
| --- | --- |
| `GET` 集合、`GET /:id` | 分别返回 `collaborations` 列表和 `collaboration` 详情。详情包含分工、已发布文档和运行记录。 |
| `POST` 集合 | 提交 `title`、`goal` 和 2–6 个 `participants`。每项包含 `name`、`responsibility`、`deviceId`、`projectId`。返回 201 和协作任务 ID。 |
| `POST /:id/documents` | 提交 `fromParticipantId`、`toParticipantId`、`title`、`body`。可用 `sourceExecutionId` 关联发送方的成功执行。返回 201 和文档 ID。每份正文最多 16000 字符。 |
| `POST /:id/runs` | 提交 `participantId`，可附 `instruction` 和最多 10 个 `documentIds`，所选正文合计最多 100000 字符。返回 202 和 `executionId`，可在任务中心跟进。 |

### 群组聊天室

在团队空间的「群组聊天室」页签创建讨论室，选择 2–6 位 Agent，分别设置显示名称、执行目标、工作目录和讨论职责。同一个设备上的同一 Agent 可以使用不同名称和职责参与。“Agent 1”等显示名称不代表具体 Agent 类型；群聊发言和任务执行详情会同时显示实际的 Codex / Claude Code。Codex 可用不代表所选 Claude Code 通道也已认证，需要纯 Codex 讨论时请为每位参与者选择 Codex 执行目标。所有者、管理员和成员可创建、发言或停止讨论；只读成员可查看记录，个人空间和设备连接器不能调用聊天室接口。

每条成员消息发起一轮讨论，Agent 按配置顺序读取当前话题和前面 Agent 的回复，依次发言。下一轮由成员手动发送消息启动，不会无限自动对话。各次回复使用独立执行会话，并提供「查看执行」入口处理 Agent 提问、授权及状态核对。群聊提示要求只讨论、不修改文件或执行命令；这是提示约束，沿用现有执行通道的权限，并非独立沙箱。

执行失败、设备不可用、发起成员权限撤销、执行结果未知或连接释放失败时，本轮中断，不自动重发。停止讨论会取消后续发言并尝试停止当前执行；若停止失败，页面保留错误，需进入原执行核对。结果未知或执行仍未结束时不能发起新一轮；核对结束后可发送新话题。服务重启沿用现有执行恢复规则，不替换或重复提交不确定的执行。

聊天记录、轮次、稳定请求标识和关联执行随团队任务数据保存在 PostgreSQL，兼容现有数据，无需新增表结构。每个团队最多 100 个聊天室，每个聊天室最多 500 条消息（含 Agent 回复），成员消息最多 12000 字符。Agent 提示包含最近约 10 万字符的消息，超出预算的记录明确标记截断或省略，并始终保留本轮成员话题；历史记录仍可在聊天室查看。页面每 1.5 秒刷新当前讨论。正在查看聊天室时，该室 Agent 回复的完成通知不再重复弹出；离开后不补弹已读完成记录。

API（均需浏览器登录，按当前团队空间隔离）：

- `GET /api/workspaces/chats`：列出聊天室；`POST /api/workspaces/chats`：使用 `name`、稳定的 UUID `requestId`、`participants` 创建。每个参与者包含 `name`、`deviceId`、`projectId` 和可选的 `responsibility`，每位参与者可传 `cwd` 和可选的 `directoryRequestId`，不传 `cwd` 时兼容使用执行目标默认目录；模型沿用目标配置。创建界面可输入目录或使用“选择目录”，切换执行目标会重置目录。远端默认目录及其子目录可直接使用，范围外目录须在目标设备选择确认；授权绑定创建人、设备和项目，并在每次 Agent 发言前重新核对，授权失效会中断本轮，不切换到默认目录。
- `GET /api/workspaces/chats/:id`：读取聊天室、消息与 `revision`。
- `POST /api/workspaces/chats/:id/messages`：使用 `message`、稳定的 UUID `requestId` 和当前 `revision` 发送消息。相同请求重复提交返回原结果；改用相同标识发送不同内容返回 409。
- `POST /api/workspaces/chats/:id/stop`：使用 `roundId` 停止指定轮次，Agent 状态更新不影响停止操作；旧轮次不能停止新轮次。也兼容仅传当前 `revision`。重复停止不会创建新执行。并发或版本冲突返回 409，未知接口默认拒绝。
