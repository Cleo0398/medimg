import {
  AppstoreOutlined,
  AuditOutlined,
  CloudUploadOutlined,
  DashboardOutlined,
  ExperimentOutlined,
  FundProjectionScreenOutlined,
  FolderOpenOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import type { MenuProps } from 'antd';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';
import { selectPasswordChangeRequired, useAuthStore } from '@/features/auth/authStore';
import { useCan, type Permission } from '@/features/auth/permissions';
import type { Messages } from '@/i18n/locales/vi';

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

/** The window width below which the navigation opens from a button instead of a side column. */
export const NARROW_SCREEN = '(max-width: 991.98px)';

/**
 * The navigation entries of the signed-in user and the path of the current one. The side column
 * and the phone menu both render this list, so they cannot differ.
 */
export function useNavEntries(): { items: MenuProps['items']; selected: string | undefined } {
  const { t } = useTranslation();
  const location = useLocation();
  const can = useCan();
  // While a temporary password must be replaced, nothing else is offered.
  const mustChangePassword = useAuthStore(selectPasswordChangeRequired);

  const navItems = mustChangePassword
    ? []
    : NAV_ITEMS.filter((i) => !i.permission || can(i.permission));
  const adminItems = mustChangePassword || !can('administer') ? [] : ADMIN_ITEMS;
  const selected = [...navItems, ...adminItems]
    .filter((i) => location.pathname === i.path || location.pathname.startsWith(`${i.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]?.path;

  // A screen reader hears the current page; rc-menu passes unknown keys on to the `li`.
  const toMenuItem = (i: NavItem) => ({
    key: i.path,
    icon: i.icon,
    label: t(i.labelKey),
    'aria-current': i.path === selected ? ('page' as const) : undefined,
  });
  const items: MenuProps['items'] = [
    ...navItems.map(toMenuItem),
    ...(adminItems.length > 0
      ? [{ type: 'group' as const, label: t('nav.admin'), children: adminItems.map(toMenuItem) }]
      : []),
  ];
  return { items, selected };
}
