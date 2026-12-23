import axios, { AxiosHeaders, isAxiosError, type InternalAxiosRequestConfig } from 'axios';
import {
  applyStoredSession,
  readStoredSession,
  storedVersus,
  takeUpStoredSession,
  useAuthStore,
  type RefusedSession,
} from '@/features/auth/authStore';
import i18n from '@/i18n';
import { isPasswordChangeRequired, isSessionRevoked, parseBlobBody } from './problem';
import { newRecoverySecret } from './recoverySecret';
import { withRefreshLock } from './refreshLock';
import { appendSecret, nextAllowedSend } from './refreshSpacing';
import type { RefreshRequest, TokenResponse } from './types';

export const API_BASE = '/api/v1';

/**
 * The server answers validation messages in the language of this header, so they are always
 * English, which is what the pages mark them as.
 */
const ENGLISH = { 'Accept-Language': 'en' } as const;

/** Authenticated client used by every API module. */
export const http = axios.create({ baseURL: API_BASE, timeout: 30_000, headers: ENGLISH });

/**
 * Client for `/auth/*` (login, refresh, logout). It has no interceptors, so it never sends a
 * possibly expired access token and a 401 from these endpoints never triggers a refresh.
 */
export const authHttp = axios.create({ baseURL: API_BASE, timeout: 15_000, headers: ENGLISH });

/**
 * Thrown when the session cannot be renewed. `session` is the one the request was about: what was
 * sent, or what this tab held when nothing was sent. Memory cannot say that afterwards, because
 * the sign-out has already emptied it or another session has been taken up.
 */
export class SessionExpiredError extends Error {
  readonly session: RefusedSession;

  constructor(session: RefusedSession, cause?: unknown) {
    super('Session expired', { cause });
    this.name = 'SessionExpiredError';
    this.session = session;
  }
}

/**
 * Thrown when a refresh is not sent because the last one for the same token left too recently.
 * The session is kept: the next request, once the gap has passed, refreshes as usual. The message
 * is the line to show, in the language of the moment it is thrown.
 */
export class RefreshDeferredError extends Error {
  constructor() {
    super(i18n.t('auth.refreshDeferred'));
    this.name = 'RefreshDeferredError';
  }
}

function sessionInMemory(): RefusedSession {
  const { refreshToken, user } = useAuthStore.getState();
  return { refreshToken, userId: user?.id ?? null };
}

/** A refresh shared by every request that needs one, keyed by the token it sends. */
interface Flight {
  refreshToken: string;
  promise: Promise<string>;
  /** A second attempt: it must not hand the work on to a third. */
  last: boolean;
  /** The user whose session it was started for. */
  userId: string | null;
}

let refreshInFlight: Flight | null = null;

/** The refresh was refused and a session stored meanwhile has been taken up: try it. */
const TAKEN_UP = Symbol('taken-up');

/**
 * Refreshes under the lock all tabs share. Once it is held, whatever another tab stored meanwhile
 * is taken up first: its rotated token is the one the server will accept, and its sign-out or a
 * different user's sign-in ends this refresh.
 */
