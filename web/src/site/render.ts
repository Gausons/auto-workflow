import { docs, escapeHtml, type DocPage } from './content.js';
const repository = 'https://github.com/Gausons/auto-workflow';
const icons = {
  outbound: 'M5 19 19 5M5 5h14v14',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  book: 'M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1v14',
  moon: 'M20.9 13.35A9 9 0 0 1 10.65 3.1 9 9 0 1 0 20.9 13.35Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  terminal: 'm4 6 6 6-6 6m9 0h7',
  branch: 'M6 15V3m0 12c0-5 12 0 12-7M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-13a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  layers: 'm2 7 10-5 10 5-10 5Zm0 5 10 5 10-5M2 17l10 5 10-5',
  check: 'm5 12 4 4L19 6',
  plus: 'M4 12h16M12 4v16',
  list: 'M10 6h11M10 12h11M10 18h11M3 6l1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2',
  issue: 'm12 2 10 10-10 10L2 12ZM12 8v5m0 3h.01',
  history: 'M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v5l3 2',
  monitor: 'M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM8 21h8m-4-4v4',
  phone: 'M7 4q0-2 2-2h6q2 0 2 2v16q0 2-2 2H9q-2 0-2-2V4Zm4 15h2',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16'
};
const icon = (name: keyof typeof icons) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const mark = '<i class="brand-mark" aria-hidden="true"></i>';
const brand = `<a class="brand" href="/" aria-label="AgentFlow 首页">${mark}<span>AgentFlow</span></a>`;

function header(isDoc: boolean) {
  return `<a class="skip" href="#main">跳到正文</a>
  <header class="topbar"><div class="topbar-inner">
    ${brand}
    <nav aria-label="网站导航">
      <a href="/#product">产品</a><a href="/#workflow">工作方式</a>
      <a href="/docs"${isDoc ? ' aria-current="page"' : ''}>开放文档</a>
      <a href="${repository}">GitHub ${icon('outbound')}</a>
    </nav>
    <div class="header-actions">
      <button type="button" data-theme aria-label="切换明暗主题">${icon('moon')}${icon('sun')}</button>
      <a class="button small" href="/tasks">进入工作台 ${icon('outbound')}</a>
    </div>
  </div></header>`;
}
const footer = `<footer class="footer"><div>${brand}<p>让每一次 Agent 工作，都有清晰的来路与下一步。</p><small>开源 · MIT License</small></div><div><strong>产品</strong><a href="/#product">核心能力</a><a href="/tasks">进入工作台</a><a href="/docs/self-hosting">自托管部署</a></div><div><strong>资源</strong><a href="/docs">开放文档</a><a href="${repository}">源代码 ↗</a><a href="${repository}/issues">问题反馈 ↗</a></div></footer>`;

function productPreview() {
  return `<div class="product-window" role="img" aria-label="任务工作台界面示意，Codex 正在处理登录状态的回归测试">
    <div class="window-bar"><span class="window-dots"></span><span>AgentFlow &nbsp; / &nbsp; 任务中心</span><span class="demo-label">界面示意</span></div>
    <div class="mock-layout">
      <div class="mock-sidebar">
        <strong>${mark}AgentFlow</strong>
        <span class="mock-new">${icon('plus')} 新建任务</span>
        <span class="selected">${icon('list')}任务中心 <b>3</b></span>
        <span>${icon('issue')}缺陷工作台</span><span>${icon('history')}历史会话</span><span>${icon('monitor')}设备与 Agent</span>
        <small><i class="live-dot"></i> 开发机已连接</small>
      </div>
      <div class="mock-tasks">
        <div class="mock-heading"><span>全部任务</span>${icon('search')}</div>
        <div class="mock-task active"><small>AF-024 <em>进行中</em></small><strong>完善登录状态的边界处理</strong><p>Codex · MacBook Pro</p></div>
        <div class="mock-task"><small>AF-023 <em class="waiting">待验收</em></small><strong>补充任务中心的回归测试</strong><p>Claude Code · 开发工作站</p></div>
        <div class="mock-task"><small>AF-022 <em class="done">已完成</em></small><strong>整理 API 错误响应</strong><p>Codex · MacBook Pro</p></div>
      </div>
      <div class="mock-detail">
        <div class="mock-heading"><span><i class="live-dot"></i> 执行中</span><span>···</span></div>
        <h3>完善登录状态的边界处理</h3>
        <p>会话过期后给出明确提示，保留用户当前任务。</p>
        <div class="mock-tags"><span>${icon('monitor')}MacBook Pro</span><span>${icon('terminal')}Codex</span><span>${icon('branch')}main</span></div>
        <div class="mock-agent">
          <span class="agent-icon">${icon('terminal')}</span>
          <div><strong>Codex <small>正在处理</small></strong><p>已定位会话校验逻辑，正在补充过期状态的回归测试。</p>
          <div class="mock-code">${icon('check')} 读取认证模块<br>${icon('check')} 检查现有测试<br><i></i> 验证登录状态边界</div></div>
        </div>
        <div class="mock-composer">补充目标、约束或下一步… <span>${icon('send')}</span></div>
      </div>
    </div>
  </div>`;
}

