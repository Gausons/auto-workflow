import { WindowShareProvider } from '../windowShare/WindowShare.js';
import { WorkspacePage } from '../workspaces/WorkspacePage.js';
import { WorkspaceSwitcher } from '../workspaces/WorkspaceSwitcher.js';
import { CompletionNotifications } from '../tasks/CompletionNotifications.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import styles from './App.module.css';
import { PageHeading } from '../components/PageHeading.js';
import { createBrowserRouter, Link, Navigate, Outlet, useLocation, useMatch, useNavigate, useParams } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { apiRequest, clearSessionToken, hasSessionToken } from '../api/client.js';
import { AuthScreen } from '../auth/AuthScreen.js';
import { AppearancePanel, AppearanceProvider, Wallpaper } from '../settings/Appearance.js';
import { AccountPanel } from '../account/AccountPanel.js';
import { WorkbenchPage } from '../workbench/WorkbenchPage.js';
import { HistoryPage } from '../history/HistoryPage.js';
import { AssignmentPanel, ConfigPanel } from '../settings/SettingsPanels.js';
import { DevicesPage } from '../devices/DevicesPage.js';
import { TaskAuxPage } from '../tasks/TaskAuxPage.js';
import { TaskPage, rememberTask } from '../tasks/TaskPage.js';
import { NewTaskPage, rememberSourceSession } from '../tasks/NewTaskPage.js';

interface Identity { id?: string; isWorkspaceMember?: boolean; username: string; displayName: string; role: 'owner' | 'admin' | 'operator' | 'viewer'; hasPassword: number; hasGoogle: number }
interface Bootstrap { tenant?: { id: string; name: string }; user?: Identity; permissions?: string[]; config?: { issueSourceConfigured?: boolean; [key: string]: unknown } }
const titles: Record<string, [string, string]> = {
  '/tasks': ['任务中心', '跨设备、跨 Agent 管理工作'], '/tasks/new': ['新建任务', '描述目标并选择 Agent'], '/inbox': ['未归属会话', '将历史会话关联到任务'], '/devices': ['设备与 Agent', '查看连接状态与可用执行目标'],
  '/workbench': ['缺陷工作台', '同步缺陷并直接生成 Agent 任务'], '/history': ['Agent 历史会话', '查看本地 Agent 工作记录'], '/settings': ['设置', '管理工作台和账号偏好']
};

