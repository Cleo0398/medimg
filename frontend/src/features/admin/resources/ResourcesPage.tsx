import { useQuery } from '@tanstack/react-query';
import { ClockCircleOutlined, PauseCircleOutlined } from '@ant-design/icons';
import { Alert, Card, Progress, Skeleton, Space, Tag, Typography } from 'antd';
import { useTranslation } from 'react-i18next';
import { adminResourcesApi, adminWorkersApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import type { WorkerDto, WorkerState } from '@/api/types';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { formatBytes, formatDurationMs, formatNumber } from '@/shared/lib/format';
import { localeTag } from '@/shared/lib/locale';
import { QueueCard } from './QueueCard';
import {
  millisBetween,
  percentOf,
  REFRESH_MS,
  STALE_MS,
  threadsMax,
  workerState,
} from './resources';

const STATE_COLORS: Record<WorkerState, string> = {
  idle: 'green',
  busy: 'blue',
  paused: 'orange',
  waitingForMemory: 'blue',
  stopping: 'orange',
  unknown: 'default',
};

function UsageBar({ label, percent }: { label: string; percent: number | null }) {
  if (percent === null) return null;
  return (
    <Progress
      percent={percent}
      size="small"
      status={percent >= 90 ? 'exception' : 'normal'}
      strokeColor={percent >= 75 && percent < 90 ? '#fa8c16' : undefined}
      aria-label={label}
    />
  );
}

function WorkerCard({ worker, now }: { worker: WorkerDto; now: number }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const title =
    worker.role === 'ai'
      ? t('admin.resources.workers.ai', { kind: (worker.kind ?? '?').toUpperCase() })
      : worker.role === 'ingest'
        ? t('admin.resources.workers.ingest')
        : t('admin.resources.workers.other');
  const state = workerState(worker.state);
  const { usedCores, limitCores } = worker.cpu;
  const { usedBytes, limitBytes, peakBytes } = worker.memory;
  const silentMs = millisBetween(worker.reportedAt, now);
  const job = worker.job;
  const jobMs = job ? millisBetween(job.startedAt, now) : null;
  const cores = (v: number) => formatNumber(v, lang, 1);
  const heldCount = worker.heldJobs?.length ?? 0;
  const heldMin =
    worker.minFreeMemoryBytes != null ? formatBytes(worker.minFreeMemoryBytes, lang) : '?';
  const machine = worker.machineMemory ?? null;

  let cpuText: string;
  if (usedCores === null && limitCores === null) cpuText = t('admin.resources.notReported');
  else if (usedCores === null) cpuText = t('admin.resources.measuring');
  else if (limitCores === null)
    cpuText = t('admin.resources.coresNoLimit', { used: cores(usedCores) });
  else cpuText = t('admin.resources.coresOf', { used: cores(usedCores), limit: cores(limitCores) });

  let memoryText: string;
  if (usedBytes === null) memoryText = t('admin.resources.notReported');
  else if (limitBytes === null)
    memoryText = t('admin.resources.memoryNoLimit', { used: formatBytes(usedBytes, lang) });
  else
    memoryText = t('admin.resources.memoryOf', {
      used: formatBytes(usedBytes, lang),
      limit: formatBytes(limitBytes, lang),
    });

  return (
    <Card
      size="small"
      role="region"
      aria-label={`${title} ${worker.workerId}`}
      title={
        <Space>
          {title}
          <Tag
            color={STATE_COLORS[state]}
            icon={
              state === 'paused' ? (
                <PauseCircleOutlined />
              ) : state === 'waitingForMemory' ? (
                <ClockCircleOutlined />
              ) : undefined
            }
          >
            {t(`admin.resources.states.${state}`)}
          </Tag>
        </Space>
      }
      extra={
        <Typography.Text type="secondary" code title={worker.workerId}>
          {worker.workerId.slice(0, 12)}
        </Typography.Text>
      }
    >
      {silentMs !== null && silentMs > STALE_MS && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title={t('admin.resources.stale', { duration: formatDurationMs(silentMs, lang) })}
        />
      )}
      <div className="resources__usage">
        <Typography.Text strong>{t('admin.resources.cpu')}</Typography.Text>
        <Typography.Text>{cpuText}</Typography.Text>
        <UsageBar label={t('admin.resources.cpu')} percent={percentOf(usedCores, limitCores)} />
      </div>
      <div className="resources__usage">
        <Typography.Text strong>{t('admin.resources.memory')}</Typography.Text>
        <Typography.Text>
          {memoryText}
          {peakBytes !== null && (
            <Typography.Text type="secondary">
              {' · '}
              {t('admin.resources.peak', { peak: formatBytes(peakBytes, lang) })}
            </Typography.Text>
          )}
        </Typography.Text>
        <UsageBar label={t('admin.resources.memory')} percent={percentOf(usedBytes, limitBytes)} />
      </div>
      {worker.threads !== null && (
        <Typography.Paragraph type="secondary" style={{ margin: '4px 0' }}>
          {t('admin.resources.threads', { count: worker.threads })}
        </Typography.Paragraph>
      )}
      {heldCount > 0 && (
        <Typography.Paragraph type="secondary" style={{ margin: '4px 0' }}>
          {heldCount === 1
            ? t('admin.resources.held.one', { min: heldMin })
            : t('admin.resources.held.many', { count: heldCount, min: heldMin })}
        </Typography.Paragraph>
      )}
      {worker.role === 'ai' && (
        <Typography.Paragraph type="secondary" style={{ margin: '4px 0' }}>
          {machine
            ? t('admin.resources.machineMemory', {
                free: formatBytes(machine.availableBytes, lang),
                total: formatBytes(machine.totalBytes, lang),
              })
            : t('admin.resources.machineMemoryNone')}
        </Typography.Paragraph>
      )}
      <div className="resources__job">
        {job ? (
          <>
            <Typography.Text>
              {job.modelCode
                ? t('admin.resources.job.model', { model: job.modelCode })
                : t('admin.resources.job.input', { type: job.inputType ?? '?' })}
              {jobMs !== null &&
                ` ${t('admin.resources.job.elapsed', { duration: formatDurationMs(jobMs, lang) })}`}
            </Typography.Text>
            {job.progress !== null && (
              <Progress percent={job.progress} size="small" aria-label={t('ai.progressLabel')} />
            )}
          </>
        ) : (
          <Typography.Text type="secondary">{t('admin.resources.job.none')}</Typography.Text>
        )}
      </div>
    </Card>
  );
}

