import type { WorkerState } from '@/api/types';

/** How often the page asks again; the workers report every 5 s. */
export const REFRESH_MS = 5_000;
/** A report older than this means the worker is stuck or too busy to beat (it beats every 5 s). */
export const STALE_MS = 20_000;

const STATES: readonly WorkerState[] = ['idle', 'busy', 'paused', 'stopping', 'unknown'];

/** The state a worker reports, `unknown` for a value this page does not know. */
export function workerState(state: string): WorkerState {
  return (STATES as readonly string[]).includes(state) ? (state as WorkerState) : 'unknown';
}

/** Share of a limit as a whole percentage, or null when either figure is unknown. */
export function percentOf(used: number | null, limit: number | null): number | null {
  if (used === null || limit === null || limit <= 0) return null;
  return Math.min(100, Math.round((used / limit) * 100));
}

/** Milliseconds from an ISO time to `to`, or null without a valid time. */
export function millisBetween(from: string | null, to: number): number | null {
  if (!from) return null;
  const start = Date.parse(from);
  return Number.isNaN(start) ? null : Math.max(0, to - start);
}
