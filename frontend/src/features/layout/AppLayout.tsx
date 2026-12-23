import {
  DoubleLeftOutlined,
  DoubleRightOutlined,
  DownOutlined,
  KeyOutlined,
  LogoutOutlined,
  InfoCircleOutlined,
  UserOutlined,
} from '@ant-design/icons';
import {
  Avatar,
  App as AntApp,
  Button,
  ConfigProvider,
  Dropdown,
  Layout,
  Space,
  Tag,
  Tooltip,
  Typography,
  type MenuProps,
} from 'antd';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet, useLocation, useMatch, useNavigate } from 'react-router';
import { primaryRole, useAuthStore } from '@/features/auth/authStore';
import { CHANGE_PASSWORD_PATH } from '@/features/auth/redirects';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import { NO_OVERRIDE, viewerTheme } from '@/app/viewerTheme';
import { LanguageSwitch } from './LanguageSwitch';
import { Brand, NavMenu } from './NavMenu';
import { UnsavedDialog } from './UnsavedDialog';
import { LeaveGuardContext } from '@/features/auth/leaveGuard';
import { useLeaving } from './useLeaving';
import { useNavEntries } from './useNavEntries';
import { useWorkspaceStore } from './workspaceStore';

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
  const { signOut, confirmLeave, busy, spinning, asking, stay, leave } = useLeaving();
  const logoutButton = useRef<HTMLButtonElement>(null);
  const nameId = useId();
  const { items: menuItems, selected } = useNavEntries();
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
          <Brand />
          <NavMenu items={menuItems} selected={selected} onChoose={(key) => void navigate(key)} />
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
