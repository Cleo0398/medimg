import { DoubleLeftOutlined, DoubleRightOutlined } from '@ant-design/icons';
import { Tooltip } from 'antd';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useWorkspaceStore } from '@/features/layout/workspaceStore';

/**
 * The AI panel beside the image with the button that hides and shows it. The button sits right
 * before the panel in the page order and straddles its edge; when the layout stacks it becomes a
 * full-width bar above the panel. A hidden panel has the `hidden` attribute, so nothing inside it
 * can take focus; if focus was inside when it hid, it moves to the button.
 */
export function AiPanelAside({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const panelId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const handleRef = useRef<HTMLButtonElement>(null);
  const hidden = useWorkspaceStore((s) => s.aiPanelHidden);
  const setHidden = useWorkspaceStore((s) => s.setAiPanelHidden);

  // The store notifies before React redraws, while focus is still inside the panel: take it
  // then, because a hidden element loses focus on its own and the user would land on the page.
  useEffect(
    () =>
      useWorkspaceStore.subscribe((state, previous) => {
        if (state.aiPanelHidden && !previous.aiPanelHidden) {
          if (panelRef.current?.contains(document.activeElement)) handleRef.current?.focus();
        }
      }),
    [],
  );

  const label = t(hidden ? 'viewer.panel.show' : 'viewer.panel.hide');
  const Icon = hidden ? DoubleLeftOutlined : DoubleRightOutlined;
  return (
    <>
      <Tooltip title={label} placement="left">
        <button
          ref={handleRef}
          type="button"
          className="panel-handle"
          aria-label={label}
          aria-expanded={!hidden}
          aria-controls={panelId}
          onClick={() => setHidden(!hidden)}
        >
          <Icon aria-hidden />
          <span className="panel-handle__label" aria-hidden>
            {label}
          </span>
        </button>
      </Tooltip>
      <aside ref={panelRef} id={panelId} className="viewer-page__ai" hidden={hidden}>
        {children}
      </aside>
    </>
  );
}
