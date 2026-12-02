import { PauseCircleOutlined } from '@ant-design/icons';
import { Alert } from 'antd';
import { useTranslation } from 'react-i18next';
import type { WorkerQueueName } from '@/api/types';
import { useWorkersState } from './useWorkersState';

interface PausedNoteProps {
  queue: WorkerQueueName;
  /** Something of the user is waiting for that queue (a queued job, an uploaded file). */
  waiting: boolean;
}

/**
 * Tells a user why their work waits: an administrator paused the queue it is in. Shown only when
 * something waits and the queue is paused (a plain queue wait needs no explanation), and it asks
 * the server only while something waits. The status region is there from the moment something
 * waits, so a screen reader announces the note when it appears and when it goes; the alert inside
 * has no live role of its own (it would be read twice, and as an error).
 */
export function PausedNote({ queue, waiting }: PausedNoteProps) {
  const { t } = useTranslation();
  const state = useWorkersState(waiting);
  if (!waiting) return null;
  const paused = queue === 'ai' ? state.aiPaused : state.ingestPaused;
  return (
    <div role="status">
      {paused && (
        <Alert
          type="info"
          showIcon
          role="none"
          icon={<PauseCircleOutlined />}
          style={{ marginBottom: 12 }}
          title={t(`workers.pausedNote.${queue}`)}
        />
      )}
    </div>
  );
}
