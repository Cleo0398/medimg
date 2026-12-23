import {
  ExperimentOutlined,
  ReloadOutlined,
  StopOutlined,
  WarningOutlined,
  WifiOutlined,
} from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Empty,
  InputNumber,
  List,
  Progress,
  Select,
  Skeleton,
  Space,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CreatePredictionResponse, InputType, PredictionDto, Uuid } from '@/api/types';
import { ModelCardLink } from '@/features/about/ModelCardLink';
import { useCan } from '@/features/auth/permissions';
import { ManualFindings, type SelectedAnnotation } from '@/features/review/ManualFindings';
import { PausedNote } from '@/features/workers/PausedNote';
import { MemoryNote } from './MemoryNote';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { formatDateTime, formatDurationMs } from '@/shared/lib/format';
import { failureParts } from './failureReason';
import { FindingsTable } from './FindingsTable';
import { InputCheckNotice } from './InputCheckNotice';
import { isInputWarning } from './inputCheck';
import {
  DEFAULT_THRESHOLD,
  topFinding,
  isSegmentationModel,
  isSegmentationResult,
  runThreshold,
  sortFindings,
} from './findings';
import { useLabelName } from './labelNames';
import { useModels, usePredictionAction, useRunPrediction, useStudyPredictions } from './hooks';
import { PredictionStatusTag } from './PredictionStatusTag';
import { StructuresTable } from './StructuresTable';
import { usePredictionLive } from './usePredictionLive';
import { ProblemBody } from '@/shared/components/ProblemBody';
import type { StatusTexts } from '@/shared/lib/problemText';
import { useProblemToast } from '@/shared/lib/useProblemToast';

export interface AiPanelProps {
  studyId: Uuid;
  /** Input type of the study: only models that accept it are offered. */
  inputType: InputType;
  seriesId: Uuid | null;
  /** Run shown in the panel (and whose heatmaps / labelmap the viewer can overlay). */
  jobId: Uuid | null;
  onSelectJob: (jobId: Uuid) => void;
  visibleHeatmaps?: readonly string[];
  onToggleHeatmap?: (label: string) => void;
  /**
   * Renders the structures of a finished segmentation run (e.g. with viewer controls).
   * Defaults to a read-only table of structures and volumes.
   */
  renderSegmentation?: (prediction: PredictionDto) => ReactNode;
  /** Annotation selected in the viewer, offered as the location of a new manual finding. */
  selectedAnnotation?: SelectedAnnotation | null;
  /** Shows the annotation a manual finding points at. */
  onShowAnnotation?: (annotationId: Uuid) => void;
}

const NO_HEATMAPS: readonly string[] = [];
const ignoreHeatmap = () => undefined;

export function AiPanel({
  studyId,
  inputType,
  seriesId,
  jobId,
  onSelectJob,
  visibleHeatmaps = NO_HEATMAPS,
  onToggleHeatmap = ignoreHeatmap,
  renderSegmentation,
  selectedAnnotation,
  onShowAnnotation,
}: AiPanelProps) {
  const { t } = useTranslation();
  const can = useCan();
  const history = useStudyPredictions(studyId);
  const [queueInfo, setQueueInfo] = useState<{ jobId: Uuid; position: number } | null>(null);

  const onStarted = (res: CreatePredictionResponse) => {
    setQueueInfo({ jobId: res.jobId, position: res.queuePosition });
    onSelectJob(res.jobId);
  };

  return (
    <div className="ai-panel">
      <div className="ai-panel__section">
        <Typography.Title level={5} className="ai-panel__title">
          <ExperimentOutlined /> {t('ai.title')}
        </Typography.Title>
        {can('runAi') && (
          <RunControls
            studyId={studyId}
            inputType={inputType}
            seriesId={seriesId}
            onStarted={onStarted}
          />
        )}
      </div>

      <div className="ai-panel__section ai-panel__section--grow">
        {jobId ? (
          <RunDetails
            studyId={studyId}
            jobId={jobId}
            queuePosition={queueInfo?.jobId === jobId ? queueInfo.position : null}
            canManage={can('manageJob')}
            visibleHeatmaps={visibleHeatmaps}
            onToggleHeatmap={onToggleHeatmap}
            renderSegmentation={renderSegmentation}
          />
        ) : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('ai.selectRun')} />
        )}
      </div>

      <div className="ai-panel__section">
        <ManualFindings
          studyId={studyId}
          seriesId={seriesId}
          selectedAnnotation={selectedAnnotation}
          onShowAnnotation={onShowAnnotation}
        />
      </div>

      <div className="ai-panel__section">
        <Typography.Text strong>{t('ai.history')}</Typography.Text>
        {history.isError && <ProblemAlert error={history.error} />}
        <RunHistory
          runs={history.data ?? []}
          loading={history.isPending}
          selectedJobId={jobId}
          onSelect={onSelectJob}
        />
      </div>
    </div>
  );
}

interface RunControlsProps {
  studyId: Uuid;
  inputType: InputType;
  seriesId: Uuid | null;
  onStarted: (res: CreatePredictionResponse) => void;
}

