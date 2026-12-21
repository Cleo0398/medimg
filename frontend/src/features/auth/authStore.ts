import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import { SECRET_LIST_LIMIT } from '@/api/refreshSpacing';
import type { Role, TokenResponse, UserDto } from '@/api/types';

/**
 * Session state.
 *
 * Storage policy:
 * - `accessToken` (15 min) lives in memory only, so it is never written to disk and
 *   disappears on reload. After a reload the HTTP client obtains a new one from the
 *   refresh token before the first API call (see `api/http.ts`).
 * - `refreshToken` (7 days, rotated on every refresh) and `user` are persisted to
 *   localStorage so the session survives reloads and new tabs.
 * - `pendingRefresh` (persisted) lists the secrets of the refresh requests for the current token
 *   whose reply has not been stored, and when the last one left: if a reply never arrives, the next
 *   refresh proves with them that the same client is asking again, and waits out the gap that the
 *   number of unanswered sends calls for (see `api/refreshSpacing.ts`).
 * - `sessionExpired`, `sessionRevoked`, `signedOutElsewhere` and `passwordChangedSignIn` (memory
 *   only) tell the login page why the user was sent back to it.
 * - Tabs share the persisted part: a rotated refresh token, a sign-out or another user's sign-in
 *   written by one tab is picked up by the others (see `handleAuthStorageEvent`).
 * - Every `set` writes the whole persisted part from memory, so a tab whose `storage` event has not
 *   arrived yet would put an older token or pending record back. An action that writes the
 *   persisted part therefore hands over a new session (`setSession`), signs out, or goes through
 *   `updateSession`, which takes up what storage holds first. The refresh writes its pending record
 *   itself, after the same re-read.
 * - A sign-out the server drove (`expire`, `revoke`, `signOutAfterPasswordChange`) ends only the
 *   session it was about, named by the argument: it re-reads storage and leaves another user's
 *   session alone (see `endServerSession`).
 */
export interface PendingRefresh {
  /** The refresh token the requests were sent with. */
  refreshToken: string;
  /** The recovery secrets whose hashes those requests carried, oldest first. */
  secrets: string[];
  /** When the last of those requests was sent, in milliseconds since the epoch. */
  lastSentAt: number;
}

/** The session a request was about: the token that was sent and the user it belonged to. */
export interface RefusedSession {
  refreshToken: string | null;
  userId: string | null;
}

/** What storage holds compared with a session the server has just ended or refused. */
export type StoredVersus = 'none' | 'held' | 'other-user' | 'newer' | 'same';

/** What a server-driven sign-out did. */
export type ServerSignOut = 'ended' | 'taken-up' | 'user-changed' | 'superseded';

export interface SignOutOptions {
  /** The refresh that was refused was the second attempt: a newer session ends this tab's. */
  last?: boolean;
  /** The access token this tab held when the refused request was sent. */
  accessAtSend?: string | null;
}

export interface AuthState {
  accessToken: string | null;
  refreshToken: string | null;
  user: UserDto | null;
  pendingRefresh: PendingRefresh | null;
  sessionExpired: boolean;
  sessionRevoked: boolean;
  signedOutElsewhere: boolean;
  passwordChangedSignIn: boolean;
  setSession: (tokens: TokenResponse) => void;
  /** Explicit logout. */
  clear: () => void;
  /** The server rejected the refresh token of `session`. */
  expire: (session: RefusedSession, options?: SignOutOptions) => ServerSignOut;
  /** The server ended the session (401 `session-revoked`: the account was locked). */
  revoke: () => ServerSignOut;
  /** Another tab signed out: this tab follows, and says so. Nothing is written to storage. */
  signOutElsewhere: () => void;
  /** An API answered 403 `password-change-required`: every route leads to the password page. */
  requirePasswordChange: () => void;
  /** `POST /me/password` succeeded. */
  passwordChanged: () => void;
  /** The password was changed but the session of `session` could not be renewed: sign in again. */
  signOutAfterPasswordChange: (session: RefusedSession) => ServerSignOut;
}

