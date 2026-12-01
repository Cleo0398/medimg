import { useQuery } from '@tanstack/react-query';
import { Alert, Card, Progress, Skeleton, Space, Statistic, Tag, Typography } from 'antd';
import { useTranslation } from 'react-i18next';
import { adminResourcesApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import type { QueueDto, WorkerDto, WorkerState } from '@/api/types';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { formatBytes, formatDurationMs, formatNumber } from '@/shared/lib/format';
import { millisBetween, percentOf, REFRESH_MS, STALE_MS, workerState } from './resources';

const STATE_COLORS: Record<WorkerState, string> = {
  idle: 'green',
  busy: 'blue',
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

function QueueCard({ title, queue, now }: { title: string; queue: QueueDto; now: number }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const waitedMs = millisBetween(queue.oldestWaitingSince, now);
  return (
    <Card size="small" title={title} role="region" aria-label={title}>
      <Space size="large">
        <Statistic
          title={t('admin.resources.queues.waiting')}
          value={formatNumber(queue.waiting, lang)}
        />
        <Statistic
          title={t('admin.resources.queues.running')}
          value={formatNumber(queue.running, lang)}
        />
      </Space>
      <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0' }}>
        {waitedMs === null
          ? t('admin.resources.queues.none')
          : t('admin.resources.queues.oldest', { duration: formatDurationMs(waitedMs, lang) })}
      </Typography.Paragraph>
    </Card>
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
          <Tag color={STATE_COLORS[state]}>{t(`admin.resources.states.${state}`)}</Tag>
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
 * the limits of its container, and how much work waits. Read only; asks again every 5 seconds
 * while the tab is visible.
 */
export default function ResourcesPage() {
  const { t, i18n } = useTranslation();
  const resources = useQuery({
    queryKey: queryKeys.admin.resources,
    queryFn: adminResourcesApi.get,
    refetchInterval: REFRESH_MS,
  });

  const data = resources.data;
  // Times are measured against the server's clock, so a wrong client clock does not skew them.
  const now = data ? Date.parse(data.generatedAt) : 0;
  const aiWorkers = data?.workers.filter((w) => w.role === 'ai') ?? [];
  const ingestWorkers = data?.workers.filter((w) => w.role === 'ingest') ?? [];
  const time = data
    ? new Intl.DateTimeFormat(i18n.language === 'vi' ? 'vi-VN' : 'en-GB', {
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
            <QueueCard title={t('admin.resources.queues.ai')} queue={data.aiJobs} now={now} />
            <QueueCard
              title={t('admin.resources.queues.ingest')}
              queue={data.ingestJobs}
              now={now}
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
