import { useQuery } from '@tanstack/react-query';
import { workersApi } from '@/api/endpoints';
import { queryKeys } from '@/api/queryKeys';
import type { WorkersStateDto } from '@/api/types';

/** How often a page that shows a waiting job or upload asks whether its queue is paused. */
export const WORKERS_STATE_REFRESH_MS = 15_000;

const NOT_PAUSED: WorkersStateDto = { aiPaused: false, ingestPaused: false };

/**
 * Whether the AI and ingest queues are paused. Asks only while `enabled` (something waits), and
 * again every 15 s then. An error counts as "not paused": the note it drives must never claim a
 * pause that was not confirmed.
 */
export function useWorkersState(enabled: boolean): WorkersStateDto {
  const state = useQuery({
    queryKey: queryKeys.workersState,
    queryFn: workersApi.state,
    enabled,
    refetchInterval: enabled ? WORKERS_STATE_REFRESH_MS : false,
  });
  // Data cached for another page must not count while nothing waits here.
  return !enabled || state.isError || !state.data ? NOT_PAUSED : state.data;
}