/**
 * `/admin/resources` (ADMIN): what each AI and ingest worker is doing, its CPU and memory against
 * the limits of its container, and how much work waits. The queue cards also pause and resume
 * their queue. Asks again every 5 seconds while the tab is visible.
 */
export default function ResourcesPage() {
  const { t, i18n } = useTranslation();
  const resources = useQuery({
    queryKey: queryKeys.admin.resources,
    queryFn: adminResourcesApi.get,
    refetchInterval: REFRESH_MS,
  });
  const settings = useQuery({
    queryKey: queryKeys.admin.workerSettings,
    queryFn: adminWorkersApi.settings,
    refetchInterval: REFRESH_MS,
  });

  const data = resources.data;
  // Times are measured against the server's clock, so a wrong client clock does not skew them.
  const now = data ? Date.parse(data.generatedAt) : 0;
  const aiWorkers = data?.workers.filter((w) => w.role === 'ai') ?? [];
  const ingestWorkers = data?.workers.filter((w) => w.role === 'ingest') ?? [];
  // The guard is judged against the largest AI machine: below it a CT job can start somewhere.
  const totals = aiWorkers.flatMap((w) => (w.machineMemory ? [w.machineMemory.totalBytes] : []));
  const aiTotalBytes = totals.length > 0 ? Math.max(...totals) : null;
  const threadsLimit = threadsMax(aiWorkers);
  const time = data
    ? new Intl.DateTimeFormat(localeTag(i18n.language), {
        timeStyle: 'medium',
      }).format(now)
    : null;

  return (
    <div className="page">
      <div className="page__header">
        <Typography.Title level={3} style={{ margin: 0 }}>
          {t('admin.resources.title')}
        </Typography.Title>
        {time && (
          <Typography.Text type="secondary" data-testid="resources-updated">
            {t('admin.resources.updatedAt', { time })}
          </Typography.Text>
        )}
      </div>
      <Typography.Paragraph type="secondary">{t('admin.resources.intro')}</Typography.Paragraph>

      {resources.isError && (
        <ProblemAlert error={resources.error} title={t('admin.resources.loadError')} />
      )}
      {!data && resources.isPending && <Skeleton active />}

      {data && (
        <>
          {aiWorkers.length === 0 && (
            <Alert
              type={data.aiJobs.waiting > 0 ? 'error' : 'warning'}
              showIcon
              style={{ marginBottom: 12 }}
              title={t('admin.resources.noAiWorker')}
            />
          )}
          {ingestWorkers.length === 0 && (
            <Alert
              type={data.ingestJobs.waiting > 0 ? 'error' : 'warning'}
              showIcon
              style={{ marginBottom: 12 }}
              title={t('admin.resources.noIngestWorker')}
            />
          )}

          <Typography.Title level={4}>{t('admin.resources.queues.title')}</Typography.Title>
          <div className="resources__grid">
            <QueueCard
              name="ai"
              title={t('admin.resources.queues.ai')}
              queue={data.aiJobs}
              now={now}
              settings={settings}
              aiTotalBytes={aiTotalBytes}
              threadsLimit={threadsLimit}
            />
            <QueueCard
              name="ingest"
              title={t('admin.resources.queues.ingest')}
              queue={data.ingestJobs}
              now={now}
              settings={settings}
            />
          </div>

          <Typography.Title level={4}>{t('admin.resources.workers.title')}</Typography.Title>
          <div className="resources__grid">
            {data.workers.map((w) => (
              <WorkerCard key={`${w.role}:${w.workerId}`} worker={w} now={now} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
