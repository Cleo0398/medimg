import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { http as mock, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAuthStore } from '@/features/auth/authStore';
import { sameUserSignal } from '@/features/auth/sameUser';
import { admin, doctor, report, tokens } from '@/test/fixtures';
import { API, server } from '@/test/server';
import { queryKeys } from '@/api/queryKeys';
import { uploadKeyImage, useFinalizeReport, useRefillReport } from './hooks';

const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });

/** A promise the test settles when it chooses, to hold a request in flight. */
function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

function serve(holds: { init?: Promise<void>; put?: Promise<void> } = {}) {
  const calls = {
    inits: 0,
    puts: 0,
    completed: [] as Array<{ imageId: string; auth: string | null }>,
    reads: 0,
  };
  server.use(
    mock.post(`${API}/reports/:id/key-images/init`, async () => {
      calls.inits += 1;
      await holds.init;
      return HttpResponse.json({
        imageId: 'k9',
        putUrl: '/medimg/reports/rep-1/key-images/k9.png?X-Amz-Signature=abc',
        expiresAt: '2026-11-25T12:00:00Z',
      });
    }),
    mock.put('*/medimg/reports/rep-1/key-images/k9.png', async () => {
      calls.puts += 1;
      await holds.put;
      return new HttpResponse(null, { status: 200 });
    }),
    mock.post(`${API}/reports/:id/key-images/:imageId/complete`, ({ params, request }) => {
      calls.completed.push({
        imageId: String(params.imageId),
        auth: request.headers.get('Authorization'),
      });
      return HttpResponse.json(report());
    }),
    mock.get(`${API}/reports/:id`, () => {
      calls.reads += 1;
      return HttpResponse.json(report());
    }),
  );
  return calls;
}

/** What the chain ended in: 'resolved', or the name of the error it ended with. */
const settled = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof Error ? error.name : String(error)),
  );

/** The upload cancelled by the signal, or the check between two steps. */
const STOPPED = ['AbortError', 'CanceledError'];

describe('uploadKeyImage', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  });

  it('goes on to the report when the user stays', async () => {
    const calls = serve();
    const saved = await uploadKeyImage(
      queryClient,
      'rep-1',
      PNG,
      'CR CHEST',
      new AbortController().signal,
    );

    expect(saved.id).toBe('rep-1');
    expect(calls.completed).toEqual([{ imageId: 'k9', auth: 'Bearer acc' }]);
    expect(calls.reads).toBe(1);
  });

  it('stops when another user signs in during the upload', async () => {
    const hold = gate();
    const calls = serve({ put: hold.opened });
    const { signal, release } = sameUserSignal();
    const running = settled(uploadKeyImage(queryClient, 'rep-1', PNG, '', signal));
    await expect.poll(() => calls.puts).toBe(1);

    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('other', 'other-ref', admin));
    hold.open();

    expect(STOPPED).toContain(await running);
    release();
    expect(calls.completed).toEqual([]);
    expect(calls.reads).toBe(0);
  });

  it('stops when the user only signs out during the upload', async () => {
    const hold = gate();
    const calls = serve({ put: hold.opened });
    const { signal, release } = sameUserSignal();
    const running = settled(uploadKeyImage(queryClient, 'rep-1', PNG, '', signal));
    await expect.poll(() => calls.puts).toBe(1);

    useAuthStore.getState().clear();
    hold.open();

    expect(STOPPED).toContain(await running);
    release();
    expect(calls.completed).toEqual([]);
    expect(calls.reads).toBe(0);
  });

  it('sends nothing to storage when the user changes while init is answered', async () => {
    const hold = gate();
    const calls = serve({ init: hold.opened });
    const { signal, release } = sameUserSignal();
    const running = settled(uploadKeyImage(queryClient, 'rep-1', PNG, '', signal));
    await expect.poll(() => calls.inits).toBe(1);

    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('other', 'other-ref', admin));
    hold.open();

    expect(await running).toBe('AbortError');
    release();
    expect(calls.puts).toBe(0);
    expect(calls.completed).toEqual([]);
  });

  it('carries on, with the new token, when the same user gets new tokens', async () => {
    const hold = gate();
    const calls = serve({ put: hold.opened });
    const { signal, release } = sameUserSignal();
    const running = uploadKeyImage(queryClient, 'rep-1', PNG, '', signal);
    await expect.poll(() => calls.puts).toBe(1);

    useAuthStore.getState().setSession(tokens('renewed', 'renewed-ref', doctor));
    hold.open();
    await running;
    release();

    expect(calls.completed).toEqual([{ imageId: 'k9', auth: 'Bearer renewed' }]);
  });

  it('sends nothing when it is already aborted', async () => {
    const calls = serve();
    const controller = new AbortController();
    controller.abort();

    expect(await settled(uploadKeyImage(queryClient, 'rep-1', PNG, '', controller.signal))).toBe(
      'AbortError',
    );
    expect(calls.inits).toBe(0);
  });
});

describe.each([
  { name: 'finalize', path: 'finalize', use: useFinalizeReport },
  { name: 'refill', path: 'refill', use: useRefillReport },
])('the $name mutation', ({ path, use }) => {
  function setup(hold?: Promise<void>) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const sent = { count: 0, answered: 0 };
    server.use(
      mock.post(`${API}/reports/:id/${path}`, async () => {
        sent.count += 1;
        await hold;
        sent.answered += 1;
        return HttpResponse.json(report({ rowVersion: 5 }));
      }),
    );
    const { result } = renderHook(() => use(), { wrapper });
    return { queryClient, mutation: result, sent };
  }

  it('sends nothing with a signal that is already aborted', async () => {
    const { mutation, sent } = setup();
    const controller = new AbortController();
    controller.abort();

    await expect(
      mutation.current.mutateAsync({ report: report(), signal: controller.signal }),
    ).rejects.toThrow();

    expect(sent.count).toBe(0);
  });

  it('stores no answer that arrives after the signal aborted', async () => {
    const hold = gate();
    const { queryClient, mutation, sent } = setup(hold.opened);
    const controller = new AbortController();

    const running = mutation.current.mutateAsync({ report: report(), signal: controller.signal });
    const outcome = running.then(
      () => 'stored',
      () => 'rejected',
    );
    await expect.poll(() => sent.count).toBe(1);
    controller.abort();
    hold.open();

    expect(await outcome).toBe('rejected');
    expect(sent.answered).toBe(1);
    expect(queryClient.getQueryData(queryKeys.reports.detail('rep-1'))).toBeUndefined();
  });

  it('stores the answer when the signal stays', async () => {
    const { queryClient, mutation } = setup();

    await mutation.current.mutateAsync({ report: report(), signal: new AbortController().signal });

    expect(queryClient.getQueryData(queryKeys.reports.detail('rep-1'))).toMatchObject({
      rowVersion: 5,
    });
  });
});
