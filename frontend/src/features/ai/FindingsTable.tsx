import { EyeInvisibleOutlined, EyeOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { Button, Table, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FindingDto, Uuid } from '@/api/types';
import {
  FindingReviewActions,
  ReviewDetails,
  ReviewStatusTag,
  UnreviewedFilter,
} from '@/features/review/FindingReview';
import { isUnreviewed } from '@/features/review/reviewModel';
import { formatScore } from '@/shared/lib/format';
import { sortFindings } from './findings';
import { findingDisplay, useLabelName } from './labelNames';
import { stackTableComponents } from './stackTableComponents';

interface FindingsTableProps {
  studyId: Uuid;
  findings: FindingDto[];
  /** 0..1 */
  threshold: number;
  heatmaps: Record<string, string>;
  visibleHeatmaps: readonly string[];
  onToggleHeatmap: (label: string) => void;
}

export function ConfidenceBar({ value, threshold }: { value: number; threshold: number }) {
  const { t, i18n } = useTranslation();
  const above = value >= threshold;
  const score = Math.max(0, Math.min(1, value));
  const pct = score * 100;
  return (
    <div className="confidence">
      <div
        className="confidence__track"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={score}
        aria-valuetext={t('ai.scoreMeter', {
          score: formatScore(value, i18n.language),
          threshold: formatScore(threshold, i18n.language),
        })}
      >
        <div
          className={`confidence__fill${above ? ' confidence__fill--above' : ''}`}
          style={{ width: `${pct}%` }}
        />
        <div
          className="confidence__threshold"
          style={{ left: `${threshold * 100}%` }}
          data-testid="threshold-line"
        />
      </div>
      <span className={`confidence__value${above ? ' confidence__value--above' : ''}`}>
        {formatScore(value, i18n.language)}
      </span>
    </div>
  );
}

/**
 * Tooltip body: the full name first, so a name cut by the layout can still be read, then the
 * model's own name when it differs, then the hint.
 */
function tip(text: string, hint: string, modelLine?: string) {
  return (
    <>
      <div className="finding-tip__label">{text}</div>
      {modelLine && <div className="finding-tip__model">{modelLine}</div>}
      <div>{hint}</div>
    </>
  );
}

/**
 * Findings of a classification run, highest score first: heatmap toggle, score against the
 * run's threshold, and the doctor's review (status, Accept / Edit / Reject, note).
 */
export function FindingsTable({
  studyId,
  findings,
  threshold,
  heatmaps,
  visibleHeatmaps,
  onToggleHeatmap,
}: FindingsTableProps) {
  const { t, i18n } = useTranslation();
  const nameOf = useLabelName();
  const [unreviewedOnly, setUnreviewedOnly] = useState(false);
  const rows = sortFindings(findings).filter((f) => !unreviewedOnly || isUnreviewed(f));

  const columns: ColumnsType<FindingDto> = [
    {
      title: t('ai.label'),
      dataIndex: 'label',
      className: 'findings__label-col',
      // Room for the longest word of any name ("cardiomediastinum", bold) next to the eye icon.
      width: 152,
      render: (label: string, f) => {
        const hasHeatmap = !!heatmaps[label];
        const strong = (f.confidence ?? 0) >= threshold;
        const { text: shown, model } = findingDisplay(f, nameOf);
        const modelLine = model ? t('labels.modelLabel', { label: model }) : undefined;
        if (!hasHeatmap) {
          return (
            <Tooltip title={tip(shown, t('ai.noHeatmap'), modelLine)} trigger={['hover', 'focus']}>
              <Typography.Text
                className="finding-label"
                tabIndex={model ? 0 : undefined}
                strong={strong}
                type={strong ? undefined : 'secondary'}
                delete={f.reviewStatus === 'REJECTED'}
              >
                {shown}
              </Typography.Text>
            </Tooltip>
          );
        }
        const visible = visibleHeatmaps.includes(label);
        return (
          <Tooltip
            title={tip(shown, t('ai.toggleHeatmap'), modelLine)}
            trigger={['hover', 'focus']}
          >
            <Button
              type="link"
              size="small"
              className="finding-toggle"
              aria-pressed={visible}
              icon={visible ? <EyeOutlined /> : <EyeInvisibleOutlined />}
              onClick={() => onToggleHeatmap(label)}
            >
              <span
                className="finding-label"
                style={{
                  fontWeight: strong ? 600 : 400,
                  textDecoration: f.reviewStatus === 'REJECTED' ? 'line-through' : undefined,
                }}
              >
                {shown}
              </span>
            </Button>
          </Tooltip>
        );
      },
    },
    {
      title: (
        <span className="findings__score-title">
          {t('ai.score')}{' '}
          <Tooltip title={t('ai.scoreHelp')} trigger={['hover', 'focus']}>
            <InfoCircleOutlined
              role="img"
              tabIndex={0}
              aria-label={t('ai.scoreHelpLabel')}
              onClick={(event) => event.stopPropagation()}
            />
          </Tooltip>
        </span>
      ),
      dataIndex: 'confidence',
      className: 'findings__score-col',
      // A fixed width keeps the bar readable (at least 32 px) whatever the names take.
      width: 104,
      render: (v: number | null) => <ConfidenceBar value={v ?? 0} threshold={threshold} />,
    },
    {
      title: t('review.column'),
      key: 'review',
      render: (_, f) => (
        <div className="review-cell">
          <ReviewStatusTag finding={f} />
          <FindingReviewActions
            studyId={studyId}
            finding={f}
            name={findingDisplay(f, nameOf).text}
          />
          <ReviewDetails finding={f} />
        </div>
      ),
    },
  ];

  return (
    <div className="findings">
      <Typography.Text type="secondary" className="findings__legend">
        <span className="findings__legend-line" aria-hidden />
        {t('ai.thresholdLegend', { value: formatScore(threshold, i18n.language) })}
      </Typography.Text>
      <UnreviewedFilter findings={findings} checked={unreviewedOnly} onChange={setUnreviewedOnly} />
      <Table<FindingDto>
        className="stack-table"
        components={stackTableComponents}
        size="small"
        rowKey={(f) => f.id || f.label}
        columns={columns}
        dataSource={rows}
        pagination={false}
        locale={{ emptyText: t(unreviewedOnly ? 'review.allReviewed' : 'ai.noFindings') }}
        rowClassName={(f) => ((f.confidence ?? 0) >= threshold ? 'finding-row--above' : '')}
      />
    </div>
  );
}
