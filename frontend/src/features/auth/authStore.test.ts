import { afterEach, describe, expect, it, vi } from 'vitest';
import { admin, tokens, doctor } from '@/test/fixtures';
import {
  AUTH_STORAGE_KEY,
  primaryRole,
  readStoredSession,
  selectIsAuthenticated,
  setUserChangedHandler,
  useAuthStore,
  type RefusedSession,
  type SignOutOptions,
} from './authStore';

/** The session a refresh was sent for: the token that was sent and the user it belonged to. */
const sessionOf = (refreshToken: string, userId: string = doctor.id): RefusedSession => ({
  refreshToken,
  userId,
});

describe('authStore', () => {
  it('starts logged out', () => {
    const s = useAuthStore.getState();
    expect(s.accessToken).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(selectIsAuthenticated(s)).toBe(false);
  });

  it('setSession stores tokens and user', () => {
    useAuthStore.getState().setSession(tokens('acc-1', 'ref-1'));
    const s = useAuthStore.getState();
    expect(s.accessToken).toBe('acc-1');
    expect(s.refreshToken).toBe('ref-1');
    expect(s.user).toEqual(doctor);
    expect(selectIsAuthenticated(s)).toBe(true);
  });

  it('persists refresh token and user but never the access token', () => {
    useAuthStore.getState().setSession(tokens('acc-secret', 'ref-1'));
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const persisted = JSON.parse(raw ?? '{}') as { state: Record<string, unknown> };
    expect(persisted.state.refreshToken).toBe('ref-1');
    expect(persisted.state.user).toEqual(doctor);
    expect(persisted.state).not.toHaveProperty('accessToken');
    expect(raw).not.toContain('acc-secret');
  });

  it('clear() logs out', () => {
    useAuthStore.getState().setSession(tokens('a', 'r'));
    useAuthStore.getState().clear();
    const s = useAuthStore.getState();
    expect(s.accessToken).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(s.user).toBeNull();
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
      state: { refreshToken: null, user: null },
    });
  });

  it('expire() logs out and flags the session as expired until the next sign-in', () => {
    useAuthStore.getState().setSession(tokens('a', 'r'));
    useAuthStore.getState().expire(sessionOf('r'));
    let s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(s.sessionExpired).toBe(true);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).not.toContain('sessionExpired');

    useAuthStore.getState().setSession(tokens('b', 'r2'));
    s = useAuthStore.getState();
    expect(s.sessionExpired).toBe(false);
  });

  it('primaryRole picks the highest-privilege role', () => {
    expect(primaryRole(null)).toBeNull();
    expect(primaryRole({ ...doctor, roles: ['RESEARCHER', 'ADMIN'] })).toBe('ADMIN');
    expect(primaryRole({ ...doctor, roles: ['TECHNICIAN'] })).toBe('TECHNICIAN');
  });

  it('requirePasswordChange / passwordChanged toggle the flag of the signed-in user only', () => {
    useAuthStore.getState().requirePasswordChange();
    expect(useAuthStore.getState().user).toBeNull();

    useAuthStore.getState().setSession(tokens('a', 'r'));
    useAuthStore.getState().requirePasswordChange();
    expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(true);
    expect(JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}')).toMatchObject({
      state: { user: { passwordChangeRequired: true } },
    });

    useAuthStore.getState().passwordChanged();
    expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(false);
    expect(useAuthStore.getState().accessToken).toBe('a');
  });

  it('signOutAfterPasswordChange ends the session and tells the login page why', () => {
    useAuthStore.getState().setSession(tokens('a', 'r'));
    useAuthStore.getState().expire(sessionOf('r'));
    useAuthStore.getState().signOutAfterPasswordChange(sessionOf('r'));
    let s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(s.passwordChangedSignIn).toBe(true);
    expect(s.sessionExpired).toBe(false);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).not.toContain('passwordChangedSignIn');

    useAuthStore.getState().setSession(tokens('b', 'r2'));
    s = useAuthStore.getState();
    expect(s.passwordChangedSignIn).toBe(false);
  });

  it('revoke() ends a session the server ended, and tells the login page why', () => {
    useAuthStore.getState().setSession(tokens('a', 'r'));
    useAuthStore.getState().revoke();
    let s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.accessToken).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(s.sessionRevoked).toBe(true);
    expect(s.sessionExpired).toBe(false);
    expect(s.passwordChangedSignIn).toBe(false);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).not.toContain('sessionRevoked');

    useAuthStore.getState().setSession(tokens('b', 'r2'));
    s = useAuthStore.getState();
    expect(s.sessionRevoked).toBe(false);

    useAuthStore.getState().revoke();
    useAuthStore.getState().expire(sessionOf('r2'));
    expect(useAuthStore.getState().sessionRevoked).toBe(false);
  });

  describe('the pending refresh secret', () => {
    const pending = { refreshToken: 'ref-1', secrets: ['s'.repeat(43)], lastSentAt: 0 };
    const withPending = () => {
      useAuthStore.getState().setSession(tokens('acc-1', 'ref-1'));
      useAuthStore.setState({ pendingRefresh: pending });
    };

    it('is persisted with the refresh token', () => {
      withPending();
      const stored = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}') as {
        state: { pendingRefresh: unknown };
      };
      expect(stored.state.pendingRefresh).toEqual(pending);
    });

    function storeRecord(pendingRefresh: unknown) {
      localStorage.setItem(
        AUTH_STORAGE_KEY,
        JSON.stringify({
          state: { refreshToken: 'ref-1', user: doctor, pendingRefresh },
          version: 1,
        }),
      );
    }

    it('keeps the list of secrets and when the last one was sent', () => {
      const stored = {
        refreshToken: 'ref-1',
        secrets: ['a'.repeat(43), 'b'.repeat(43)],
        lastSentAt: 5,
      };
      storeRecord(stored);
      expect(readStoredSession()?.pendingRefresh).toEqual(stored);
    });

    it('reads a record that holds one secret as a list of one, sent a long time ago', () => {
      storeRecord({ refreshToken: 'ref-1', secret: 'o'.repeat(43) });
      expect(readStoredSession()?.pendingRefresh).toEqual({
        refreshToken: 'ref-1',
        secrets: ['o'.repeat(43)],
        lastSentAt: 0,
      });
    });

    it('reads a record that holds one secret as a list of one when the store starts', async () => {
      storeRecord({ refreshToken: 'ref-1', secret: 'o'.repeat(43) });
      vi.resetModules();
      const fresh = await import('./authStore');
      expect(fresh.useAuthStore.getState().refreshToken).toBe('ref-1');
      expect(fresh.useAuthStore.getState().pendingRefresh).toEqual({
        refreshToken: 'ref-1',
        secrets: ['o'.repeat(43)],
        lastSentAt: 0,
      });
    });

    it('keeps the newest 16 of a longer list', () => {
      const secrets = Array.from({ length: 20 }, (_, i) => String(i).padStart(43, 'x'));
      storeRecord({ refreshToken: 'ref-1', secrets, lastSentAt: 1 });
      expect(readStoredSession()?.pendingRefresh?.secrets).toEqual(secrets.slice(4));
    });

    it('reads a missing time as long ago', () => {
      storeRecord({ refreshToken: 'ref-1', secrets: ['a'.repeat(43)] });
      expect(readStoredSession()?.pendingRefresh?.lastSentAt).toBe(0);
    });

    it.each([
      ['an empty list', { refreshToken: 'ref-1', secrets: [], lastSentAt: 0 }],
      ['a list of numbers', { refreshToken: 'ref-1', secrets: [1, 2], lastSentAt: 0 }],
      ['no token', { secrets: ['a'.repeat(43)], lastSentAt: 0 }],
      ['no secret at all', { refreshToken: 'ref-1' }],
      ['a string', 'secret'],
    ])('reads %s as no record', (_name, record) => {
      storeRecord(record);
      expect(readStoredSession()?.pendingRefresh).toBeNull();
    });

    it.each([
      ['setSession', () => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2'))],
      ['clear', () => useAuthStore.getState().clear()],
      ['expire', () => useAuthStore.getState().expire(sessionOf('ref-1'))],
      ['revoke', () => useAuthStore.getState().revoke()],
      ['signOutElsewhere', () => useAuthStore.getState().signOutElsewhere()],
      [
        'signOutAfterPasswordChange',
        () => useAuthStore.getState().signOutAfterPasswordChange(sessionOf('ref-1')),
      ],
    ])('is dropped by %s', (_name, act) => {
      withPending();
      act();
      expect(useAuthStore.getState().pendingRefresh).toBeNull();
    });
  });
});