export const AUTH_STORAGE_KEY = 'medimg.auth';

const SIGNED_OUT = {
  accessToken: null,
  refreshToken: null,
  user: null,
  pendingRefresh: null,
} as const;
const NO_SIGN_OUT_REASON = {
  sessionExpired: false,
  sessionRevoked: false,
  signedOutElsewhere: false,
  passwordChangedSignIn: false,
} as const;

/**
 * While a change that came from another tab is applied, the store must not write it back: the
 * other tab already stored it, and a second write could undo a newer one.
 */
let applyingFromStorage = false;

function withoutPersisting(change: () => void): void {
  applyingFromStorage = true;
  try {
    change();
  } finally {
    applyingFromStorage = false;
  }
}

const authStorage: StateStorage = {
  getItem: (name) => localStorage.getItem(name),
  setItem: (name, value) => {
    if (!applyingFromStorage) localStorage.setItem(name, value);
  },
  removeItem: (name) => localStorage.removeItem(name),
};

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get): AuthState => {
      /**
       * Applies `change` on top of what storage holds, in one synchronous step, so the write that
       * follows carries the stored token and pending record. Nothing is applied when storage says
       * the session ended or belongs to someone else: the other tab's state stays as it wrote it.
       */
      const updateSession = (change: (state: AuthState) => Partial<AuthState>): void => {
        const stored = readStoredSession();
        if (stored) {
          const outcome = applyStoredSession(stored);
          if (outcome === 'signed-out' || outcome === 'user-changed') return;
        }
        set(change);
      };
      return {
        accessToken: null,
        refreshToken: null,
        user: null,
        pendingRefresh: null,
        sessionExpired: false,
        sessionRevoked: false,
        signedOutElsewhere: false,
        passwordChangedSignIn: false,
        setSession: (tokens) =>
          set({
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            user: tokens.user,
            pendingRefresh: null,
            ...NO_SIGN_OUT_REASON,
          }),
        clear: () => set({ ...SIGNED_OUT, ...NO_SIGN_OUT_REASON }),
        expire: (session, options) => endServerSession({ sessionExpired: true }, session, options),
        revoke: () => {
          const { refreshToken, user } = get();
          return endServerSession(
            { sessionRevoked: true },
            { refreshToken, userId: user?.id ?? null },
          );
        },
        signOutElsewhere: () =>
          withoutPersisting(() =>
            set({ ...SIGNED_OUT, ...NO_SIGN_OUT_REASON, signedOutElsewhere: true }),
          ),
        requirePasswordChange: () =>
          updateSession((s) =>
            s.user && !s.user.passwordChangeRequired
              ? { user: { ...s.user, passwordChangeRequired: true } }
              : {},
          ),
        passwordChanged: () =>
          updateSession((s) =>
            s.user?.passwordChangeRequired
              ? { user: { ...s.user, passwordChangeRequired: false } }
              : {},
          ),
        signOutAfterPasswordChange: (session) =>
          endServerSession({ passwordChangedSignIn: true }, session),
      };
    },
    {
      name: AUTH_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => authStorage),
      partialize: (state) => ({
        refreshToken: state.refreshToken,
        user: state.user,
        pendingRefresh: state.pendingRefresh,
      }),
      // The pending record is read the way another tab's is, so one written by an older release
      // is a list of one here too.
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as Partial<StoredSession>;
        return {
          ...current,
          refreshToken: stored.refreshToken ?? null,
          user: stored.user ?? null,
          pendingRefresh: parsePendingRefresh(stored.pendingRefresh),
        };
      },
    },
  ),
);

/** The persisted part of the session, as another tab wrote it. */
export interface StoredSession {
  refreshToken: string | null;
  user: UserDto | null;
  pendingRefresh: PendingRefresh | null;
}

