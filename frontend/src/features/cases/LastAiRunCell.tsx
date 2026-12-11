import { Typography } from 'antd';
import { useTranslation } from 'react-i18next';
import type { CaseLastAiRun } from '@/api/types';
import { PredictionStatusTag } from '@/features/ai/PredictionStatusTag';
import { formatDateTime } from '@/shared/lib/format';

/** The status of a case's latest AI job with its time, or a plain line when none was run. */
export function LastAiRunCell({ run }: { run: CaseLastAiRun | null }) {
  const { t, i18n } = useTranslation();
  if (!run) return <Typography.Text type="secondary">{t('cases.noAiRun')}</Typography.Text>;
  return (
    <span className="last-ai-run">
      <PredictionStatusTag status={run.status} />
      <time className="last-ai-run__time" dateTime={run.at}>
        {formatDateTime(run.at, i18n.language)}
      </time>
    </span>
  );
}
