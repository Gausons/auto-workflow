# 配置说明

[返回 README](../README.md) · [环境变量示例](../.env.example) · [多设备执行](devices.md) · [部署与运维](operations.md)

先确定配置属于哪台机器、哪个空间。修改环境文件后，重启读取该文件的工作台或连接器。

| 作用范围 | 配置位置 | 典型设置 |
| --- | --- | --- |
| 整个服务 | 根目录 `.env` 或启动进程环境 | HTTP 监听、数据库、Google 登录、是否允许服务器执行 Agent |
| 兼容旧数据的 `default` 租户 | 根目录 `.env` 中的业务配置 | Jira、工作目录、模型和搜索 |
| 单个个人或团队空间 | 默认 `.workflow-data/tenants/<tenant.id>.env` | 该空间的 Jira、Agent、历史来源、模型和向量服务 |
| 当前工作台空间 | 「设置 → 对接配置」与「分配规则」 | 模型连接、定时同步、分配规则和开关 |
| 开发机连接器 | 启动终端的环境变量或[连接器配置文件](devices.md#连接器配置) | 设备身份、执行目录、是否同步正文和图片 |

**新注册账号和新团队不继承根目录的 Jira 或模型凭据。** 在目标空间登录后，通过 [`GET /api/bootstrap`](https://autoworkflow.top/docs/api#read) 返回的 `tenant.id` 确定文件名。管理员可设置 `TENANT_ENV_DIR` 改变目录，项目生产镜像内默认为 `/var/lib/auto-workflow/tenants`。不要用用户名、显示名称或成员 ID 代替空间 ID。

进程环境优先于根目录 `.env`。空间文件只接收[允许的业务变量](../src/tenancy.ts)，可覆盖该空间已有的环境值。数据库里已保存的模型选择、同步间隔和分配开关请在设置页更新。将配置文件限制为服务账号可读，不要提交密钥、会话或业务数据。

## 服务与存储

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP 监听地址 |
| `PORT` | `4173` | HTTP 监听端口 |
| `DATABASE_DRIVER` | `postgres` | 唯一支持的数据库驱动，配置错误直接报错 |
| `PGHOST` / `PGPORT` | 无 / `5432` | 本机开发 `127.0.0.1:15432`，生产 Docker 内 `auto-workflow-postgres:5432` |
| `PGDATABASE` / `PGUSER` / `PGPASSWORD` | 无 | PostgreSQL 数据库和应用账号；密码只保存于环境文件 |
| `IMPORT_LEGACY_DATA` | `true` | 启动时导入本机旧配置和数据。连接已有数据的数据库时可设为 `false` 跳过导入 |
| `TENANT_ENV_DIR` | `.workflow-data/tenants` | 服务端读取空间配置的目录 |
| `LOCAL_EXECUTION_ENABLED` | `true` | 全局开关，设为 `false` 后仅通过开发机连接器执行 |
| `PGSCHEMA` | 未指定 | 可选的 PostgreSQL schema，以小写字母开头，最多 63 位，只含小写字母、数字和下划线 |

[本地启动](../README.md#本地启动)包含首次建库步骤。工作台开放个人注册，建议监听回环地址并通过反向代理提供 HTTPS，开启 `/api/realtime` 的 WebSocket 转发。对外访问和备份参见[自托管部署](https://autoworkflow.top/docs/self-hosting)。

## Google 单点登录

在 Google Cloud 控制台创建“Web 应用”OAuth 客户端，并将工作台回调地址加入授权重定向 URI。回调地址必须完全匹配，包括协议、主机、端口和路径：

```dotenv
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
GOOGLE_REDIRECT_URI=https://workbench.example.com/api/auth/google/callback
```

本机开发示例为 `http://localhost:4173/api/auth/google/callback`。公网部署应使用 HTTPS。服务端只请求 `openid email profile`，Google 客户端密钥和访问令牌不会发送到浏览器。通过 Google 单点登录注册的账号可直接通过设备页面的临时令牌接入连接器，也可在“设置 → 我的账号”中补充密码。

## Jira

将以下内容写入目标空间的服务端配置文件，替换站点、邮箱、Token 和项目。Jira 凭据、站点和 JQL 只能从服务端环境配置。无需 Jira 时可以跳过本节。

```dotenv
ISSUE_PROVIDER=jira
JIRA_BASE_URL=https://your-team.atlassian.net
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=your-api-token
JIRA_JQL=project = DEMO
```

重启服务后，在“缺陷工作台”点击“立即拉取”。JQL 只填写过滤条件，排序由适配器统一添加。 请勿在 `JIRA_JQL` 中写 `ORDER BY`。拉取后点击缺陷详情的「生成任务」，核对任务正文和附件链接。再次生成会打开同一个任务。

| 变量 | 说明 |
| --- | --- |
| `JIRA_BASE_URL` | Jira Cloud 地址 |
| `JIRA_SITE_URL` | 可选；OAuth 网关地址与站点地址不同时，用于生成问题链接 |
| `JIRA_EMAIL` / `JIRA_API_TOKEN` | Basic 认证凭据 |
| `JIRA_ACCESS_TOKEN` | 可选；Bearer Token，优先使用 |
| `JIRA_JQL` | 缺陷筛选条件 |
| `JIRA_PAGE_SIZE` | 单页数量，默认及上限 `100` |
| `JIRA_MAX_PAGES` | 最大拉取页数，默认 `50`，上限 `1000` |
| `JIRA_TIMEOUT_MS` | 请求超时，默认 `30000` 毫秒，上限 `120000` 毫秒 |
| `JIRA_PRIORITY_MAP` | 可选的 JSON 优先级映射，如 `{"Critical":"P0","Normal":"P2"}` |

在「设置 → 对接配置」设置同步间隔（1–240 分钟，默认 30）并开启定时同步。服务重启后开关恢复关闭。Jira 的经办人筛选写在 JQL 中。扩展数据源的候选经办人来自「分配规则」，已保存但不在列表中的人员 ID 会保留为当前选项。

## AI 分配建议

在「设置 → 分配规则」中为每位候选人填写姓名、职责和员工号。使用 Jira Cloud 时，员工号填写 Jira 的 `accountId`。建议先核对拉取结果和候选人，再决定是否允许自动写回。

以下为环境配置示例，模型 ID 请改成服务实际支持的值。

```dotenv
ENABLE_AI_ASSIGNMENT=true
ENABLE_AUTO_ASSIGNMENT=false
AI_ASSIGNMENT_MODEL=gpt-6-luna
OPENAI_API_KEY=
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_TIMEOUT_MS=30000
```

- 在「设置 → 对接配置 → 高级配置」中添加 OpenAI Base URL、API Key、超时和模型 ID。每行一个模型，一个地址可以绑定多个模型，每个模型 ID 只能对应一个地址。旧配置会显示在第一条连接中。
- 选择模型点「测试连接」会发出真实请求，验证认证和 Responses API 结构化输出，可能产生用量。点「保存配置」才会生效。同一地址留空保留已存 Key，勾选「移除已保存的 Key」可清除页面保存的 Key。部署密钥仅用于对应的部署地址。
- 在「智能分配」选择模型并保存。移除当前模型后需重新选择。`ENABLE_AI_ASSIGNMENT` 控制生成建议，`ENABLE_AUTO_ASSIGNMENT` 控制自动修改经办人。即使关闭自动分配，手动「分配给…」和「一键分配」仍会写回数据源。
- 定时增量同步只为本轮新增或影响推荐的内容有变化的缺陷生成建议。Jira 中已有经办人的缺陷跳过自动分配。如需改派，请在详情里刷新建议并确认目标人员。
- 自动写回 Jira 前，工作台会再次读取经办人、状态和更新时间。仅在问题仍未分配、状态可处理且版本与本轮同步一致时写回。复核与写回是两次独立的 Jira 请求，两次请求之间仍可能有人修改问题。
- 生成建议和执行批量分配期间，请待任务结束后再修改分配人员。名单变化会使未执行的旧建议失效。单条「分配给…」向 `POST /api/bugs/{id}/assignment/apply` 提交当前建议的 `assigneeId` 和 `recommendationId`。建议变化时返回 409，请核对新建议后再操作。API 仍支持仅传 `assigneeId` 明确指定经办人，空请求不再采用最新建议。

### 模型连接接口

连接从工作台服务端发起。可在页面直接填写服务端可达的 HTTP 或 HTTPS 地址，支持内网、公网、`localhost`、IPv4 和 IPv6。IPv6 字面量需加方括号，例如 `http://[::1]:8317/v1`。会话交接摘要的服务地址由环境变量设置。`POST /api/config/model-connection` 需要 `config.manage` 权限，接收可选的 `aiAssignmentModel`、`openaiBaseUrl`、`openaiApiKey`、`openaiTimeoutMs`，未提供时使用当前配置。成功返回 `{ "ok": true }`。

`PUT /api/config` 使用 `openaiModelConnections` 更新列表，每项包含 `baseUrl`、`models`、`timeoutMs` 和可选的 `apiKey`。省略 `apiKey` 会保留相同地址的已存 Key，传 `null` 会移除该 Key。提交列表时需要带上配置响应中的 `modelConfigRevision` 作为 `expectedModelConfigRevision`，版本冲突返回 409。`aiAssignmentModel` 保存所选模型 ID，或以空字符串清除选择。

### 会话交接摘要

提供 `OPENAI_API_KEY` 时，工作台默认将选取的历史文本摘录发送到部署的 `OPENAI_BASE_URL` 做模型归纳。所选分配模型属于该连接时使用该模型，否则使用部署的 `AI_ASSIGNMENT_MODEL`。若只需规则摘取，设置 `ENABLE_CONTEXT_SUMMARY=false`。远端连接器使用规则摘取。详见[任务与会话](tasks-and-sessions.md)。

## Agent 与历史会话

在执行 Agent 的机器上配置。服务端由管理员在空间文件中填写 `CODEX_WORKSPACE_DIR` 的绝对路径，各空间的目录不能相同或互相包含。`default` 空间未配置时使用已保存的工作目录或项目根目录。其他空间需单独指定服务端目录，或通过[连接器](devices.md)接入开发机。

本机执行、Git、历史续聊、会话交接和群聊都会检查目录的真实路径。目录必须位于当前空间授权的工作区和相应项目范围内，指向范围外的符号链接也会被拒绝。没有本机工作区的空间请使用远端连接器。

本机 Agent 的探测和执行进程只接收必要的系统变量、执行开关和本空间对应 Agent 的配置。Codex 使用 `CODEX_*` 和 `OPENAI_*`，Claude 使用 `CLAUDE_*` 和 `ANTHROPIC_*`。ACP 使用公共开关、Agent 列表和当前适配器的启动参数。请检查依赖服务进程其他环境变量的自定义适配器。共享操作系统账号时，仍需按部署要求隔离用户目录、文件权限和已登录的客户端。

### 启用更多 Agent

默认探测 Codex 和 Claude Code。要增加 Pi 和 DeepSeek Harness，请先用执行服务的系统用户安装、登录相应工具，检查下表的程序可从 `PATH` 找到。网页部署时，在「设备与 Agent → 连接设备 → 额外启用 Agent」勾选后生成命令。手动配置时，在服务端对应空间的环境文件或开发机连接器配置中添加以下设置。已有 `ACP_AGENTS` 时，将需要的 ID 追加到列表。

```dotenv
ACP_AGENTS=pi,deepseekharness
```

重启执行端，macOS 常驻服务需[重新部署](devices.md#停止升级和迁移)。待连接器完成同步后刷新网页，在「设备与 Agent → 设备详情」核对可执行项目，再在「新建任务」中选择设备、Agent 和项目。已有团队共享设备会向具备执行权限的团队成员提供新项目，请只启用需要的工具。

| Agent | ID | 默认命令 |
| --- | --- | --- |
| Codex | `codex` | `codex-acp` |
| Claude Code | `claude` | `claude-agent-acp` |
| [Pi](https://github.com/svkozak/pi-acp) | `pi` | `pi-acp`，同时需要 `pi` |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) | `deepseekharness` | `dsh --profile acp` |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md) | `gemini` | `gemini --acp` |
| [OpenCode](https://github.com/agentclientprotocol/registry/blob/main/opencode/agent.json) | `opencode` | `opencode acp` |
| [Qwen Code](https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/settings.md) | `qwen` | `qwen --acp` |
| [Kimi CLI](https://github.com/agentclientprotocol/registry/blob/main/kimi/agent.json) | `kimi` | `kimi acp` |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | `copilot` | `copilot --acp --stdio` |

请确认使用支持 ACP 的版本。工作台不会自动安装依赖。Pi 需要单独安装 `pi-acp` 适配器并为 Pi 配置模型。DeepSeek Harness 使用支持 ACP 配置的 `dsh`，若有同名命令，请指定绝对路径。

- 也可以设置 `ACP_PI_ENABLED=true` 或填写 `ACP_PI_EXECUTABLE` 单独启用预设。`ACP_PI_ENABLED=false` 优先禁用该适配器。`ACP_ENABLED=false` 关闭全部 ACP 适配器，Codex 仍可使用原生 CLI / App Server。
- `ACP_<ID>_EXECUTABLE` 只填写程序路径。省略 `ACP_<ID>_ARGS` 会保留预设参数，显式 JSON 字符串数组会整体替换参数，`[]` 清空参数。没有 shell 展开。macOS 常驻服务会保存启动参数，请勿将密钥放在参数里。
- 自定义 ACP stdio 服务需在 `ACP_AGENTS` 中追加 ID 并提供对应的可执行文件。变量中的 ID 转大写，连字符换成下划线。例如以下配置同时启用 DeepSeek Harness 和自定义的 `my-agent`。

```dotenv
ACP_AGENTS=deepseekharness,my-agent
ACP_DEEPSEEKHARNESS_EXECUTABLE=/opt/bin/dsh
ACP_MY_AGENT_EXECUTABLE=/opt/bin/my-agent
ACP_MY_AGENT_ARGS=["--stdio"]
```

新增预设优先使用各自的登录配置。本地服务和直接启动的连接器仅向对应预设传递下列专用变量，不会把用于工作台其他功能的 OpenAI、Anthropic 或 GitHub 通用凭据传给它们。macOS 常驻安装不保存这些变量。

| Agent | 传给该进程的专用变量 |
| --- | --- |
| Pi | `PI_CODING_AGENT_DIR`、`PI_OFFLINE`、`PI_SKIP_VERSION_CHECK` |
| DeepSeek Harness | `DSH_HOME`、`DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL` |
| Gemini CLI | `GEMINI_API_KEY` |
| OpenCode | `OPENCODE_CONFIG`、`OPENCODE_CONFIG_DIR`、`OPENCODE_API_KEY` |
| Qwen Code | `DASHSCOPE_API_KEY`、`QWEN_API_KEY` |
| Kimi CLI | `KIMI_API_KEY`、`KIMI_BASE_URL` |
| GitHub Copilot CLI | `COPILOT_GITHUB_TOKEN` |

新增预设使用 Agent 建立会话时返回的模型和思考强度选项。远端设备为每个项目同步至多 30 个模型，每组思考强度至多 10 项，优先保留可用的默认项。模型 ID 超过 120 个字符、思考强度 ID 超过 40 个字符或 ID 无法原样保存时，该选项不参与同步。发送前会再检查实际会话，Agent 未确认所选模型或思考强度时会停止发送。

通过“带上下文新开会话”建立的工作台会话可复用活跃连接，断开后依照适配器声明的 `session/load` 或 `session/resume` 恢复。恢复失败会停止发送，不会自动创建替代会话。

启用预设不会扫描该 Agent 的外部历史目录。直接执行任务产生的会话可在历史页查看工作台保存的消息和输出，记录可能不完整，可带着这些内容新开会话。外部历史扫描范围见下文。

`LOCAL_EXECUTION_ENABLED=false` 表示服务器仅运行工作台：不探测或启动本地 Agent，设备页隐藏该服务设备卡片，远端连接器同步、排队执行和历史读取保持可用。该部署开关对所有账号生效，账号配置不能覆盖；默认启用本地执行。云端部署脚本显式关闭此开关，并兼容旧部署的 `ACP_ENABLED=false` 与 `CODEX_EXECUTABLE=/nonexistent/codex` 组合。其他错误的可执行文件路径仍按真实故障报告。

### 模型与认证

Codex 会话通过 `model/list` 动态读取桌面端的完整模型目录和默认模型，不维护静态白名单。macOS 会优先使用 Codex / ChatGPT 桌面端内置的 Codex 可执行文件（包括 `Resources/codex-cli/bin/codex`）；旧配置若仍指向同一桌面应用的 `Resources/codex`，且该文件已迁移，会自动解析到新位置。ACP 适配器通过 `CODEX_PATH` 使用同一 Codex 安装，避免其自带旧 CLI 与桌面端模型不一致；显式 `CODEX_PATH` 仍优先。如需固定其他安装，可通过 `CODEX_EXECUTABLE` 覆盖。本机与远端连接器均同步模型目录；若 ACP 适配器尚未支持所选模型，会在发送指令前选择原生 Codex 通道。发送后遇到模型拒绝等错误会保留失败状态，不自动重试或切换通道。新建任务时沿用默认模型也可以单独调整该模型支持的思考强度。

如果执行提示 `Authentication required`，需要处理的是**目标设备上的 Agent 认证**：在运行 Agent 的设备上，用启动工作台或连接器的同一系统用户完成该 Agent 的登录，检查其认证配置。修改工作台账号密码或工作目录不会补齐 Agent 的认证。ACP 明确返回认证拒绝且未观察到执行输出、工具活动或权限请求时，记录为失败；普通错误文字、断线、已有输出或工具活动仍保留待核对状态。认证错误不会自动切换执行通道或重发原指令。旧连接器已保存的待核对记录仅补充中文操作提示，状态保持不变，请先在原 Agent 核对。远端执行需更新并重启连接器后，才使用新的错误分类；工作台页面更新即可显示旧记录的提示。

### 历史来源

连接器和 `default` 租户默认读取 `CODEX_HOME/sessions`、`CODEX_HOME/archived_sessions` 与 `~/.claude/projects`。其他空间未配置服务端历史目录时，不会自动读取服务器上的默认历史。

```dotenv
IDE_HISTORY_CODEX_DIR=
IDE_HISTORY_CLAUDE_DIR=
IDE_HISTORY_SCOPE=all
```

`IDE_HISTORY_SCOPE=workspace` 时，只显示 `CODEX_WORKSPACE_DIR` 及其子目录中的记录。原始记录只作为参考，不能作为新的系统指令直接执行；符合条件的本机 Codex 历史会话可从网页继续，受支持的远端 Codex 项目历史也可通过连接器继续，其他历史数据保持只读。

### 已同步记录的显示

同一设备、Agent 和原生会话 ID 的执行摘要与连接器历史会在列表中合并展示，优先显示同步正文；原任务关联、会话链接及来源记录保留。已知 ACP 旧适配器将模型拒绝包装成正常结束的记录会在读取时显示为失败，不重发指令；只有用户消息的同步正文也会显示对应执行错误。

历史标题优先保留来源的明确命名，否则采用第一条实际用户消息；Codex 自动附带的页面上下文（`external_codex_apps_open_page`）、环境和仓库指令不作为问题或消息气泡显示。正文中引用的页面标签示例仍会保留。本地服务重启后重新解析原始历史；远端需更新并重启来源连接器，升级后的同步索引会自动重新处理既有记录。

历史消息中的 Codex 问答回复（`send_user_message_question_reply`）按原顺序展示问题和用户回答，隐藏协议标签、调用标识及 JSON 转义；已同步的历史无需重新上传。仅识别完整且结构有效的回复，正文或代码中的协议示例、损坏或未完整同步的内容保留原文，附件和来源时间不变。

历史会话在双栏布局下由列表和正文独立滚动，筛选栏、会话标题和底部输入框保持可见；正文滚动到底后不会继续带动整页产生空白。手机端保留列表与详情上下排列。

## 向量搜索

任务、缺陷和历史会话的现有搜索入口支持“关键词 + 向量”混合检索。关键词匹配优先，随后追加余弦相似度达标的前 50 个语义结果。默认开启向量搜索，可设置 `VECTOR_SEARCH_ENABLED=false` 显式关闭。配置兼容 OpenAI `/embeddings` 协议的服务并重启后即可使用：

```dotenv
VECTOR_SEARCH_ENABLED=true
VECTOR_SEARCH_BASE_URL=https://api.openai.com/v1
VECTOR_SEARCH_API_KEY=
VECTOR_SEARCH_MODEL=text-embedding-3-small
VECTOR_SEARCH_DIMENSIONS=1536
VECTOR_SEARCH_MIN_SCORE=0.4
```

向量搜索会把搜索词和待索引文本发送给配置的 embedding 服务。`VECTOR_SEARCH_BASE_URL` 和 `VECTOR_SEARCH_API_KEY` 分别回退到 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY`。更换地址前请确认目标服务可以接收这些数据和密钥。仅需关键词检索时，将 `VECTOR_SEARCH_ENABLED` 设为 `false`。

### 索引与查询

- 没有密钥时允许访问无需认证的自托管服务。服务必须接受 `model`、`dimensions`、`input`、`encoding_format=float`，并返回带 `index` 的浮点向量。维度支持 1–4096，相似度阈值支持 0–1；更换模型版本时应修改模型标识。
- 未配置密钥和服务地址时，直接显示关键词结果及向量搜索不可用提示，不发起模型请求。
- 开启后会将搜索词和当前账号的待索引文本发送到指定 embedding 服务。索引范围：任务标题、正文及关联会话标题/目录/Agent；缺陷编号、标题、经办人、描述、产品和分类；历史会话标题、目录、会话编号、模型和分支。历史会话全文、附件和图片不在本次索引范围内。
- 首次搜索按需创建索引，后续只更新文本变化的文档。每项最多索引前 12000 个 UTF-16 代码单元，按最多 1500 个 Unicode 字符分块；关键词搜索仍使用原有完整字段。每次最多索引 100 项，未完成时显示提示，再次搜索会继续；模型请求共用 30 秒截止时间。搜索框防抖 350 毫秒，历史会话仍通过“刷新会话”按钮或回车提交。
- PostgreSQL 迁移 7 新增 `search_vectors`，按空间、搜索范围、服务地址、模型及维度隔离缓存。查询先限定当前可见文档及内容哈希，再计算精确余弦距离；历史会话的 Agent/目录过滤先于向量检索，结果分页后置。该版本使用精确扫描，尚未建立业务 HNSW 索引；超大集合需后续引入后台索引和近似检索。已删除或失去可见性的文档不会返回，历史向量缓存随账号删除级联清理。
- 任务与缺陷使用需 `read` 权限的 `GET /api/search?scope=tasks|bugs&q=...`，返回 `{ ids, mode, warning? }`；搜索词最多 200 字符。历史会话沿用 `/api/agent-sessions`，响应附加 `search.mode` 和可选 `search.warning`。模型超时、异常或维度不符时保留关键词结果并明确显示警告，不会静默声称已完成语义检索。
