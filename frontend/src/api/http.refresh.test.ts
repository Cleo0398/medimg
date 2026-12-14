import { http as mock, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_STORAGE_KEY,
  handleAuthStorageEvent,
  setUserChangedHandler,
  useAuthStore,
} from '@/features/auth/authStore';
import { admin, doctor, tokens } from '@/test/fixtures';
import { API, server } from '@/test/server';
import type { UserDto } from './types';
import { refreshAccessToken, SessionExpiredError } from './http';

const LOCK_NAME = 'medimg.auth.refresh';

/** Writes the session the way another tab does: straight into storage, not through this store. */
function storeFromOtherTab(refreshToken: string | null, user: UserDto | null = doctor) {
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({ state: { refreshToken, user }, version: 1 }),
  );
}

/** A `navigator.locks` that grants one holder at a time, in order, like the browser's. */
function installLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  const request = vi.fn(<T>(_name: string, _options: unknown, callback: () => Promise<T>) => {
    const run = tail.then(callback);
    tail = run.catch(() => undefined);
    return run;
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  return {
    request,
    /** Another tab takes the lock and keeps it until `release()`. */
    holdAsOtherTab() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      void request(LOCK_NAME, { mode: 'exclusive' }, () => gate);
      return release;
    },
  };
}

function serveRefresh(bodies: unknown[] = []) {
  server.use(
    mock.post(`${API}/auth/refresh`, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json(tokens('acc-new', 'ref-new'));
    }),
  );
  return bodies;
}

/** Records the bodies of `/auth/logout`, which is how an unused refresh token is given back. */
function serveLogout() {
  const bodies: unknown[] = [];
  server.use(
    mock.post(`${API}/auth/logout`, async ({ request }) => {
      bodies.push(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return bodies;
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks');
  setUserChangedHandler(null);
});

describe('refreshing while another tab rotated the token', () => {
  it('sends the token another tab stored, not the one held in memory', async () => {
    installLocks();
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T1');
    const bodies = serveRefresh();

    await expect(refreshAccessToken()).resolves.toBe('acc-new');

    expect(bodies).toEqual([{ refreshToken: 'T1' }]);
    expect(useAuthStore.getState().refreshToken).toBe('ref-new');
  });

  it('waits for a refresh another tab is running, then uses the token that tab stored', async () => {
    const locks = installLocks();
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const bodies = serveRefresh();
    const release = locks.holdAsOtherTab();

    const refreshing = refreshAccessToken();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bodies).toEqual([]);

    storeFromOtherTab('T1');
    release();
    await expect(refreshing).resolves.toBe('acc-new');
    expect(bodies).toEqual([{ refreshToken: 'T1' }]);
  });

  it('runs the refresh inside the lock', async () => {
    const locks = installLocks();
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    serveRefresh();

    await refreshAccessToken();

    expect(locks.request).toHaveBeenCalledTimes(1);
    expect(locks.request).toHaveBeenCalledWith(
      LOCK_NAME,
      { mode: 'exclusive' },
      expect.any(Function),
    );
  });

  it('still re-reads storage where the browser has no Web Locks', async () => {
    expect('locks' in navigator).toBe(false);
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T1');
    const bodies = serveRefresh();

    await expect(refreshAccessToken()).resolves.toBe('acc-new');
    expect(bodies).toEqual([{ refreshToken: 'T1' }]);
  });

  it('sends the in-memory token when storage cannot be read', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const unreadable = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    const bodies = serveRefresh();

    await refreshAccessToken();
    unreadable.mockRestore();
    expect(bodies).toEqual([{ refreshToken: 'T0' }]);
  });

  it('treats a missing session record as signed out in another tab', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    localStorage.removeItem(AUTH_STORAGE_KEY);
    const bodies = serveRefresh();

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);
    expect(bodies).toEqual([]);
    expect(useAuthStore.getState().signedOutElsewhere).toBe(true);
  });

  it('does not write its session over another user who signed in while the refresh was pending', async () => {
    const goHome = vi.fn();
    setUserChangedHandler(goHome);
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const revoked = serveLogout();
    server.use(
      mock.post(`${API}/auth/refresh`, () => {
        storeFromOtherTab('T9', admin);
        return HttpResponse.json(tokens('acc-new', 'ref-new'));
      }),
    );

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    await expect.poll(() => revoked).toEqual([{ refreshToken: 'ref-new' }]);
    expect(goHome).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
      state: { refreshToken: 'T9', user: { id: admin.id } },
    });
  });

  it('does not write its session back after another tab signed out while the refresh was pending', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const revoked = serveLogout();
    server.use(
      mock.post(`${API}/auth/refresh`, () => {
        storeFromOtherTab(null, null);
        return HttpResponse.json(tokens('acc-new', 'ref-new'));
      }),
    );

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    await expect.poll(() => revoked).toEqual([{ refreshToken: 'ref-new' }]);

    const s = useAuthStore.getState();
    expect(s.refreshToken).toBeNull();
    expect(s.signedOutElsewhere).toBe(true);
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
      state: { refreshToken: null, user: null },
    });
  });

  it('signs this tab out, with the notice, when another tab already signed out', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab(null, null);
    const bodies = serveRefresh();

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    expect(bodies).toEqual([]);
    const s = useAuthStore.getState();
    expect(s.refreshToken).toBeNull();
    expect(s.signedOutElsewhere).toBe(true);
  });

  it('does not refresh under a different user: it goes to the dashboard instead', async () => {
    const goHome = vi.fn();
    setUserChangedHandler(goHome);
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T9', admin);
    const bodies = serveRefresh();

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    expect(goHome).toHaveBeenCalledTimes(1);
    expect(bodies).toEqual([]);
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
      state: { refreshToken: 'T9', user: { id: admin.id } },
    });
  });
});

