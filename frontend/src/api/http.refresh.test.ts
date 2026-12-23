import { delay, http as mock, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_STORAGE_KEY,
  handleAuthStorageEvent,
  setUserChangedHandler,
  useAuthStore,
} from '@/features/auth/authStore';
import { admin, doctor, tokens } from '@/test/fixtures';
import { handBacksArrived } from '@/test/handBacks';
import { API, server } from '@/test/server';
import type { UserDto } from './types';
import i18n from '@/i18n';
import { en as enMessages } from '@/i18n/locales/en';
import { vi as viMessages } from '@/i18n/locales/vi';
import { refreshAccessToken, RefreshDeferredError, SessionExpiredError } from './http';

const LOCK_NAME = 'medimg.auth.refresh';

interface StoredPending {
  refreshToken: string;
  secrets: string[];
  lastSentAt: number;
}

/** Writes the session the way another tab does: straight into storage, not through this store. */
function storeFromOtherTab(
  refreshToken: string | null,
  user: UserDto | null = doctor,
  pendingRefresh: StoredPending | null = null,
) {
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({ state: { refreshToken, user, pendingRefresh }, version: 1 }),
  );
}

function storedPending(): StoredPending | null | undefined {
  const raw = localStorage.getItem(AUTH_STORAGE_KEY);
  return raw === null
    ? undefined
    : (JSON.parse(raw) as { state: { pendingRefresh?: StoredPending | null } }).state
        .pendingRefresh;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

interface RefreshBody {
  refreshToken: string;
  recoveryHash?: string;
  recoverySecrets?: string[];
}

/** The refresh tokens the server was sent, one per `/auth/refresh` request. */
function sentTokens(bodies: unknown[]): string[] {
  return bodies.map((body) => (body as { refreshToken: string }).refreshToken);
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

afterEach(async () => {
  vi.useRealTimers();
  await handBacksArrived();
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

    expect(sentTokens(bodies)).toEqual(['T1']);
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
    expect(sentTokens(bodies)).toEqual(['T1']);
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
    expect(sentTokens(bodies)).toEqual(['T1']);
  });

  it('sends the in-memory token when storage cannot be read', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const unreadable = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    const bodies = serveRefresh();

    await refreshAccessToken();
    unreadable.mockRestore();
    expect(sentTokens(bodies)).toEqual(['T0']);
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

    await handBacksArrived();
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

    await handBacksArrived();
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

describe('the recovery secret', () => {
  const SECRET = /^[A-Za-z0-9_-]{43}$/;
  const HASH = /^[0-9a-f]{64}$/;

  it('is kept in storage before the request leaves, and its hash is what the server is sent', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    let keptWhenSent: ReturnType<typeof storedPending>;
    const bodies: RefreshBody[] = [];
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        keptWhenSent = storedPending();
        bodies.push((await request.json()) as RefreshBody);
        return HttpResponse.json(tokens('acc-new', 'ref-new'));
      }),
    );

    await refreshAccessToken();

    const [body] = bodies;
    expect(body?.refreshToken).toBe('T0');
    expect(body?.recoverySecrets).toBeUndefined();
    expect(body?.recoveryHash).toMatch(HASH);
    expect(keptWhenSent?.refreshToken).toBe('T0');
    expect(keptWhenSent?.secrets).toHaveLength(1);
    expect(keptWhenSent?.secrets[0]).toMatch(SECRET);
    expect(await sha256Hex(keptWhenSent?.secrets[0] ?? '')).toBe(body?.recoveryHash);
  });

  it('is gone once the reply has been stored', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    serveRefresh();

    await refreshAccessToken();

    expect(storedPending()).toBeNull();
    expect(useAuthStore.getState().pendingRefresh).toBeNull();
  });

  it('is sent with a fresh hash when the last refresh of this token got no reply', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const bodies: RefreshBody[] = [];
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        bodies.push((await request.json()) as RefreshBody);
        return bodies.length === 1
          ? HttpResponse.error()
          : HttpResponse.json(tokens('acc-new', 'ref-new'));
      }),
    );

    await expect(refreshAccessToken()).rejects.toBeDefined();
    const lost = storedPending();
    await refreshAccessToken();

    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.refreshToken).toBe('T0');
    expect(bodies[1]?.recoverySecrets).toEqual(lost?.secrets);
    expect(bodies[1]?.recoveryHash).toMatch(HASH);
    expect(bodies[1]?.recoveryHash).not.toBe(bodies[0]?.recoveryHash);
  });

  it('is never used to make the next hash: every request carries a new secret', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const hashes: string[] = [];
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        hashes.push(((await request.json()) as RefreshBody).recoveryHash ?? '');
        return HttpResponse.error();
      }),
    );

    await refreshAccessToken().catch(() => undefined);
    await refreshAccessToken().catch(() => undefined);

    expect(new Set(hashes).size).toBe(2);
  });

  it('is ignored when it was kept for another token', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T0', doctor, {
      refreshToken: 'OLD',
      secrets: ['x'.repeat(43)],
      lastSentAt: 0,
    });
    const bodies: RefreshBody[] = [];
    serveRefresh(bodies);

    await refreshAccessToken();

    expect(bodies[0]?.recoverySecrets).toBeUndefined();
    expect(bodies[0]?.recoveryHash).toMatch(HASH);
  });

  it('is taken from storage, so a secret another tab kept for this token is used', async () => {
    installLocks();
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T0', doctor, {
      refreshToken: 'T0',
      secrets: ['k'.repeat(43)],
      lastSentAt: 0,
    });
    const bodies: RefreshBody[] = [];
    serveRefresh(bodies);

    await refreshAccessToken();

    expect(bodies[0]?.recoverySecrets).toEqual(['k'.repeat(43)]);
  });

  it('is left out, with the hash, where the browser has no crypto.subtle', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const bodies: unknown[] = [];
    serveRefresh(bodies);

    try {
      await refreshAccessToken();
    } finally {
      vi.unstubAllGlobals();
    }

    expect(bodies).toEqual([{ refreshToken: 'T0' }]);
    expect(storedPending()).toBeNull();
  });
});

