import { QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { queryKeys } from '@/api/queryKeys';
import type { PredictionDto } from '@/api/types';
import { donePrediction, prediction } from '@/test/fixtures';
import { createTestQueryClient } from '@/test/render';
import { isBehind, mergePrediction } from './predictionMerge';
import { predictionDetailOptions } from './usePredictionLive';

const running = (progress: number, attempt = 1) =>
  prediction({ status: 'RUNNING', progress, attempt });

describe('mergePrediction', () => {
  it('takes the new value when there is no old one', () => {
    const next = running(10);
    expect(mergePrediction(undefined, next)).toBe(next);
  });

  it('keeps the old value when a re-read has lower progress for the same attempt', () => {
    const prev = running(60);
    expect(mergePrediction(prev, running(20))).toBe(prev);
    expect((mergePrediction(prev, running(80)) as PredictionDto).progress).toBe(80);
  });

  it('keeps the old value when a re-read goes from RUNNING back to QUEUED', () => {
    const prev = running(0);
    expect(mergePrediction(prev, prediction({ status: 'QUEUED', progress: 0 }))).toBe(prev);
  });

  it('a terminal value wins over a non-terminal one of the same attempt', () => {
    const merged = mergePrediction(running(50), donePrediction) as PredictionDto;
    expect(merged.status).toBe('DONE');
  });

  it('keeps a terminal value when a stale non-terminal read arrives', () => {
    expect(mergePrediction(donePrediction, running(90))).toBe(donePrediction);
  });

  it('a new attempt replaces a terminal value (manual retry)', () => {
    const failed = prediction({ status: 'FAILED', progress: 40, attempt: 1 });
    const retried = prediction({ status: 'QUEUED', progress: 0, attempt: 2 });
    expect((mergePrediction(failed, retried) as PredictionDto).attempt).toBe(2);
    expect((mergePrediction(failed, retried) as PredictionDto).status).toBe('QUEUED');
  });

  it('an older attempt never replaces a newer one', () => {
    const prev = running(5, 2);
    expect(mergePrediction(prev, prediction({ status: 'DONE', progress: 100, attempt: 1 }))).toBe(
      prev,
    );
  });

  it('returns the old reference when nothing changed', () => {
    const prev = running(30);
    expect(mergePrediction(prev, { ...prev })).toBe(prev);
  });

  it('isBehind flags a lower rank or lower progress, and never a terminal event', () => {
    expect(isBehind(running(50), { status: 'RUNNING', progress: 10 })).toBe(true);
    expect(isBehind(running(50), { status: 'QUEUED', progress: 0 })).toBe(true);
    expect(isBehind(running(50), { status: 'RUNNING', progress: 50 })).toBe(false);
    expect(isBehind(running(50), { status: 'RUNNING', progress: 70 })).toBe(false);
    expect(isBehind(running(50), { status: 'DONE', progress: 100 })).toBe(false);
    expect(isBehind(running(50), { status: 'FAILED', progress: 0 })).toBe(false);
    expect(isBehind(donePrediction, { status: 'RUNNING', progress: 99 })).toBe(true);
  });
});

describe('the prediction detail query', () => {
  it('refuses a stale running value written after a finished one, whoever writes it', () => {
    const client = createTestQueryClient();
    const key = queryKeys.predictions.detail(donePrediction.jobId);
    // Any observer carries the shared options, which is what puts the merge on the write path.
    const observer = new QueryObserver(client, {
      ...predictionDetailOptions(donePrediction.jobId),
      enabled: false,
    });
    const stop = observer.subscribe(() => undefined);

    client.setQueryData(key, donePrediction);
    client.setQueryData(key, running(70));
    expect(client.getQueryData<PredictionDto>(key)?.status).toBe('DONE');

    // A function updater goes through the same merge.
    client.setQueryData<PredictionDto>(key, (old) =>
      old ? { ...old, status: 'RUNNING', progress: 10 } : old,
    );
    expect(client.getQueryData<PredictionDto>(key)?.status).toBe('DONE');
    stop();
    client.clear();
  });
});
