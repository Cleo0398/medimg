import { CheckCircleOutlined, PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { Alert, App, Button, Card, Skeleton, Space, Statistic, Tag, Typography } from 'antd';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminWorkersApi } from '@/api/endpoints';
import { toAppError } from '@/api/problem';
import { queryKeys } from '@/api/queryKeys';
import type { QueueDto, QueueSettingsDto, WorkerQueueName, WorkerSettingsDto } from '@/api/types';
import { ConfirmDialog } from '@/shared/components/ConfirmDialog';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { useAppZone } from '@/shared/lib/appToday';
import { formatDurationMs, formatNumber, formatSinceInZone } from '@/shared/lib/format';
import { millisBetween } from './resources';

interface QueueCardProps {
  /** Which queue: decides the PUT address and the words of the confirmation and the toasts. */
  name: WorkerQueueName;
  title: string;
  queue: QueueDto;
  now: number;
  settings: UseQueryResult<WorkerSettingsDto>;
}

/**
 * One queue: its counts, whether it is paused, and the button to pause or resume it. The state
 * shown is always the stored one (from the server): a pause that is still being sent, or that
 * failed, never shows as done.
 */
export function QueueCard({ name, title, queue, now, settings }: QueueCardProps) {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const zone = useAppZone();
  const lang = i18n.language;
  const [confirming, setConfirming] = useState(false);
  const waitedMs = millisBetween(queue.oldestWaitingSince, now);
  const current: QueueSettingsDto | undefined = settings.data?.[name];
  const toastKey = name === 'ai' ? 'Ai' : 'Ingest';

  const update = useMutation({
    mutationFn: (paused: boolean) => {
      if (!current) throw new Error('The queue settings are not loaded');
      // The full setting of the queue: only `paused` changes in this version.
      return adminWorkersApi.update(name, {
        paused,
        threads: current.threads,
        minFreeMemoryBytes: current.minFreeMemoryBytes,
        version: current.version,
      });
    },
    onSuccess: async (row) => {
      // A poll started before the PUT would land later with the old row: drop it first.
      await queryClient.cancelQueries({ queryKey: queryKeys.admin.workerSettings });
      queryClient.setQueryData<WorkerSettingsDto>(queryKeys.admin.workerSettings, (old) =>
        old ? { ...old, [name]: row } : old,
      );
      setConfirming(false);
      void message.success(
        t(`admin.resources.pause.toast${toastKey}${row.paused ? 'Paused' : 'Resumed'}`),
      );
    },
    onError: () => setConfirming(false),
  });

  const conflict = update.isError && toAppError(update.error).status === 409;
  const paused = current?.paused ?? false;
  const pausedBy = current?.pausedBy?.fullName;
  const since = current?.pausedAt ? formatSinceInZone(current.pausedAt, zone, lang) : null;

  const reload = async () => {
    await settings.refetch();
    update.reset();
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
        {update.isError && !conflict && (
          <ProblemAlert
            error={update.error}
            title={t('admin.resources.pause.saveError')}
            style={{ marginBottom: 12 }}
          />
        )}
        {settings.isPending ? (
          <Skeleton.Button active size="default" />
        ) : settings.isError || !current ? (
          <Space>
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