describe('the list of unconfirmed secrets', () => {
  const START = Date.parse('2026-03-01T09:00:00Z');
  const secretNumber = (i: number) => String(i).padStart(43, 's');

  function clockAt(offsetMs: number) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START + offsetMs);
  }

  /** What storage holds for token `T0`, as if other sends of it had got no reply. */
  function storeUnconfirmed(count: number, sentMsAgo: number) {
    const secrets = Array.from({ length: count }, (_, i) => secretNumber(i));
    storeFromOtherTab('T0', doctor, { refreshToken: 'T0', secrets, lastSentAt: START - sentMsAgo });
    return secrets;
  }

  function serveNoReply(bodies: RefreshBody[]) {
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        bodies.push((await request.json()) as RefreshBody);
        return HttpResponse.error();
      }),
    );
  }

  it('grows by one secret per send, oldest first, each hash armed by its own send', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const bodies: RefreshBody[] = [];
    serveNoReply(bodies);
    const kept: (string | undefined)[] = [];

    for (const offset of [0, 0, 2000, 6000]) {
      clockAt(offset);
      await refreshAccessToken().catch(() => undefined);
      kept.push(storedPending()?.secrets.at(-1));
    }

    expect(bodies.map((body) => body.recoverySecrets?.length)).toEqual([undefined, 1, 2, 3]);
    expect(storedPending()?.secrets).toEqual(kept);
    expect(bodies[3]?.recoverySecrets).toEqual(kept.slice(0, 3));
    for (const [i, body] of bodies.entries()) {
      expect(await sha256Hex(kept[i] ?? '')).toBe(body.recoveryHash);
    }
  });

  it('records when the last send left', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    serveNoReply([]);
    clockAt(1234);

    await refreshAccessToken().catch(() => undefined);

    expect(storedPending()?.lastSentAt).toBe(START + 1234);
  });

  it('never holds more than 16: the 17th send drops the oldest', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const full = storeUnconfirmed(16, 60_000);
    const bodies: RefreshBody[] = [];
    serveNoReply(bodies);
    clockAt(0);

    await refreshAccessToken().catch(() => undefined);

    expect(bodies[0]?.recoverySecrets).toEqual(full);
    const kept = storedPending()?.secrets ?? [];
    expect(kept).toHaveLength(16);
    expect(kept.slice(0, 15)).toEqual(full.slice(1));
    expect(await sha256Hex(kept[15] ?? '')).toBe(bodies[0]?.recoveryHash);
  });

  it('sends the list and no single secret', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const secrets = storeUnconfirmed(1, 0);
    const bodies: unknown[] = [];
    serveRefresh(bodies);
    clockAt(0);

    await refreshAccessToken();

    expect(bodies[0]).toMatchObject({ refreshToken: 'T0', recoverySecrets: secrets });
    expect(bodies[0]).not.toHaveProperty('recoverySecret');
  });

  it('reads a record stored before the list as a list of one', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        state: {
          refreshToken: 'T0',
          user: doctor,
          pendingRefresh: { refreshToken: 'T0', secret: 'k'.repeat(43) },
        },
        version: 1,
      }),
    );
    const bodies: RefreshBody[] = [];
    serveRefresh(bodies);

    await refreshAccessToken();

    expect(bodies[0]?.recoverySecrets).toEqual(['k'.repeat(43)]);
  });

  describe.each([
    [2, 1999, false],
    [2, 2000, true],
    [3, 3999, false],
    [3, 4000, true],
    [4, 7999, false],
    [4, 8000, true],
    [5, 15_999, false],
    [5, 16_000, true],
    [6, 29_999, false],
    [6, 30_000, true],
    [16, 29_999, false],
    [16, 30_000, true],
  ])('with %i unconfirmed sends, the last %i ms ago', (count, ago, allowed) => {
    it(allowed ? 'sends' : 'refuses to send, and keeps the session and the list', async () => {
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      storeUnconfirmed(count, ago);
      const before = localStorage.getItem(AUTH_STORAGE_KEY);
      const bodies: RefreshBody[] = [];
      serveRefresh(bodies);
      clockAt(0);

      const result = refreshAccessToken();

      if (allowed) {
        await expect(result).resolves.toBe('acc-new');
        expect(bodies).toHaveLength(1);
        return;
      }
      await expect(result).rejects.toBeInstanceOf(RefreshDeferredError);
      expect(bodies).toEqual([]);
      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(before);
      const s = useAuthStore.getState();
      expect(s.refreshToken).toBe('T0');
      expect(s.sessionExpired).toBe(false);
      expect(s.pendingRefresh?.secrets).toHaveLength(count);
    });
  });

  it('never delays the first retry after a lost reply', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeUnconfirmed(1, 0);
    serveRefresh();
    clockAt(0);

    await expect(refreshAccessToken()).resolves.toBe('acc-new');
  });

  it('does not delay a send whose last send lies in the future', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeUnconfirmed(8, -3_600_000);
    serveRefresh();
    clockAt(0);

    await expect(refreshAccessToken()).resolves.toBe('acc-new');
  });

  it('carries on after the gap has passed', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const secrets = storeUnconfirmed(2, 0);
    const bodies: RefreshBody[] = [];
    serveRefresh(bodies);
    clockAt(0);

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(RefreshDeferredError);
    clockAt(2000);
    await expect(refreshAccessToken()).resolves.toBe('acc-new');

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.recoverySecrets).toEqual(secrets);
  });

  it('starts a new list when the record is for another token', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T0', doctor, {
      refreshToken: 'OLD',
      secrets: Array.from({ length: 6 }, (_, i) => secretNumber(i)),
      lastSentAt: START,
    });
    const bodies: RefreshBody[] = [];
    serveNoReply(bodies);
    clockAt(0);

    await refreshAccessToken().catch(() => undefined);

    expect(bodies[0]?.recoverySecrets).toBeUndefined();
    expect(storedPending()).toMatchObject({ refreshToken: 'T0' });
    expect(storedPending()?.secrets).toHaveLength(1);
  });

  it('is continued by another tab: the list and the gap belong to the token', async () => {
    installLocks();
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const bodies: RefreshBody[] = [];
    serveNoReply(bodies);
    clockAt(0);
    await refreshAccessToken().catch(() => undefined);
    const mine = storedPending()?.secrets ?? [];
    const other = [...mine, secretNumber(7)];
    storeFromOtherTab('T0', doctor, { refreshToken: 'T0', secrets: other, lastSentAt: START });

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(RefreshDeferredError);
    clockAt(2000);
    await refreshAccessToken().catch(() => undefined);

    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.recoverySecrets).toEqual(other);
  });

  it('is cleared with the session when the server refuses the token with a 400', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeUnconfirmed(3, 60_000);
    server.use(
      mock.post(`${API}/auth/refresh`, () =>
        HttpResponse.json({ title: 'Rejected', status: 400 }, { status: 400 }),
      ),
    );
    clockAt(0);

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    expect(useAuthStore.getState().pendingRefresh).toBeNull();
    expect(storedPending()).toBeNull();
  });

  it('is cleared when a reply is stored', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeUnconfirmed(3, 60_000);
    serveRefresh();
    clockAt(0);

    await refreshAccessToken();

    expect(storedPending()).toBeNull();
  });

  describe('a send that is too early', () => {
    it('ends the request with the line of the current language and signs nobody out', async () => {
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      storeUnconfirmed(2, 0);
      clockAt(0);

      const english = await refreshAccessToken().catch((error: unknown) => error);
      await i18n.changeLanguage('vi');
      const vietnamese = await refreshAccessToken().catch((error: unknown) => error);
      await i18n.changeLanguage('en');

      expect(english).toBeInstanceOf(RefreshDeferredError);
      expect((english as Error).message).toBe(enMessages.auth.refreshDeferred);
      expect((vietnamese as Error).message).toBe(viMessages.auth.refreshDeferred);
      // The wait can be as long as 30 s, so the line does not promise a few seconds.
      expect(enMessages.auth.refreshDeferred).toBe(
        'Cannot reach the server yet. Please try again in a moment.',
      );
      expect(viMessages.auth.refreshDeferred).toBe(
        'Chưa kết nối lại được máy chủ. Vui lòng thử lại sau giây lát.',
      );
      expect(useAuthStore.getState().refreshToken).toBe('T0');
      expect(useAuthStore.getState().sessionExpired).toBe(false);
    });

    it('does not draw a secret that is stored: nothing in storage changes', async () => {
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      storeUnconfirmed(5, 1000);
      const before = localStorage.getItem(AUTH_STORAGE_KEY);
      clockAt(0);

      await refreshAccessToken().catch(() => undefined);

      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(before);
    });
  });
});

