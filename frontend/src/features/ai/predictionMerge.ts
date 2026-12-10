import { replaceEqualDeep } from '@tanstack/react-query';
import { isTerminalPrediction, type PredictionDto, type PredictionStatus } from '@/api/types';

type Progress = { status: PredictionStatus; progress: number; attempt?: number };

const RANK: Record<PredictionStatus, number> = {
  QUEUED: 0,
  RUNNING: 1,
  DONE: 2,
  FAILED: 2,
  CANCELLED: 2,
};

/**
 * Whether `next` is older than `prev` for the same job (a stale read or an out-of-order event).
 * A stream event has no attempt: it is compared by status and progress alone. A terminal `next` is
 * never behind within an attempt.
 */
export function isBehind(prev: Progress, next: Progress): boolean {
  if (prev.attempt !== undefined && next.attempt !== undefined && prev.attempt !== next.attempt) {
    return next.attempt < prev.attempt;
  }
  if (isTerminalPrediction(next.status)) return false;
  if (isTerminalPrediction(prev.status)) return true;
  if (RANK[next.status] !== RANK[prev.status]) return RANK[next.status] < RANK[prev.status];
  return next.progress < prev.progress;
}

function isPrediction(value: unknown): value is PredictionDto {
  return typeof value === 'object' && value !== null && 'jobId' in value && 'status' in value;
}

/**
 * `structuralSharing` for the prediction detail query: whatever writes the cache (a read, a stream
 * event, a mutation), the progress of one attempt never steps back. A new attempt (a retry) starts
 * again, because that is real.
 */
export function mergePrediction(prev: unknown, next: unknown): unknown {
  if (!isPrediction(prev) || !isPrediction(next) || prev.jobId !== next.jobId) return next;
  const winner = isBehind(prev, next) ? prev : next;
  return replaceEqualDeep(prev, winner);
}