function pathForHash(hash: string) {
  const value = hash.replace(/^#/, '');
  if (value === 'new-task') return '/tasks/new';
  if (['tasks', 'inbox', 'devices', 'workbench', 'history', 'space'].includes(value)) return `/${value}`;
  if (/^history\/[a-f0-9]{64}$/.test(value)) return `/${value}`;
  if (value === 'settings') return '/settings/assignment';
  if (/^settings\/(assignment|config|account|appearance)$/.test(value)) return `/${value}`;
  if (value === 'settings/members' || value === 'members') return '/settings/account';
  if (['assignment', 'config', 'account', 'appearance'].includes(value)) return `/settings/${value}`;
  return null;
}

const initialPath = pathForHash(location.hash);
if (initialPath) history.replaceState(history.state, '', initialPath);

function HistoryRoute() {
  const location = useLocation();
  const taskId = new URLSearchParams(location.search).get('taskId');
  return <section className="page history-page"><HistoryPage key={location.pathname + location.search}
    taskId={taskId} fromTask={location.state?.fromTask === true || Boolean(taskId)} /></section>;
}

function SettingsPage() {
  const { section } = useParams();
  const current = ['assignment', 'config', 'account', 'appearance'].includes(section || '') ? section : section === 'members' ? 'account' : 'assignment';
  const items = [
    ['assignment', '⌁', '分配规则', '人员与职责'], ['config', '⇄', '对接配置', '数据源与执行'],
    ['account', '○', '我的账号', '登录与安全'],
    ['appearance', '◐', '外观', '工作台背景']
  ];
  return <section className="page settings-page"><PageHeading title="设置" description="管理分配策略、外部服务与个人账号" /><div className="settings-layout"><nav className="settings-nav" aria-label="设置导航">{items.map(([id, icon, title, subtitle]) => <Link key={id} to={`/settings/${id}`} className={current === id ? 'active' : ''} aria-current={current === id ? 'page' : undefined}><span aria-hidden="true">{icon}</span><span><strong>{title}</strong><small>{subtitle}</small></span></Link>)}</nav><div className="settings-content"><div className="settings-panel">{current === 'assignment' ? <AssignmentPanel /> : current === 'config' ? <ConfigPanel /> : current === 'appearance' ? <AppearancePanel /> : <AccountPanel />}</div></div></div></section>;
}

function NavIcon({ name }: { name: 'new' | 'tasks' | 'bugs' | 'history' | 'devices' | 'settings' | 'space' }) {
  const paths = {
    new: 'M12 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M16 3l5 5M10 14l2-5 6-6 3 3-6 6-5 2',
    tasks: 'M10 6h11M10 12h11M10 18h11M3 6l1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2',
    bugs: 'M12 3l9 9-9 9-9-9 9-9M12 8v5M12 16h.01',
    history: 'M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v5l3 2',
    devices: 'M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM8 21h8m-4-4v4',
    space: 'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
    settings: 'M4 7h16M4 17h16M8 4v6M16 14v6'
  };
  return <svg className={`nav-icon ${styles.navIcon}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

function NavLabel({ children, short }: { children: string; short: string }) {
  return <><span className={styles.fullName}>{children}</span><span className={styles.shortName} aria-hidden="true">{short}</span></>;
}

function Shell() {
  const bootstrap = useQuery({ queryKey: ['app', 'bootstrap'], queryFn: ({ signal }) => apiRequest<Bootstrap>('/api/bootstrap', { signal }), refetchOnMount: false }).data!;
  const location = useLocation();
  const navigate = useNavigate();
  const activeSessionId = useMatch('/history/:id')?.params.id;
  const activeCollaborationId = location.pathname === '/space' ? new URLSearchParams(location.search).get('collaboration') || undefined : undefined;
  const queryClient = useQueryClient();
  const view = location.pathname === '/tasks/new' ? 'new-task' : location.pathname.startsWith('/history') ? 'history' : location.pathname.startsWith('/settings') ? 'settings' : location.pathname.slice(1) || 'tasks';
  const title = location.pathname.startsWith('/history') ? titles['/history'] : location.pathname.startsWith('/settings') ? titles['/settings'] : titles[location.pathname] || titles['/tasks'];
  useEffect(() => {
    document.body.dataset.view = view;
    const permissions = bootstrap.permissions || [];
    document.body.dataset.canExecute = String(permissions.includes('work.execute'));
    document.body.dataset.canConfigure = String(permissions.includes('config.manage'));
    document.body.dataset.canManagePeople = String(permissions.includes('people.manage'));
    document.body.dataset.canManageMembers = String(permissions.includes('members.manage'));
  }, [view, bootstrap.permissions]);
  useEffect(() => {
    const identity = { user: bootstrap.user, permissions: bootstrap.permissions || [], data: bootstrap };
    (window as Window & { __bugflowIdentity?: typeof identity }).__bugflowIdentity = identity;
    window.dispatchEvent(new CustomEvent('bugflow:bootstrap', { detail: identity }));
  }, [bootstrap]);
  useEffect(() => {
    const legacy = () => { const path = pathForHash(window.location.hash); if (path) navigate(path); };
    const openTask = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string; warning?: string }>).detail;
      if (!detail?.taskId) return;
      rememberTask(detail.taskId);
      navigate('/tasks', { state: detail.warning ? { taskId: detail.taskId, warning: detail.warning } : null });
    };
    const newTask = (event: Event) => {
      const id = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (id) { rememberSourceSession(id); navigate('/tasks/new'); }
    };
    const updated = (event: Event) => {
      const data = (event as CustomEvent<Bootstrap>).detail;
      if (data) queryClient.setQueryData<Bootstrap>(['app', 'bootstrap'], previous => ({ ...previous, ...data, user: data.user || previous?.user, tenant: data.tenant || previous?.tenant }));
    };
    window.addEventListener('hashchange', legacy);
    window.addEventListener('bugflow:open-task', openTask);
    window.addEventListener('bugflow:create-task-from-session', newTask);
    window.addEventListener('bugflow:settings-updated', updated);
    return () => { window.removeEventListener('hashchange', legacy); window.removeEventListener('bugflow:open-task', openTask); window.removeEventListener('bugflow:create-task-from-session', newTask); window.removeEventListener('bugflow:settings-updated', updated); };
  }, [navigate, queryClient]);
  async function logout() {
    try { await apiRequest('/api/auth/logout', { method: 'POST' }); } catch { /* local logout still clears the session */ }
    clearSessionToken(); window.location.assign('/tasks');
  }
  return <div className={`app-shell ${styles.shell}`} id="workspaceShell"><Wallpaper />{bootstrap.permissions?.includes('read') && <CompletionNotifications key={`${bootstrap.tenant?.id}:${bootstrap.user?.username}`} activeSessionId={activeSessionId} activeCollaborationId={activeCollaborationId} onOpen={notice => {
    if (notice.sessionId) navigate(`/history/${encodeURIComponent(notice.sessionId)}`);
    else if (notice.taskId) window.dispatchEvent(new CustomEvent('bugflow:open-task', { detail: { taskId: notice.taskId } }));
  }} />}<aside className={`sidebar ${styles.sidebar}`}><div className={`brand ${styles.brand}`}><i className={`brand-mark ${styles.brandMark}`} aria-hidden="true" /><div><strong>AgentFlow</strong><span>多设备 Agent 工作台</span></div></div>
    <WorkspaceSwitcher /><nav className={`nav-list ${styles.navigation}`} aria-label="主导航">
      <Link className={view === 'space' ? 'active' : ''} aria-current={view === 'space' ? 'page' : undefined} to="/space"><NavIcon name="space" /><NavLabel short="协作">协作空间</NavLabel></Link>
      <Link className={`nav-create-task ${view === 'new-task' ? 'active' : ''}`} aria-current={view === 'new-task' ? 'page' : undefined} to="/tasks/new"><NavIcon name="new" /><NavLabel short="新建">新建任务</NavLabel></Link>
      <Link className={['tasks', 'inbox'].includes(view) ? 'active' : ''} aria-current={['tasks', 'inbox'].includes(view) ? 'page' : undefined} to="/tasks"><NavIcon name="tasks" /><NavLabel short="任务">任务中心</NavLabel></Link>
      <Link className={view === 'workbench' ? 'active' : ''} aria-current={view === 'workbench' ? 'page' : undefined} to="/workbench"><NavIcon name="bugs" /><NavLabel short="缺陷">缺陷工作台</NavLabel></Link>
      <Link className={view === 'history' ? 'active' : ''} aria-current={view === 'history' ? 'page' : undefined} to="/history"><NavIcon name="history" /><NavLabel short="会话">Agent 历史会话</NavLabel></Link>
      <Link className={view === 'devices' ? 'active' : ''} aria-current={view === 'devices' ? 'page' : undefined} to="/devices"><NavIcon name="devices" /><NavLabel short="设备">设备与 Agent</NavLabel></Link>
    </nav>
    <Link className={`settings-link ${styles.settings} ${view === 'settings' ? 'active' : ''}`} aria-current={view === 'settings' ? 'page' : undefined} to="/settings/assignment"><NavIcon name="settings" /><span>设置</span></Link><div className={`sidebar-note ${styles.note}`}><span className={`status-dot ${bootstrap.config?.issueSourceConfigured ? 'online' : ''}`} /><span>{bootstrap.config?.issueSourceConfigured ? '数据源已配置' : '数据源未配置'}</span></div><div className={`tenant-panel ${styles.account}`}><span className={styles.avatar} aria-hidden="true">{(bootstrap.user?.displayName || bootstrap.user?.username || 'B').slice(0, 1).toUpperCase()}</span><div className={styles.identity}><strong>{bootstrap.user?.displayName || bootstrap.user?.username}</strong><span>{bootstrap.user?.username}</span></div><button className={styles.logout} type="button" onClick={() => void logout()}>退出登录</button></div></aside>
    <main className={`main ${styles.main}`}>{view === 'workbench' ? <><PageHeading title={title[0]} description={title[1]}><div className={styles.workbenchActions} id="workbenchActions" /></PageHeading><div className={styles.content}><Outlet /></div></> : <Outlet />}</main></div>;
}

function AppRoot() {
  const bootstrap = useQuery({ queryKey: ['app', 'bootstrap'], queryFn: ({ signal }) => apiRequest<Bootstrap>('/api/bootstrap', { signal }), enabled: hasSessionToken(), retry: false });
  if (!hasSessionToken() || bootstrap.isError) return <section className="login-screen" id="loginScreen"><AuthScreen hasSession={false} /></section>;
  if (bootstrap.isPending) return <section className="login-screen" id="loginScreen"><div className="login-card" role="status">正在加载工作台…</div></section>;
  const tenantId = bootstrap.data.tenant?.id;
  const userId = bootstrap.data.user?.id || bootstrap.data.user?.username;
  const storageKey = tenantId && userId ? JSON.stringify([tenantId, userId]) : null;
  const user = bootstrap.data.user;
  const sharingOwner = !user?.isWorkspaceMember && bootstrap.data.permissions?.includes('work.execute') ? user?.id : undefined;
  const routes = <RouterProvider router={router} />;
  return <AppearanceProvider key={storageKey} storageKey={storageKey}>
    {sharingOwner ? <WindowShareProvider owner={sharingOwner}>{routes}</WindowShareProvider> : routes}
  </AppearanceProvider>;
}

function createRouter() {
  return createBrowserRouter([{ path: '/', element: <Shell />, errorElement: <div role="alert">页面加载失败，请刷新后重试。</div>, children: [
    { index: true, element: <Navigate to="/tasks" replace /> },
    { path: 'space', element: <WorkspacePage /> },
    { path: 'tasks', element: <section className="page task-center" aria-label="任务中心"><TaskPage /></section> },
    { path: 'tasks/new', element: <section className="page task-center"><NewTaskPage /></section> },
    { path: 'inbox', element: <section className="page task-center"><TaskAuxPage /></section> },
    { path: 'devices', element: <section className="page" aria-label="设备与 Agent"><DevicesPage /></section> },
    { path: 'workbench', element: <section className="page"><WorkbenchPage /></section> },
    { path: 'history', element: <HistoryRoute /> },
    { path: 'history/:id', element: <HistoryRoute /> },
    { path: 'settings', element: <Navigate to="/settings/assignment" replace /> },
    { path: 'settings/:section', element: <SettingsPage /> },
    { path: '*', element: <Navigate to="/tasks" replace /> }
  ] }]);
}

const router = createRouter();
export function App() { return <AppRoot />; }