function doRefresh(flight: Flight): Promise<string | typeof TAKEN_UP> {
  return withRefreshLock(async (lockHeld) => {
    // Made before storage is read: from the read to the request nothing may be awaited, or this
    // tab could write its state over what another tab stored in between.
    const recovery = await newRecoverySecret();
    const held = sessionInMemory();
    const stored = readStoredSession();
    const outcome = stored ? applyStoredSession(stored) : 'unchanged';
    if (outcome === 'signed-out' || outcome === 'user-changed') throw new SessionExpiredError(held);
    // Another user took over this tab while the refresh waited for the lock: whatever was asked
    // for as the old user must not be sent, or answered, as the new one.
    if (flight.userId !== null && sessionInMemory().userId !== flight.userId) {
      throw new SessionExpiredError({ refreshToken: held.refreshToken, userId: flight.userId });
    }
    const { refreshToken, user, accessToken } = useAuthStore.getState();
    if (!refreshToken) throw new SessionExpiredError(held);
    const sent: RefusedSession = { refreshToken, userId: user?.id ?? null };
    const isCurrentSession = () => useAuthStore.getState().refreshToken === refreshToken;
    const body: RefreshRequest = { refreshToken };
    if (recovery) {
      // The secrets of earlier requests for this same token whose replies never arrived prove this
      // is the same client asking again. A new one is kept for this request before it leaves, so
      // that if this reply is lost as well, the next attempt can use it. A record kept for another
      // token is not this one's, and is replaced.
      const kept = useAuthStore.getState().pendingRefresh;
      const earlier = kept?.refreshToken === refreshToken ? kept : null;
      const unconfirmed = earlier?.secrets ?? [];
      const now = Date.now();
      // Too soon after the last send: nothing is sent, and the secret drawn above is dropped
      // unused, so the record stays as it is.
      if (earlier && nextAllowedSend(now, earlier.lastSentAt, unconfirmed.length) > now) {
        throw new RefreshDeferredError();
      }
      if (unconfirmed.length > 0) body.recoverySecrets = unconfirmed;
      body.recoveryHash = recovery.hash;
      useAuthStore.setState({
        pendingRefresh: {
          refreshToken,
          secrets: appendSecret(unconfirmed, recovery.secret),
          lastSentAt: now,
        },
      });
    }
    // Requests that ask for a refresh from now on join this one under the token it sends.
    flight.refreshToken = refreshToken;
    try {
      const { data } = await authHttp.post<TokenResponse>('/auth/refresh', body);
      // Another tab signed out, or in as someone else, while the refresh was in flight: its
      // state stays as it wrote it, and this reply is not stored over it. The same when this tab
      // itself signed in as someone else.
      const versus = storedVersus(sent);
      if (versus === 'none' || versus === 'other-user' || versus === 'held') {
        const now = readStoredSession();
        if (now && versus !== 'held') applyStoredSession(now);
        giveBack(data);
        throw new SessionExpiredError(sent);
      }
      // The same user signed in again while the refresh was in flight, here or in another tab.
      // That session is the newest one: with the lock held it is kept, the reply is given back and
      // the stored session is refreshed in its place, once. A request that was answered beside
      // this one may carry a token the recovery has already replaced, and sending that is a
      // reuse, so without the lock the reply is stored instead.
      if (versus === 'newer' && lockHeld) {
        giveBack(data);
        takeUpStoredSession(accessToken);
        // The second attempt ends here: its reply only answers the waiting requests and is not
        // kept, so the next request refreshes with the session that was taken up.
        return flight.last ? data.accessToken : TAKEN_UP;
      }
      // This tab signed out while the reply came, but could not write that to storage, which still
      // holds the session that was sent: nobody will store the reply.
      if (versus === 'same' && !isCurrentSession()) {
        giveBack(data);
        throw new SessionExpiredError(sent);
      }
      useAuthStore.getState().setSession(data);
      return data.accessToken;
    } catch (error) {
      // A 4xx other than 429 is the server refusing this token or this request, and sending it
      // again changes nothing: the session is over. Any other failure (network, 429, 5xx) keeps
      // the session and the secret, so a later refresh can try again and recover.
      const status = isAxiosError(error) ? error.response?.status : undefined;
      if (
        isAxiosError(error) &&
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 429
      ) {
        // A tab that already ended its session (logged out, or followed another tab's sign-out)
        // shows its own notice, not this one.
        if (useAuthStore.getState().refreshToken !== null) {
          const result = useAuthStore
            .getState()
            .expire(sent, { last: flight.last, accessAtSend: accessToken });
          if (result === 'taken-up') return TAKEN_UP;
        }
        throw new SessionExpiredError(sent, error);
      }
      throw error;
    }
  });
}

/** The server issued a token nobody will store: give it back, without waiting for it. */
function giveBack(reply: TokenResponse): void {
  authHttp.post('/auth/logout', { refreshToken: reply.refreshToken }).catch(() => undefined);
}

/**
 * One refresh for `flight`. When the server refuses it and another tab has stored a session of the
 * same user meanwhile, that session is taken up and refreshed once more. The second refresh starts
 * after the lock of the first is released: Web Locks are not re-entrant, so waiting for the lock
 * from inside it would never end. It joins a flight that already exists for that token, or starts
 * one, and is marked as the last, so there is never a third attempt.
 */
async function runFlight(flight: Flight): Promise<string> {
  const first = await doRefresh(flight);
  if (first !== TAKEN_UP) return first;
  const { refreshToken } = useAuthStore.getState();
  if (!refreshToken) throw new SessionExpiredError(sessionInMemory());
  const existing = refreshInFlight;
  if (existing && existing !== flight && existing.refreshToken === refreshToken) {
    existing.last = true;
    return existing.promise;
  }
  return startFlight(refreshToken, true).promise;
}

function startFlight(refreshToken: string, last: boolean): Flight {
  const flight = { refreshToken, last, userId: sessionInMemory().userId } as Flight;
  refreshInFlight = flight;
  flight.promise = runFlight(flight).finally(() => {
    if (refreshInFlight === flight) refreshInFlight = null;
  });
  return flight;
}

/**
 * Single-flight token refresh: concurrent callers share one `/auth/refresh` request
 * (refresh tokens rotate, so two parallel refreshes would invalidate each other).
 * The shared request is tied to the refresh token it sends, so a new session
 * never reuses a refresh started for an old one.
 */
export function refreshAccessToken(): Promise<string> {
  const { refreshToken } = useAuthStore.getState();
  if (!refreshToken) return Promise.reject(new SessionExpiredError(sessionInMemory()));
  const flight =
    refreshInFlight?.refreshToken === refreshToken
      ? refreshInFlight
      : startFlight(refreshToken, false);
  return flight.promise;
}