describe('a refresh that the server did not answer with 401', () => {
  it.each([500, 503, 429])('keeps the session and the secret after a %i', async (status) => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    server.use(
      mock.post(`${API}/auth/refresh`, () =>
        HttpResponse.json({ title: 'Error', status }, { status }),
      ),
    );

    await expect(refreshAccessToken()).rejects.not.toBeInstanceOf(SessionExpiredError);

    const s = useAuthStore.getState();
    expect(s.refreshToken).toBe('T0');
    expect(s.sessionExpired).toBe(false);
    expect(storedPending()?.refreshToken).toBe('T0');
  });

  it('keeps the session after a network error', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    server.use(mock.post(`${API}/auth/refresh`, () => HttpResponse.error()));

    await expect(refreshAccessToken()).rejects.toBeDefined();

    expect(useAuthStore.getState().refreshToken).toBe('T0');
  });

  it.each([400, 403])(
    'ends the session, and the secret, on a %i the server will always repeat',
    async (status) => {
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      server.use(
        mock.post(`${API}/auth/refresh`, () =>
          HttpResponse.json({ title: 'Rejected', status }, { status }),
        ),
      );

      await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

      const s = useAuthStore.getState();
      expect(s.refreshToken).toBeNull();
      expect(s.sessionExpired).toBe(true);
      expect(s.pendingRefresh).toBeNull();
    },
  );

  it('ends the session, and the secret, on a 401', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    server.use(
      mock.post(`${API}/auth/refresh`, () =>
        HttpResponse.json({ title: 'Unauthorized', status: 401 }, { status: 401 }),
      ),
    );

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    const s = useAuthStore.getState();
    expect(s.refreshToken).toBeNull();
    expect(s.sessionExpired).toBe(true);
    expect(s.pendingRefresh).toBeNull();
  });
});

