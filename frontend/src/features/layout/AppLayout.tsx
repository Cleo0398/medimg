import {
  DoubleLeftOutlined,
  DoubleRightOutlined,
  DownOutlined,
  KeyOutlined,
  LogoutOutlined,
  InfoCircleOutlined,
  MenuOutlined,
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
import { useMediaQuery } from '@/shared/lib/useMediaQuery';
import { LanguageSwitch } from './LanguageSwitch';
import { NavDrawer } from './NavDrawer';
import { Brand, NavMenu } from './NavMenu';
import { UnsavedDialog } from './UnsavedDialog';
import { LeaveGuardContext } from '@/features/auth/leaveGuard';
import { useHeaderHeight } from './useHeaderHeight';
import { useInputModality } from './useInputModality';
import { useLeaving } from './useLeaving';
import { NARROW_SCREEN, useNavEntries } from './useNavEntries';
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
  // Read at the first render, so a phone never paints the side column before it is dropped.
  const narrow = useMediaQuery(NARROW_SCREEN);
  const { items: menuItems, selected } = useNavEntries();
  const hasEntries = menuItems !== undefined && menuItems.length > 0;

  // The phone menu is open for one history entry: any move to another one closes it (a link, Back,
  // a change of the query), and so does a wide window.
  const drawerId = useId();
  const [menuOpenAt, setMenuOpenAt] = useState<string | null>(null);
  if (menuOpenAt !== null && (!narrow || menuOpenAt !== location.key)) {
    setMenuOpenAt(null);
  }
  const menuOpen = narrow && menuOpenAt === location.key;
  const menuButton = useRef<HTMLButtonElement>(null);
  const headerRef = useHeaderHeight();
  useInputModality();
  const wasOpen = useRef(false);
  // Whatever closes the menu, focus goes back to its button; it is gone when the window widened.
  useEffect(() => {
    if (wasOpen.current && !menuOpen) menuButton.current?.focus();
    wasOpen.current = menuOpen;
  }, [menuOpen]);
  const closeMenu = () => setMenuOpenAt(null);
  const chooseFromMenu = (path: string) => {
    closeMenu();
    void navigate(path);
  };
  const role = primaryRole(user);

  // The viewer is one dark workspace with its navigation folded; the report page is not part of it.
  const isViewer = useMatch('/studies/:studyId') !== null;
  const viewerNavOpen = useWorkspaceStore((s) => s.viewerNavOpen);
  const setViewerNavOpen = useWorkspaceStore((s) => s.setViewerNavOpen);
  const resetWorkspace = useWorkspaceStore((s) => s.resetWorkspace);
  const collapsed = isViewer && !viewerNavOpen;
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
        {!narrow && (
          <Layout.Sider
            className="app-sider"
            width={208}
            collapsedWidth={64}
            collapsed={collapsed}
            trigger={null}
          >
            <Brand />
            <NavMenu items={menuItems} selected={selected} onChoose={(key) => void navigate(key)} />
            {isViewer && (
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
        )}
        {narrow && hasEntries && (
          <NavDrawer
            open={menuOpen}
            id={drawerId}
            items={menuItems}
            selected={selected}
            onClose={closeMenu}
            onChoose={chooseFromMenu}
          />
        )}
        {/* Same tree on every route: only the theme changes, so leaving the viewer never shows a
            frame in the wrong theme, and nothing is remounted. */}
        <ConfigProvider theme={isViewer ? viewerTheme : NO_OVERRIDE}>
          <AntApp component={false}>
            <Layout className={isViewer ? 'app-main app-main--viewer' : 'app-main'}>
              <Layout.Header ref={headerRef} className="app-header">
                {narrow && hasEntries && (
                  <Button
                    ref={menuButton}
                    type="text"
                    size="large"
                    className="app-header__menu"
                    icon={<MenuOutlined aria-hidden />}
                    aria-label={t('nav.openMenu')}
                    aria-expanded={menuOpen}
                    aria-controls={menuOpen ? drawerId : undefined}
                    onClick={() => setMenuOpenAt(location.key)}
                  />
                )}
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