/** Current access token, refreshing first if only a refresh token is available. */
export async function getValidAccessToken(): Promise<string | null> {
  const { accessToken, refreshToken } = useAuthStore.getState();
  if (accessToken) return accessToken;
  if (refreshToken) return refreshAccessToken();
  return null;
}

/**
 * `_userId` is the user the request was made as; a replay keeps it. `_signedOut` marks a request
 * made when nobody was signed in and no session could be renewed: it is sent as it is, and its
 * 401 is never answered by a refresh or a replay for someone who signs in later.
 */
type RetriableConfig = InternalAxiosRequestConfig & {
  _authRetried?: boolean;
  _userId?: string;
  _signedOut?: boolean;
};

function setBearer(config: InternalAxiosRequestConfig, token: string): void {
  const headers = AxiosHeaders.from(config.headers);
  headers.set('Authorization', `Bearer ${token}`);
  config.headers = headers;
}

/** Whether the request was made as a user this tab no longer holds. */
function isForFormerUser(config: RetriableConfig | undefined): boolean {
  return config?._userId !== undefined && sessionInMemory().userId !== config._userId;
}

/**
 * Whether an error belongs to a session this tab no longer has, so nobody is left to read it. A
 * request made as one user is for a former user once another user, or nobody, is signed in. A
 * session that ended is read only by the same user, signed in again.
 */
export function isFromFormerUser(error: unknown): boolean {
  if (error instanceof SessionExpiredError) {
    const current = sessionInMemory().userId;
    return current === null || current !== error.session.userId;
  }
  return isAxiosError(error) && isForFormerUser(error.config as RetriableConfig | undefined);
}

http.interceptors.request.use(async (config) => {
  // A replay already carries the token it was given.
  const request = config as RetriableConfig;
  if (request._authRetried) return config;
  // Taken before the first await: the answer must not be used for someone who signs in later.
  const userId = sessionInMemory().userId;
  if (userId !== null) request._userId = userId;
  else if (!useAuthStore.getState().refreshToken) request._signedOut = true;
  // After a reload only the refresh token is known: renew before sending, instead of
  // spending a guaranteed 401 round-trip.
  const token = await getValidAccessToken().catch((error: unknown) => {
    // The session is over, or the refresh was held back: sending the request without a token would
    // only start another refresh.
    if (error instanceof SessionExpiredError || error instanceof RefreshDeferredError) throw error;
    return null;
  });
  if (userId !== null && sessionInMemory().userId !== userId) {
    throw new SessionExpiredError({ refreshToken: null, userId });
  }
  if (token) setBearer(config, token);
  return config;
});

http.interceptors.response.use(undefined, async (error: unknown) => {
  if (isAxiosError(error) && error.response) {
    // Blob requests (CSV, PDF) get their ProblemDetail as a Blob: parse it, so callers and the
    // check below see the same JSON as for any other request.
    error.response.data = await parseBlobBody(error.response.data);
    if (
      isPasswordChangeRequired(error.response.status, error.response.data) &&
      !isForFormerUser(error.config)
    ) {
      // Whatever the page, the route guard now sends the user to the password page.
      useAuthStore.getState().requirePasswordChange();
    }
  }
  if (!isAxiosError(error) || error.response?.status !== 401 || !error.config) {
    throw error;
  }
  const config = error.config as RetriableConfig;
  // Made as one user and answered after another signed in: nothing is done for the new user, not
  // a refresh, not a replay, and not a sign-out.
  if (config._userId !== undefined && isForFormerUser(config)) {
    throw new SessionExpiredError({ refreshToken: null, userId: config._userId }, error);
  }
  if (config._signedOut) {
    throw new SessionExpiredError({ refreshToken: null, userId: null }, error);
  }
  const sent = AxiosHeaders.from(config.headers).get('Authorization');
  const current = useAuthStore.getState().accessToken;
  // The server ended the session (account locked): a refresh would be refused as well, so sign
  // out at once, and say why. Only when the answer is about the current token: a request still
  // carrying an older one (refreshed, or another sign-in since) is replayed below.
  if (
    isSessionRevoked(error.response.status, error.response.data) &&
    current !== null &&
    sent === `Bearer ${current}`
  ) {
    const session = sessionInMemory();
    useAuthStore.getState().revoke();
    throw new SessionExpiredError(session, error);
  }
  if (config._authRetried) throw error;
  config._authRetried = true;

  // Another request already refreshed while this one was in flight: just replay it.
  let token: string;
  if (current && sent !== `Bearer ${current}`) {
    token = current;
  } else {
    try {
      token = await refreshAccessToken();
    } catch (refreshError) {
      // The refresh was the other user's, or the next one's: its failure is not this request's
      // to show, so it ends like any request of a session that is over.
      if (
        !(refreshError instanceof SessionExpiredError) &&
        config._userId !== undefined &&
        isForFormerUser(config)
      ) {
        throw new SessionExpiredError({ refreshToken: null, userId: config._userId }, refreshError);
      }
      throw refreshError;
    }
  }
  setBearer(config, token);
  return http(config);
});
