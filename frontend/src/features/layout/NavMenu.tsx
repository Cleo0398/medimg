import { Menu, type MenuProps } from 'antd';
import type { KeyboardEventHandler } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { HOME_PATH } from '@/features/auth/redirects';

/** The brand link to the home page, in the side column and at the top of the phone menu. */
export function Brand({ onClick }: { onClick?: () => void }) {
  const { t } = useTranslation();
  return (
    <Link to={HOME_PATH} className="app-sider__brand" onClick={onClick}>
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
  );
}

interface NavMenuProps {
  items: MenuProps['items'];
  selected: string | undefined;
  onChoose: (path: string) => void;
  onKeyDown?: KeyboardEventHandler<HTMLUListElement>;
}

/** The dark navigation menu. */
export function NavMenu({ items, selected, onChoose, onKeyDown }: NavMenuProps) {
  return (
    <Menu
      theme="dark"
      mode="inline"
      selectedKeys={selected ? [selected] : []}
      items={items}
      onClick={({ key }) => onChoose(key)}
      onKeyDown={onKeyDown}
    />
  );
}