describe('the storage listener and the recovery secret', () => {
  it('takes up the secret another tab kept', () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    storeFromOtherTab('T0', doctor, {
      refreshToken: 'T0',
      secrets: ['k'.repeat(43)],
      lastSentAt: 0,
    });

    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY }));

    expect(useAuthStore.getState().pendingRefresh).toEqual({
      refreshToken: 'T0',
      secrets: ['k'.repeat(43)],
      lastSentAt: 0,
    });
  });
});

describe('a refusal while another session is stored', () => {
  function refuseWith(status: number, during?: () => void) {
    server.use(
      mock.post(`${API}/auth/refresh`, () => {
        during?.();
        return HttpResponse.json({ title: 'Refused', status }, { status });
      }),
    );
  }

  it.each([401, 400])("leaves another user's session as it is after a %i", async (status) => {
    const userChanged = vi.fn();
    setUserChangedHandler(userChanged);
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    refuseWith(status, () => storeFromOtherTab('T9', admin));
    const raw = () => localStorage.getItem(AUTH_STORAGE_KEY);

    const error: unknown = await refreshAccessToken().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SessionExpiredError);
    expect((error as SessionExpiredError).session).toEqual({
      refreshToken: 'T0',
      userId: doctor.id,
    });
    expect(JSON.parse(raw() ?? '{}')).toMatchObject({
      state: { refreshToken: 'T9', user: { id: admin.id } },
    });
    expect(userChanged).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  it('does nothing when this tab itself signed in as that user during the refresh', async () => {
    const userChanged = vi.fn();
    setUserChangedHandler(userChanged);
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    refuseWith(401, () => {
      useAuthStore.getState().clear();
      useAuthStore.getState().setSession(tokens('acc-a', 'A1', admin));
    });

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    expect(userChanged).not.toHaveBeenCalled();
    const s = useAuthStore.getState();
    expect(s.user).toEqual(admin);
    expect(s.refreshToken).toBe('A1');
    expect(s.sessionExpired).toBe(false);
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
      state: { refreshToken: 'A1', user: { id: admin.id } },
    });
  });

  it('shows no "session expired" when this tab logged out during the refresh', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    refuseWith(401, () => useAuthStore.getState().clear());

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  it('gives back an accepted reply when this tab signed in as another user meanwhile', async () => {
    const userChanged = vi.fn();
    setUserChangedHandler(userChanged);
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const givenBack = serveLogout();
    server.use(
      mock.post(`${API}/auth/refresh`, () => {
        useAuthStore.getState().clear();
        useAuthStore.getState().setSession(tokens('acc-a', 'A1', admin));
        return HttpResponse.json(tokens('acc-new', 'ref-new'));
      }),
    );

    await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

    await handBacksArrived();
    await expect.poll(() => givenBack).toEqual([{ refreshToken: 'ref-new' }]);
    expect(userChanged).not.toHaveBeenCalled();
    expect(useAuthStore.getState().refreshToken).toBe('A1');
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });
});