/**
 * A record as storage holds it. One written before the list existed holds a single `secret` and
 * counts as a list of one, sent long ago.
 */
function parsePendingRefresh(value: unknown): PendingRefresh | null {
  if (!value || typeof value !== 'object') return null;
  const { refreshToken, secrets, secret, lastSentAt } = value as {
    refreshToken?: unknown;
    secrets?: unknown;
    secret?: unknown;
    lastSentAt?: unknown;
  };
  if (typeof refreshToken !== 'string') return null;
  const list = Array.isArray(secrets) ? secrets : [secret];
  if (list.length === 0 || !list.every((item) => typeof item === 'string')) return null;
  return {
    refreshToken,
    secrets: list.slice(-SECRET_LIST_LIMIT),
    lastSentAt: typeof lastSentAt === 'number' && Number.isFinite(lastSentAt) ? lastSentAt : 0,
  };
}

function parseStoredSession(raw: string | null): StoredSession | undefined {
  if (raw === null) return { refreshToken: null, user: null, pendingRefresh: null };
  try {
    const state = (JSON.parse(raw) as { state?: Partial<StoredSession> | null }).state;
    if (!state || typeof state !== 'object') return undefined;
    return {
      refreshToken: state.refreshToken ?? null,
      user: state.user ?? null,
      pendingRefresh: parsePendingRefresh(state.pendingRefresh),
    };
  } catch {
    return undefined;
  }
}

/**
 * What storage holds now. No record means another tab removed it, so the session is over;
 * `undefined` only when storage cannot be read or parsed.
 */
