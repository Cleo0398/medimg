import { WarningFilled } from '@ant-design/icons';
import { Button, Modal } from 'antd';
import { useCallback, useEffect, useId, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Asked when Log out could not save the open draft. "Back to the draft" is the safe choice: it has
 * the focus, and Escape does the same. A click outside decides nothing.
 */
export function SignOutDialog({
  onStay,
  onLeave,
  returnFocusTo,
}: {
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
          <WarningFilled className="signout-dialog__icon" aria-hidden />
          {t('header.logoutUnsaved.title')}
        </>
      }
      closable={false}
      mask={{ closable: false }}
      keyboard
      onCancel={onStay}
      footer={null}
      width={400}
      className="signout-dialog"
    >
      <p
        id={bodyId}
        className="signout-dialog__body"
        ref={(el) => {
          // The dialog interrupts what the user was doing, so it is announced as an alert dialog.
          const dialog = el?.closest('[role="dialog"]');
          dialog?.setAttribute('role', 'alertdialog');
          dialog?.setAttribute('aria-describedby', bodyId);
        }}
      >
        {t('header.logoutUnsaved.body')}
      </p>
      <div className="signout-dialog__actions">
        <Button type="primary" block ref={focusStay} onClick={onStay}>
          {t('header.logoutUnsaved.stay')}
        </Button>
        <Button danger block onClick={onLeave}>
          {t('header.logoutUnsaved.leave')}
        </Button>
      </div>
    </Modal>
  );
}
