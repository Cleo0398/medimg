import {
  AppstoreOutlined,
  AuditOutlined,
  CloudUploadOutlined,
  DashboardOutlined,
  DoubleLeftOutlined,
  DoubleRightOutlined,
  DownOutlined,
  ExperimentOutlined,
  FundProjectionScreenOutlined,
  FolderOpenOutlined,
  KeyOutlined,
  LogoutOutlined,
  InfoCircleOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons';
import {
  Avatar,
  App as AntApp,
  Button,
  ConfigProvider,
  Dropdown,
  Layout,
  Menu,
  Space,
  Tag,
  Tooltip,
  Typography,
  type MenuProps,
} from 'antd';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, Outlet, useLocation, useMatch, useNavigate } from 'react-router';
import { primaryRole, selectPasswordChangeRequired, useAuthStore } from '@/features/auth/authStore';
import { useCan, type Permission } from '@/features/auth/permissions';
import { CHANGE_PASSWORD_PATH, HOME_PATH } from '@/features/auth/redirects';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import type { Messages } from '@/i18n/locales/vi';
import { NO_OVERRIDE, viewerTheme } from '@/app/viewerTheme';
import { LanguageSwitch } from './LanguageSwitch';
import { UnsavedDialog } from './UnsavedDialog';
import { LeaveGuardContext } from '@/features/auth/leaveGuard';
import { useLeaving } from './useLeaving';
import { useWorkspaceStore } from './workspaceStore';

interface NavItem {
  path: string;
  icon: ReactNode;
  labelKey: `nav.${keyof Messages['nav']}`;
  /** Shown only to users with this permission. */
  permission?: Permission;
}

const NAV_ITEMS: NavItem[] = [
  { path: '/dashboard', icon: <DashboardOutlined />, labelKey: 'nav.dashboard' },
  { path: '/cases', icon: <FolderOpenOutlined />, labelKey: 'nav.cases' },
  { path: '/samples', icon: <AppstoreOutlined />, labelKey: 'nav.samples' },
  { path: '/upload', icon: <CloudUploadOutlined />, labelKey: 'nav.upload', permission: 'upload' },
];

/** The Administration group (admins only). */
const ADMIN_ITEMS: NavItem[] = [
  { path: '/admin/users', icon: <TeamOutlined />, labelKey: 'nav.users' },
  { path: '/admin/models', icon: <ExperimentOutlined />, labelKey: 'nav.models' },
  { path: '/admin/audit', icon: <AuditOutlined />, labelKey: 'nav.audit' },
  { path: '/admin/resources', icon: <FundProjectionScreenOutlined />, labelKey: 'nav.resources' },
];

export function DemoBanner() {
  const { t } = useTranslation();
  return (
    <div className="demo-banner" role="note">
      {t('banner.demo')}
    </div>
  );
}

