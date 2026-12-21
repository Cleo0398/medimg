import { WarningFilled } from '@ant-design/icons';
import { Button, Modal } from 'antd';
import { useCallback, useEffect, useId, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Asked when logging out or leaving could not save the open draft. "Back to the draft" is the safe choice: it has
 * the focus, and Escape does the same. A click outside decides nothing.
 */
export function UnsavedDialog({
  kind,
  onStay,
  onLeave,
  returnFocusTo,
}: {
  /** Logging out, or leaving the draft for another page or version. */
  kind: 'logout' | 'page';
  onStay: () => void;
  onLeave: () => void;
  /** Where the focus goes when the control that opened the dialog is gone (the account menu). */
  returnFocusTo: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  // The button mounts once the dialog's portal is open, so it takes the focus as it appears.
  const focusStay = useCallback((el: HTMLButtonElement | null) => el?.focus(), []);
  const [opener] = useState(() => document.activeElement);
  useEffect(() => {
    // The dialog is not part of the page, so the focus goes back to where it was. A menu item is
    // closed by the click that chose it, so the focus then goes to the button beside the menu.
    const fallback = returnFocusTo.current;
    return () => {
      const back =
        opener instanceof HTMLElement &&
        opener.isConnected &&
        opener !== document.body &&
        !opener.closest('[role="menu"]');
      (back ? opener : fallback)?.focus();
    };
  }, [opener, returnFocusTo]);
  return (
    <Modal
      open
      title={
        <>
          <WarningFilled className="unsaved-dialog__icon" aria-hidden />
          {t('header.logoutUnsaved.title')}
        </>
      }
      closable={false}
      mask={{ closable: false }}
      keyboard
      onCancel={onStay}
      footer={null}
      width={400}
      className="unsaved-dialog"
    >
      <p
        id={bodyId}
        className="unsaved-dialog__body"
        ref={(el) => {
          // The dialog interrupts what the user was doing, so it is announced as an alert dialog.
          const dialog = el?.closest('[role="dialog"]');
          dialog?.setAttribute('role', 'alertdialog');
          dialog?.setAttribute('aria-describedby', bodyId);
        }}
      >
        {t(kind === 'logout' ? 'header.logoutUnsaved.body' : 'header.leaveUnsaved.body')}
      </p>
      <div className="unsaved-dialog__actions">
        <Button type="primary" block ref={focusStay} onClick={onStay}>
          {t('header.logoutUnsaved.stay')}
        </Button>
        <Button danger block onClick={onLeave}>
          {t(kind === 'logout' ? 'header.logoutUnsaved.leave' : 'header.leaveUnsaved.leave')}
        </Button>
      </div>
    </Modal>
  );
}
