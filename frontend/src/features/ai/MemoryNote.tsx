import { ClockCircleOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Alert } from 'antd';
import { useTranslation } from 'react-i18next';
import { predictionsApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import type { Uuid } from '@/api/types';
import { useWorkersState, WORKERS_STATE_REFRESH_MS } from '@/features/workers/useWorkersState';

interface MemoryNoteProps {
  jobId: Uuid;
  /** The job is queued (not running, not finished). */
  waiting: boolean;
}

/**
 * Tells a user why their queued CT job has not started: a worker holds it until the machine has
 * enough free memory. Asks the server only while the job is queued, and again every 15 s. When the
 * AI queue is paused the paused note says why and this one stays quiet (pause wins). It shows no
 * worker, host or memory figures. Same status region as the paused note, so a screen reader
 * announces it when it appears and when it goes.
 */
export function MemoryNote({ jobId, waiting }: MemoryNoteProps) {
  const { t } = useTranslation();
  const state = useWorkersState(waiting);
  const wait = useQuery({
    queryKey: queryKeys.predictions.wait(jobId),
    queryFn: () => predictionsApi.wait(jobId),
    enabled: waiting,
    refetchInterval: waiting ? WORKERS_STATE_REFRESH_MS : false,
  });
  if (!waiting) return null;
  // An error counts as "not waiting": the note must never claim a hold that was not confirmed.
  const holding = !state.aiPaused && !wait.isError && wait.data?.waitingForMemory === true;
  return (
    <div role="status">
      {holding && (
        <Alert
          type="info"
          showIcon
          role="none"
          icon={<ClockCircleOutlined />}
          style={{ marginBottom: 12 }}
          title={t('workers.memoryNote', { minutes: wait.data?.queuedTimeoutMinutes })}
        />
      )}
    </div>
  );
}
