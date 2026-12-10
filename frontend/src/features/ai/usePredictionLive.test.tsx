import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { delay, http as mock, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { streamPrediction, type PredictionStreamHandlers } from '@/api/predictionStream';
import type { PredictionDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { donePrediction, JOB_ID, prediction, tokens } from '@/test/fixtures';
import { createTestQueryClient } from '@/test/render';
import { API, server } from '@/test/server';
import {
  PREDICTION_POLL_MS,
  PREDICTION_REREAD_MS,
  REREAD_FAILURES_BEFORE_POLLING,
  usePredictionLive,
} from './usePredictionLive';

vi.mock('@/api/predictionStream', () => ({
  streamPrediction: vi.fn(),
  StreamUnavailableError: class StreamUnavailableError extends Error {},
}));

const streamMock = vi.mocked(streamPrediction);
const running = (progress: number, attempt = 1) =>
  prediction({ status: 'RUNNING', progress, attempt });

let handlers: PredictionStreamHandlers | null;
let signal: AbortSignal | undefined;
let gets: number;
let reply: () => PredictionDto;

function setup(initial: () => PredictionDto) {
  gets = 0;
  failing = false;
  slow = false;
  reply = initial;
  server.use(
    mock.get(`${API}/predictions/${JOB_ID}`, async () => {
      gets += 1;
      if (slow) await delay(150);
      if (failing)
        return HttpResponse.json({ status: 500, title: 'Server error' }, { status: 500 });
      return HttpResponse.json(reply());
    }),
  );
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => usePredictionLive(JOB_ID), { wrapper });
}

/** Lets the first read (and the stream it starts) settle, and returns the number of GETs so far. */
async function loaded(hook: ReturnType<typeof setup>) {
  await waitFor(() => expect(hook.result.current.prediction).toBeDefined());
  if (hook.result.current.transport === 'sse') await waitFor(() => expect(handlers).not.toBeNull());
  return gets;
}

/** Makes the next reads of the job fail with a server error, or succeed again. */
let failing = false;
let slow = false;
const failReads = (on: boolean) => {
  failing = on;
};

const reread = (ms = PREDICTION_REREAD_MS) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('usePredictionLive re-reads', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    handlers = null;
    signal = undefined;
    streamMock.mockImplementation((_id, h, options) => {
      handlers = h;
      signal = options?.signal;
      return new Promise<void>(() => undefined); // an open stream that says nothing
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
    streamMock.mockReset();
  });

  it('re-reads the job every 30 s while the stream is live', async () => {
    const hook = setup(() => running(10));
    const base = await loaded(hook);
    expect(hook.result.current.transport).toBe('sse');
    await reread();
    await waitFor(() => expect(gets).toBe(base + 1));
    await reread();
    await waitFor(() => expect(gets).toBe(base + 2));
    expect(hook.result.current.transport).toBe('sse');
  });

  it('shows newer progress found by a re-read', async () => {
    const hook = setup(() => running(10));
    const base = await loaded(hook);
    reply = () => running(45); // the stream said nothing, but the job moved on
    await reread();
    await waitFor(() => expect(gets).toBe(base + 1));
    await waitFor(() => expect(hook.result.current.prediction?.progress).toBe(45));
    expect(hook.result.current.transport).toBe('sse');
  });

  it('shows a terminal result found by a re-read and closes the stream', async () => {
    const hook = setup(() => running(10));
    await loaded(hook);
    expect(signal?.aborted).toBe(false);
    reply = () => donePrediction;
    await reread();
    await waitFor(() => expect(hook.result.current.prediction?.status).toBe('DONE'));
    expect(hook.result.current.transport).toBe('idle');
    expect(signal?.aborted).toBe(true);
  });

  it('never moves the progress backwards when a re-read is older than the stream', async () => {
    const hook = setup(() => running(10));
    const base = await loaded(hook);
    act(() => handlers?.onProgress({ jobId: JOB_ID, status: 'RUNNING', progress: 60 }));
    await waitFor(() => expect(hook.result.current.prediction?.progress).toBe(60));
    reply = () => running(20); // a read that was answered before the stream's last event
    await reread();
    await waitFor(() => expect(gets).toBe(base + 1));
    expect(hook.result.current.prediction?.progress).toBe(60);
  });

  it('stops re-reading once the job is terminal', async () => {
    const hook = setup(() => running(10));
    await loaded(hook);
    reply = () => donePrediction;
    await reread();
    await waitFor(() => expect(hook.result.current.prediction?.status).toBe('DONE'));
    const settled = gets;
    await reread(PREDICTION_REREAD_MS * 3);
    expect(gets).toBe(settled);
    expect(vi.getTimerCount()).toBe(0); // no interval is left behind
  });

  it('stops re-reading after unmount', async () => {
    const hook = setup(() => running(10));
    await loaded(hook);
    hook.unmount();
    const settled = gets;
    await reread(PREDICTION_REREAD_MS * 3);
    expect(gets).toBe(settled);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0); // no interval is left behind
  });

  it('does not re-read while the tab is hidden and re-reads once when it becomes visible', async () => {
    const hook = setup(() => running(10));
    const base = await loaded(hook);
    act(() => focusManager.setFocused(false));
    await reread(PREDICTION_REREAD_MS * 2);
    expect(gets).toBe(base);
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(gets).toBe(base + 1));
  });

  it('makes no re-read for a finished job', async () => {
    const hook = setup(() => donePrediction);
    const base = await loaded(hook);
    await reread(PREDICTION_REREAD_MS * 3);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await reread(1000);
    expect(gets).toBe(base);
    expect(streamMock).not.toHaveBeenCalled();
    expect(hook.result.current.transport).toBe('idle');
  });

  it('a backwards stream event re-reads the job and shows the new attempt', async () => {
    const hook = setup(() => running(50));
    const base = await loaded(hook);
    reply = () => prediction({ status: 'QUEUED', progress: 0, attempt: 2 });
    act(() => handlers?.onProgress({ jobId: JOB_ID, status: 'QUEUED', progress: 0 }));
    await waitFor(() => expect(gets).toBe(base + 1));
    await waitFor(() => expect(hook.result.current.prediction?.attempt).toBe(2));
    expect(hook.result.current.prediction?.status).toBe('QUEUED');
  });
  it('ignores a failed re-read and keeps the stream', async () => {
    const hook = setup(() => running(10));
    const base = await loaded(hook);
    failReads(true);
    await reread();
    await waitFor(() => expect(gets).toBe(base + 1));
    await waitFor(() => expect(hook.result.current.errorUpdateCount).toBe(1));
    expect(hook.result.current.isError).toBe(false);
    expect(hook.result.current.transport).toBe('sse');
    expect(hook.result.current.prediction?.progress).toBe(10);
    expect(signal?.aborted).toBe(false);
  });

  it('falls back to polling after three failed re-reads in a row', async () => {
    const hook = setup(() => running(10));
    const base = await loaded(hook);
    failReads(true);
    for (let n = 1; n <= REREAD_FAILURES_BEFORE_POLLING; n += 1) {
      await reread();
      await waitFor(() => expect(gets).toBe(base + n));
      await waitFor(() => expect(hook.result.current.errorUpdateCount).toBe(n));
    }
    await waitFor(() => expect(hook.result.current.transport).toBe('polling'));
    expect(signal?.aborted).toBe(true);
    // The failure that caused the switch is not shown: the panel shows the polling label.
    expect(hook.result.current.isError).toBe(false);
    // Polling is the existing mode: a read that still fails is shown, as before.
    await reread(PREDICTION_POLL_MS);
    await waitFor(() => expect(gets).toBeGreaterThan(base + REREAD_FAILURES_BEFORE_POLLING));
    await waitFor(() => expect(hook.result.current.isError).toBe(true));
    // And the next read that works is used.
    failReads(false);
    await reread(PREDICTION_POLL_MS);
    await waitFor(() => expect(hook.result.current.isError).toBe(false));
  });

  it('a successful read or a stream event resets the failure count', async () => {
    const hook = setup(() => running(10));
    const base = await loaded(hook);
    failReads(true);
    for (let n = 1; n <= 2; n += 1) {
      await reread();
      await waitFor(() => expect(hook.result.current.errorUpdateCount).toBe(n));
    }
    // A stream event shows the stream still delivers: the count starts again.
    act(() => handlers?.onProgress({ jobId: JOB_ID, status: 'RUNNING', progress: 40 }));
    await waitFor(() => expect(hook.result.current.prediction?.progress).toBe(40));
    for (let n = 3; n <= 4; n += 1) {
      await reread();
      await waitFor(() => expect(hook.result.current.errorUpdateCount).toBe(n));
    }
    expect(hook.result.current.transport).toBe('sse');
    // A successful read does the same.
    failReads(false);
    await reread();
    await waitFor(() => expect(gets).toBe(base + 5));
    failReads(true);
    for (let n = 5; n <= 6; n += 1) {
      await reread();
      await waitFor(() => expect(hook.result.current.errorUpdateCount).toBe(n));
    }
    expect(hook.result.current.transport).toBe('sse');
  });
  it('several backwards events in a row cause a single read of the job', async () => {
    const hook = setup(() => running(50));
    const base = await loaded(hook);
    slow = true; // the read stays in flight while the next events arrive
    reply = () => prediction({ status: 'QUEUED', progress: 0, attempt: 2 });
    act(() => {
      for (let n = 0; n < 3; n += 1) {
        handlers?.onProgress({ jobId: JOB_ID, status: 'QUEUED', progress: 0 });
      }
    });
    await waitFor(() => expect(hook.result.current.prediction?.attempt).toBe(2));
    expect(gets).toBe(base + 1);
  });
});
