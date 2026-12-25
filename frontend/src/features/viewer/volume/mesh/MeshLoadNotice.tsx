import { ReloadOutlined, WarningOutlined } from '@ant-design/icons';
import { Alert, Button } from 'antd';
import { useId, type FocusEvent, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { nameList } from './meshLoads';

interface MeshLoadNoticeProps {
  /** The names of the structures whose meshes did not load, as the structures list writes them. */
  names: readonly string[];
  /** At least one other mesh is drawn. */
  othersShown: boolean;
  /** No mesh is drawn: the notice covers the scene. */
  all: boolean;
  /** The user's retry is running. */
  retrying: boolean;
  /** The live region is announced again when this changes. */
  announceKey: string;
  onRetry: () => void;
  retryRef: Ref<HTMLButtonElement>;
  onRetryFocus: () => void;
  onRetryBlur: (event: FocusEvent) => void;
}

/**
 * Names the structures whose meshes did not load, with a Retry that asks for fresh links. The live
 * region and the button are separate elements, so the region can be announced again without
 * replacing the button that has the focus.
 */
export function MeshLoadNotice({
  names,
  othersShown,
  all,
  retrying,
  announceKey,
  onRetry,
  retryRef,
  onRetryFocus,
  onRetryBlur,
}: MeshLoadNoticeProps) {
  const { t, i18n } = useTranslation();
  const messageId = useId();
  const list = nameList(names, i18n.language, (count) => t('viewer.mesh.failedMore', { count }));
  const message = t(names.length === 1 ? 'viewer.mesh.failedOne' : 'viewer.mesh.failedMany', {
    names: list,
  });
  const busy = retrying ? true : undefined;
  const retry = (
    <Button
      ref={retryRef}
      size="small"
      className={all ? undefined : 'mesh-view__notice-retry'}
      icon={<ReloadOutlined aria-hidden />}
      loading={retrying}
      aria-describedby={messageId}
      onClick={onRetry}
      onFocus={onRetryFocus}
      onBlur={onRetryBlur}
    >
      {t('common.retry')}
    </Button>
  );

  if (all) {
    return (
      <div className="mpr-view__status mpr-view__status--error mesh-view__status">
        <div key={announceKey} role="alert" aria-busy={busy} className="mesh-view__status-message">
          <WarningOutlined />
          <span id={messageId}>{message}</span>
        </div>
        {retry}
      </div>
    );
  }
  return (
    <div className="mesh-view__notice">
      <Alert
        key={announceKey}
        type="warning"
        showIcon
        aria-busy={busy}
        title={<span id={messageId}>{message}</span>}
        description={othersShown ? t('viewer.mesh.failedOthers') : undefined}
      />
      {retry}
    </div>
  );
}