describe('a refusal after another tab stored a session of the same user', () => {
  const P9 = { refreshToken: 'T9', secrets: ['p'.repeat(43)], lastSentAt: 0 };

  function refuse(status = 401) {
    return HttpResponse.json({ title: 'Refused', status }, { status });
  }

  /** The first send is refused after another tab stored T9; `second` answers the send for T9. */
  function serveRefusedThenStored(second: (body: RefreshBody) => Response | Promise<Response>) {
    const bodies: RefreshBody[] = [];
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        const body = (await request.json()) as RefreshBody;
        bodies.push(body);
        if (bodies.length === 1) {
          storeFromOtherTab('T9', doctor, P9);
          return refuse();
        }
        return second(body);
      }),
    );
    return bodies;
  }

  describe.each([
    ['with Web Locks', true],
    ['without Web Locks', false],
  ])('%s', (_name, withLocks) => {
    it('refreshes once more with the stored token, presents its secret, and resolves', async () => {
      if (withLocks) installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      const bodies = serveRefusedThenStored(() => HttpResponse.json(tokens('acc-new', 'ref-new')));

      await expect(refreshAccessToken()).resolves.toBe('acc-new');

      expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
      expect(bodies[1]?.recoverySecrets).toEqual(P9.secrets);
      const s = useAuthStore.getState();
      expect(s.refreshToken).toBe('ref-new');
      expect(s.accessToken).toBe('acc-new');
      expect(s.sessionExpired).toBe(false);
    });

    it.each([401, 400])(
      'ends the session after two sends when the second gets a %i',
      async (status) => {
        if (withLocks) installLocks();
        useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
        const bodies = serveRefusedThenStored(() => refuse(status));

        await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

        expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
        expect(useAuthStore.getState().sessionExpired).toBe(true);
        expect(useAuthStore.getState().refreshToken).toBeNull();
      },
    );

    it('ends the session in this tab only when yet another session is stored by then', async () => {
      if (withLocks) installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      const bodies = serveRefusedThenStored(() => {
        storeFromOtherTab('T10', doctor, {
          refreshToken: 'T10',
          secrets: ['q'.repeat(43)],
          lastSentAt: 0,
        });
        return refuse();
      });

      await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

      expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
      expect(useAuthStore.getState().sessionExpired).toBe(true);
      expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
        state: { refreshToken: 'T10' },
      });
    });

    it('keeps the stored session and rejects with the deferred line when the second send is too early', async () => {
      if (withLocks) installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      const spaced = {
        refreshToken: 'T9',
        secrets: ['p'.repeat(43), 'q'.repeat(43)],
        lastSentAt: Date.now(),
      };
      const bodies: RefreshBody[] = [];
      server.use(
        mock.post(`${API}/auth/refresh`, async ({ request }) => {
          bodies.push((await request.json()) as RefreshBody);
          storeFromOtherTab('T9', doctor, spaced);
          return refuse();
        }),
      );

      await expect(refreshAccessToken()).rejects.toBeInstanceOf(RefreshDeferredError);

      expect(sentTokens(bodies)).toEqual(['T0']);
      const s = useAuthStore.getState();
      expect(s.refreshToken).toBe('T9');
      expect(s.sessionExpired).toBe(false);
      expect(s.pendingRefresh).toEqual(spaced);
      expect(storedPending()).toEqual(spaced);
    });

    it('shares the second refresh with a request that started it meanwhile', async () => {
      if (withLocks) installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      const bodies: RefreshBody[] = [];
      let beside: Promise<string> | undefined;
      server.use(
        mock.post(`${API}/auth/refresh`, async ({ request }) => {
          const body = (await request.json()) as RefreshBody;
          bodies.push(body);
          if (body.refreshToken === 'T0') {
            storeFromOtherTab('T9', doctor, P9);
            handleAuthStorageEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY }));
            beside = refreshAccessToken();
            await delay(20);
            return refuse();
          }
          await delay(100);
          return HttpResponse.json(tokens('acc-new', 'ref-new'));
        }),
      );

      await expect(refreshAccessToken()).resolves.toBe('acc-new');
      await expect(beside).resolves.toBe('acc-new');

      expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
    });

    it.each([
      ['a network error', () => HttpResponse.error()],
      ['a 503', () => refuse(503)],
    ])('keeps the stored session when the second refresh gets %s', async (_case, answer) => {
      if (withLocks) installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      serveRefusedThenStored(answer);

      const error: unknown = await refreshAccessToken().catch((e: unknown) => e);

      expect(error).not.toBeInstanceOf(SessionExpiredError);
      const s = useAuthStore.getState();
      expect(s.refreshToken).toBe('T9');
      expect(s.sessionExpired).toBe(false);
      expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
        state: { refreshToken: 'T9' },
      });
      expect(storedPending()?.refreshToken).toBe('T9');
    });
  });

  it('refreshes once with the session this tab holds when storage cannot be read', async () => {
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const bodies: RefreshBody[] = [];
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        const body = (await request.json()) as RefreshBody;
        bodies.push(body);
        if (bodies.length === 1) {
          useAuthStore.getState().clear();
          useAuthStore.getState().setSession(tokens('acc-b', 'B1'));
          return refuse();
        }
        return HttpResponse.json(tokens('acc-new', 'ref-new'));
      }),
    );
    const unreadable = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });

    try {
      await expect(refreshAccessToken()).resolves.toBe('acc-new');
    } finally {
      unreadable.mockRestore();
    }

    expect(sentTokens(bodies)).toEqual(['T0', 'B1']);
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });
});

