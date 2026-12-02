import type { WorkerDto, WorkerState } from '@/api/types';
import { formatNumber } from '@/shared/lib/format';

/** How often the page asks again; the workers report every 5 s. */
export const REFRESH_MS = 5_000;
/** A report older than this means the worker is stuck or too busy to beat (it beats every 5 s). */
export const STALE_MS = 20_000;

const STATES: readonly WorkerState[] = [
  'idle',
  'busy',
  'paused',
  'waitingForMemory',
  'stopping',
  'unknown',
];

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

/** One GB in the memory form: 1024^3 bytes, the unit of the memory lines on the worker cards. */
export const GIB = 1024 ** 3;
/** The smallest and the largest guard an admin may set, in GB (the API checks the same in bytes). */
export const MIN_GUARD_GB = 0.5;
export const MAX_GUARD_GB = 64;

/**
 * The text of the memory field as GB: null for an empty field (guard off), `invalid` for anything
 * that is not 0.5 to 64 with at most one decimal. Both "," and "." are decimal marks.
 */
export function parseGb(text: string): number | null | 'invalid' {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+([.,]\d)?$/.test(trimmed)) return 'invalid';
  const gb = Number(trimmed.replace(',', '.'));
  return gb >= MIN_GUARD_GB && gb <= MAX_GUARD_GB ? gb : 'invalid';
}

export function gbToBytes(gb: number): number {
  return Math.round(gb * GIB);
}

/** Bytes as GB with at most one decimal, in the decimal mark of the language ("6", "0,5"). */
export function bytesToGb(bytes: number, language: string): string {
  return formatNumber(bytes / GIB, language, 1);
}

/** The most threads per job the API accepts. */
export const THREADS_API_MAX = 64;

/**
 * The upper bound of the threads field: the largest core limit (rounded up, as a worker does)
 * among the AI workers that report one, at most 64. `known` is false when none does.
 */
export function threadsMax(workers: readonly WorkerDto[]): { max: number; known: boolean } {
  const limits = workers.flatMap((w) =>
    w.role === 'ai' && w.cpu.limitCores !== null ? [Math.ceil(w.cpu.limitCores)] : [],
  );
  if (limits.length === 0) return { max: THREADS_API_MAX, known: false };
  return { max: Math.min(THREADS_API_MAX, Math.max(...limits)), known: true };
}

/**
 * The text of the threads field: null for an empty field (all cores), `invalid` for anything
 * that is not a whole number from 1 to `max`.
 */
export function parseThreads(text: string, max: number): number | null | 'invalid' {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return 'invalid';
  const n = Number(trimmed);
  return n >= 1 && n <= max ? n : 'invalid';
}
