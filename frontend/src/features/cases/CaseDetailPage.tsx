import { ArrowLeftOutlined, CloudUploadOutlined, StarFilled } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Button, Card, Empty, Result, Skeleton, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { patientsApi, studiesApi } from '@/api/endpoints';
import { toAppError } from '@/api/problem';
import { queryKeys } from '@/api/queryKeys';
import { isVolumeInput, type PredictionDto, type StudyDto } from '@/api/types';
import { isSegmentationResult, sortFindings, topFinding } from '@/features/ai/findings';
import { useLabelName } from '@/features/ai/labelNames';
import { PredictionStatusTag } from '@/features/ai/PredictionStatusTag';
import { useCan } from '@/features/auth/permissions';
import { StudyReportStatus } from '@/features/reports/StudyReportStatus';
import { CaseSampleCard } from '@/features/samples/CaseSampleCard';
import { PausedNote } from '@/features/workers/PausedNote';
import { PresignedThumbnail } from '@/shared/components/PresignedThumbnail';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { hasText } from '@/shared/lib/hasText';
import { formatDateTime, formatDurationMs } from '@/shared/lib/format';
import { useScrollsSideways } from '@/shared/lib/useScrollsSideways';
import { CaseSummary } from './CaseSummary';

/**
 * The top finding reads "name · score 0.87". The score and its word stay on one line, so a narrow
 * column breaks between the name and the score instead of inside a word of the score.
 */
function TopFindingText({ text }: { text: string }) {
  const at = text.lastIndexOf(' · ');
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at + 3)}
      <span className="keep-together">{text.slice(at + 3)}</span>
    </>
  );
}

export default function CaseDetailPage() {
  const { caseId = '' } = useParams();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const can = useCan();
  const uploadPath = `/upload?caseId=${caseId}`;

  const patient = useQuery({
    queryKey: queryKeys.patients.detail(caseId),
    queryFn: () => patientsApi.get(caseId),
    enabled: !!caseId,
  });
  const studies = useQuery({
    queryKey: queryKeys.patients.studies(caseId),
    queryFn: () => patientsApi.studies(caseId),
    enabled: !!caseId,
  });

  if (patient.isError && toAppError(patient.error).status === 404) {
    return (
      <Result
        status="404"
        title={t('caseDetail.notFound')}
        extra={
          <Button onClick={() => void navigate('/cases')}>{t('caseDetail.backToList')}</Button>
        }
      />
    );
  }

  const p = patient.data;

  return (
    <div className="page">
      <div className="page__header">
        <div>
          <Link to="/cases" className="back-link">
            <ArrowLeftOutlined /> {t('caseDetail.backToList')}
          </Link>
          <Typography.Title level={3} style={{ margin: '4px 0 0' }}>
            {p?.code ?? <Skeleton.Input active size="small" />}
            {p?.sample && (
              <Tag color="gold" icon={<StarFilled />} className="page__title-tag">
                {t('caseDetail.sampleTag')}
              </Tag>
            )}
          </Typography.Title>
        </div>
        {can('upload') && (
          <Button
            type="primary"
            icon={<CloudUploadOutlined />}
            onClick={() => void navigate(uploadPath)}
          >
            {t('caseDetail.upload')}
          </Button>
        )}
      </div>

      {patient.isError && <ProblemAlert error={patient.error} style={{ marginBottom: 16 }} />}

      <CaseSummary patient={p} />

      {p && <CaseSampleCard patient={p} />}

      <Typography.Title level={4}>{t('caseDetail.studies')}</Typography.Title>
      {studies.isError && (
        <ProblemAlert
          error={studies.error}
          onRetry={() => void studies.refetch()}
          style={{ marginBottom: 16 }}
        />
      )}
      {studies.isPending ? (
        <Skeleton active />
      ) : studies.data && studies.data.length > 0 ? (
        <div className="study-list">
          {studies.data.map((s) => (
            <StudyCard key={s.id} study={s} onThumbError={() => void studies.refetch()} />
          ))}
        </div>
      ) : (
        <Empty description={t('caseDetail.noStudies')}>
          {can('upload') && (
            <Button icon={<CloudUploadOutlined />} onClick={() => void navigate(uploadPath)}>
              {t('caseDetail.upload')}
            </Button>
          )}
        </Empty>
      )}
    </div>
  );
}