describe('the storage listener', () => {
  function otherTabWrites(refreshToken: string | null, user: UserDto | null = doctor) {
    storeFromOtherTab(refreshToken, user);
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: localStorage.getItem(AUTH_STORAGE_KEY),
      }),
    );
  }

  it('adopts a token another tab rotated and keeps the access token in memory', () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));

    otherTabWrites('T1');

    const s = useAuthStore.getState();
    expect(s.refreshToken).toBe('T1');
    expect(s.accessToken).toBe('acc-0');
    expect(s.user).toEqual(doctor);
  });

  it('sends this tab to sign-in with a notice when another tab signs out', () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));

    otherTabWrites(null, null);

    const s = useAuthStore.getState();
    expect(s.refreshToken).toBeNull();
    expect(s.user).toBeNull();
    expect(s.accessToken).toBeNull();
    expect(s.signedOutElsewhere).toBe(true);
  });

  it('does not write the signed-out state back over what the other tab stored', () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab(null, null);
    const writes = vi.spyOn(Storage.prototype, 'setItem');

    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: localStorage.getItem(AUTH_STORAGE_KEY),
      }),
    );

    expect(useAuthStore.getState().signedOutElsewhere).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it('reloads to the dashboard, and keeps the old screen out, when another user signs in', () => {
    const goHome = vi.fn();
    setUserChangedHandler(goHome);
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));

    otherTabWrites('T9', admin);

    expect(goHome).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toContain('T9');
  });

  it('takes up a sign-in from another tab when this one is signed out', () => {
    otherTabWrites('T1');

    const s = useAuthStore.getState();
    expect(s.refreshToken).toBe('T1');
    expect(s.user).toEqual(doctor);
    expect(s.accessToken).toBeNull();
  });

  it('applies what storage holds now, not the value the late event carries', () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T2');

    handleAuthStorageEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: JSON.stringify({ state: { refreshToken: 'T1', user: doctor }, version: 1 }),
      }),
    );

    expect(useAuthStore.getState().refreshToken).toBe('T2');
  });

  it('ignores other keys and a same-token echo', () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const before = useAuthStore.getState();

    window.dispatchEvent(new StorageEvent('storage', { key: 'medimg.lang', newValue: 'en' }));
    handleAuthStorageEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: JSON.stringify({ state: { refreshToken: 'T0', user: doctor }, version: 1 }),
      }),
    );

    expect(useAuthStore.getState()).toBe(before);
  });
});