export function readStoredSession(): StoredSession | undefined {
  try {
    return parseStoredSession(localStorage.getItem(AUTH_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

const goToDashboard = () => window.location.assign('/');
let userChanged: () => void = goToDashboard;

/**
 * Storage compared with `session`, the one a server answer was about. When storage cannot be
 * read, memory stands in for it. The first row that fits wins:
 * - `none`: storage holds no session;
 * - `held`: another user than `session`'s is stored, and this tab holds that user too (it signed
 *   in itself, or another tab rotated its token);
 * - `other-user`: another user is stored, and this tab holds someone else or no one;
 * - `newer`: the same user with another token;
 * - `same`: the token of `session`.
 */
export function storedVersus(session: RefusedSession): StoredVersus {
  const memory = useAuthStore.getState();
  const stored: StoredSession = readStoredSession() ?? {
    refreshToken: memory.refreshToken,
    user: memory.user,
    pendingRefresh: memory.pendingRefresh,
  };
  if (stored.refreshToken === null || stored.user === null) return 'none';
  // This tab holds someone else than the stored user: the stored session is not the one it has.
  if (memory.user !== null && memory.user.id !== stored.user.id) return 'other-user';
  if (stored.user.id !== session.userId) return memory.user !== null ? 'held' : 'other-user';
  return stored.refreshToken === session.refreshToken ? 'same' : 'newer';
}

/**
 * Takes up the session another tab stored, which is the same user's under another token: token,
 * user and pending record come from storage and are not written back. The access token in memory
 * belongs to the session that was refused, so it is dropped, unless this tab signed in itself.
 */
export function takeUpStoredSession(accessAtSend: string | null | undefined): void {
  const stored = readStoredSession();
  if (!stored) return;
  const memory = useAuthStore.getState();
  const stale =
    accessAtSend === undefined
      ? memory.refreshToken !== stored.refreshToken
      : memory.accessToken === accessAtSend;
  withoutPersisting(() =>
    useAuthStore.setState({
      refreshToken: stored.refreshToken,
      user: stored.user,
      pendingRefresh: stored.pendingRefresh,
      accessToken: stale ? null : memory.accessToken,
    }),
  );
}

/**
 * Ends the session `session` after the server refused or ended it, with the notice in `reason`.
 * Storage is read first, so that the session of someone else is never cleared:
 * - another user stored: nothing is written and the dashboard is loaded under that user;
 * - this tab already holds that session: nothing happens;
 * - the same user stored under another token: that session is taken up and the caller tries
 *   again with it, unless this was the last attempt, which ends this tab's session only, or the
 *   account was locked (`sessionRevoked`), which ends it for any token;
 * - otherwise the session ends.
 */
function endServerSession(
  reason: Partial<Pick<AuthState, 'sessionExpired' | 'sessionRevoked' | 'passwordChangedSignIn'>>,
  session: RefusedSession,
  options: SignOutOptions = {},
): ServerSignOut {
  const versus = storedVersus(session);
  if (versus === 'other-user') {
    userChanged();
    return 'user-changed';
  }
  if (versus === 'held') return 'superseded';
  if (versus === 'newer' && !reason.sessionRevoked) {
    if (options.last) {
      withoutPersisting(() =>
        useAuthStore.setState({ ...SIGNED_OUT, ...NO_SIGN_OUT_REASON, ...reason }),
      );
      return 'ended';
    }
    takeUpStoredSession(options.accessAtSend);
    return 'taken-up';
  }
  useAuthStore.setState({ ...SIGNED_OUT, ...NO_SIGN_OUT_REASON, ...reason });
  return 'ended';
}

/** Replaces what happens when another tab signs in as someone else; `null` restores the default. */
export function setUserChangedHandler(handler: (() => void) | null): void {
  userChanged = handler ?? goToDashboard;
}

export type StoredSessionOutcome = 'unchanged' | 'adopted' | 'signed-out' | 'user-changed';

/**
 * Brings this tab in line with what another tab stored:
 * - a rotated token (or a changed profile of the same user) is adopted, and the in-memory access
 *   token stays, because it remains valid after its refresh token rotates;
 * - a sign-out signs this tab out too, with a notice;
 * - another user's sign-in reloads the page at the dashboard, so the old user's screen never
 *   runs under the new user's token. Storage is left as that tab wrote it.
 */
export function applyStoredSession(stored: StoredSession): StoredSessionOutcome {
  const current = useAuthStore.getState();
  if (stored.refreshToken === null) {
    if (current.refreshToken === null && current.user === null) return 'unchanged';
    current.signOutElsewhere();
    return 'signed-out';
  }
  if (current.user && stored.user && current.user.id !== stored.user.id) {
    userChanged();
    return 'user-changed';
  }
  const sameUser = JSON.stringify(current.user) === JSON.stringify(stored.user);
  const samePending =
    JSON.stringify(current.pendingRefresh) === JSON.stringify(stored.pendingRefresh);
  if (stored.refreshToken === current.refreshToken && sameUser && samePending) return 'unchanged';
  withoutPersisting(() =>
    useAuthStore.setState({
      refreshToken: stored.refreshToken,
      user: stored.user,
      pendingRefresh: stored.pendingRefresh,
    }),
  );
  return 'adopted';
}

/**
 * `storage` events fire in the other tabs of the browser when one tab changes the session. What is
 * applied is what storage holds now, not the value the event carries: a late event can name a
 * token this tab has already rotated since.
 */
export function handleAuthStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== AUTH_STORAGE_KEY) return;
  const stored = readStoredSession();
  if (stored) applyStoredSession(stored);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', handleAuthStorageEvent);
}

export const selectIsAuthenticated = (s: AuthState): boolean =>
  s.user !== null && s.refreshToken !== null;

/** The user must replace a temporary password before using anything else. */
export const selectPasswordChangeRequired = (s: AuthState): boolean =>
  s.user?.passwordChangeRequired === true;

/** Highest-privilege role, used for the header badge. */
export function primaryRole(user: UserDto | null): Role | null {
  if (!user || user.roles.length === 0) return null;
  const order: Role[] = ['ADMIN', 'DOCTOR', 'TECHNICIAN', 'RESEARCHER'];
  return order.find((r) => user.roles.includes(r)) ?? user.roles[0] ?? null;
}
