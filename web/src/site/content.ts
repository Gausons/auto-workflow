import { acpPresets } from '../../../shared/acpAgents.js';

export interface DocSection { id: string; title: string; html: string }
export interface DocPage { slug: string; group: string; title: string; description: string; sections: DocSection[] }
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
export const code = (text: string, language = 'bash') => `<div class="code-label">${language}<button type="button" data-copy aria-label="复制代码">复制</button></div><pre><code>${escapeHtml(text)}</code></pre>`;
const note = (text: string) => `<aside class="callout"><strong>使用提示</strong><p>${text}</p></aside>`;
const table = (headers: string[], rows: string[][]) => `<div class="table-scroll"><table><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
export const docs: DocPage[] = [
  { slug: '', group: '开始使用', title: '认识 AgentFlow', description: '在浏览器里分配任务、处理提问和验收结果。Codex、Claude Code 等 Agent 在存放代码的设备上工作。', sections: [
    { id: 'path', title: '你想先做什么？', html: `<div class="guide-links">
      <a href="/docs/quickstart"><strong>运行第一个任务</strong><span>连接开发机，让 Agent 阅读项目说明。</span></a>
      <a href="/docs/self-hosting"><strong>搭建自己的工作台</strong><span>准备数据库，启动服务并验证连接。</span></a>
      <a href="/docs/workspaces"><strong>和同事分工</strong><span>邀请成员，共享设备，交接多端任务。</span></a>
      <a href="/docs/jira"><strong>从 Jira 导入问题</strong><span>配置筛选条件，分配缺陷并生成任务。</span></a>
      <a href="/docs/sessions"><strong>接着上次的会话工作</strong><span>继续原线程，或带着上下文切换设备。</span></a>
      <a href="/docs/troubleshooting"><strong>排查问题</strong><span>检查设备离线、登录失败和待核对的执行。</span></a>
    </div>` },
    { id: 'overview', title: '从一个问题到验收', html: '<p>例如，用户反馈订单列表在切换时区后少了一天。你可以从 Jira 缺陷生成任务，也可以直接写下现象和预期。选好设备、Agent 和仓库后，先请 Agent 找出日期筛选逻辑，再根据分析决定要改哪些代码。</p>' +
      '<p>在<a href="/docs/tasks">任务中心</a>查看每轮输出、回应提问，核对测试结果后标记完成。需要客户端配合时，可以在<a href="/docs/workspaces#collaborations">协作任务</a>里把时区约定交给另一台开发机上的 Agent。</p>' },
    { id: 'concepts', title: '任务、执行和会话有什么区别？', html: table(['对象', '记录什么', '在上例中'], [
      ['缺陷', '从 Jira 同步的问题。', '用户看到的日期偏差、复现步骤和附件链接。'],
      ['任务', '持续更新的目标、约束、结论和验收标准。', '修正日期范围，并验证跨时区的查询结果。'],
      ['执行', '提交给 Agent 的一轮工作及其状态。', '第一轮定位问题，第二轮修改和测试。'],
      ['会话', '可以包含多轮交互的工作记录。一个任务可以关联多个会话。', '接着原对话修复，或把分析结果交给另一位 Agent。']
    ]) },
    { id: 'boundaries', title: '代码和数据保存在哪里？', html: '<p>工作台保存任务、执行消息和输出。<a href="/docs/devices#config">开发机连接器</a>默认允许远程执行，并同步历史会话内容。请先确认当前空间、成员和可同步的范围。服务目前没有端到端加密，跨设备接入请使用可信的 HTTPS 工作台。</p>' +
      '<p><a href="/docs/sessions#transfer">跨设备交接</a>可以传递会话快照和支持的图片。请自行准备目标仓库、分支和普通附件。新建任务时上传的附件只随本次执行发送。</p>' },
    { id: 'reference', title: '集成与开发', html: '<p>查看<a href="/docs/api">HTTP API</a>了解认证、权限与错误处理。准备修改源码或文档时，先看<a href="/docs/development">开发与贡献</a>。项目采用 MIT 许可证。</p>' }
  ] },
  { slug: 'quickstart', group: '开始使用', title: '快速开始', description: '用现有工作台连接一台开发机，让 Agent 阅读仓库的 README，并在任务中心核对回答。无需配置 Jira 或分配模型。', sections: [
    { id: 'account', title: '1. 登录工作台', html: '<p>打开<a href="/tasks">工作台</a>。首次使用时选择「首次使用？注册个人账号」，填写用户名、显示名称和 12–128 位密码。实例已配置 Google 登录时，也可以使用 Google 账号。</p>' +
      '<p>如果想自己运行工作台，先按<a href="/docs/self-hosting#install">自托管指南</a>启动服务，再从自己部署的地址进入。以下步骤都在同一个工作台上完成。</p>' },
    { id: 'workspace', title: '确认任务归属', html: '<p>第一次试用建议留在个人空间。与同事协作时，打开<a href="/space">协作空间</a>，创建团队或接受邀请后再切换。设备和任务都与所选空间有关，切换不会搬迁已有数据。</p>' +
      '<p>团队已有可用设备，或个人设备已<a href="/docs/workspaces#devices">添加到团队</a>？确认目标项目可用后，直接<a href="#task">创建任务</a>。</p>' },
    { id: 'prepare', title: '2. 准备开发机', html: '<ol><li>选一个包含 <code>README.md</code> 的测试仓库，记下它在开发机上的绝对路径。</li><li>准备 Node.js 22.16+，在运行连接器的系统账号下安装并登录所需的 Agent。按<a href="/docs/devices#agents">运行说明</a>检查适配器。分支管理还需要 Git。</li><li>在终端检查 Node.js 和连接器版本。首次下载需要访问 npm registry。</li></ol>' +
      code('node --version\nnpx --yes agent-workbench-connector@latest --version') +
      note('默认工作目录是用户主目录，连接器允许远程执行并同步历史会话正文和图片。接入前，请按<a href="/docs/devices#config">连接器配置</a>限定工作目录和历史范围，或关闭正文同步。') },
    { id: 'connect', title: '3. 连接设备', html: '<p>从开发机可访问的工作台地址打开<a href="/devices">设备与 Agent</a>，点击「连接设备」。跨设备时使用 HTTPS，回环地址仅用于同机调试。</p>' +
      table(['部署模式', '适用环境', '什么时候需要重新接入'], [
        ['macOS 常驻（默认）', '登录 Mac 桌面后自动上线并续期。', '连续 30 天未续期或授权被撤销。'],
        ['普通后台', 'macOS、Linux 或 Windows PowerShell，适合临时使用。', '进程退出、电脑重启或 24 小时会话到期。']
      ]) +
      '<ol><li>选好模式，点击「生成并复制部署命令」。命令含一次性令牌，最长有效 10 分钟。重新生成会让旧命令失效，请勿转发或提交到仓库。</li><li>在开发机终端运行命令，记下日志位置和停止方式。复制命令后还需要实际运行。</li><li>回到设备页，确认设备显示在线，展开详情检查可用 Agent 和执行项目。缺少项目时先<a href="/docs/troubleshooting#offline">检查设备与认证</a>。</li></ol>' },
    { id: 'task', title: '4. 创建并发送任务', html: '<p>打开<a href="/tasks/new">新建任务</a>，选择刚才的设备、Agent 和项目。确认工作目录指向测试仓库，并核对分支。输入以下内容，点击发送箭头。</p>' +
      code('请阅读仓库根目录的 README.md，只做分析，不修改文件。\n用一句话概括项目用途，列出文档中的启动和测试命令。\n标注对应的小节标题；没有写明的内容请注明“未说明”。', '任务示例') +
      '<p>选好项目后发送会提交执行。提示中的限制不能替代设备上的权限控制。从 Jira 缺陷生成任务则需要另行启动执行。</p>' },
    { id: 'review', title: '5. 核对回答并完成任务', html: '<p>在<a href="/tasks">任务中心</a>查看本轮输出。如果 Agent 提问或申请权限，先确认操作范围。进入「待验收」后，对照仓库里的 README 核对命令和章节，符合要求再点「标记任务完成」。需要补充时，可以<a href="/docs/sessions#continue">继续会话</a>。</p>' +
      note('如果显示「结果待核对」，指令可能已经送达。先<a href="/docs/troubleshooting#unknown">核对原执行</a>，不要重复发送或另开会话重试。') }
  ] },
  { slug: 'workspaces', group: '使用指南', title: '团队协作空间', description: '邀请同事加入团队，决定哪些开发机可供使用，再按目标选择共享任务、分工交接或群组讨论。', sections: [
    { id: 'overview', title: '个人工作与团队协作', html: '<p>在<a href="/space">协作空间</a>查看已加入的团队和收到的邀请。新团队有独立的任务、会话、设备和配置。加入团队不会自动共享个人数据。</p>' +
      '<p>通过侧栏的空间选择器切换团队，手机上点导航栏左侧的空间图标。只有当前标签页重新加载，其他标签页保留各自的空间。创建任务、生成部署命令前，先核对空间名称。</p>' +
      '<ul><li>同事接手一项已有工作，使用<a href="#work">共享任务</a>。</li><li>多台开发机分别改动不同仓库，使用<a href="#collaborations">协作任务</a>。</li><li>和同事聊天、随时 @Agent 执行任务，使用<a href="#chats">群组聊天室</a>。</li></ul>' },
    { id: 'create', title: '创建并进入团队', html: '<ol><li>登录个人账号，打开“协作空间 → 创建团队空间”。</li><li>输入 1–80 个字符的空间名称，点击“创建并进入”。</li><li>确认页面顶部显示新团队名称，再邀请同事、添加设备或配置数据源。</li></ol><p>创建者成为所有者，每个账号最多创建 20 个团队空间。原有空间的数据和权限不变。</p>' },
    { id: 'invitations', title: '邀请、接受与撤销', html: '<ol><li>同事先注册账号，将登录用户名提供给邀请人。</li><li>所有者或管理员进入团队的“成员”页，填写“账号用户名”，选择角色，点击“邀请成员”。</li><li>同事登录后打开“协作空间”，在“邀请你一起协作”下点击“接受邀请”，再从空间列表或侧栏进入团队。</li></ol>' +
      note('站内邀请有效期为 7 天，不发送邮件。已有相同角色的有效邀请会复用。要改角色，先在“待接受邀请”中撤销，再重新邀请。') +
      '<p>所有者可以邀请管理员、成员和只读成员。管理员只能邀请成员或只读成员。要增加所有者，由现任所有者在对方加入后调整角色。</p>' },
    { id: 'roles', title: '成员角色与访问权限', html: table(['角色', '可执行的工作', '成员管理范围'], [
      ['所有者（owner）', '创建和执行任务、管理配置和分配规则、查看审计记录。', '管理全部角色，至少保留一位启用的所有者。'],
      ['管理员（admin）', '与所有者有相同的任务、配置和审计权限。', '仅管理成员和只读成员。'],
      ['成员（operator）', '创建和执行任务、共享自己的设备、发起讨论。', '可查看成员列表，不能邀请或修改成员。'],
      ['只读成员（viewer）', '查看共享任务、会话和讨论记录。', '可查看成员列表，不能执行任务或修改配置。']
    ]) + '<p>在“成员”页调整角色或停用成员。多人同时修改遇到版本冲突时，刷新并核对最新状态后再操作。</p><p>停用会撤销该成员的团队登录会话，个人账号及团队历史记录保留。重新启用后需再次进入团队，旧令牌仍然失效。</p>' },
    { id: 'work', title: '共享任务与最近活动', html: '<p>“概览”显示共享任务、进行中、已完成和团队成员的数量。按标题搜索，或从“最近活动”打开任务。接手前查看任务上下文、上一次执行与待办，再按<a href="/docs/tasks#states">任务状态</a>处理。</p><p>已有 Agent 对话可<a href="/docs/sessions#history">关联到任务</a>，供同一团队的成员查阅。切换空间不会移动任务或会话。</p>' },
    { id: 'devices', title: '在团队空间添加设备', html: '<ul><li><strong>已有个人设备</strong>　进入目标团队，打开<a href="/devices">设备与 Agent</a>，点击“添加我的设备 → 添加到团队”。个人空间仍可使用原连接，个人会话历史留在原空间。</li><li><strong>首次直接接入团队</strong>　在团队中通过“连接设备”生成命令。先确认<a href="/docs/sessions#privacy">历史同步范围</a>，直接同步到团队的会话内容对团队成员可见。</li></ul>' +
      '<p>所有者、管理员和成员均可添加自己的设备。共享后，有执行权限的成员能使用该设备公布的 Agent 和项目。设备所有者可在原入口“停止共享”，如有排队、执行中或待核对的工作，先处理原任务。</p>' },
    { id: 'collaborations', title: '多台设备分工完成同一任务', html: '<p>例如，客户要在客户端查看订单，接口和页面分别由两台开发机维护。先将两台设备接入团队，各自把执行项目的工作目录设为源码目录。看到“需升级连接器”时，先<a href="/docs/devices#lifecycle">升级并重启连接器</a>。</p>' +
      '<ol><li>打开“协作任务 → 新建协作任务”，填写共同目标，创建 2–6 个分工。给服务端和客户端分别选择设备、Agent、项目并写明职责。</li><li>在服务端点击“启动分工 → 确认启动”。没有依赖的分工可以同时开始。</li><li>展开服务端已完成的结果，点击“整理为交接文档”。核对 Markdown 正文，只保留接口路径、字段、错误码和示例。选择客户端作为接收分工，点击“发布文档”。也可直接编写文档。</li><li>客户端点击“启动分工”或“启动下一轮”，勾选刚发布的文档，再确认启动。所选正文随本轮指令发送，源码留在原设备。联调结果可以用同样的方式回传。</li></ol>' +
      '<p>全部成员可读交接文档，接收分工决定哪个 Agent 可以在执行时选用它。发布后不会自动启动下一轮。每个分工有独立任务，后续轮次接续该分工的原会话。点“查看执行”处理提问、授权或核对结果。接口见<a href="/docs/api#collaborations">协作任务 API</a>。</p>' },
    { id: 'chats', title: '群组聊天室', html:
      '<ol><li>在团队空间打开“群组聊天室”，点“新增聊天室”。工作台立即打开新房间并复制链接。浏览器阻止复制时，可以手动复制页面显示的链接，或再点“复制链接”。</li>' +
      '<li>把链接发给同一团队的同事。对方若在其他空间，登录后点“切换并进入聊天室”。链接不授予团队权限。只读成员可查看记录和下载附件，不能发消息或上传文件。</li>' +
      '<li>直接发消息和同事聊天，无需先连接设备。要让 Agent 执行任务，点“添加 Agent”，选择执行目标，确认显示名称、工作目录和可选职责，再点“加入聊天室”。每个房间最多 6 位 Agent，显示名称不能重复。</li>' +
      '<li>点击输入框上方的“@名称”，或手动输入 <code>@</code> 和完整显示名称，用空格或中文逗号等标点与前后文字隔开。例如，<code>@开发 修复日期筛选并补测试，@评审 检查改动和边界情况</code>。核对执行目标和目录后点“发送”。</li></ol>' +
      note('默认只有成员点名的 Agent 会执行任务，可能修改文件或运行命令。远端项目范围外的目录须通过“选择目录”在目标设备确认，仅选择目录的成员可发起该 Agent 的任务。') +
      '<p>点“添加文件”（手机上的回形针），也可将文件拖到输入区或直接粘贴截图。可以单独发文件，点击消息中的文件即可下载。点本房间内成员或 Agent 附件旁的“引用”可直接加入待发送区，无需下载再上传。每条消息上传和引用合计最多 10 个文件，单个不超过 5 MB，合计不超过 10 MB。</p>' +
      '<p>收到报告后点“引用”，在附件下选择“交给 @评审”，补充“核对报告中的修复建议”并发送。浏览器只提交引用文件的 ID。远端连接器需支持附件。</p>' +
      '<p><strong>让 Agent 互相 @</strong>　输入 <code>@开发 生成报告并请评审核对</code>，勾选“允许 Agent 互相 @”，核对本轮名单后发送。开发可在最终回复的末行单独写 <code>@评审 请检查报告</code>，评审也能用 <code>@开发 请修订报告</code> 邀请开发继续处理。名称和请求用空格或冒号分隔。正文中的普通提及和代码块不会触发任务。</p>' +
      '<p>每次只邀请一位，携带成员原消息的附件和邀请方本次交付的文件。已排队的目标沿用原任务。每个方向限一次，每轮最多 6 次邀请。后加入的 Agent 不在授权名单内，下一轮默认关闭。</p>' +
      '<p>每个新发起的聊天室任务会在工作目录下创建独立的 <code>.agentflow-delivery-*</code> 目录。Agent 按提示将成品副本放入其中，任务成功后系统自动将文件附在回复中。仅支持目录顶层的普通文件，数量和大小限制同上。隐藏文件、链接和子目录不受支持，整个目录请先打包。系统保留执行设备上的副本，清理空交付目录，不会根据回复中的路径读取文件。若回复提示“文件回传”异常，请按提示核对，旧版远端连接器需升级并重启。</p>' +
      '<p>成员直接点名的 Agent 按首次提及顺序执行，每位使用独立会话，可以参考先前的聊天记录和本轮已完成的回复。未匹配任何 Agent 的消息只用于聊天，执行期间的新消息不会影响当前任务。升级后保留原有记录，进行中的旧轮次仍按原规则讨论。</p>' +
      '<p>Agent 回复支持 Markdown 标题、列表、表格和代码块。HTTP(S) 链接可以打开，<code>./</code>、<code>../</code> 开头的项目路径请在执行设备上查看。自动滚动遇到超过一屏的回复时会停在回复开头，点“回到底部”可继续跟随新消息。</p>' +
      '<p>点击“停止执行”会取消本轮后续任务，并尝试停止当前执行。任务未结束或结果不明时，先点“查看执行”核对，再发起新任务。接口见<a href="/docs/api#chats">群组聊天室 API</a>。</p>' },
    { id: 'account', title: '账号安全与空间边界', html: '<p>每人用自己的账号登录。修改密码请切回个人空间，打开“设置 → 我的账号”。修改后个人和关联团队的登录会话都会失效，需要重新登录。团队管理员不能代改个人密码。</p><p>目前按团队共享，暂不支持独立项目分组、项目级共享权限或跨空间迁移。接入其他系统见<a href="/docs/api#workspaces">工作空间 API</a>。加入失败或看不到设备时，参见<a href="/docs/troubleshooting#workspaces">协作空间故障排查</a>。</p>' }
  ] },
  { slug: 'tasks', group: '使用指南', title: '任务与执行', description: '从需求或 Jira 缺陷创建任务，确认 Agent 在哪里工作，处理执行中的提问并验收结果。', sections: [
    { id: 'create', title: '从目标或缺陷开始', html: '<p>提交前先核对当前空间和执行位置。两个入口的启动时机不同。</p>' +
      table(['入口', '提交后会发生什么'], [
        ['新建任务', '已选执行项目时，发送会创建任务并提交给 Agent。所选设备离线时，执行会排队。没有可用项目时，仍可先创建任务。'],
        ['缺陷工作台 → 生成任务', '只生成任务，不启动 Agent。再次生成会打开已有任务。任务上下文保留编号、描述及附件链接。有复现步骤、预期或实际结果时也会带入。']
      ]) +
      '<p>打开<a href="/tasks/new">新建任务</a>，写清目标和验收条件。检查设备、Agent、项目、工作目录和 Git 分支，按需调整模型与思考强度。点击发送或按 ⌘ / Ctrl + Enter。遇到“任务已创建，但 Agent 启动失败”或“启动结果待核对”，请检查原任务的执行记录和目标设备，避免重复提交。</p>' +
      '<p>要接着处理已有任务（包括<a href="/docs/jira#sync">从缺陷生成的任务</a>），在<a href="/tasks">任务中心</a>点击“继续任务”直接进入会话页。打开页面不会自动执行。</p>' +
      '<ul><li>已有会话时，页面显示最近更新的关联会话，远端只显示已同步内容。支持续聊时，发送消息即可继续原对话。其他会话可从“活动记录”打开。要换 Agent，选择<a href="/docs/sessions#continue">“带上下文新开会话”</a>。</li><li>还没有会话时，核对任务正文，选择执行位置和工作目录，按需补充指令。点击发送后在原任务下执行。</li></ul>' },
    { id: 'composer', title: '目标、计划模式与附件', html: '<p>在新建任务输入框左下角点“＋”。</p><ul><li><strong>目标</strong>　填写完成条件，例如“订单为空时显示空状态，已有订单仍可打开详情”。</li><li><strong>计划模式</strong>　要求 Agent 先给出计划，等你确认后再实施。可与目标同时开启，发送前可分别关闭。</li><li><strong>添加文件</strong>　最多 10 个，单个不超过 5 MB，合计不超过 10 MB。附件只用于本次执行。远端需支持附件的连接器，下载后校验大小和 SHA-256，校验失败不会启动 Agent。</li></ul>' +
      note('目标和计划要求写入任务正文，通过提示词传递。它们不会切换 Agent 的原生模式、限制文件写入或启动自动循环。') +
      '<p>支持语音识别的浏览器可在 HTTPS 或 localhost 下授权麦克风。停止录音后先检查草稿，再手动发送。按 Esc 可取消。工作台不保存音频，浏览器可能使用厂商的在线识别服务。</p>' },
    { id: 'context', title: '写好下一轮需要的上下文', html: '<p>展开“任务上下文”查看当前记录。点击“编辑任务”更新 Markdown 正文。以下是订单列表缺陷的示例，验收前请换成实际验证结果。</p>' +
      code('## 目标\n订单为空时显示“暂无订单”，已有订单仍可打开详情。\n\n## 约束\n保持订单查询接口和现有权限检查不变。\n\n## 结论\n已复现空列表报错。接口返回空数组，页面仍读取第一条订单。\n\n## 下一步\n补充空列表和单条订单测试，再验证详情跳转。\n\n## 文件与版本\n记录相关文件路径、提交号和测试报告链接。', 'Markdown') },
    { id: 'states', title: '跟踪状态与人工处理', html: '<p>任务列表支持关键词和状态组合筛选。“待处理”包括等待输入、执行异常和待验收。“进行中”包括待接续和进行中。打开任务的“活动记录”查看每次执行的具体状态。</p>' +
      table(['看到的状态', '下一步'], [
        ['等待执行', '确认开发机在线。暂时不需要执行时，点“取消等待”。'],
        ['等待输入', '点“处理待办”，核对请求后答复问题或处理授权。'],
        ['执行异常', '检查失败原因、执行输出和设备日志。如果结果待核对，先核实原执行。'],
        ['待验收', '对照目标检查代码差异和测试结果。通过后点“标记任务完成”，仍有问题则点“继续任务”，在会话中说明需要调整的地方。']
      ]) +
      note('“结果待核对”表示指令可能已经提交。请在目标设备检查 Agent 与代码变化。原生 Codex 可在原任务核对执行结果，ACP 由管理员人工核对。<a href="/docs/troubleshooting#unknown">核实前不要重复发送</a>。') },
    { id: 'git', title: '工作目录与 Git 分支', html: '<p>在新建任务或带上下文新开会话时，先确认目标设备上的工作目录。远端项目目录及其子目录可以直接使用。范围外的路径需通过“选择目录”在目标设备上授权，常用目录记录本身不授予权限。</p>' +
      '<p>打开“Git 分支”核对当前分支和未提交改动。选择已有分支可切换，输入新名称后点击“创建并切换”。恢复上次运行配置不会自动切换分支。</p>' +
      '<p>远端设备有排队、执行中或待核对的任务时，暂不能创建或切换分支。出现冲突时不会强制覆盖未提交文件。详见<a href="/docs/troubleshooting#directory">目录与分支排查</a>。</p>' },
    { id: 'sharing', title: '在团队中推进任务', html: '<p>同一团队的成员可以查看任务进展。有执行权限的成员可以更新上下文或接手工作。若保存时发生版本冲突，先刷新并对照同事的修改，再提交。</p><p>要让多台设备分别完成后端和客户端工作，使用<a href="/docs/workspaces#collaborations">协作任务</a>。在任务中心点“查看协作任务”，回到分工面板启动下一轮。</p>' }
  ] },
  { slug: 'devices', group: '使用指南', title: '设备与 Agent', description: '将有源码和 Agent 的开发机接入工作台，检查执行项目，按需限制历史同步范围。', sections: [
    { id: 'network', title: '开发机如何连接工作台', html: '<div class="flow-diagram"><span>浏览器 / 手机</span><b>→</b><span>工作台服务</span><b>←</b><span>开发机连接器 → Agent</span></div><p>浏览器和开发机都要能访问工作台。连接器主动发起 HTTP 和 WebSocket 连接，开发机无需开放入站端口。跨设备时，先用开发机可访问的 HTTPS 地址打开网页，再生成命令。HTTP 只适用于本机回环地址。</p>' +
      '<p>“本机”指运行工作台服务的机器。自托管时若已在同一台机器上配置本地执行，可以直接选择本机 Agent。关闭本地执行的服务器不会显示为执行目标。</p>' },
    { id: 'workspace', title: '先确认空间与共享范围', html: '<p>生成命令时所在的空间决定新设备的归属。已有个人设备可在目标团队的“设备与 Agent → 添加我的设备”中<a href="/docs/workspaces#devices">添加到团队</a>，无需再部署连接器。该团队有执行权限的成员可以使用公布的项目，原有个人历史仍留在个人空间。</p>' +
      note('连接器默认允许远程执行，工作目录为当前用户主目录，扫描所有工作区并同步历史摘要、正文和图片预览。直接接入团队前，先确认哪些内容适合对成员公开。需要限制范围时，先设置<a href="#config">连接器环境变量</a>。') },
    { id: 'connect', title: '连接开发机并验证上线', html: '<ol><li>在开发机安装 Node.js 22.16+ 和所需的 Agent。用运行连接器的系统用户完成 Agent 登录。管理分支还需要 Git。</li><li>在<a href="/devices">设备与 Agent</a>点击“连接设备”，按下表选择部署模式。</li><li>点击“生成并复制部署命令”，在开发机终端运行。命令含一次性令牌，最长有效 10 分钟，重新生成会使该登录会话的旧命令失效。请勿分享命令或截图。</li><li>回到设备页，确认卡片显示“在线”，展开“设备详情”核对 Agent 和执行项目。点击“新建远端任务”可预选这台设备。</li></ol>' +
      table(['模式', '何时使用', '何时需要重新接入'], [
        ['macOS 常驻（默认）', '登录 macOS 桌面后运行。此后登录自动上线，设备会话自动续期。', '连续 30 天未续期或授权失效。'],
        ['普通后台', '适用于 macOS、Linux、Windows PowerShell，也适合临时接入。上线后可关闭终端。', '进程退出、电脑重启或 24 小时设备会话到期。']
      ]) +
      '<p>两种模式均可用于 Google 登录账号，首次安装需要访问 npm 软件源。若设备在线却只显示“仅同步”，请检查下方的 Agent 配置和执行开关。</p>' },
    { id: 'window', title: '在手机上查看电脑窗口', html: '<ol><li>手机登录同一账号的个人空间，打开<a href="/devices">设备</a>，在目标电脑的“窗口投屏”里点“查看 Codex”或其他 Agent。无需先创建任务。</li>' +
      '<li>首次查看点“请求电脑授权”，在 Mac 上确认并选择一个应用窗口。需要 macOS 14+、Xcode 命令行工具和支持窗口请求的执行连接器。授权后电脑无需打开浏览器。</li>' +
      '<li>在手机上切换 Agent、全屏或放大后拖动阅读。“会话 → 远程模式”会优先显示会话专属窗口，其次显示该电脑和 Agent 的默认窗口。</li></ol>' +
      '<p>在 Windows、Linux 或旧版连接器上，用目标电脑打开“窗口投屏 → 用这台电脑的浏览器共享”，选择窗口并保持标签页打开。直连失败时，新版浏览器会改用加密中继。</p>' +
      note('共享窗口内的全部内容都能被同一账号看到。只传画面，授权最长一小时。关闭查看会停止传输。要结束授权，请点“停止电脑共享”、Mac 菜单栏的“窗口共享”或电脑浏览器的“正在共享”。') },
    { id: 'agents', title: '检查 Agent 安装与登录', html: '<p>默认探测 Codex 和 Claude Code。要增加 Pi 和 DeepSeek Harness，请先在开发机安装、登录所需工具，在“连接设备 → 额外启用 Agent”勾选后生成部署命令。勾选项会通过 <code>--acp-agents</code> 追加到已有列表。也可在运行部署命令的同一终端设置下列变量，配置文件模式直接写入 <code>ACP_AGENTS=pi,deepseekharness</code>。</p>' +
      code('export ACP_AGENTS=pi,deepseekharness') +
      code("$env:ACP_AGENTS = 'pi,deepseekharness'", 'powershell') +
      table(['Agent', 'ID', '默认命令', '可执行文件路径覆盖'], acpPresets.map(({ id, name, command, args }) => [
        name, `<code>${id}</code>`, `<code>${[command, ...args].join(' ')}</code>`, `<code>ACP_${id.toUpperCase()}_EXECUTABLE</code>`
      ])) +
      '<p>连接器不附带这些程序。<a href="https://github.com/svkozak/pi-acp">Pi 适配器</a>还需能从 <code>PATH</code> 找到 <code>pi</code>。请确认 <code>dsh</code> 指向支持 ACP 的 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a>。调整配置后重启连接器，macOS 常驻服务需重新部署。刷新页面后在“设备详情”核对可执行项目。</p>' +
      '<p>单个预设可用 <code>ACP_PI_ENABLED=true</code> 或指定程序路径启用，设为 <code>false</code> 可单独禁用。参数用 JSON 字符串数组整体替换，例如 <code>ACP_DEEPSEEKHARNESS_ARGS=["--profile","acp"]</code>。常驻服务会保存启动参数，请勿写入密钥。<code>ACP_ENABLED=false</code> 关闭所有 ACP 适配器，Codex 仍可使用原生通道。</p>' +
      '<p>共享设备会将新增执行项目提供给有权限的团队成员。工作台保存任务消息和输出，启用预设不会导入对应 Agent 的外部历史。遇到 <code>Authentication required</code>，请用启动连接器的系统用户在目标设备完成认证。模型和续聊能力以 Agent 实际提供的选项为准。详见<a href="/docs/troubleshooting#offline">设备与 Agent 排查</a>。</p>' },
    { id: 'config', title: '连接器配置', html: '<p>网页生成的命令会使用启动终端里的工作目录和同步设置。例如，在 macOS 或 Linux 上，先进入需要执行的仓库，在同一个终端运行以下两行，再粘贴网页生成的命令。</p>' +
      code('export CODEX_WORKSPACE_DIR="$PWD"\nexport IDE_HISTORY_SCOPE=workspace') +
      table(['配置', '用途'], [
        ['<code>CODEX_WORKSPACE_DIR</code>', '默认工作目录。建议填写仓库绝对路径。'],
        ['<code>IDE_HISTORY_SCOPE=workspace</code>', '只扫描工作目录及子目录内的会话。单独指定工作目录不会收窄历史范围。'],
        ['<code>WORKBENCH_SYNC_EXCERPTS=false</code>', '关闭摘要、结构化历史正文和图片预览同步。会话标题、目录等元数据仍会上传。'],
        ['<code>WORKBENCH_EXECUTE_CODEX=false</code>', '关闭远端 Agent 执行，仅同步历史。配置文件模式下可加 --once 单次同步。'],
        ['<code>WORKBENCH_WINDOW_SHARING=false</code>', '关闭 Mac 执行连接器的窗口授权请求。'],
        ['<code>WORKBENCH_DEVICE_NAME</code>', '设备显示名，默认为主机名。'],
        ['<code>WORKBENCH_DEVICE_DIR</code>', '可选状态目录，绑定工作台地址、空间与账号。迁移时使用原目录的绝对路径。']
      ]) +
      '<p>也可用配置文件前台运行。在仅自己可读的 <code>agent.env</code> 中填写 <code>WORKBENCH_URL</code>、个人账号的 <code>WORKBENCH_USERNAME</code> 与 <code>WORKBENCH_PASSWORD</code>，或用 <code>WORKBENCH_TOKEN</code> 代替账号密码。不要提交该文件。</p>' +
      code('pnpm add -g agent-workbench-connector\nagent-workbench-connector --env-file ./agent.env') +
      '<p>配置文件方式用 Ctrl+C 停止。网页命令中的 <code>--connect</code> 不能与 <code>--env-file</code> 或 <code>--once</code> 混用。</p>' },
    { id: 'lifecycle', title: '查状态、停止与升级', html: '<p>在开发机上运行以下命令，查找后台或常驻连接的标识和日志路径。</p>' +
      code('npx --yes agent-workbench-connector@latest --status') +
      '<p>要停止连接，将下方命令中的连接标识替换为实际值。停止常驻连接还会移除登录启动项。删除网页中的设备卡片只会隐藏它，连接、任务和历史会话仍保留。</p>' +
      code('npx --yes agent-workbench-connector@latest --stop "连接标识"') +
      '<ul><li><strong>短暂断线</strong>　地址和授权仍有效时，运行中的连接器会自动重连并补报状态，不会重复发送 Agent 指令。进程退出或授权过期时，重新生成命令。普通后台模式可追加 <code>--foreground</code> 查看前台输出。</li>' +
      '<li><strong>重新部署 macOS 常驻连接</strong>　确认没有任务正在执行，再生成并运行新的常驻命令。工作台地址、空间、账号和状态目录都相同时，连接器会自动停用旧常驻连接，使用新授权和本次终端设置，保留设备标识和执行记录。</li>' +
      '<li><strong>升级或迁移</strong>　先更新工作台。切换模式、迁移设备或重启普通后台时，请先手动停止旧连接。独立包默认在 <code>~/.workflow-data/devices/</code> 下按服务、空间和账号保存状态。保留原状态目录，避免两个进程同时处理同一设备。</li></ul>' }
  ] },
  { slug: 'jira', group: '使用指南', title: 'Jira 与智能分配', description: '按 JQL 同步 Jira Cloud 问题，从缺陷生成任务。需要分配经办人时，再配置候选人和模型。', sections: [
    { id: 'credentials', title: '为当前空间配置 Jira', html: '<p>Jira 地址、JQL 和凭据由工作台部署者在服务端环境文件中配置。“设置 → 对接配置”显示配置状态，可用于管理同步和智能分配。</p>' +
      '<ol><li>登录后切换到目标空间，打开浏览器开发者工具的“网络”面板并刷新页面。从 <code>GET /api/bootstrap</code> 响应读取 <code>tenant.id</code>。个人和团队空间的 ID 不同。</li><li>将下方示例写入服务端的 <code>.workflow-data/tenants/&lt;空间ID&gt;.env</code>，替换站点、账号、令牌和项目。设置了 <code>TENANT_ENV_DIR</code> 时，使用该目录。根目录 <code>.env</code> 中的 Jira 配置只供 <code>default</code> 租户使用。</li><li>限制文件访问权限，重启工作台服务。回到目标空间查看<a href="/settings/config">对接配置</a>，再通过实际拉取验证凭据。</li></ol>' +
      code('ISSUE_PROVIDER=jira\nJIRA_BASE_URL=https://your-team.atlassian.net\nJIRA_EMAIL=you@example.com\nJIRA_API_TOKEN=replace-with-your-token\nJIRA_JQL=project = DEMO', 'dotenv') +
      '<p>使用 OAuth 时可填写 <code>JIRA_ACCESS_TOKEN</code>。它会优先于邮箱与 API Token。网关地址和站点地址不同时，用 <code>JIRA_SITE_URL</code> 指定问题链接的站点。凭据保留在服务端。</p>' +
      note('JQL 只写筛选条件，例如 <code>project = DEMO AND assignee = currentUser()</code>。经办人筛选也在 JQL 中完成，排序和增量时间条件由适配器添加。不要写 <code>ORDER BY</code>。') },
    { id: 'sync', title: '同步并创建任务', html: '<ol><li>在<a href="/workbench">缺陷工作台</a>点击“立即拉取”。首次验证时建议使用范围较小的 JQL，保持自动分配关闭。</li><li>按编号、标题或经办人搜索问题。打开详情，核对描述及附件后点击“生成任务”。</li><li>检查任务正文中的缺陷信息和附件链接，补充必要的复现步骤和验收标准。重复生成会打开原任务。点击<a href="/docs/tasks#create">“继续任务”</a>进入会话页，确认执行位置后再发送。</li></ol>' +
      '<p>需要定时拉取时，在“设置 → 对接配置 → 定时同步”保存轮询间隔（1–240 分钟）并开启同步。服务重启后定时同步默认关闭。</p>' },
    { id: 'assignment', title: '从分配建议到写回 Jira', html: '<ol><li>打开<a href="/settings/assignment">分配规则</a>，填写候选人的姓名和职责。Jira Cloud 使用 <code>accountId</code> 分配经办人，请将该值填入“员工号”。</li><li>打开“设置 → 对接配置 → 高级配置”，添加 OpenAI Base URL、API Key、超时和模型 ID。一个地址可以绑定多个模型，每个模型 ID 只能绑定一个地址。可选中模型“测试连接”。</li><li>回到“智能分配”，选择 AI 分配模型，勾选“开启 AI 分配建议”，点击“保存配置”。同步后检查待处理、处理中的问题，也可在详情点击“刷新建议”。</li></ol>' +
      table(['操作', '对 Jira 的影响'], [
        ['刷新建议', '调用模型，更新建议与理由，不修改 Jira 经办人。'],
        ['分配给某人 / 一键分配', '手动写回单条或批量可用建议，即使自动分配已关闭也会修改 Jira。'],
        ['开启自动分配', '定时同步只处理本轮新增或影响建议的内容有变化的问题。自动写回前再次检查 Jira 版本、处理状态和经办人，已有经办人时跳过。']
      ]) +
      '<p>生成建议时会向所选模型服务发送问题信息和候选人员职责。测试连接也可能产生模型用量。自托管可在对应空间的环境文件中设置初始值，已保存的页面配置优先。</p>' +
      code('ENABLE_AI_ASSIGNMENT=true\nENABLE_AUTO_ASSIGNMENT=false\nAI_ASSIGNMENT_MODEL=your-model-id\nOPENAI_API_KEY=replace-with-your-key\nOPENAI_BASE_URL=https://api.openai.com/v1', 'dotenv') },
    { id: 'limits', title: '同步限制与失败处理', html: table(['参数', '默认值', '最大值'], [
      ['<code>JIRA_PAGE_SIZE</code>', '每页 100 条', '100 条'],
      ['<code>JIRA_MAX_PAGES</code>', '50 页', '1000 页'],
      ['<code>JIRA_TIMEOUT_MS</code>', '30000 毫秒', '120000 毫秒']
    ]) + '<p>超过页数上限或分页游标异常时，本次同步不会保存。先缩小 JQL 范围或调整页数上限。认证失败时，按<a href="/docs/troubleshooting#jira">排查步骤</a>核对生效的令牌、目标空间配置和项目权限。管理员也可用 <code>GET /api/issues/diagnostics</code> 验证认证与 JQL 查询。</p>' }
  ] },
  { slug: 'sessions', group: '使用指南', title: '会话与上下文交接', description: '在原会话继续工作，换设备或 Agent 时带着上下文新开会话，或只把任务资料交给同事。', sections: [
    { id: 'history', title: '阅读与关联会话', html: '<p>在<a href="/history">历史会话</a>按设备、Agent 和项目筛选本地及远端记录。Pi、DeepSeek Harness 等新增 Agent 的直接执行仅展示工作台记录的消息和输出，可带上下文新开会话。点“刷新会话”可同时更新列表和当前正文。</p>' +
      '<p>详情先展示最近 10 轮问答。向上滚动或点击顶部按钮，每次再读取 10 轮。一轮包含用户提问及下一次提问前的回复、公开进展和工具记录。远端正文和图片以实际同步范围为准。</p>' +
      '<p>需要将旧记录放入任务时间线时，在<a href="/inbox">未归属会话</a>中找到该会话，选择已有任务并点“关联任务”，或点“用此会话创建任务”。仅关联已有任务不会提交新的 Agent 指令。</p>' },
    { id: 'continue', title: '选择续聊、新开或手动交接', html: table(['需求', '从哪里操作', '结果'], [
      ['继续原来的对话', '历史会话 → 当前会话', '在来源设备的原会话发送消息。需支持会话恢复。'],
      ['换 Agent 或开发机', '历史会话 → 带上下文新开会话', '创建独立会话，首次发送时传入来源上下文。'],
      ['转交资料、尝试另一方案', '任务中心 → 转交 / 分支', '准备交接包，可创建关联分支任务，不自动执行指令。']
    ]) +
      '<p>支持续聊的外部 Codex 会话需要保留原记录及工作目录。已归档的记录请先在客户端取消归档。远端还需启用执行，并在“设备详情”确认支持 Codex 原会话续聊。外部 Claude Code 历史目前不能原地续聊，工作台创建的会话以 Agent 的恢复能力为准。</p>' +
      note('原会话被占用或恢复失败时，先核对原设备的状态。工作台会保留错误，不会自动切换通道或创建替代会话。若显示“由客户端执行”，请在客户端处理提问和授权。') },
    { id: 'transfer', title: '跨设备交接', html: '<ol><li>在目标开发机准备同一代码仓库，核对提交、分支和所需的普通附件。保持来源与目标连接器在线，目标需有可执行项目。</li><li>打开来源会话，点击“带上下文新开会话”。选择目标设备、Agent 和项目，明确填写目标机器上的工作目录，或点“选择目录”并在目标设备确认。</li><li>检查模型和思考强度。填写首条消息后点击“创建并发送”。也可留空点击“创建会话”，等首次发送时再启动原生 Agent 会话。</li><li>在新会话展开继承上下文，核对来源、任务目标和最近要求。看到“上下文已准备”表示文件可用，仍需结合 Agent 回复确认它读到了哪些内容。</li></ol>' +
      '<p>来源会话已归属普通任务时，新会话也归入该任务。来源没有任务时会新建任务。从协作分工另开会话会创建独立任务。若要继续原分工，请回到<a href="/docs/workspaces#collaborations">协作任务</a>启动下一轮。</p>' +
      '<p>跨设备时，来源设备冻结记录，工作台传递 v4 清单和去重后的原始图片对象，兼容旧版 v3 连接器。目标设备还原原始编码并校验完整性后生成交接文件。上下文包含可用的用户消息、助手公开回复、工具记录和附件引用，不包含代码仓库、普通附件文件、隐藏推理或原会话的工具授权。集成见<a href="/docs/api#history-api">历史会话 API</a>。</p>' },
    { id: 'handoff', title: '手动转交、另开分支与引用', html: '<p>在普通任务的“转交 / 分支”中选择目标设备、Agent 和操作方式，预览任务正文，再填写交接指令。按需附上会话来源及已同步片段。</p>' +
      '<ul><li><strong>接着做</strong>　原会话先停止或完成当前步骤。目标方开始工作并同步后，关联实际接续的新会话。</li><li><strong>另开分支</strong>　保留原任务，创建关联的分支任务。不会创建或切换 Git 分支。</li><li><strong>引用信息</strong>　选择目标位置上的已有会话，仅传递信息，保留原任务状态。</li></ul>' +
      '<p>“已接收”表示交接包已经送达。若已有接续在等待处理，先核实原交接的结果。需要提交下一轮工作时，点击<a href="/docs/tasks#create">“继续任务”</a>进入会话页，再发送消息。</p>' },
    { id: 'privacy', title: '同步范围与数据边界', html: '<ul><li><strong>可见范围</strong>　直接接入团队的连接器会将同步记录提供给该团队成员。加入团队或共享个人设备不会自动迁移个人历史。</li><li><strong>历史同步</strong>　默认同步摘要、结构化正文和图片预览。设置 <code>WORKBENCH_SYNC_EXCERPTS=false</code> 后，下次同步会清除对应会话在服务端的正文预览和图片。标题、目录等元数据仍会同步。缩小扫描范围见<a href="/docs/devices#config">连接器配置</a>。</li><li><strong>图片限制</strong>　支持 PNG、JPEG、GIF 和 WebP。单张最多 12 MiB，每个会话合计最多 50 MiB、1000 张。新增和变化的记录按增量同步，未变化的旧图片不保证回填。</li><li><strong>模型摘要</strong>　本机配置 <code>OPENAI_API_KEY</code> 后，默认将选取的历史文本摘录发送给配置的模型服务整理。可用 <code>ENABLE_CONTEXT_SUMMARY=false</code> 关闭。远端连接器使用规则摘取。</li></ul>' +
      '<p>服务端还会保存执行消息和输出，目前没有端到端加密。请核对历史内容和 Agent 输出，尤其是其中的外部指令。缺少记录或无法续聊时，参见<a href="/docs/troubleshooting#history">历史会话排查</a>。</p>' }
  ] },
  { slug: 'self-hosting', group: '部署与集成', title: '自托管部署', description: '在本机启动工作台，验证数据库连接，再通过 HTTPS 接入其他开发机。', sections: [
    { id: 'requirements', title: '部署前准备', html: '<p>以下步骤适用于 macOS 或 Linux 的 Bash 终端。Node.js 在宿主机运行，Docker Compose 只启动带 pgvector 的 PostgreSQL 17。官网、文档、工作台和 API 共用一个 HTTP 服务。</p>' +
      '<ul><li>准备 Git、Node.js 22.16+、pnpm 10.33.2、Docker Compose、OpenSSL 和 curl。</li><li>确认本机端口 <code>15432</code>（数据库）和 <code>4173</code>（工作台）可用。</li><li>只想连接到已有工作台？直接按<a href="/docs/quickstart#connect">连接设备</a>操作，开发机无需部署数据库。</li></ul>' },
    { id: 'install', title: '1. 安装依赖并启动数据库', html: '<p>已有源码时直接进入仓库根目录，从安装依赖开始。</p>' +
      code('git clone https://github.com/Gausons/auto-workflow.git &&\ncd auto-workflow &&\npnpm install --frozen-lockfile') +
      '<p>首次使用仓库提供的数据库时，先生成管理员密码和应用密码。密码目录仅当前用户可访问，容器单独挂载密码文件，初始化时由容器内的 postgres 用户读取应用密码。</p>' +
      code('(\n  set -eu\n  umask 077\n  dir=.workflow-data/postgres-dev\n  mkdir -p "$dir"\n  chmod 700 "$dir"\n  for role in admin app; do\n    file="$dir/$role-password"\n    [ -f "$file" ] || openssl rand -hex 32 > "$file"\n    test -s "$file"\n  done\n  chmod 644 "$dir/app-password"\n  docker compose -f compose.postgres.yaml up -d --wait\n)') +
      '<p>容器开始接受连接后，检查应用账号能否登录、当前数据库是否已启用 <code>vector</code>。</p>' +
      code('docker compose -f compose.postgres.yaml exec -T postgres \\\n  psql -U postgres -d auto_workflow -Atc \\\n  "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = \'auto_workflow\' AND rolcanlogin),\n          EXISTS (SELECT 1 FROM pg_extension WHERE extname = \'vector\');"') +
      '<p>预期为 <code>t|t</code>，依次表示存在允许登录的应用账号和已安装的扩展。若返回 <code>f|f</code> 或启动失败，请先<a href="/docs/troubleshooting#postgres-init">排查数据库初始化</a>。</p>' +
      note('已有数据卷沿用原密码，改写密码文件不会重置数据库账号。请保留原文件和数据卷。') },
    { id: 'database', title: '2. 配置工作台', html: '<p>新环境可直接运行下面的命令。它从 <code>app-password</code> 读取密码并创建最小配置，已有 <code>.env</code> 时会拒绝覆盖。</p>' +
      code('(\n  set -euC\n  umask 077\n  app_password=$(cat .workflow-data/postgres-dev/app-password)\n  test -n "$app_password"\n  cat > .env <<EOF\nDATABASE_DRIVER=postgres\nPGHOST=127.0.0.1\nPGPORT=15432\nPGDATABASE=auto_workflow\nPGUSER=auto_workflow\nPGPASSWORD=$app_password\nHOST=127.0.0.1\nPORT=4173\nLOCAL_EXECUTION_ENABLED=false\nEOF\n)') +
      '<p>已有 <code>.env</code> 时逐项核对，将应用密码文件的实际内容填入 <code>PGPASSWORD</code>。接入自备 PostgreSQL 时改用实际地址、端口和应用账号，确保账号有权在目标 schema 中建表。即使关闭向量搜索，目标库也需要启用 <code>vector</code> 扩展。连接已有业务库前先备份，可设 <code>IMPORT_LEGACY_DATA=false</code> 跳过本机旧数据导入。</p>' +
      '<p>示例关闭了服务器上的 Agent 执行，所有空间都通过开发机连接器执行任务。进程环境变量优先于根目录 <code>.env</code>。修改配置后需重启服务。</p>' },
    { id: 'verify', title: '3. 启动并验证', html: '<p>在仓库根目录构建页面、检查类型并启动服务。长期运行时可用进程管理器托管第二条命令。</p>' +
      code('pnpm build &&\nnode --import tsx --import ./src/issueSources/preload.ts server.ts') +
      '<p>保持服务运行，在另一个终端执行健康检查。</p>' + code('curl --fail http://127.0.0.1:4173/api/health') +
      '<p>返回 <code>{"status":"ok"}</code> 表示服务可以访问数据库。打开 <code>http://127.0.0.1:4173/tasks</code> 注册个人账号。根路径 <code>/</code> 展示官网，<code>/docs</code> 展示公开文档。启动失败时查看<a href="/docs/troubleshooting#server">页面与数据库排查</a>。</p>' +
      '<p>下次启动只需确认数据库运行，再执行 Node 命令。停止本机服务时，先按 Ctrl+C 退出，再用 <code>docker compose -f compose.postgres.yaml stop</code> 停止数据库并保留数据。不要使用 <code>down -v</code> 删除数据卷。</p>' },
    { id: 'https', title: '4. 配置 HTTPS 与 WebSocket', html: '<p>跨设备接入时，使用开发机可访问的 HTTPS 地址打开自己的工作台，再从“设备与 Agent”生成接入命令。通过 <code>127.0.0.1</code> 生成的命令只适用于这台主机。</p>' +
      '<p>工作台开放个人注册。对外提供服务前，按需限制访问范围，保持应用和数据库端口仅监听回环地址。以下 Nginx 示例放在同机已配置 TLS 的 <code>server</code> 中。</p>' +
      code('location / {\n    proxy_pass http://127.0.0.1:4173;\n    proxy_set_header Host $host;\n    proxy_set_header X-Forwarded-Proto $scheme;\n}\nlocation /api/realtime {\n    proxy_pass http://127.0.0.1:4173;\n    proxy_http_version 1.1;\n    proxy_set_header Upgrade $http_upgrade;\n    proxy_set_header Connection "upgrade";\n    proxy_set_header Host $host;\n    proxy_read_timeout 120s;\n}', 'nginx') +
      '<p>用 HTTPS 地址再次访问 <code>/api/health</code>。登录后在浏览器网络面板确认 <code>/api/realtime</code> 返回 101。需要上传附件、同步图片或传递上下文时，根据请求体大小配置代理的 <code>client_max_body_size</code>。</p>' +
      '<p>启用 Google 登录时配置 <code>GOOGLE_CLIENT_ID</code>、<code>GOOGLE_CLIENT_SECRET</code> 和 <code>GOOGLE_REDIRECT_URI</code>。将完整回调地址（如 <code>https://workbench.example.com/api/auth/google/callback</code>）同时加入 Google 授权重定向 URI。</p>' },
    { id: 'workspace-upgrade', title: '备份与升级团队空间', html: '<ol><li>升级前停止应用写入，用 <code>pg_dump -Fc</code> 备份数据库，同时保存环境配置、租户目录、上下文和附件。定期在隔离环境验证恢复。</li><li>新版本启动时自动执行 <code>migrations/postgres/</code> 中尚未应用的迁移。迁移 009 增加团队、成员映射和邀请，011 增加个人设备共享。原有个人数据留在原空间。</li><li>核对健康检查、登录、空间切换和设备状态。新团队需单独配置数据源，可<a href="/docs/workspaces#devices">添加个人设备</a>。</li></ol>' +
      note('回退应用版本不会回退数据库。旧版本可能无法读取升级后的数据库。恢复前先停止写入，核对版本、备份时间和最近的执行记录，避免覆盖新数据或重复提交 Agent 指令。') },
    { id: 'operations', title: '维护本项目的生产实例', html: '<p>以下命令仅适用于本项目已有的 Docker 部署。<code>scripts/deploy/release.sh</code> 要求已有服务、独立的 PostgreSQL 容器和迁移标记。新环境请从<a href="#install">安装依赖</a>开始。</p>' +
      code('docker ps --filter name=auto-workflow\ndocker logs --tail 100 auto-workflow\ndocker inspect --format \'{{.State.Health.Status}}\' auto-workflow') +
      '<p>main 检查通过后，CI 发布已验证的镜像。服务器在替换容器前备份数据库、配置和运行数据到 <code>/opt/auto-workflow/backups/</code>。容器健康检查失败时，脚本尝试恢复原服务。公网 HTTPS 验证失败时需人工核对线上状态。</p>' +
      '<p>生产配置位于 <code>/etc/auto-workflow</code>，运行数据位于 <code>/var/lib/auto-workflow</code>。受限 SSH 和镜像发布步骤见<a href="https://github.com/Gausons/auto-workflow/blob/main/docs/operations.md">部署与运维指南</a>。</p>' }
  ] },
  { slug: 'api', group: '部署与集成', title: 'HTTP API', description: '登录并读取第一个任务快照，按需接入增量同步、Agent 执行或团队协作。', sections: [
    { id: 'contract', title: '认证与兼容性', html:
      '<p>下文使用工作台的用户登录会话。除健康检查和登录等公开接口外，请发送 <code>Authorization: Bearer &lt;token&gt;</code>。有请求体时按示例发送 JSON 对象，并设置 <code>Content-Type: application/json</code>。路径中的 <code>:id</code> 替换为对应资源的 ID。</p>' +
      '<p>每个令牌对应一个空间。连接器令牌只允许设备同步、领取和回报等指定操作，不能管理团队。要访问其他空间，请先<a href="#workspaces">切换空间</a>。</p>' +
      '<p>这些接口随工作台一起发布，尚未独立版本化。集成时固定项目版本，升级前核对 <code>src/authHttp.ts</code>、<code>src/rbac.ts</code> 和 <code>src/tenantRuntime.ts</code>。</p>' },
    { id: 'login', title: '登录并核对身份', html:
      '<p>以下示例需要 curl、jq 和已设置密码的个人账号。在仓库外创建仅本人可读的 <code>login.json</code>，替换示例值。连接远端时，将本机地址换成你的工作台 HTTPS 地址。</p>' +
      code('{\n  "username": "your-username",\n  "password": "replace-with-your-password"\n}', 'login.json') +
      code('WORKBENCH_URL=http://127.0.0.1:4173\nWORKBENCH_TOKEN=$(curl -fsS "$WORKBENCH_URL/api/auth/login" \\\n  -H "Content-Type: application/json" \\\n  --data-binary @login.json | jq -er ".token") &&\nprintf "Authorization: Bearer %s\\n" "$WORKBENCH_TOKEN" |\n  curl -fsS -H @- "$WORKBENCH_URL/api/auth/session"') +
      '<p><code>POST /api/auth/login</code> 成功返回 <code>token</code>、<code>expiresAt</code>、<code>user</code>、<code>tenant</code> 和 <code>permissions</code>。上例只打印 <code>GET /api/auth/session</code> 返回的身份与权限。确认 <code>tenant.id</code> 与目标空间一致后，再在同一终端运行下例。</p>' +
      '<p>用完后删除登录文件，使用相同的认证请求头调用 <code>POST /api/auth/logout</code> 注销会话，并清除终端变量。不要将密码或令牌放入 URL、日志或版本库。</p>' },
    { id: 'read', title: '读取任务和缺陷', html:
      '<p>先检查服务，再读取任务快照。下例显示健康状态、同步版本和任务数，空空间也可以验证连接。</p>' +
      code('curl -fsS "$WORKBENCH_URL/api/health" | jq .\nprintf "Authorization: Bearer %s\\n" "$WORKBENCH_TOKEN" |\n  curl -fsS -H @- "$WORKBENCH_URL/api/task-center" |\n  jq "{syncVersion, taskCount: (.tasks | length)}"') +
      table(['方法与路径', '响应与权限'], [
        ['GET /api/health', '无需登录。数据库可用时返回 200 和 {"status":"ok"}，不可用时返回 503。'],
        ['GET /api/bootstrap', '需 read。读取当前空间的工作台初始数据，包括缺陷列表。'],
        ['GET /api/task-center', '需 read。返回任务、设备、会话、交接、执行记录和同步版本 syncVersion。'],
        ['GET /api/search?scope=tasks&amp;q=login', '需 read。scope 也可为 bugs。搜索词最多 200 字符，返回 ids、mode 和可选的 warning。'],
        ['GET /api/task-center/codex', '需 work.execute。从 projects 中选取同一项的 deviceId 和 id，作为执行请求中的 deviceId 和 projectId。']
      ]) },
    { id: 'changes', title: '增量同步与实时通知', html:
      '<ol><li>保存当前空间的完整快照。使用快照的 <code>syncVersion</code> 请求 <code>GET /api/task-center/changes?since=&lt;version&gt;</code>，需 <code>read</code>。只传一个非负整数。</li>' +
      '<li>核对响应中的 <code>fromVersion</code> 与本地版本一致。若不一致，重新读取快照，避免将过期的增量合入新数据。</li>' +
      '<li>若 <code>reset: true</code>，用 <code>snapshot</code> 完整替换本地数据。否则按集合处理 <code>changes</code> 中的 <code>upsert</code> 和 <code>removed</code>。当 <code>replaceLocalSessions: true</code> 时，先移除旧的本机会话，再合入会话变更。</li>' +
      '<li>合并成功后将 <code>version</code> 用作下次查询的游标。可参考 <code>shared/taskCenterSync.ts</code> 中的 <code>applyTaskCenterDelta</code>。</li></ol>' +
      '<p>WebSocket <code>/api/realtime</code> 的 <code>task-center</code> 通道会通知版本变化。收到通知后仍需读取增量。单项任务的 <code>revision</code> 用于写入时检查冲突，不能充当同步游标。</p>' },
    { id: 'writes', title: '创建任务与提交执行', html:
      '<p>以下操作均需 <code>work.execute</code>。先创建任务，再单独提交执行。下面的 JSON 只创建一条普通任务，不启动 Agent。</p>' +
      code('{\n  "action": "create",\n  "content": "整理登录模块的现有测试，列出遗漏场景。"\n}', 'POST /api/task-center') +
      table(['方法与路径', '请求与结果'], [
        ['POST /api/sync', '触发缺陷同步。请先确认数据源和自动分配设置，启用自动分配后可能改写经办人。'],
        ['POST /api/bugs/:id/assignment/apply', '传 assigneeId 指定经办人。采纳页面建议时同时传 recommendationId。建议已变化时返回 409，请刷新后重新确认。'],
        ['POST /api/bugs/:id/task', '使用缺陷 id，无需请求体。新建返回 201，已有任务返回 200。两者都包含 taskId、revision 和 existing。'],
        ['POST /api/task-center', '用上例创建，返回 200、taskId 和 revision。更新时传 action 为 update、taskId、当前 revision、status 和要修改的 content。'],
        ['POST /api/task-center/execute', '提交普通任务的 taskId、当前 revision、deviceId、projectId，可附 instruction。返回 202 和 executionId。协作任务使用下方的分工接口。'],
        ['POST /api/task-center/resolve-unknown', '所有者和管理员提交 taskId、executionId、任务 revision、执行 updatedAt、requestId 和核对依据 evidence。核实待核对的 ACP 执行已停止时传 confirmedStopped=true，按中断处理。已结束但连接释放失败时，核实原设备连接已释放后传 confirmedReleased=true，保留原结果。两种操作都会记录审计。']
      ]) +
      note('202 表示已受理。请用 executionId 在任务快照的 executions 中跟进。普通任务创建和执行接口不按 requestId 去重。请求超时或结果未知时，先核对任务和原执行，不要自动重发、换通道或另建会话。') },
    { id: 'history-api', title: '历史会话与接续', html:
      '<p>查询需 <code>read</code>，发送消息或新开会话需 <code>work.execute</code>。使用工作台列表返回的会话 ID，不要传 Agent 原生线程 ID。</p>' +
      table(['方法与路径', '用途与参数'], [
        ['GET /api/agent-sessions', '历史列表。可按 deviceId、agent、workspace 筛选，includeFilters=1 返回筛选项。'],
        ['GET /api/agent-sessions/:id?turns=10', '按轮次读取详情。用返回的 turnPage.before 作为下一次查询的 before 参数，读取更早的轮次。'],
        ['GET /api/agent-sessions/:id/continue', '查看该会话的续聊执行状态。'],
        ['POST /api/agent-sessions/:id/continue', '在支持的原会话发送 requestId 和 message。返回 202、executionId 和 taskId。'],
        ['POST /api/sessions/:id/continue-as-new', '提交 requestId、targetAgent，可指定 deviceId、projectId 和首条 message。返回 202、sessionId 和 taskId。']
      ]) +
      '<p>每次新的发送或新开操作使用独立的小写 UUID 作为 <code>requestId</code>。保留原请求与返回的 ID 以便核对。带上下文新开会创建独立会话，详见<a href="/docs/sessions">会话交接</a>。</p>' },
    { id: 'workspaces', title: '工作空间 API', html:
      '<p>以下操作需要用户会话和 <code>read</code> 权限。创建团队或接受邀请后，先取到空间 ID，再调用切换接口。</p>' +
      table(['方法与路径', '请求与结果'], [
        ['GET /api/workspaces', '返回当前空间 currentId、可进入的 workspaces 和收到的有效 invitations。'],
        ['POST /api/workspaces', '提交 name（1–80 字符）和 requestId（16–64 位字母、数字或短横线）。返回 201 和团队 id。每账号最多创建 20 个团队。'],
        ['POST /api/workspaces/invitations/:id/accept', '受邀账号用邀请 ID 接受，无需请求体。返回 200 和团队 id。重复接受返回同一团队，成员已停用时返回 409。'],
        ['POST /api/workspaces/switch', '提交目标 tenantId，返回 200 和新会话，字段与登录响应相同。']
      ]) +
      code('{\n  "name": "产品研发团队",\n  "requestId": "11111111-2222-4333-8444-555555555555"\n}', 'POST /api/workspaces') +
      '<p>实际创建时请生成新的 <code>requestId</code>。同一账号以相同名称和标识重复提交会返回原空间，沿用标识但更换名称会返回 409。</p>' +
      '<p>切换成功后，改用新令牌，关闭旧订阅，清除旧空间缓存并重新读取快照。其他标签页仍可使用原会话。可选请求头 <code>X-Tenant-Id</code> 必须匹配令牌所属空间，不能用来切换空间。</p>' },
    { id: 'workspace-members', title: '团队成员和设备共享', html:
      '<p>先进入目标团队。团队通过邀请添加已有账号，管理员不能为成员创建或重置个人密码。角色范围见<a href="/docs/workspaces#roles">成员角色与访问权限</a>。</p>' +
      table(['方法与路径', '请求与权限'], [
        ['GET /api/workspaces/members', '需 read。返回 members 和 invitations。只有管理者能看到待接受邀请。'],
        ['POST /api/workspaces/invitations', '需 members.manage。传已注册的唯一用户名 username 和可选 role，默认 operator，也可选 viewer。只有所有者可邀请 admin。返回 201 和邀请 id。'],
        ['DELETE /api/workspaces/invitations/:id', '需 members.manage。撤销待接受邀请，返回 200。只有所有者可撤销管理员邀请。'],
        ['PATCH /api/organization/members/:id', '需 members.manage。使用团队成员 ID，附 expectedUpdatedAt，可更新 role、enabled（布尔值）或 displayName。返回 200 和 user。'],
        ['GET /api/workspaces/devices', '需 work.execute。返回本人的候选设备 devices，added 表示是否已共享给当前团队。'],
        ['POST 或 DELETE /api/workspaces/devices', '需 work.execute。请求体仅传 deviceId，分别添加或停止共享，返回 200 和 deviceId。停止共享前先完成或取消该设备待处理的团队工作。']
      ]) +
      code('{\n  "username": "colleague",\n  "role": "operator"\n}', 'POST /api/workspaces/invitations') +
      '<p>邀请有效期 7 天。同账号、同角色会复用有效邀请。已是有效成员或角色与待接受邀请不一致时返回 409。</p>' +
      code('{\n  "role": "viewer",\n  "expectedUpdatedAt": "2026-10-30T08:00:00.000Z"\n}', 'PATCH /api/organization/members/:id') +
      '<p>将示例时间替换为成员列表中该成员的 <code>updatedAt</code>。若发生冲突，先刷新并核对他人的修改。</p>' },
    { id: 'collaborations', title: '多设备协作任务 API', html:
      '<p><a href="/docs/workspaces#collaborations">协作任务</a>的资源路径为 <code>/api/workspaces/collaborations</code>。在团队中读取需 <code>read</code>，写入需 <code>work.execute</code>。创建、发布、启动各使用独立的 UUID <code>requestId</code>。</p>' +
      table(['方法与相对路径', '请求与结果'], [
        ['GET 集合或 /:id', '分别返回 collaborations 列表或 collaboration 详情。发布和启动前，先获取详情中的最新 revision。'],
        ['POST 集合', '提交 title、goal 和 2–6 个 participants。每项含唯一的 name、responsibility、deviceId、projectId。返回 201 和协作任务 id。'],
        ['POST /:id/documents', '传 revision、fromParticipantId、toParticipantId、title 和 body（最多 16000 字符）。可用 sourceExecutionId 关联发送方的成功执行。返回 201 和文档 id。'],
        ['POST /:id/runs', '传 revision、participantId，可附 instruction 和 documentIds。只能选发给该分工的文档，最多 10 份，正文合计不超过 100000 字符。返回 202、id 和 executionId。']
      ]) },
    { id: 'chats', title: '群组聊天室 API', html:
      '<p><a href="/docs/workspaces#chats">群组聊天室</a>的资源路径为 <code>/api/workspaces/chats</code>。仅限团队浏览器会话，读取需 <code>read</code>，写入需 <code>work.execute</code>。创建、添加 Agent 和发消息各用独立的小写 UUID <code>requestId</code>。</p>' +
      table(['方法与相对路径', '请求与结果'], [
        ['GET 集合或 /:id', '返回 200 和 rooms 列表或 room 详情。详情包含 participants、messages、revision 和可选的 round。'],
        ['POST 集合', '仅传 requestId 即可创建空房间。可选 name 和 participants（0–6 位）。返回 201 和聊天室 id。'],
        ['POST /:id/participants', '传 requestId、当前 revision 和单个 participant。返回 201、聊天室 id 和新增的 participant。'],
        ['POST /:id/messages', '传 requestId、当前 revision，以及 message（最多 12000 字符）、attachments、attachmentIds 中的至少一项，支持混用。可传 participantIds 核对目标。返回 200 和聊天室 id。任务进度见详情。'],
        ['GET /:id/attachments/:attachmentId', '需 read。使用消息附件的 id 下载，返回 200 和 JSON { name, data }，data 为 Base64。附件不属于当前房间返回 404，文件缺失或校验失败返回 409。'],
        ['POST /:id/stop', '传 roundId，取自 room.round.id，也兼容仅传当前 revision。成功返回 200 和聊天室 id。旧轮次不能停止新轮次。']
      ]) +
      '<p>每个 Agent 必填 <code>name</code>、<code>deviceId</code> 和 <code>projectId</code>，可附 <code>responsibility</code>、<code>cwd</code> 和 <code>directoryRequestId</code>。房间内名称不能重复。省略目录使用项目默认目录。远端项目范围外的目录需提交与操作人、设备、项目和路径匹配的目录授权。</p>' +
      '<p><code>attachments</code> 为 <code>{ name, data }</code> 数组，文件名不含路径，内容为纯 Base64。<code>attachmentIds</code> 为本房间已有附件的 ID 数组。服务端先保存上传文件，再按引用顺序复制附件。重试时保持文件名、内容、引用 ID 和顺序不变。</p>' +
      '<p>引用 ID 格式无效、重复或文件合计超过 10 个返回 400。引用的附件不属于当前房间返回 404，文件缺失或校验失败返回 409。单个超过 5 MB 或合计超过 10 MB 返回 413。被点名的远端设备不支持附件时返回 422。</p>' +
      '<p>成员和 Agent 消息的 <code>attachments</code> 均含 <code>id</code>、<code>name</code>、<code>size</code>（字节）和 <code>sha256</code>。引用副本有新 <code>id</code>，<code>sourceId</code> 指向被引用的附件。Agent 消息的可选字段 <code>deliveryError</code> 说明文件回传异常，任务执行结果仍以 <code>status</code> 为准。</p>' +
      '<p>服务端按消息中的 <code>@名称</code> 匹配房间内的 Agent。若传 <code>participantIds</code>，必须与按提及顺序去重的 Agent ID 一致，纯聊天传 <code>[]</code>。目标不一致或仅提及而无任务内容返回 400。</p>' +
      '<p>发任务时可传 <code>agentMentionIds</code>，允许名单内的 Agent 在本轮互相 @。须传 2–6 个不同的本房间 Agent ID，包含全部直接点名者。省略时不授权。名单无效返回 400，同一请求改变名单返回 409。协作回复的 <code>replyToId</code> 指向发起邀请的消息，<code>mentionNote</code> 说明未继续的原因。</p>' +
      '<p>同一成员重复提交相同请求返回原结果，不会重复执行。复用标识提交不同内容、版本冲突或上一轮未结束就发起新任务时返回 409。</p>' },
    { id: 'errors', title: '错误与恢复', html:
      '<p>先检查 HTTP 状态码，再读取响应中的 <code>message</code> 和可选的 <code>error</code>。健康检查返回 <code>status</code>。遇到超时或断线，按<a href="/docs/troubleshooting#unknown">结果待核对</a>处理可能已提交的指令。</p>' +
      table(['状态码', '如何处理'], [
        ['400 / 413 / 422', '检查字段、请求大小、当前空间和目标 Agent 支持的能力。'],
        ['401', '缺少有效会话或凭据错误。核对登录信息，过期后重新登录。'],
        ['403', '核对权限、会话类型、目标空间和目录授权。'],
        ['404', '核对方法、路径和资源归属。未映射的业务接口默认拒绝访问。'],
        ['409', '重新读取资源，检查版本冲突、标识重复或未结束的执行。不要盲目覆盖或重试。'],
        ['429', '登录等操作受限，按提示等待。'],
        ['500 / 503', '检查服务日志和数据库健康状态。先核对写入是否已经生效。']
      ]) }
  ] },
  { slug: 'troubleshooting', group: '资源', title: '故障排查', description: '根据任务状态、设备日志或 HTTP 响应定位问题。涉及执行的请求，先核对原记录再操作。', sections: [
    { id: 'unknown', title: '执行显示“结果待核对”', html: note('指令可能已经到达 Agent。此时请保留原会话和连接器状态目录，不要重发指令、另建会话或切换执行通道。') +
      '<ol><li>在任务中心打开原任务，核对执行时间、设备、项目和最近输出。</li><li>在目标设备查看原 Agent 会话、连接器日志和代码变更，确认该轮是否仍在运行。</li><li>原生 Codex 可点击“核对执行结果”。无法唯一匹配本轮时，继续在原客户端核实。</li><li>ACP 执行确认已停止后，所有者或管理员可点“人工核对”，填写依据、勾选确认并点“按中断处理”。原记录会保留，系统不会标记成功或重发指令。</li><li>连接释放失败时，请单独核实原设备连接已释放。所有者或管理员可点“人工确认连接已释放”并填写依据，保留本轮结果。</li></ol>' },
    { id: 'offline', title: '设备离线、仅同步或找不到 Agent', html: '<p>通过网页命令接入的设备，可在运行连接器的用户账号下查看连接标识、状态和日志路径。</p>' +
      code('npx --yes agent-workbench-connector@latest --status') +
      table(['现象', '下一步'], [
        ['没有设备卡片', '核对工作台地址和当前空间，再检查“已删除的卡片”。服务器设置 LOCAL_EXECUTION_ENABLED=false 时隐藏本机卡片，需接入开发机。'],
        ['连接器已停止或授权失效', '核对成员的执行权限，在“设备与 Agent → 连接设备”重新生成命令。macOS 常驻模式会自动停用同一设备的旧常驻连接。普通后台需先停止旧连接。一次性令牌最长有效 10 分钟，普通后台设备会话有效 24 小时。'],
        ['运行中但显示离线', '从开发机访问工作台的 /api/health。若使用代理，检查域名、证书信任链和 /api/realtime 的 WebSocket 升级。服务重启后，授权有效的连接器会自动重连。'],
        ['显示“仅同步”或没有执行项目', '检查是否设置了 WORKBENCH_EXECUTE_CODEX=false。用运行连接器的系统账号检查 Agent 登录状态、可执行文件路径和项目目录。']
      ]) + '<p>参见<a href="/docs/devices">设备与 Agent</a>和<a href="/docs/self-hosting#https">反向代理配置</a>。</p>' },
    { id: 'workspaces', title: '邀请失败或看不到团队数据', html: '<ul><li><strong>没有收到邀请。</strong>请用受邀用户名登录，在“协作空间”查看站内邀请。邀请不发邮件。过期或已撤销时请重新邀请，变更角色前先撤销原邀请。</li><li><strong>看不到团队或任务。</strong>接受邀请后从空间列表进入团队。若成员已停用，请联系有权限的管理员恢复，再重新进入团队。原令牌不会恢复。</li><li><strong>团队里没有个人设备。</strong>切换空间不会迁移数据。在团队的“设备与 Agent → 添加我的设备”中选择自己的开发机。</li><li><strong>角色修改冲突。</strong>刷新成员列表后核对当前角色和状态。团队必须保留至少一位启用的所有者。</li><li><strong>不能修改密码。</strong>切回个人空间，在“设置 → 我的账号”操作。修改后需重新登录。</li></ul><p>查看<a href="/docs/workspaces#roles">成员角色与访问权限</a>。</p>' },
    { id: 'directory', title: '工作目录或 Git 分支操作失败', html: '<p>展开“设备详情”，到目标设备确认仓库和目录实际存在。跨设备交接不会复制代码。对尚未授权的路径，使用“选择目录”在目标设备确认。常用目录记录不能替代授权，符号链接也不能越出允许范围。</p>' +
      '<p>切换分支前确认设备在线，没有排队中、执行中、正在释放连接或结果未知的工作。若切换结果不明，先在设备上查看当前分支和工作区状态，处理冲突后刷新分支列表。</p>' },
    { id: 'history', title: '历史记录缺失或无法续聊', html: '<ul><li>找不到会话时，核对空间、设备和筛选条件。在来源设备检查历史目录和 <code>IDE_HISTORY_SCOPE</code> 的范围。</li><li>能看到标题但没有正文时，检查来源设备是否在线，以及是否设置了 <code>WORKBENCH_SYNC_EXCERPTS=false</code>。远端仅展示已同步的内容，旧图片不会自动全量回填。</li><li>无法接续时，确认原会话仍可在来源设备恢复。若上次发送的结果未知，先<a href="#unknown">核对原执行</a>。了解<a href="/docs/sessions">续聊与带上下文新开的区别</a>。</li></ul>' },
    { id: 'postgres-init', title: '首次建库后仍报认证或扩展错误', html:
      '<p>若首次启动遇到 <code>28P01</code> 或缺少 <code>vector</code>，先查看本地 Compose 容器日志，等初始化结束、数据库稳定运行后再<a href="/docs/self-hosting#install">检查应用账号和扩展</a>。容器可能在初始化脚本失败后重启，并跳过已有数据目录。</p>' +
      code('docker compose -f compose.postgres.yaml logs --tail 80 postgres') +
      '<p>仅适用于<strong>刚创建、没有业务数据的本地开发库</strong>。若结果为 <code>f|f</code>，日志确认 <code>001-app.sh</code> 因 <code>bad interpreter: Permission denied</code> 未执行，可在仓库根目录运行下方命令。它让容器内的 Bash 从标准输入读取同一份初始化脚本，使用原应用密码创建账号、授权并启用扩展。</p>' +
      code('docker compose -f compose.postgres.yaml exec -T -u postgres postgres \\\n  bash -s < scripts/database/postgres-init/001-app.sh') +
      '<p>再次检查，返回 <code>t|t</code> 后继续配置工作台。若已有数据、账号或扩展已存在，或无法确认失败阶段，请保留原卷和密码文件，先核对日志和备份。不要盲目重跑脚本或删除数据卷。</p>' },
    { id: 'server', title: '工作台打不开或数据库异常', html: '<p>按<a href="/docs/self-hosting#install">本机部署示例</a>安装时，在仓库根目录检查数据库容器和服务。自定义部署请替换实际地址和端口。</p>' +
      code('docker compose -f compose.postgres.yaml ps\ncurl -i http://127.0.0.1:4173/api/health') +
      table(['检查结果', '处理方法'], [
        ['HTTP 连接失败', '核对 Node 进程、监听地址、端口和启动日志。数据库初始化失败会阻止服务启动。'],
        ['PostgreSQL 配置不完整或认证失败', '检查 PGHOST、PGPORT、PGDATABASE、PGUSER、PGPASSWORD 和进程环境变量。宿主机连接示例数据库使用 127.0.0.1:15432 和应用密码。已有卷请核对原密码，不要删卷重试。'],
        ['503 或数据库连接关闭', '检查数据库是否可达、磁盘空间是否充足、目标库是否已启用 vector 扩展。数据库恢复后，工作台会在后续请求中尝试重连。稍后再查 /api/health，返回 200 后刷新页面，核对未确认的写入和执行。'],
        ['200 但页面或资源缺失', '根路径展示官网，工作台入口为 /tasks。源码部署时运行 pnpm build:client 再刷新，检查代理是否转发 /assets/ 路径。'],
        ['上传返回 413', '先核对文件大小和应用限制，再检查代理的请求体上限。附件编码后请求体可能大于原文件。']
      ]) },
    { id: 'jira', title: 'Jira 未配置或同步失败', html: '<p>根目录 <code>.env</code> 中的 Jira 凭据只供 <code>default</code> 空间使用。注册的个人账号或团队需在服务端配置对应空间的环境文件并重启。检查项目读取权限和 JQL，筛选条件不要带 <code>ORDER BY</code>。详见<a href="/docs/jira">Jira 与智能分配</a>。</p>' },
    { id: 'report', title: '提交问题时提供哪些信息', html: '<p>在<a href="https://github.com/Gausons/auto-workflow/issues">GitHub Issues</a>中说明版本、触发步骤、预期结果和实际结果，附上脱敏后的错误码或日志片段。请勿上传部署命令、环境文件、令牌、数据库、完整会话或敏感附件。</p>' }
  ] },
  { slug: 'development', group: '资源', title: '开发与贡献', description: '找到要改的模块，在本地调试并选择相应的验证命令。', sections: [
    { id: 'source', title: '在哪里修改', html: '<p>先阅读仓库 README、根目录和目标目录的 AGENTS.md，以及相关源码和测试。</p>' +
      table(['目录', '职责'], [
        ['server.ts / src/', 'HTTP 入口、认证、租户运行时和数据访问。调整业务接口时同步检查 src/rbac.ts 的权限映射。'],
        ['web/src/', 'React 工作台、公开网站与组件测试。前端请求复用 api/client.ts。'],
        ['shared/', '前后端共用的类型和纯业务函数，保持独立于 React 和 Node.js。'],
        ['packages/', 'context-engine 负责快照和交付包校验，context-adapters 适配数据源，device-agent 提供独立连接器。'],
        ['migrations/postgres/', '数据库迁移。变更表结构时新增顺序编号的文件，验证新库初始化与旧库升级。'],
        ['test/ 和 web/e2e/', 'Node 测试和 Playwright 浏览器回归。']
      ]) },
    { id: 'local', title: '本地开发', html: '<p>按<a href="/docs/self-hosting#install">自托管部署的前两步</a>安装依赖、启动 PostgreSQL 并配置 <code>.env</code>。确认 4173 端口没有其他需要保留的服务，再运行 <code>pnpm dev</code>。</p>' +
      note('<code>pnpm dev</code> 和 <code>pnpm start</code> 的前置脚本会构建前端，并尝试结束占用 4173 的进程。自定义 <code>PORT</code> 也不会改变清理端口。') +
      '<p>打开 <code>http://127.0.0.1:4173/tasks</code>。服务端修改后自动重启，前端修改后等待 Vite 重建并手动刷新页面。按 Ctrl+C 退出监听。</p>' },
    { id: 'checks', title: '按改动选择验证命令', html: table(['要验证的内容', '在仓库根目录运行'], [
      ['类型和类型债务', '<code>pnpm typecheck</code>'],
      ['浏览器资源与类型', '<code>pnpm build</code>'],
      ['单个 React 组件', '<code>pnpm exec vitest run web/src/tasks/NewTaskPage.test.tsx</code>'],
      ['单个 Node 测试文件', '<code>node --import tsx scripts/testing/run.ts node test/taskCenter.test.ts</code>'],
      ['全部组件和 Node 测试', '<code>pnpm test</code>'],
      ['浏览器回归', '<code>pnpm test:e2e</code>']
    ]) + '<p>提交前运行类型检查和相关测试。跨模块修改运行完整测试，涉及路由、静态资源、登录或关键交互时另跑浏览器回归。首次运行 Playwright 前用 <code>pnpm exec playwright install chromium</code> 安装浏览器。</p>' +
      '<p>Node 和浏览器测试脚本默认通过 Docker 启动临时 PostgreSQL，数据库名限定为 <code>workflow_test</code>。请勿连接业务数据库。连接器安装回归还需访问 <code>registry.npmjs.org</code>。</p>' },
    { id: 'docs', title: '维护官网与公开文档', html: '<p>文档正文与章节在 <code>web/src/site/content.ts</code>，页面模板在 <code>render.ts</code>，搜索和交互在 <code>main.ts</code>，样式在 <code>site.css</code>。保留已有页面路径和章节 ID，让原链接继续生效。</p>' +
      '<p>重新构建后先验证静态页面。下面两条命令无需数据库。</p>' +
      code('pnpm build:client\nnode --import tsx --test test/publicSite.test.ts') +
      '<p>再运行公开页面的浏览器用例，检查导航、搜索、复制、深链接和手机布局。</p>' +
      code('node --import tsx scripts/testing/run.ts e2e web/e2e/public-site.spec.ts') +
      '<p>Vite 在构建时生成 HTML、站点地图和 robots.txt。不要手工编辑或提交 <code>public/build/</code>。</p>' },
    { id: 'contribute', title: '提交反馈和改进', html: '<p>在<a href="https://github.com/Gausons/auto-workflow">GitHub 仓库</a>提交问题或 Pull Request，注明复现步骤、改动和验证结果。修复缺陷时补充回归测试。保持 TypeScript 严格模式，相对导入使用 <code>.js</code> 扩展名。公开行为变化时同步更新使用说明。</p><p>请对日志和截图脱敏，避免公开凭据、个人数据或安全问题的可利用细节。</p>' }
  ] }
];
