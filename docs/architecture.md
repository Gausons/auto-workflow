# 系统架构与源码导航

[返回 README](../README.md) · [开发与贡献](https://autoworkflow.top/docs/development) · [发布与运维](operations.md)

同一个 Node.js 进程提供官网、公开文档、React 工作台和业务 API。服务端按个人或团队空间隔离数据。浏览器与开发机连接器分别向服务端建立连接，Agent 在执行目标的工作目录中运行。

## 从缺陷到任务

```mermaid
flowchart LR
  Jira[Jira 缺陷] --> Sync[同步与分配建议]
  Sync --> Bugs[缺陷工作台]
  Bugs -->|生成任务| Tasks[任务中心]
  Input[手动新建] --> Tasks
  Tasks -->|提交执行| Agent[本机或远端 Agent]
  Agent --> Sessions[会话与执行状态]
  Sessions --> Tasks
```

在缺陷详情点击「生成任务」后，服务端依次处理以下内容。

1. 读取缺陷字段和附件元数据。
2. 将缺陷编码、标题、状态、优先级、描述、复现步骤、预期及实际结果写入任务上下文。
3. 将附件名称和链接写入“文件与版本”。
4. 保存缺陷来源；重复生成时直接打开已有任务。

从缺陷生成的任务等待用户提交执行。手动新建任务时，如果已选择项目，前端先创建任务，再请求执行。两步有各自的结果，启动失败时需要在原任务核对状态。详见[任务与会话](tasks-and-sessions.md)。

## 组件与数据流

```mermaid
flowchart TB
  Web["React + TypeScript 页面<br/>缺陷 / 任务 / 团队 / 历史会话 / 设置"]

  subgraph Workbench["工作台服务 · Node.js + TypeScript"]
    HTTP["server.ts · 原生 HTTP 入口<br/>静态资源 / 登录认证 / RBAC / 审计"]
    Runtime["tenantRuntime.ts<br/>空间配置、工作目录与业务路由"]
    Issues["缺陷同步与智能分配<br/>issueSources / assignmentEngine"]
    Tasks["任务中心<br/>taskCenter"]
    Sessions["历史会话与上下文交接<br/>agentHistory / sessionDelivery / conversations"]
    Execution["执行调度与状态核对<br/>codexExecution"]
    Local["本机执行通道<br/>ACP / Codex CLI / App Server / 桌面桥接"]

    HTTP --> Runtime
    Runtime --> Team["团队协作任务与群聊<br/>collaborations / groupChats"]
    Team --> Tasks
    Team --> Execution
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
    Engine["context-engine<br/>不可变快照 / 摘要校验 / v3、v4 清单与图片对象 / 目录包"]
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
  Runtime -->|空间数据读写| DB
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
- **账号与数据边界**：HTTP 入口统一认证；数据访问层限定当前空间范围，设备交接进一步校验连接器账号、设备和执行归属。
- **执行与交接边界**：任务归属、执行调度和未知结果核对由工作台及执行器负责。共享上下文包负责来源适配、快照和数据包校验；Markdown 呈现、HTTP 传输与 Agent 启停仍由宿主模块完成。
- **跨设备数据流**由来源设备冻结记录，经工作台传递 v4 清单与原始图片对象，旧连接器仍可使用 v3。目标设备校验并生成上下文文件后执行。代码仓库和普通附件文件需另行准备。连接器默认启用执行与历史正文和图片同步，可用环境变量显式关闭。

## 源码目录

```text
web/          React 工作台、公开站点、组件测试与浏览器回归
shared/       前后端共享类型、任务内容和分配模型配置
public/       HTML 与基础样式；build/ 为 Vite 生成产物
src/          服务端领域逻辑与集成；http/ 为 HTTP 基础处理
packages/     context-engine 核心引擎与 context-adapters 数据源适配器、device-agent 连接器
scripts/      多设备连接器与本地运维命令
migrations/   postgres/ 中的 PostgreSQL 版本迁移
test/         Node.js 测试
```

`src/` 和 `web/src/` 可以引用 `shared/`，共享层只存放类型和纯业务函数。浏览器运行配置、任务时间线和通用组件位于 `web/src/`，新组件使用 CSS Modules。页面共用 `App` 与 `PageHeading`，Vite 通过 manifest 提供带指纹的资源。工作台使用 `/tasks`、`/tasks/new`、`/history/:id` 等路径，首页仍识别 `/#tasks` 等旧书签。

HTTP 入口在 [server.ts](../server.ts)。业务处理和 [RBAC 权限映射](../src/rbac.ts)分开维护，未知业务接口默认拒绝。设备通过 HTTP 接口领取请求，通过 WebSocket 接收变更和回报进度。连接恢复时核对已持久化的状态，避免重复提交可能已经执行的指令。更多协议细节见[设备接入与同步](devices.md)。

## 官网与文档

`/` 和 `/index.html` 展示官网，Google 登录回调参数进入登录流程。`/docs` 下的页面由 [Vite 插件](../vite.config.ts)生成完整 HTML，文档搜索在浏览器内运行。未找到的文档返回 404。公开页无需登录，也不请求账号数据。

- [正文与目录](../web/src/site/content.ts)维护页面、章节和代码示例。保留已发布的 slug 和章节 ID。
- [模板](../web/src/site/render.ts)生成导航、章节搜索索引和元数据。[交互](../web/src/site/main.ts)处理搜索、复制、主题与旧书签跳转。
- [静态服务](../src/http/staticAssets.ts)提供页面、资源、`/robots.txt` 和 `/sitemap.xml`。运行 `pnpm build:client` 后按[README](../README.md#开发)验证页面。

## 设计与验证记录

以下文件包含设计取舍、实验结果和后续计划。当前可用功能以[官方文档](https://autoworkflow.top/docs)和源码为准。

- [Web 前端技术选型](frontend-web-technology-selection.md)
- [会话与数据流转核心引擎设计](context-transfer-engine-design.md) · [上下文引擎包](../packages/context-engine/README.md)
- [Agent 上下文交接方案](agent-context-handoff-plan.md) · [会话上下文质量方案](session-context-quality-plan.md)
- [桌面端接续验证](desktop-continuation-validation.md)