export default function AppLayout() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  // While a temporary password must be replaced, nothing else is offered.
  const mustChangePassword = useAuthStore(selectPasswordChangeRequired);
  const { signOut, confirmLeave, busy, spinning, asking, stay, leave } = useLeaving();
  const logoutButton = useRef<HTMLButtonElement>(null);
  const nameId = useId();
  const can = useCan();
  const role = primaryRole(user);

  // The viewer is one dark workspace with its navigation folded; the report page is not part of it.
  const isViewer = useMatch('/studies/:studyId') !== null;
  const viewerNavOpen = useWorkspaceStore((s) => s.viewerNavOpen);
  const setViewerNavOpen = useWorkspaceStore((s) => s.setViewerNavOpen);
  const resetWorkspace = useWorkspaceStore((s) => s.resetWorkspace);
  const [belowLg, setBelowLg] = useState(false);
  const collapsed = belowLg || (isViewer && !viewerNavOpen);
  useEffect(() => {
    if (!isViewer) resetWorkspace();
  }, [isViewer, resetWorkspace]);

  const navItems = mustChangePassword
    ? []
    : NAV_ITEMS.filter((i) => !i.permission || can(i.permission));
  const adminItems = mustChangePassword || !can('administer') ? [] : ADMIN_ITEMS;
  const selected = [...navItems, ...adminItems]
    .filter((i) => location.pathname === i.path || location.pathname.startsWith(`${i.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]?.path;

  const toMenuItem = (i: NavItem) => ({ key: i.path, icon: i.icon, label: t(i.labelKey) });
  const menuItems: MenuProps['items'] = [
    ...navItems.map(toMenuItem),
    ...(adminItems.length > 0
      ? [{ type: 'group' as const, label: t('nav.admin'), children: adminItems.map(toMenuItem) }]
      : []),
  ];

  const accountItems: MenuProps['items'] = [
    {
      key: 'who',
      label: user?.fullName ?? user?.username,
      disabled: true,
      className: 'app-header__who',
    },
    { key: 'password', icon: <KeyOutlined />, label: t('header.changePassword') },
    { key: 'about', icon: <InfoCircleOutlined />, label: t('header.about') },
    { type: 'divider' },
    { key: 'logout', icon: <LogoutOutlined />, label: t('header.logout') },
  ];
  const onAccountClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'password') void navigate(CHANGE_PASSWORD_PATH);
    if (key === 'about') void navigate('/about');
    if (key === 'logout') void signOut();
  };

  return (
    <Layout className="app-shell">
      <DemoBanner />
      <Layout className="app-shell__main">
        <Layout.Sider
          className="app-sider"
          width={208}
          breakpoint="lg"
          collapsedWidth={64}
          collapsed={collapsed}
          onBreakpoint={setBelowLg}
          trigger={null}
        >
          <Link to={HOME_PATH} className="app-sider__brand">
            <span className="brand-mark brand-mark--small" aria-hidden>
              <svg viewBox="0 0 32 32" width="22" height="22">
                <path
                  d="M6 16h5l2.5-7 5 14 2.5-7h5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span className="app-sider__name">{t('common.appName')}</span>
          </Link>
          <Menu
            theme="dark"
            mode="inline"
            selectedKeys={selected ? [selected] : []}
            items={menuItems}
            onClick={({ key }) => void navigate(key)}
          />
          {isViewer && !belowLg && (
            <button
              type="button"
              className="app-sider__trigger"
              aria-label={t(collapsed ? 'nav.expand' : 'nav.collapse')}
              aria-expanded={!collapsed}
              onClick={() => setViewerNavOpen(collapsed)}
            >
              {collapsed ? <DoubleRightOutlined /> : <DoubleLeftOutlined />}
            </button>
          )}
        </Layout.Sider>
        {/* Same tree on every route: only the theme changes, so leaving the viewer never shows a
            frame in the wrong theme, and nothing is remounted. */}
        <ConfigProvider theme={isViewer ? viewerTheme : NO_OVERRIDE}>
          <AntApp component={false}>
            <Layout className={isViewer ? 'app-main app-main--viewer' : 'app-main'}>
              <Layout.Header className="app-header">
                <Typography.Text type="secondary" className="app-header__tagline">
                  {t('common.appTagline')}
                </Typography.Text>
                <Space size="middle" wrap className="app-header__actions">
                  <LanguageSwitch />
                  <Dropdown
                    menu={{ items: accountItems, onClick: onAccountClick }}
                    trigger={['click']}
                  >
                    <Button
                      type="text"
                      className="app-header__account"
                      aria-label={t('header.account')}
                      aria-describedby={nameId}
                      title={t('header.account')}
                    >
                      <Space size={8}>
                        <Avatar size="small" icon={<UserOutlined />} />
                        <span id={nameId} className="app-header__user">
                          {user?.fullName ?? user?.username}
                        </span>
                        {role && <Tag color="cyan">{t(`roles.${role}`)}</Tag>}
                        <DownOutlined />
                      </Space>
                    </Button>
                  </Dropdown>
                  <Tooltip title={t('header.logout')}>
                    <Button
                      icon={<LogoutOutlined />}
                      aria-label={t('header.logout')}
                      ref={logoutButton}
                      aria-busy={busy}
                      loading={spinning}
                      onClick={() => void signOut()}
                    />
                  </Tooltip>
                </Space>
              </Layout.Header>
              {asking && (
                <UnsavedDialog
                  kind={asking}
                  onStay={stay}
                  onLeave={leave}
                  returnFocusTo={logoutButton}
                />
              )}
              <Layout.Content className="app-content">
                <ErrorBoundary resetKey={location.pathname}>
                  <LeaveGuardContext.Provider value={confirmLeave}>
                    <Outlet />
                  </LeaveGuardContext.Provider>
                </ErrorBoundary>
              </Layout.Content>
            </Layout>
          </AntApp>
        </ConfigProvider>
      </Layout>
    </Layout>
  );
}
