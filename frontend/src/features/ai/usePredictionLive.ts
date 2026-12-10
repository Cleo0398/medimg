import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { predictionsApi } from '@/api/endpoints';
import { streamPrediction } from '@/api/predictionStream';
import { queryKeys } from '@/api/queryKeys';
import { isTerminalPrediction, type PredictionDto, type Uuid } from '@/api/types';
import { isBehind, mergePrediction } from './predictionMerge';

/** Poll interval used when the SSE stream cannot be kept open. */
export const PREDICTION_POLL_MS = 2000;

/**
 * While the stream is live the job is still read again now and then, so that a lost event shows up
 * late instead of never.
 */
export const PREDICTION_REREAD_MS = 30_000;

/** Failed reads in a row, while the stream is live, after which the job is polled instead. */
export const REREAD_FAILURES_BEFORE_POLLING = 3;

export type LiveTransport = 'sse' | 'polling' | 'idle';

/**
 * The options of the job's detail query. Every reader of this key must spread them: the merge in
 * `structuralSharing` is what keeps a stale read or event from moving a job's progress backwards,
 * and it only applies to queries that carry it.
 */
export function predictionDetailOptions(jobId: Uuid | null) {
  return {
    queryKey: queryKeys.predictions.detail(jobId ?? ''),
    queryFn: () => predictionsApi.get(jobId ?? ''),
    enabled: !!jobId,
    structuralSharing: mergePrediction,
  };
}

/** Plain (non-live) read of one prediction; shares the cache entry with `usePredictionLive`. */
export function usePrediction(jobId: Uuid | null) {
  return useQuery(predictionDetailOptions(jobId));
}

/**
 * Prediction state kept live while the job is QUEUED/RUNNING:
 * SSE first (progress → patch cache, done/failed → replace cache); if the stream gives up,
 * poll `GET /predictions/{id}` every 2 s until a terminal status.
 */
export function usePredictionLive(jobId: Uuid | null) {
  const queryClient = useQueryClient();
  const [pollingJobs, setPollingJobs] = useState<ReadonlySet<string>>(() => new Set());
  const polling = !!jobId && pollingJobs.has(jobId);

  const query = useQuery({
    ...predictionDetailOptions(jobId),
    // TanStack runs the interval only while the tab is visible, and stops it for a finished job or
    // when the panel is gone. Coming back to the tab reads the job once, however fresh it is.
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data || isTerminalPrediction(data.status)) return false;
      return polling ? PREDICTION_POLL_MS : PREDICTION_REREAD_MS;
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (q) => {
      const data = q.state.data;
      return data && !isTerminalPrediction(data.status) ? ('always' as const) : false;
    },
  });

  const status = query.data?.status;
  const studyId = query.data?.studyId;
  const needsLive = !!status && !isTerminalPrediction(status);

  useEffect(() => {
    if (!jobId || !needsLive || polling) return;
    const key = queryKeys.predictions.detail(jobId);
    const controller = new AbortController();
    const finish = (p: PredictionDto) => queryClient.setQueryData(key, p);

    streamPrediction(
      jobId,
      {
        // Re-sync after (re)connecting: events emitted while disconnected are not replayed.
        onOpen: () => void queryClient.invalidateQueries({ queryKey: key }),
        onProgress: (e) => {
          const cached = queryClient.getQueryData<PredictionDto>(key);
          // An event behind the cache usually means a new attempt began (a requeue): the events carry
          // no attempt, so read the job instead of patching.
          if (cached && isBehind(cached, e)) {
            void queryClient.invalidateQueries({ queryKey: key });
            return;
          }
          queryClient.setQueryData<PredictionDto>(key, (old) =>
            old ? { ...old, status: e.status, progress: e.progress } : old,
          );
        },
        onDone: finish,
        onFailed: finish,
      },
      { signal: controller.signal },
    ).catch(() => {
      if (controller.signal.aborted) return;
      setPollingJobs((prev) => new Set(prev).add(jobId));
    });

    return () => controller.abort();
  }, [jobId, needsLive, polling, queryClient]);

  // A failed re-read is quiet while the stream is live. Three in a row, with no successful read or
  // stream event in between, hand the job over to polling (the existing fallback).
  const failures = useRef({ jobId, errors: 0, updates: 0, streak: 0 });
  const { errorUpdateCount, dataUpdatedAt } = query;
  useEffect(() => {
    // The query result has the error count but not the data count: read both from the cache.
    const state = queryClient.getQueryState(queryKeys.predictions.detail(jobId ?? ''));
    const dataUpdateCount = state?.dataUpdateCount ?? 0;
    const seen = failures.current;
    if (seen.jobId !== jobId) {
      failures.current = { jobId, errors: errorUpdateCount, updates: dataUpdateCount, streak: 0 };
      return;
    }
    if (dataUpdateCount !== seen.updates) {
      seen.updates = dataUpdateCount;
      seen.streak = 0;
    }
    if (errorUpdateCount !== seen.errors) {
      seen.errors = errorUpdateCount;
      seen.streak += 1;
      if (jobId && !polling && seen.streak >= REREAD_FAILURES_BEFORE_POLLING) {
        setPollingJobs((prev) => new Set(prev).add(jobId));
      }
    }
  }, [jobId, polling, errorUpdateCount, dataUpdatedAt, queryClient]);

  // When the job settles, refresh the study's run history.
  const terminal = !!status && isTerminalPrediction(status);
  useEffect(() => {
    if (terminal && studyId) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.studies.predictions(studyId) });
    }
  }, [terminal, studyId, queryClient]);

  const transport: LiveTransport = !needsLive ? 'idle' : polling ? 'polling' : 'sse';
  // A failed re-read of a job that has data does not replace the panel with an error, unless the
  // job is being polled: then it is the only way left to learn about the job.
  const isError = query.isLoadingError || (query.isRefetchError && transport === 'polling');
  return { ...query, isError, prediction: query.data, transport };
}