describe('a write outside the refresh lock', () => {
  const memoryPending = { refreshToken: 'T0', secrets: ['a'.repeat(43)], lastSentAt: 0 };
  const storedPending = { refreshToken: 'T1', secrets: ['b'.repeat(43)], lastSentAt: 0 };

  /** What another tab wrote: a rotated token and its pending record. */
  function writeAsOtherTab(user = doctor, refreshToken: string | null = 'T1') {
    const raw = JSON.stringify({
      state: { refreshToken, user, pendingRefresh: refreshToken ? storedPending : null },
      version: 1,
    });
    localStorage.setItem(AUTH_STORAGE_KEY, raw);
    return raw;
  }

  function stored() {
    return (
      JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}') as {
        state: { refreshToken: string | null; pendingRefresh: unknown; user: typeof doctor };
      }
    ).state;
  }

  /** Every action that persists without handing over a session or signing out. */
  const ACTIONS = [
    {
      name: 'requirePasswordChange',
      start: doctor,
      act: () => useAuthStore.getState().requirePasswordChange(),
      flag: true,
    },
    {
      name: 'passwordChanged',
      start: { ...doctor, passwordChangeRequired: true },
      act: () => useAuthStore.getState().passwordChanged(),
      flag: false,
    },
  ];

  afterEach(() => setUserChangedHandler(null));

  function startInMemory(user: typeof doctor) {
    useAuthStore.getState().setSession(tokens('acc', 'T0', user));
    useAuthStore.setState({ pendingRefresh: memoryPending });
  }

  it.each(ACTIONS)('$name keeps the token and pending record another tab stored', (action) => {
    startInMemory(action.start);
    writeAsOtherTab(action.start);

    action.act();

    const state = stored();
    expect(state.refreshToken).toBe('T1');
    expect(state.pendingRefresh).toEqual(storedPending);
    expect(state.user.passwordChangeRequired).toBe(action.flag);
    expect(useAuthStore.getState().refreshToken).toBe('T1');
    expect(useAuthStore.getState().accessToken).toBe('acc');
  });

  it.each(ACTIONS)('$name applies its change when storage cannot be read', (action) => {
    startInMemory(action.start);
    const unreadable = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    try {
      expect(() => action.act()).not.toThrow();
    } finally {
      unreadable.mockRestore();
    }

    expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(action.flag);
  });

  it.each(ACTIONS)('$name applies its change when storage cannot be parsed', (action) => {
    startInMemory(action.start);
    localStorage.setItem(AUTH_STORAGE_KEY, '{not json');

    expect(() => action.act()).not.toThrow();

    expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(action.flag);
  });

  it.each(ACTIONS)('$name leaves a sign-out from another tab alone', (action) => {
    startInMemory(action.start);
    localStorage.removeItem(AUTH_STORAGE_KEY);

    action.act();

    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
    expect(useAuthStore.getState().refreshToken).toBeNull();
    expect(useAuthStore.getState().signedOutElsewhere).toBe(true);
  });

  it.each(ACTIONS)('$name changes nothing when another user signed in', (action) => {
    startInMemory(action.start);
    const raw = writeAsOtherTab(admin);
    const userChanged = vi.fn();
    setUserChangedHandler(userChanged);

    action.act();

    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
    expect(userChanged).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().user).toEqual(action.start);
  });
});