function home() { return `${header(false)}<main id="main">
<section class="hero">
  <div class="flow-artwork" aria-hidden="true">
    <i>${icon('terminal')}</i><i>${icon('branch')}</i><i>${icon('layers')}</i><i>${icon('code')}</i>
  </div>
  <div class="wrap">
    <a class="eyebrow" href="/docs"><span class="live-dot"></span> 开源的多设备 Agent 工作台 ${icon('arrow')}</a>
    <h1>让 Agent 工作，<br><span>让上下文流动。</span></h1>
    <p class="hero-copy">从 Jira 缺陷到代码交付，<br>在同一个工作台连接任务、开发机与 AI Agent。</p>
    <div class="hero-actions">
      <a class="button" href="/tasks">开始使用 ${icon('arrow')}</a>
      <a class="button secondary" href="/docs/quickstart">${icon('book')} 阅读快速开始</a>
    </div>
    <div class="hero-meta"><span>Codex / Claude Code</span><span>本机与远端执行</span><span>可自托管</span></div>
    ${productPreview()}
  </div>
</section>
<div class="compat wrap"><span>沿用你熟悉的研发工具</span><strong>✳ Codex</strong><strong>✽ Claude Code</strong><strong>◈ Jira</strong><strong>⌘ Git</strong><strong>↔ ACP</strong></div>
<section class="section wrap" id="product"><div class="section-heading"><div><span class="kicker">01 / CONNECT THE WORK</span><h2>工作分散在不同地方，<br>上下文可以连在一起。</h2></div><p>缺陷、任务、执行和历史会话各有职责。<br>AgentFlow 把它们串起来，让每一步都可追踪。</p></div><div class="feature-grid"><article class="feature feature-wide"><div class="feature-art flow-art"><span>◇ Jira 缺陷</span><b>→</b><span class="accent">☷ 任务上下文</span><b>→</b><span>✳ Agent 执行</span></div><span class="kicker">CONTEXT FIRST</span><h3>从问题出发，带着上下文执行</h3><p>把缺陷描述、复现步骤和附件链接带入任务，持续维护目标、约束与结论。下一次执行，从已有进展继续。</p><a href="/docs/tasks">了解任务与执行 →</a></article><article class="feature"><div class="feature-art devices-art"><span>${icon('monitor')}<small>开发机</small></span><i>↔</i><span>${icon('layers')}<small>工作台</small></span><i>↔</i><span>${icon('phone')}<small>手机</small></span></div><span class="kicker">YOUR DEVICES</span><h3>代码在开发机，工作随时可见</h3><p>连接器主动连接工作台。在浏览器或手机查看状态、处理提问，把执行留在代码所在的设备。</p><a href="/docs/devices">连接你的设备 →</a></article><article class="feature"><div class="feature-art timeline-art"><span><i></i> 来源会话</span><span><i></i> 上下文快照</span><span><i></i> 目标 Agent</span></div><span class="kicker">KEEP THE THREAD</span><h3>会话有来路，交接有依据</h3><p>查看工作记录，关联任务，按 Agent 能力继续或分支。跨设备交接使用快照与完整性校验。</p><a href="/docs/sessions">了解会话交接 →</a></article><article class="feature feature-wide"><div class="feature-art control-art"><span>本机 / 远端 Agent</span><span>账号数据隔离</span><span>审批与状态核对</span><span>PostgreSQL + pgvector</span></div><span class="kicker">UNDER YOUR CONTROL</span><h3>按你的基础设施，组织 Agent 工作</h3><p>选择自行托管工作台，统一认证、权限与审计。遇到未知执行结果时保留核对状态，让恢复有据可查。</p><a href="/docs/self-hosting">查看部署指南 →</a></article></div></section>
<section class="workflow-section" id="workflow"><div class="wrap"><div class="section-heading"><div><span class="kicker">02 / FROM ISSUE TO DELIVERY</span><h2>一个清晰的工作循环。</h2></div><a class="text-link" href="/docs/quickstart">跟着指南走一遍 ↗</a></div><div class="steps"><article><span>01</span><h3>定义工作</h3><p>从 Jira 缺陷生成任务，或直接写下目标、约束与验收标准。</p></article><article><span>02</span><h3>选择执行</h3><p>选择在线设备、Agent 和工作目录，让上下文进入真实的代码环境。</p></article><article><span>03</span><h3>参与过程</h3><p>查看进展、回应提问、确认审批，随时核对执行状态。</p></article><article><span>04</span><h3>承接下一步</h3><p>检查产出，沉淀结论，再带着完整上下文继续工作。</p></article></div></div></section>
<section class="section wrap docs-promo"><div><span class="kicker">03 / BUILT IN THE OPEN</span><h2>从第一次连接，<br>到你自己的部署。</h2><p>使用指南、配置说明、接口和运维文档，<br>都在这里，公开可读。</p><a class="button secondary" href="/docs">探索开放文档 →</a></div><div class="resource-list"><a href="/docs/workspaces"><span>01</span><div><strong>团队协作空间</strong><p>创建团队、邀请同事，共享任务与进展。</p></div><b>↗</b></a><a href="/docs/quickstart"><span>02</span><div><strong>快速开始</strong><p>注册账号，连接设备，运行第一个任务。</p></div><b>↗</b></a><a href="/docs/self-hosting"><span>03</span><div><strong>自托管部署</strong><p>从数据库配置到 HTTPS 与日常维护。</p></div><b>↗</b></a><a href="/docs/api"><span>04</span><div><strong>HTTP API</strong><p>理解认证、权限、增量与错误处理。</p></div><b>↗</b></a></div></section>
<section class="closing wrap"><span class="kicker">READY WHEN YOU ARE</span><h2>把下一个任务，<br>交给连接好的 Agent。</h2><a class="button" href="/tasks">打开工作台 ↗</a><a class="text-link" href="${repository}">在 GitHub 查看源代码 ↗</a></section></main>${footer}`; }
function documentPage(doc: DocPage) {
  const index = docs.indexOf(doc);
  const nav = [...new Set(docs.map(page => page.group))].map(group => `<div class="nav-group"><strong>${group}</strong>${docs.filter(page => page.group === group).map(page => `<a href="/docs${page.slug ? '/' + page.slug : ''}"${page === doc ? ' aria-current="page"' : ''}>${page.title}</a>`).join('')}</div>`).join('');
  const adjacent = [docs[index - 1], docs[index + 1]].map((page, i) => page ? `<a href="/docs${page.slug ? '/' + page.slug : ''}"><small>${i ? '下一篇 →' : '← 上一篇'}</small><strong>${page.title}</strong></a>` : '<span></span>').join('');
  return `${header(true)}<div class="docs-layout"><aside class="docs-sidebar"><label class="search-box">${icon('search')}<input id="doc-search" type="search" placeholder="搜索文档…" aria-label="搜索文档" autocomplete="off"><kbd>/</kbd></label><div id="search-results" class="search-results" aria-live="polite" hidden></div><button class="docs-menu" type="button" aria-expanded="false" aria-controls="docs-nav">文档目录 <span>＋</span></button><nav id="docs-nav" aria-label="文档导航">${nav}</nav><a class="sidebar-source" href="${repository}">GitHub 源代码 ↗</a></aside><main id="main" class="doc-main"><div class="breadcrumb"><a href="/docs">开放文档</a><span>/</span>${doc.group}</div><div class="doc-intro"><span class="kicker">AGENTFLOW DOCUMENTATION</span><h1>${doc.title}</h1><p>${doc.description}</p></div>${doc.sections.map(section => `<section class="doc-section" id="${section.id}"><h2><a href="#${section.id}">${section.title}</a></h2>${section.html}</section>`).join('')}<div class="doc-feedback"><span>发现问题或需要补充？</span><a href="${repository}/issues/new">在 GitHub 提交反馈 ↗</a></div><nav class="doc-pagination" aria-label="文档翻页">${adjacent}</nav></main><aside class="toc"><strong>本页内容</strong><nav aria-label="页内目录">${doc.sections.map(section => `<a href="#${section.id}">${section.title}</a>`).join('')}</nav><a class="toc-start" href="/tasks">准备开始？<br><strong>进入工作台 ↗</strong></a></aside></div>${footer}`;
}
export function renderSite(doc: DocPage | undefined, script: string, styles: string[]) {
  const title = doc ? `${doc.title} · AgentFlow 开放文档` : 'AgentFlow · 连接任务、设备与 AI Agent';
  const description = doc?.description || '开源的多设备 Agent 任务工作台。从 Jira 缺陷到 Agent 执行，在同一个地方管理任务、上下文和会话交接。支持 Codex、Claude Code 与自托管。';
  const canonical = `https://autoworkflow.top${doc ? '/docs' + (doc.slug ? '/' + doc.slug : '') : '/'}`;
  const searchIndex = doc ? docs.map(page => ({
    title: page.title,
    description: page.description,
    url: '/docs' + (page.slug ? '/' + page.slug : ''),
    sections: page.sections.map(({ id, title, html }) => ({
      id, title,
      text: html.replace(/<div class="code-label">.*?<\/div>/g, '').replace(/<[^>]*>/g, ' ')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ').trim()
    }))
  })) : [];
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}"><link rel="canonical" href="${canonical}"><meta property="og:type" content="website"><meta property="og:title" content="${escapeHtml(title)}"><meta property="og:description" content="${escapeHtml(description)}"><meta property="og:url" content="${canonical}"><meta name="theme-color" content="#f8f9fc">${styles.map(style => `<link rel="stylesheet" href="/${style}">`).join('')}</head><body class="af-site">${doc ? documentPage(doc) : home()}<script id="search-index" type="application/json">${JSON.stringify(searchIndex).replace(/</g, '\\u003c')}</script><script type="module" src="/${script}"></script></body></html>`;
}
export { docs };
