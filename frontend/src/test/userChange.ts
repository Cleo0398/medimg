import { act } from '@testing-library/react';
import { useAuthStore } from '@/features/auth/authStore';
import { admin, tokens } from './fixtures';
import { server } from './server';
import type { UserDto } from '@/api/types';

/** The user who signs in after the one a test began with. */
export const nextUser: UserDto = admin;

/** Another administrator, for pages only an administrator sees. */
export const nextAdmin: UserDto = {
  ...admin,
  id: '00000000-0000-4000-8000-000000000009',
  username: 'admin2',
  fullName: 'Second Admin',
};

/** The user changes: the first goes and the next signs in, as the sign-in page does it. */
export function changeUser(to: UserDto = nextUser) {
  act(() => {
    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', to));
  });
}

/** The user signs out and nobody signs in. */
export function signOutAlone() {
  act(() => {
    useAuthStore.getState().clear();
  });
}

/** The same user gets new tokens. */
export function renewTokens(to: UserDto) {
  act(() => {
    useAuthStore.getState().setSession(tokens('acc-new', 'ref-new', to));
  });
}

/** An answer a test holds back until it lets it go. */
export function held() {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

/** Lets the time pass in which a stray request or message would have come. */
export async function quiet(ms = 300) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

export interface SeenRequest {
  method: string;
  path: string;
  token: string | null;
}

/** Records every request the server gets, with the token it carried, until `stop` is called. */
export function recordRequests() {
  const all: SeenRequest[] = [];
  const listener = ({ request }: { request: Request }) => {
    all.push({
      method: request.method,
      path: new URL(request.url).pathname,
      token: request.headers.get('Authorization'),
    });
  };
  server.events.on('request:start', listener);
  return {
    all,
    /** The requests that came after `from` (the length of `all` at that moment). */
    since: (from: number) => all.slice(from),
    stop: () => server.events.removeListener('request:start', listener),
  };
}

/**
 * Lets a held answer go once the page of the next user has read what it reads, and returns the
 * requests that came after that, whatever token they carried.
 */
export async function releaseAfterChange(
  rec: ReturnType<typeof recordRequests>,
  release: () => void,
): Promise<SeenRequest[]> {
  await quiet();
  const from = rec.all.length;
  release();
  await quiet();
  return rec.since(from);
}
