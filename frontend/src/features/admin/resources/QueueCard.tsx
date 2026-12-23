import {
  CheckCircleOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { Alert, App, Button, Card, Input, Skeleton, Space, Statistic, Tag, Typography } from 'antd';
import { useId, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { adminWorkersApi } from '@/api/endpoints';
import { toAppError } from '@/api/problem';
import { queryKeys } from '@/api/queryKeys';
import type { QueueDto, QueueSettingsDto, WorkerQueueName, WorkerSettingsDto } from '@/api/types';
import { ConfirmDialog } from '@/shared/components/ConfirmDialog';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { useAppZone } from '@/shared/lib/appToday';
import {
  formatBytes,
  formatDurationMs,
  formatNumber,
  formatSinceInZone,
} from '@/shared/lib/format';
import { bytesToGb, gbToBytes, millisBetween, parseGb, parseThreads } from './resources';

interface QueueCardProps {
  /** Which queue: decides the PUT address and the words of the confirmation and the toasts. */
  name: WorkerQueueName;
  title: string;
  queue: QueueDto;
  now: number;
  settings: UseQueryResult<WorkerSettingsDto>;
  /** The largest total memory an AI worker reports, for the warning; null when none reports it. */
  aiTotalBytes?: number | null;
  /** The bound of the threads field: the largest core limit an AI worker reports (`threadsMax`). */
  threadsLimit?: { max: number; known: boolean };
}

const DEFAULT_THREADS_LIMIT = { max: 64, known: false };
/** At or below this many threads a large CT scan may run past the time limit. */
const LOW_THREADS = 2;

/**
 * One queue: its counts, whether it is paused, and the button to pause or resume it. The state
 * shown is always the stored one (from the server): a pause that is still being sent, or that
 * failed, never shows as done.
 */
export function QueueCard({
  name,
  title,
  queue,
  now,
  settings,
  aiTotalBytes,
  threadsLimit = DEFAULT_THREADS_LIMIT,
}: QueueCardProps) {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const zone = useAppZone();
  const lang = i18n.language;
  const [confirming, setConfirming] = useState(false);
  // What the admin typed in the memory field; null = not touched, the saved value shows.
  const [typed, setTyped] = useState<string | null>(null);
  // Same for the threads field.
  const [typedThreads, setTypedThreads] = useState<string | null>(null);
  const fieldId = useId();
  const threadsId = useId();
  const waitedMs = millisBetween(queue.oldestWaitingSince, now);
  const current: QueueSettingsDto | undefined = settings.data?.[name];
  const toastKey = name === 'ai' ? 'Ai' : 'Ingest';

  const store = async (row: QueueSettingsDto) => {
    // A poll started before the PUT would land later with the old row: drop it first.
    await queryClient.cancelQueries({ queryKey: queryKeys.admin.workerSettings });
    queryClient.setQueryData<WorkerSettingsDto>(queryKeys.admin.workerSettings, (old) =>
      old ? { ...old, [name]: row } : old,
    );
  };

  const update = useMutation({
    mutationFn: (paused: boolean) => {
      if (!current) throw new Error('The queue settings are not loaded');
      // The full setting of the queue: only `paused` changes here; the guard stays as stored.
      return adminWorkersApi.update(name, {
        paused,
        threads: current.threads,
        minFreeMemoryBytes: current.minFreeMemoryBytes,
        version: current.version,
      });
    },
    onSuccess: async (row) => {
      await store(row);
      setConfirming(false);
      void message.success(
        t(`admin.resources.pause.toast${toastKey}${row.paused ? 'Paused' : 'Resumed'}`),
      );
    },
    onError: () => setConfirming(false),
  });

  const save = useMutation({
    mutationFn: (change: { threads: number | null; minFreeMemoryBytes: number | null }) => {
      if (!current) throw new Error('The queue settings are not loaded');
      // The full setting of the queue: the pause stays as stored, only the two fields change.
      return adminWorkersApi.update(name, {
        paused: current.paused,
        threads: change.threads,
        minFreeMemoryBytes: change.minFreeMemoryBytes,
        version: current.version,
      });
    },
    onSuccess: async (row) => {
      await store(row);
      setTyped(null);
      setTypedThreads(null);
      void message.success(t('admin.resources.memoryGuard.toast'));
    },
  });

  const savedText =
    current?.minFreeMemoryBytes != null ? bytesToGb(current.minFreeMemoryBytes, lang) : '';
  const fieldText = typed ?? savedText;
  const parsed = parseGb(fieldText);
  const fieldInvalid = parsed === 'invalid';
  const wantedBytes = parsed === null || fieldInvalid ? null : gbToBytes(parsed);
  // The threads text is judged only when the admin changed it: a saved value above the current
  // maximum (a worker restarted with fewer cores) is shown as it is and never blocks a Save.
  const savedThreads = current?.threads ?? null;
  const savedThreadsText = savedThreads !== null ? String(savedThreads) : '';
  const threadsText = typedThreads ?? savedThreadsText;
  const threadsChanged = threadsText.trim() !== savedThreadsText;
  const parsedThreads = threadsChanged ? parseThreads(threadsText, threadsLimit.max) : savedThreads;
  const threadsInvalid = parsedThreads === 'invalid';
  const wantedThreads = threadsInvalid ? savedThreads : parsedThreads;
  const threadsAboveMax =
    !threadsChanged && savedThreads !== null && savedThreads > threadsLimit.max;
  const lowThreads = !threadsInvalid && wantedThreads !== null && wantedThreads <= LOW_THREADS;
  const dirty =
    !fieldInvalid &&
    !threadsInvalid &&
    current !== undefined &&
    (wantedBytes !== (current.minFreeMemoryBytes ?? null) || wantedThreads !== savedThreads);
  const aboveTotal =
    !fieldInvalid &&
    wantedBytes !== null &&
    aiTotalBytes !== null &&
    aiTotalBytes !== undefined &&
    wantedBytes > aiTotalBytes;
  const onSave = (e: SyntheticEvent) => {
    e.preventDefault();
    if (dirty && !save.isPending)
      save.mutate({ threads: wantedThreads, minFreeMemoryBytes: wantedBytes });
  };

  const failed = update.isError ? update : save.isError ? save : null;
  const conflict = failed !== null && toAppError(failed.error).status === 409;
  const paused = current?.paused ?? false;
  const pausedBy = current?.pausedBy?.fullName;
  const since = current?.pausedAt ? formatSinceInZone(current.pausedAt, zone, lang) : null;

  const reload = async () => {
    await settings.refetch();
    update.reset();
    save.reset();
  };

  return (
    <Card
      size="small"
      title={title}
      role="region"
      aria-label={title}
      extra={
        // Present from the first render, so a change of state is read out (also when another
        // admin makes it).
        <span aria-live="polite">
          {current &&
            (paused ? (
              <Tag color="orange" icon={<PauseCircleOutlined />}>
                {t('admin.resources.pause.statePaused')}
              </Tag>
            ) : (
              <Tag color="green" icon={<CheckCircleOutlined />}>
                {t('admin.resources.pause.stateRunning')}
              </Tag>
            ))}
        </span>
      }
    >
      <Space size="large" wrap>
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
      <div aria-live="polite">
        {paused && since && (
          <Typography.Paragraph type="secondary" style={{ margin: '4px 0 0' }}>
            {pausedBy
              ? t('admin.resources.pause.since', { time: since, name: pausedBy })
              : t('admin.resources.pause.sinceNoName', { time: since })}
          </Typography.Paragraph>
        )}
      </div>

      <div style={{ marginTop: 12 }}>
        {conflict && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            title={t('admin.resources.pause.conflict')}
            action={
              <Button size="small" onClick={() => void reload()}>
                {t('admin.resources.pause.reload')}
              </Button>
            }
          />
        )}
        {failed && !conflict && (
          <ProblemAlert
            error={failed.error}
            title={t(
              failed === save
                ? 'admin.resources.memoryGuard.saveError'
                : 'admin.resources.pause.saveError',
            )}
            style={{ marginBottom: 12 }}
          />
        )}
        {settings.isPending ? (
          <Skeleton.Button active size="default" />
        ) : settings.isError || !current ? (
          <Space wrap>
            <Typography.Text type="danger">{t('admin.resources.pause.loadError')}</Typography.Text>
            <Button type="link" size="small" onClick={() => void settings.refetch()}>
              {t('common.retry')}
            </Button>
          </Space>
        ) : paused ? (
          <Button
            type="primary"
            icon={<PlayCircleOutlined />}
            loading={update.isPending}
            aria-label={t('admin.resources.pause.resumeLabel', { queue: title })}
            onClick={() => update.mutate(false)}
          >
            {t('admin.resources.pause.resume')}
          </Button>
        ) : (
          <Button
            icon={<PauseCircleOutlined />}
            loading={update.isPending && !confirming}
            aria-label={t('admin.resources.pause.pauseLabel', { queue: title })}
            onClick={() => {
              update.reset();
              setConfirming(true);
            }}
          >
            {t('admin.resources.pause.pause')}
          </Button>
        )}
      </div>

      {name === 'ai' && current && (
        <form
          onSubmit={onSave}
          noValidate
          style={{
            marginTop: 16,
            paddingTop: 12,
            borderTop: '1px solid var(--ant-color-border-secondary)',
          }}
        >
          <label htmlFor={fieldId}>
            <Typography.Text strong>{t('admin.resources.memoryGuard.label')}</Typography.Text>
          </label>
          <Input
            id={fieldId}
            value={fieldText}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={t('admin.resources.memoryGuard.placeholder')}
            inputMode="decimal"
            suffix="GB"
            status={fieldInvalid ? 'error' : aboveTotal ? 'warning' : undefined}
            aria-invalid={fieldInvalid}
            aria-describedby={`${fieldId}-help ${fieldId}-note`}
            style={{ display: 'flex', width: 160, marginTop: 4 }}
          />
          <Typography.Paragraph
            id={`${fieldId}-help`}
            type="secondary"
            style={{ margin: '4px 0 0', fontSize: 12 }}
          >
            {t('admin.resources.memoryGuard.help')} {t('admin.resources.memoryGuard.helpXray')}
          </Typography.Paragraph>
          <div id={`${fieldId}-note`} aria-live="polite">
            {fieldInvalid && (
              <Typography.Text type="danger" style={{ fontSize: 12 }}>
                {t('admin.resources.memoryGuard.fieldError')}
              </Typography.Text>
            )}
            {aboveTotal && aiTotalBytes != null && (
              <Typography.Text type="warning" style={{ fontSize: 12 }}>
                <WarningOutlined />{' '}
                {t('admin.resources.memoryGuard.aboveTotal', {
                  total: formatBytes(aiTotalBytes, lang),
                })}
              </Typography.Text>
            )}
          </div>
          <label htmlFor={threadsId} style={{ display: 'block', marginTop: 12 }}>
            <Typography.Text strong>{t('admin.resources.threadsInput.label')}</Typography.Text>
          </label>
          <Input
            id={threadsId}
            value={threadsText}
            onChange={(e) => setTypedThreads(e.target.value)}
            placeholder={t('admin.resources.threadsInput.placeholder')}
            inputMode="numeric"
            status={threadsInvalid ? 'error' : undefined}
            aria-invalid={threadsInvalid}
            aria-describedby={`${threadsId}-help ${threadsId}-note`}
            style={{ display: 'flex', width: 160, marginTop: 4 }}
          />
          <Typography.Paragraph
            id={`${threadsId}-help`}
            type="secondary"
            style={{ margin: '4px 0 0', fontSize: 12 }}
          >
            {t('admin.resources.threadsInput.help')}
          </Typography.Paragraph>
          <div id={`${threadsId}-note`} aria-live="polite">
            {threadsInvalid ? (
              <Typography.Text type="danger" style={{ fontSize: 12 }}>
                {t('admin.resources.threadsInput.fieldError', { max: threadsLimit.max })}
              </Typography.Text>
            ) : (
              <>
                {threadsAboveMax && (
                  <Typography.Paragraph type="warning" style={{ margin: 0, fontSize: 12 }}>
                    <WarningOutlined /> {t('admin.resources.threadsInput.helpAboveMax')}
                  </Typography.Paragraph>
                )}
                {!threadsLimit.known && (
                  <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
                    {t('admin.resources.threadsInput.helpNoCores')}
                  </Typography.Paragraph>
                )}
                {lowThreads && (
                  <Typography.Paragraph type="warning" style={{ margin: 0, fontSize: 12 }}>
                    <WarningOutlined /> {t('admin.resources.threadsInput.helpLow')}
                  </Typography.Paragraph>
                )}
              </>
            )}
          </div>
          <Button
            type="primary"
            htmlType="submit"
            loading={save.isPending}
            disabled={!dirty}
            style={{ marginTop: 12 }}
          >
            {t('admin.resources.memoryGuard.save')}
          </Button>
        </form>
      )}

      <ConfirmDialog
        open={confirming}
        title={t(`admin.resources.pause.${name}Title`)}
        okText={t('admin.resources.pause.confirmOk')}
        autoFocusCancel
        loading={update.isPending}
        onOk={() => update.mutate(true)}
        onCancel={() => setConfirming(false)}
      >
        {t(`admin.resources.pause.${name}Body`)}
      </ConfirmDialog>
    </Card>
  );
}
