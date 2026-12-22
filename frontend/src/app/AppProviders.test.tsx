import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/features/auth/authStore';
import { doctor, researcher, tokens } from '@/test/fixtures';
import { createTestQueryClient, currentQueryClient, sessionProviders } from '@/test/render';
import { AppProviders } from './AppProviders';

interface Seen {
  client: QueryClient;
  message: ReturnType<typeof AntApp.useApp>['message'];
  modal: ReturnType<typeof AntApp.useApp>['modal'];
}

/** Everything a tree of one user hands out, kept so a test can use it after the user has gone. */
const seen: Seen[] = [];

function Probe() {
  const client = useQueryClient();
  const { message, modal } = AntApp.useApp();
  const [typed, setTyped] = useState('');
  seen.push({ client, message, modal });
  return <input aria-label="note" value={typed} onChange={(e) => setTyped(e.target.value)} />;
}

function openProviders() {
  const first = createTestQueryClient();
  const view = render(
    <AppProviders {...sessionProviders(first)}>
      <Probe />
    </AppProviders>,
  );
  return { first, view };
}

function changeUser() {
  act(() => {
    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', researcher));
  });
}

function latest(): Seen {
  const last = seen[seen.length - 1];
  if (!last) throw new Error('nothing rendered');
  return last;
}

describe('AppProviders and a change of user', () => {
  beforeEach(() => {
    seen.length = 0;
    useAuthStore.getState().setSession(tokens('acc-a', 'ref-a', doctor));
  });
  afterEach(() => {
    useAuthStore.getState().clear();
  });

  it('gives the next user a cache of their own and clears the one of the user who went', () => {
    const { first } = openProviders();
    first.setQueryData(['mine'], 'a-data');
    expect(latest().client).toBe(first);

    changeUser();

    expect(latest().client).not.toBe(first);
    expect(latest().client).toBe(currentQueryClient());
    expect(first.getQueryData(['mine'])).toBeUndefined();
    expect(currentQueryClient().getQueryData(['mine'])).toBeUndefined();
  });

  it('never sends a write that was queued behind another one of the user who went', async () => {
    const { first } = openProviders();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent = vi.fn<(name: string) => void>();
    const scope = { id: 'report-writes' };
    const run = (name: string, wait?: Promise<void>) =>
      first
        .getMutationCache()
        .build(first, {
          scope,
          mutationFn: async () => {
            sent(name);
            await wait;
          },
        })
        .execute(undefined)
        .catch(() => undefined);
    void run('first', held);
    void run('queued');
    await act(async () => {
      await Promise.resolve();
    });

    changeUser();
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(sent.mock.calls.map(([name]) => name)).toEqual(['first']);
  });

  it('shows no message and no dialog from the tree of the user who went', async () => {
    openProviders();
    const old = latest();

    changeUser();
    act(() => {
      old.message.success('Saved for A');
      old.modal.info({ title: 'A dialog', content: 'for A' });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(screen.queryByText('Saved for A')).toBeNull();
    expect(screen.queryByText('A dialog')).toBeNull();
    expect(document.querySelector('.ant-message-notice')).toBeNull();
  });

  it('keeps the cache, the messages and the typed text when the same user gets new tokens', async () => {
    const { first } = openProviders();
    first.setQueryData(['mine'], 'a-data');
    const input = screen.getByLabelText<HTMLInputElement>('note');
    act(() => {
      input.focus();
    });
    const before = latest();

    act(() => {
      useAuthStore.getState().setSession(tokens('acc-a2', 'ref-a2', doctor));
    });
    act(() => {
      useAuthStore
        .getState()
        .setSession(tokens('acc-a3', 'ref-a3', { ...doctor, fullName: 'Dr. Renamed' }));
    });
    act(() => {
      useAuthStore.getState().requirePasswordChange();
    });

    expect(latest().client).toBe(first);
    expect(first.getQueryData(['mine'])).toBe('a-data');
    expect(screen.getByLabelText('note')).toBe(input);
    expect(document.activeElement).toBe(input);
    act(() => {
      before.message.success('Still here');
    });
    expect(await screen.findByText('Still here')).toBeTruthy();
  });
});
