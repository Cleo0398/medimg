import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { streamPrediction, type PredictionStreamHandlers } from '@/api/predictionStream';
import type { PredictionDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { donePrediction, JOB_ID, prediction, tokens } from '@/test/fixtures';
import { createTestQueryClient } from '@/test/render';
import { API, server } from '@/test/server';
import { PREDICTION_REREAD_MS, usePredictionLive } from './usePredictionLive';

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
  reply = initial;
  server.use(
    mock.get(`${API}/predictions/${JOB_ID}`, () => {
      gets += 1;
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
  });

  it('stops re-reading after unmount', async () => {
    const hook = setup(() => running(10));
    await loaded(hook);
    hook.unmount();
    const settled = gets;
    await reread(PREDICTION_REREAD_MS * 3);
    expect(gets).toBe(settled);
    expect(signal?.aborted).toBe(true);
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
});