describe('a sign-out the server drove', () => {
  const sessionActions = [
    [
      'expire',
      'sessionExpired',
      (session: RefusedSession, options?: SignOutOptions) =>
        useAuthStore.getState().expire(session, options),
    ],
    [
      'signOutAfterPasswordChange',
      'passwordChangedSignIn',
      (session: RefusedSession) => useAuthStore.getState().signOutAfterPasswordChange(session),
    ],
  ] as const;

  function writeRaw(state: object) {
    const raw = JSON.stringify({ state, version: 1 });
    localStorage.setItem(AUTH_STORAGE_KEY, raw);
    return raw;
  }

  function startAs(refreshToken: string, user = doctor) {
    useAuthStore.getState().setSession(tokens('acc', refreshToken, user));
  }

  afterEach(() => setUserChangedHandler(null));

  describe.each(sessionActions)('%s', (_name, flag, act) => {
    it("leaves another user's stored session as it is and loads the dashboard", () => {
      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      startAs('T0');
      const raw = writeRaw({ refreshToken: 'T9', user: admin, pendingRefresh: null });

      expect(act(sessionOf('T0'))).toBe('user-changed');

      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
      expect(userChanged).toHaveBeenCalledTimes(1);
      expect(useAuthStore.getState().refreshToken).toBe('T0');
      expect(useAuthStore.getState()[flag]).toBe(false);
    });

    it('does the same when this tab holds no session any more', () => {
      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      startAs('T0');
      useAuthStore.getState().clear();
      const raw = writeRaw({ refreshToken: 'T9', user: admin, pendingRefresh: null });

      expect(act(sessionOf('T0'))).toBe('user-changed');

      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
      expect(userChanged).toHaveBeenCalledTimes(1);
    });

    it('does nothing when this tab itself signed in as the stored user', () => {
      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      startAs('T9', admin);
      const raw = localStorage.getItem(AUTH_STORAGE_KEY);

      expect(act(sessionOf('T0'))).toBe('superseded');

      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
      expect(userChanged).not.toHaveBeenCalled();
      expect(useAuthStore.getState().user).toEqual(admin);
      expect(useAuthStore.getState()[flag]).toBe(false);
    });

    it.each([
      ['holds the refused token', () => undefined],
      ['holds no session', () => localStorage.removeItem(AUTH_STORAGE_KEY)],
      ['cannot be parsed', () => localStorage.setItem(AUTH_STORAGE_KEY, '{not json')],
    ])('ends the session when storage %s', (_case, arrange) => {
      startAs('T0');
      arrange();

      expect(act(sessionOf('T0'))).toBe('ended');

      const s = useAuthStore.getState();
      expect(s.refreshToken).toBeNull();
      expect(s.user).toBeNull();
      expect(s[flag]).toBe(true);
    });

    it('ends the session when storage cannot be read', () => {
      startAs('T0');
      const unreadable = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('storage unavailable');
      });
      try {
        expect(act(sessionOf('T0'))).toBe('ended');
      } finally {
        unreadable.mockRestore();
      }
      expect(useAuthStore.getState()[flag]).toBe(true);
    });
  });

  it('ends the session in this tab only when it is the last attempt', () => {
    const pending = { refreshToken: 'T9', secrets: ['p'.repeat(43)], lastSentAt: 0 };
    startAs('T0');
    const raw = writeRaw({ refreshToken: 'T9', user: doctor, pendingRefresh: pending });

    expect(useAuthStore.getState().expire(sessionOf('T0'), { last: true })).toBe('ended');

    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
    const s = useAuthStore.getState();
    expect(s.refreshToken).toBeNull();
    expect(s.sessionExpired).toBe(true);
  });

  describe('which session this tab holds', () => {
    it('does not trust a stored user that differs from the one this tab holds', () => {
      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      startAs('A1', admin);
      const raw = writeRaw({ refreshToken: 'T9', user: doctor, pendingRefresh: null });

      expect(useAuthStore.getState().expire(sessionOf('T0'))).toBe('user-changed');

      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
      expect(userChanged).toHaveBeenCalledTimes(1);
    });

    it('does not reload a tab whose own token another tab has just rotated', () => {
      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      startAs('A1', admin);
      writeRaw({ refreshToken: 'A2', user: admin, pendingRefresh: null });

      expect(useAuthStore.getState().expire(sessionOf('T0'))).toBe('superseded');

      expect(userChanged).not.toHaveBeenCalled();
      expect(useAuthStore.getState().refreshToken).toBe('A1');
    });
  });

  describe.each(sessionActions)(
    '%s with the same user stored under another token',
    (_name, flag, act) => {
      const pending = { refreshToken: 'T9', secrets: ['p'.repeat(43)], lastSentAt: 0 };

      function storeNewer() {
        startAs('T0');
        useAuthStore.setState({ accessToken: 'acc-at-send' });
        return writeRaw({ refreshToken: 'T9', user: doctor, pendingRefresh: pending });
      }

      it('takes that session up without writing it back, and drops the old access token', () => {
        const raw = storeNewer();

        expect(act(sessionOf('T0'), { accessAtSend: 'acc-at-send' })).toBe('taken-up');

        expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
        const s = useAuthStore.getState();
        expect(s.refreshToken).toBe('T9');
        expect(s.pendingRefresh).toEqual(pending);
        expect(s.accessToken).toBeNull();
        expect(s[flag]).toBe(false);
      });

      it('keeps the access token of a session this tab signed in to itself', () => {
        startAs('T9');
        useAuthStore.setState({ accessToken: 'acc-own', pendingRefresh: pending });

        expect(act(sessionOf('T0'), { accessAtSend: 'acc-at-send' })).toBe('taken-up');

        expect(useAuthStore.getState().accessToken).toBe('acc-own');
      });
    },
  );

  describe('revoke', () => {
    it("leaves another user's stored session as it is", () => {
      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      startAs('T0');
      const raw = writeRaw({ refreshToken: 'T9', user: admin, pendingRefresh: null });

      expect(useAuthStore.getState().revoke()).toBe('user-changed');

      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
      expect(userChanged).toHaveBeenCalledTimes(1);
      expect(useAuthStore.getState().sessionRevoked).toBe(false);
    });

    it('ends the session for the same user whatever token is stored', () => {
      startAs('T0');
      writeRaw({ refreshToken: 'T9', user: doctor, pendingRefresh: null });

      expect(useAuthStore.getState().revoke()).toBe('ended');

      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toContain('"refreshToken":null');
      expect(useAuthStore.getState().sessionRevoked).toBe(true);
      expect(useAuthStore.getState().refreshToken).toBeNull();
    });
  });
});