function RunControls({ studyId, inputType, seriesId, onStarted }: RunControlsProps) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const showProblem = useProblemToast();
  const models = useModels(inputType);
  const run = useRunPrediction();
  const [modelCode, setModelCode] = useState<string | null>(null);
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD);

  const effectiveModel = modelCode ?? models.data?.[0]?.code ?? null;
  const segmentation = isSegmentationModel(models.data?.find((m) => m.code === effectiveModel));

  const onRun = () => {
    if (!seriesId || !effectiveModel) return;
    run.mutate(
      {
        studyId,
        seriesId,
        modelCode: effectiveModel,
        // Segmentation takes no parameters; a threshold only applies to classification.
        params: segmentation ? {} : { threshold },
      },
      {
        onSuccess: (res) => {
          void message.success(t('ai.started'));
          onStarted(res);
        },
        onError: (e) => showProblem(e),
      },
    );
  };

  // No model accepts this input type (e.g. an image stack): nothing to run, say so plainly.
  if (models.data?.length === 0) {
    return <Alert type="info" showIcon title={t('ai.noModels')} data-testid="no-models" />;
  }

  return (
    <>
      {models.isError && <ProblemAlert error={models.error} />}

      <label className="field-label" htmlFor="ai-model">
        {t('ai.model')}
      </label>
      <Select
        id="ai-model"
        style={{ width: '100%' }}
        loading={models.isPending}
        value={effectiveModel ?? undefined}
        onChange={setModelCode}
        options={(models.data ?? []).map((m) => ({
          value: m.code,
          label: `${m.name} (${m.version})`,
        }))}
      />

      <div className="ai-panel__run">
        {segmentation ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t('ai.segmentationHint')}
          </Typography.Text>
        ) : (
          <Space size={6}>
            <label className="field-label" htmlFor="ai-threshold" style={{ margin: 0 }}>
              {t('ai.threshold')}
            </label>
            <InputNumber
              id="ai-threshold"
              size="small"
              min={0.05}
              max={0.95}
              step={0.05}
              value={threshold}
              onChange={(v) => setThreshold(typeof v === 'number' ? v : DEFAULT_THRESHOLD)}
              style={{ width: 80 }}
            />
          </Space>
        )}
        <Button
          type="primary"
          icon={<ExperimentOutlined />}
          onClick={onRun}
          loading={run.isPending}
          disabled={!seriesId || !effectiveModel}
        >
          {t(segmentation ? 'ai.runSegmentation' : 'ai.run')}
        </Button>
      </div>
    </>
  );
}

interface RunDetailsProps {
  studyId: Uuid;
  jobId: Uuid;
  queuePosition: number | null;
  canManage: boolean;
  visibleHeatmaps: readonly string[];
  onToggleHeatmap: (label: string) => void;
  renderSegmentation: ((prediction: PredictionDto) => ReactNode) | undefined;
}

function FailureDescription({ text, detail }: { text: string | null; detail: string | null }) {
  return (
    <>
      {text && <div>{text}</div>}
      <ProblemBody detail={detail} fields={[]} />
    </>
  );
}

