import { afterEach, describe, expect, it, vi } from 'vitest';
import { admin, tokens, doctor } from '@/test/fixtures';
import {
  AUTH_STORAGE_KEY,
  primaryRole,
  selectIsAuthenticated,
  setUserChangedHandler,
  useAuthStore,
} from './authStore';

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
    useAuthStore.getState().expire();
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
    useAuthStore.getState().expire();
    useAuthStore.getState().signOutAfterPasswordChange();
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
    useAuthStore.getState().expire();
    expect(useAuthStore.getState().sessionRevoked).toBe(false);
  });

  describe('the pending refresh secret', () => {
    const pending = { refreshToken: 'ref-1', secret: 's'.repeat(43) };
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

    it.each([
      ['setSession', () => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2'))],
      ['clear', () => useAuthStore.getState().clear()],
      ['expire', () => useAuthStore.getState().expire()],
      ['revoke', () => useAuthStore.getState().revoke()],
      ['signOutElsewhere', () => useAuthStore.getState().signOutElsewhere()],
      ['signOutAfterPasswordChange', () => useAuthStore.getState().signOutAfterPasswordChange()],
    ])('is dropped by %s', (_name, act) => {
      withPending();
      act();
      expect(useAuthStore.getState().pendingRefresh).toBeNull();
    });
  });
});

describe('a write outside the refresh lock', () => {
  const memoryPending = { refreshToken: 'T0', secret: 'a'.repeat(43) };
  const storedPending = { refreshToken: 'T1', secret: 'b'.repeat(43) };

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