describe('an accepted refresh while the same user signed in again', () => {
  const P9 = { refreshToken: 'T9', secrets: ['p'.repeat(43)], lastSentAt: 0 };

  /**
   * The send for T0 is accepted after `signIn` ran: another tab stored T9 (the `storage` event
   * has arrived or not), or this tab signed in itself. `second` answers the send that follows.
   */
  function serveAcceptedThenSignedIn(
    signIn: () => void,
    second: (body: RefreshBody) => Response | Promise<Response> = () =>
      HttpResponse.json(tokens('acc-2', 'ref-2')),
  ) {
    const bodies: RefreshBody[] = [];
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        const body = (await request.json()) as RefreshBody;
        bodies.push(body);
        if (bodies.length === 1) {
          signIn();
          return HttpResponse.json(tokens('acc-new', 'ref-new'));
        }
        return second(body);
      }),
    );
    return bodies;
  }

  const fromOtherTab = (eventArrived: boolean) => () => {
    storeFromOtherTab('T9', doctor, P9);
    if (eventArrived)
      handleAuthStorageEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY }));
  };

  const storedToken = () =>
    (
      JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}') as {
        state: { refreshToken: string };
      }
    ).state.refreshToken;

  describe.each([
    ['the event has arrived', true],
    ['the event has not arrived', false],
  ])('with Web Locks, when %s', (_name, eventArrived) => {
    it('gives the reply back, refreshes the stored token once, and resolves', async () => {
      installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      const givenBack = serveLogout();
      const bodies = serveAcceptedThenSignedIn(fromOtherTab(eventArrived));

      await expect(refreshAccessToken()).resolves.toBe('acc-2');

      expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
      expect(bodies[1]?.recoverySecrets).toEqual(P9.secrets);
      await handBacksArrived();
      await expect.poll(() => givenBack).toEqual([{ refreshToken: 'ref-new' }]);
      expect(storedToken()).toBe('ref-2');
      expect(useAuthStore.getState().refreshToken).toBe('ref-2');
    });
  });

  it('does the same when this tab signed in again itself', async () => {
    installLocks();
    useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
    const givenBack = serveLogout();
    const bodies = serveAcceptedThenSignedIn(() => {
      useAuthStore.getState().clear();
      useAuthStore.getState().setSession(tokens('acc-b', 'B1'));
    });

    await expect(refreshAccessToken()).resolves.toBe('acc-2');

    expect(sentTokens(bodies)).toEqual(['T0', 'B1']);
    await handBacksArrived();
    await expect.poll(() => givenBack).toEqual([{ refreshToken: 'ref-new' }]);
    expect(storedToken()).toBe('ref-2');
  });

  describe.each([
    ['the event has arrived', true],
    ['the event has not arrived', false],
  ])('without Web Locks, when %s', (_name, eventArrived) => {
    it('stores the reply and gives nothing back', async () => {
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      const givenBack = serveLogout();
      const bodies = serveAcceptedThenSignedIn(fromOtherTab(eventArrived));

      await expect(refreshAccessToken()).resolves.toBe('acc-new');

      expect(sentTokens(bodies)).toEqual(['T0']);
      expect(useAuthStore.getState().refreshToken).toBe('ref-new');
      expect(storedToken()).toBe('ref-new');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(givenBack).toEqual([]);
    });
  });

  describe('the second refresh', () => {
    it.each([401, 400])('ends the session after two sends when it gets a %i', async (status) => {
      installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      serveLogout();
      const bodies = serveAcceptedThenSignedIn(fromOtherTab(false), () =>
        HttpResponse.json({ title: 'Refused', status }, { status }),
      );

      await expect(refreshAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);

      expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
      expect(useAuthStore.getState().sessionExpired).toBe(true);
    });

    it.each([
      ['no answer', () => HttpResponse.error()],
      ['a 503', () => HttpResponse.json({ title: 'Down', status: 503 }, { status: 503 })],
    ])('keeps the stored session when it gets %s', async (_case, answer) => {
      installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      serveLogout();
      serveAcceptedThenSignedIn(fromOtherTab(false), answer);

      const error: unknown = await refreshAccessToken().catch((e: unknown) => e);

      expect(error).not.toBeInstanceOf(SessionExpiredError);
      expect(useAuthStore.getState().refreshToken).toBe('T9');
      expect(useAuthStore.getState().sessionExpired).toBe(false);
      expect(storedToken()).toBe('T9');
    });

    it.each([
      ['fails', () => HttpResponse.error()],
      ['never answers', () => delay('infinite')],
    ])('does not wait for the hand-back, which %s', async (_case, answer) => {
      installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      server.use(mock.post(`${API}/auth/logout`, answer));
      const bodies = serveAcceptedThenSignedIn(fromOtherTab(false));

      await expect(refreshAccessToken()).resolves.toBe('acc-2');

      expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
    });

    it('gives both replies back, takes up a third session and sends no third refresh', async () => {
      installLocks();
      useAuthStore.getState().setSession(tokens('acc-0', 'T0'));
      const givenBack = serveLogout();
      const bodies = serveAcceptedThenSignedIn(fromOtherTab(false), () => {
        storeFromOtherTab('T10', doctor, {
          refreshToken: 'T10',
          secrets: ['q'.repeat(43)],
          lastSentAt: 0,
        });
        return HttpResponse.json(tokens('acc-2', 'ref-2'));
      });

      await expect(refreshAccessToken()).resolves.toBe('acc-2');

      expect(sentTokens(bodies)).toEqual(['T0', 'T9']);
      await handBacksArrived();
      // Neither hand-back is waited for, so they may arrive in either order.
      await expect.poll(() => sentTokens(givenBack).sort()).toEqual(['ref-2', 'ref-new']);
      expect(storedToken()).toBe('T10');
      const s = useAuthStore.getState();
      expect(s.refreshToken).toBe('T10');
      expect(s.accessToken).toBeNull();
    });
  });
});
