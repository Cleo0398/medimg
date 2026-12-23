import { CloseOutlined } from '@ant-design/icons';
import { Drawer, type MenuProps } from 'antd';
import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { theme } from '@/app/theme';
import { Brand, NavMenu } from './NavMenu';

interface NavDrawerProps {
  open: boolean;
  id: string;
  items: MenuProps['items'];
  selected: string | undefined;
  onClose: () => void;
  onChoose: (path: string) => void;
}

const ENTRY = '[role="menuitem"]:not([aria-disabled="true"])';

/** The entry to land on: the page being shown, or else the first one. */
function entryIn(panel: ParentNode | null): HTMLElement | null {
  return (
    panel?.querySelector<HTMLElement>('[role="menuitem"][aria-current="page"]') ??
    panel?.querySelector<HTMLElement>(ENTRY) ??
    null
  );
}

/** Puts the focus on the entry to land on when the menu opens, once its content is in the page. */
function FocusOnMount({ panel }: { panel: RefObject<HTMLElement | null> }) {
  useEffect(() => {
    entryIn(panel.current)?.focus();
  }, [panel]);
  return null;
}

/**
 * The navigation as a menu that slides in from the left on a phone. Focus goes to the current
 * entry on opening, and Tab and Shift+Tab cycle over the brand link, the close button and the
 * entries, so the page behind is never reached. Space chooses an entry, as Enter does.
 */
export function NavDrawer({ open, id, items, selected, onClose, onChoose }: NavDrawerProps) {
  const { t } = useTranslation();
  const content = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (event.key === ' ' && target.matches(ENTRY)) {
      event.preventDefault();
      target.click();
      return;
    }
    if (event.key !== 'Tab') return;
    const panel = event.currentTarget;
    const brand = panel.querySelector<HTMLElement>('.app-sider__brand');
    const close = panel.querySelector<HTMLElement>('.app-nav-drawer__close');
    const inList = target.closest('[role="menu"]') !== null;
    let next: HTMLElement | null | undefined;
    if (event.shiftKey) {
      if (inList) next = close;
      else if (target === brand) next = entryIn(panel);
    } else if (inList) next = brand;
    else if (target === close) next = entryIn(panel);
    if (!next) return;
    event.preventDefault();
    next.focus();
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="left"
      size="min(280px, 85vw)"
      closable={false}
      destroyOnHidden
      rootClassName="app-nav-drawer"
      id={id}
      aria-label={t('nav.mainMenu')}
      autoFocus={false}
      focusable={{ focusTriggerAfterClose: false }}
      styles={{ section: { background: theme.components?.Layout?.siderBg } }}
      afterOpenChange={(visible) => {
        const active = document.activeElement;
        if (visible && !(active instanceof HTMLElement && active.matches(ENTRY))) {
          entryIn(content.current)?.focus();
        }
      }}
      onKeyDown={onKeyDown}
    >
      <div ref={content} className="app-nav-drawer__content">
        <FocusOnMount panel={content} />
        <div className="app-nav-drawer__head">
          <Brand onClick={onClose} />
          <button
            type="button"
            className="app-nav-drawer__close"
            aria-label={t('nav.closeMenu')}
            onClick={onClose}
          >
            <CloseOutlined aria-hidden />
          </button>
        </div>
        <NavMenu items={items} selected={selected} onChoose={onChoose} />
      </div>
    </Drawer>
  );
}
