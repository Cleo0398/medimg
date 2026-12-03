import { InfoCircleOutlined, WarningOutlined } from '@ant-design/icons';
import { Alert } from 'antd';
import { useTranslation } from 'react-i18next';
import type { InputCheckDto } from '@/api/types';
import { orderedReasons } from './inputCheck';

/**
 * Says whether the AI model fits the image of a finished run: a warning with one bullet
 * per reason, a "not checked" note, or nothing (OK, unchecked and old runs).
 * Pure function of the run's outcome, so it never remounts on a heatmap toggle.
 */
export function InputCheckNotice({ check }: { check: InputCheckDto | null | undefined }) {
  const { t } = useTranslation();
  if (!check) return null;

  if (check.status === 'UNAVAILABLE') {
    return (
      <Alert
        type="info"
        showIcon
        role="status"
        className="input-check-notice input-check-notice--info"
        data-testid="input-check-note"
        icon={<InfoCircleOutlined aria-hidden aria-label={undefined} />}
        title={t('ai.inputCheck.unavailable')}
      />
    );
  }

  if (check.status !== 'WARNING') return null;

  const reasons = orderedReasons(check);
  const notChest = reasons.some((r) => r.code === 'NOT_CHEST_XRAY');
  return (
    <Alert
      type="warning"
      showIcon
      className="input-check-notice"
      data-testid="input-check-notice"
      icon={<WarningOutlined aria-hidden aria-label={undefined} />}
      title={t(notChest ? 'ai.inputCheck.titleNotChest' : 'ai.inputCheck.titleQuality')}
      description={
        <>
          <p className="input-check-notice__desc">
            {t(notChest ? 'ai.inputCheck.descNotChest' : 'ai.inputCheck.descQuality')}
          </p>
          {reasons.length > 0 && (
            <ul className="input-check-notice__reasons">
              {reasons.map((r) => (
                <li key={r.code}>
                  {t(`ai.inputCheck.reason.${r.code}`, { width: r.width, height: r.height })}
                </li>
              ))}
            </ul>
          )}
        </>
      }
    />
  );
}