function RunDetails({
  studyId,
  jobId,
  queuePosition,
  canManage,
  visibleHeatmaps,
  onToggleHeatmap,
  renderSegmentation,
}: RunDetailsProps) {
  const { t, i18n } = useTranslation();
  const showProblem = useProblemToast();
  const live = usePredictionLive(jobId);
  const retry = usePredictionAction('retry');
  const cancel = usePredictionAction('cancel');
  const p = live.prediction;

  if (live.isError) return <ProblemAlert error={live.error} onRetry={() => void live.refetch()} />;
  if (!p) return <Skeleton active paragraph={{ rows: 4 }} />;

  const failure = failureParts(t, p);
  const active = p.status === 'QUEUED' || p.status === 'RUNNING';
  const onError = (texts: StatusTexts) => (e: unknown) => showProblem(e, { byStatus: texts });
  const cancelFailed = onError({ 409: t('ai.cancelConflict') });
  const retryFailed = onError({ 409: t('ai.retryConflict') });

  return (
    <div className="run-details" data-testid="run-details">
      <div className="run-details__head">
        <PredictionStatusTag status={p.status} />
        <span className="run-details__model">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {p.model.code}@{p.model.version}
            {p.attempt > 1 ? ` · ${t('ai.attempt', { n: p.attempt })}` : ''}
          </Typography.Text>
          <ModelCardLink code={p.model.code} />
        </span>
      </div>

      {active && (
        <>
          <Progress
            percent={Math.round(p.progress)}
            status="active"
            size="small"
            aria-label={t('ai.progressLabel')}
          />
          <div className="run-details__meta">
            {p.status === 'QUEUED' && queuePosition !== null && (
              <Tag>{t('ai.queuePosition', { position: queuePosition })}</Tag>
            )}
            {live.transport !== 'idle' && (
              <Tag
                icon={<WifiOutlined />}
                color={live.transport === 'sse' ? 'green' : 'orange'}
                data-testid="transport"
              >
                {t(`ai.transport.${live.transport}`)}
              </Tag>
            )}
            {canManage && (
              <Button
                size="small"
                danger
                icon={<StopOutlined />}
                loading={cancel.isPending}
                onClick={() => cancel.mutate(jobId, { onError: cancelFailed })}
              >
                {t('ai.cancelJob')}
              </Button>
            )}
          </div>
          <PausedNote queue="ai" waiting={p.status === 'QUEUED'} />
          <MemoryNote jobId={jobId} waiting={p.status === 'QUEUED'} />
        </>
      )}

      {p.status === 'FAILED' && (
        <Alert
          type="error"
          showIcon
          className="problem-alert"
          title={t('ai.status.FAILED')}
          description={
            failure.text || failure.detail ? (
              <FailureDescription text={failure.text} detail={failure.detail} />
            ) : undefined
          }
          action={
            canManage && (
              <Button
                size="small"
                icon={<ReloadOutlined />}
                loading={retry.isPending}
                onClick={() => retry.mutate(jobId, { onError: retryFailed })}
              >
                {t('ai.retryJob')}
              </Button>
            )
          }
        />
      )}

      {p.status === 'DONE' && isSegmentationResult(p) && (
        <>
          <div className="run-details__meta">
            <Typography.Text strong>
              {t('ai.structures', { count: p.findings.length })}
            </Typography.Text>
            {p.inferenceMs != null && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t('ai.inference', { duration: formatDurationMs(p.inferenceMs, i18n.language) })}
              </Typography.Text>
            )}
          </div>
          {renderSegmentation ? (
            renderSegmentation(p)
          ) : (
            <StructuresTable
              studyId={studyId}
              findings={p.findings}
              meshes={p.artifacts?.meshes ?? []}
            />
          )}
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
            {t('ai.disclaimer')}
          </Typography.Paragraph>
        </>
      )}

      {p.status === 'DONE' && !isSegmentationResult(p) && (
        <>
          <InputCheckNotice check={p.inputCheck} />
          <div className="run-details__meta">
            <Typography.Text strong>{t('ai.findings')}</Typography.Text>
            {p.inferenceMs != null && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t('ai.inference', { duration: formatDurationMs(p.inferenceMs, i18n.language) })}
              </Typography.Text>
            )}
          </div>
          <FindingsTable
            studyId={studyId}
            findings={p.findings}
            threshold={runThreshold(p)}
            heatmaps={p.artifacts?.heatmaps ?? {}}
            visibleHeatmaps={visibleHeatmaps}
            onToggleHeatmap={onToggleHeatmap}
          />
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
            {t('ai.disclaimer')}
          </Typography.Paragraph>
        </>
      )}
    </div>
  );
}

interface RunHistoryProps {
  runs: PredictionDto[];
  loading: boolean;
  selectedJobId: Uuid | null;
  onSelect: (jobId: Uuid) => void;
}

function RunHistory({ runs, loading, selectedJobId, onSelect }: RunHistoryProps) {
  const { t, i18n } = useTranslation();
  const nameOf = useLabelName();
  if (loading) return <Skeleton active paragraph={{ rows: 2 }} />;
  if (runs.length === 0) {
    return <Typography.Paragraph type="secondary">{t('ai.noRuns')}</Typography.Paragraph>;
  }
  return (
    <List
      size="small"
      className="run-history"
      dataSource={runs}
      renderItem={(r) => {
        const top = sortFindings(r.findings)[0];
        const selected = r.jobId === selectedJobId;
        const shownTop =
          !isSegmentationResult(r) && top ? topFinding(top, i18n.language, t, nameOf) : null;
        const summary = isSegmentationResult(r)
          ? t('ai.structures', { count: r.findings.length })
          : (shownTop?.text ?? '');
        const modelLine = shownTop?.model
          ? t('labels.modelLabel', { label: shownTop.model })
          : null;
        const select = (
          <button
            type="button"
            className="run-history__select"
            aria-pressed={selected}
            onClick={() => onSelect(r.jobId)}
          >
            <span className="run-history__row">
              <span className="run-history__tags">
                <PredictionStatusTag status={r.status} />
                {r.status === 'DONE' && isInputWarning(r.inputCheck) && (
                  <Tag
                    color="warning"
                    className="run-history__warn-tag"
                    icon={<WarningOutlined aria-hidden aria-label={undefined} />}
                  >
                    {t('ai.inputCheck.tag')}
                  </Tag>
                )}
              </span>
              <span className="run-history__time">{formatDateTime(r.queuedAt, i18n.language)}</span>
            </span>
            <span className="run-history__sub">
              {r.model.code}@{r.model.version}
              {summary ? ` · ${summary}` : ''}
            </span>
          </button>
        );
        return (
          <List.Item
            className={`run-history__item${selected ? ' run-history__item--selected' : ''}`}
          >
            {modelLine ? (
              <Tooltip title={modelLine} trigger={['hover', 'focus']}>
                {select}
              </Tooltip>
            ) : (
              select
            )}
            <ModelCardLink code={r.model.code} />
          </List.Item>
        );
      }}
    />
  );
}