function StudyCard({ study, onThumbError }: { study: StudyDto; onThumbError: () => void }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const viewerPath = `/studies/${study.id}`;
  const dims = study.series[0]?.dims?.join('×');

  return (
    <Card size="small" className="study-card">
      <div className="study-card__body">
        <Link to={viewerPath} className="study-card__media" aria-label={t('caseDetail.openViewer')}>
          <PresignedThumbnail
            url={study.series[0]?.thumbnailUrl}
            alt={[study.modality, study.bodyPart].filter(hasText).join(' ')}
            className="study-card__thumb"
            placeholder={{ modality: study.modality, bodyPart: study.bodyPart }}
            onError={onThumbError}
          />
        </Link>
        <div className="study-card__meta">
          <div className="study-card__title">
            <Tag color="blue">{study.modality}</Tag>
            <Tag>{study.bodyPart}</Tag>
            {study.inputType !== 'IMAGE_2D' && (
              <Tag>{t(`caseDetail.inputTypes.${study.inputType}`)}</Tag>
            )}
            {isVolumeInput(study.inputType) && (
              <Tag color="geekblue">{t('caseDetail.volume', { dims: dims ?? '' })}</Tag>
            )}
            <Typography.Text type="secondary">
              {formatDateTime(study.createdAt, i18n.language)}
            </Typography.Text>
          </div>
          <div className="study-card__actions">
            <Button size="small" onClick={() => void navigate(viewerPath)}>
              {t('caseDetail.openViewer')}
            </Button>
            <StudyReportStatus studyId={study.id} />
          </div>
          <Typography.Text strong style={{ display: 'block', margin: '12px 0 4px' }}>
            {t('caseDetail.aiHistory')}
          </Typography.Text>
          <StudyJobsTable studyId={study.id} />
        </div>
      </div>
    </Card>
  );
}

function StudyJobsTable({ studyId }: { studyId: string }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  // The region is a tab stop exactly when the table scrolls inside it.
  const { ref: regionRef, scrolls } = useScrollsSideways();
  const jobs = useQuery({
    queryKey: queryKeys.studies.predictions(studyId),
    queryFn: () => studiesApi.predictions(studyId),
  });

  const nameOf = useLabelName();
  const runPath = (jobId: string) => `/studies/${studyId}?job=${jobId}`;

  const columns: ColumnsType<PredictionDto> = [
    {
      title: t('caseDetail.queuedAt'),
      dataIndex: 'queuedAt',
      render: (v: string, r) => (
        <Link to={runPath(r.jobId)} onClick={(e) => e.stopPropagation()}>
          {formatDateTime(v, i18n.language)}
        </Link>
      ),
    },
    {
      title: t('caseDetail.model'),
      key: 'model',
      render: (_, r) => `${r.model.code}@${r.model.version}`,
    },
    {
      title: t('caseDetail.status'),
      dataIndex: 'status',
      render: (s: PredictionDto['status']) => <PredictionStatusTag status={s} />,
    },
    {
      title: t('caseDetail.topFinding'),
      key: 'top',
      className: 'jobs__top-col',
      render: (_, r) => {
        const top = sortFindings(r.findings)[0];
        if (isSegmentationResult(r)) return t('ai.structures', { count: r.findings.length });
        if (!top) return t('common.none');
        const { text, model } = topFinding(top, i18n.language, t, nameOf);
        if (!model) return <TopFindingText text={text} />;
        return (
          <Tooltip title={t('labels.modelLabel', { label: model })} trigger={['hover', 'focus']}>
            <span tabIndex={0}>
              <TopFindingText text={text} />
            </span>
          </Tooltip>
        );
      },
    },
    {
      title: t('caseDetail.duration'),
      dataIndex: 'inferenceMs',
      align: 'right',
      onCell: () => ({ className: 'run-time' }),
      render: (v: number | null) =>
        v != null ? formatDurationMs(v, i18n.language) : t('common.none'),
    },
  ];

  if (jobs.isError) return <ProblemAlert error={jobs.error} />;

  return (
    <>
      <PausedNote queue="ai" waiting={jobs.data?.some((j) => j.status === 'QUEUED') ?? false} />
      {/* A region that scrolls, so the five columns keep their headings on a narrow screen. */}
      <div
        className="study-jobs"
        role="region"
        ref={regionRef}
        tabIndex={scrolls ? 0 : undefined}
        aria-label={t('caseDetail.aiHistory')}
      >
        <Table<PredictionDto>
          size="small"
          rowKey="jobId"
          columns={columns}
          dataSource={jobs.data ?? []}
          loading={jobs.isPending}
          pagination={false}
          locale={{ emptyText: t('caseDetail.noJobs') }}
          onRow={(r) => ({
            onClick: () => void navigate(runPath(r.jobId)),
            style: { cursor: 'pointer' },
          })}
        />
      </div>
    </>
  );
}
