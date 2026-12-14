import axios, { AxiosHeaders, isAxiosError, type InternalAxiosRequestConfig } from 'axios';
import { applyStoredSession, readStoredSession, useAuthStore } from '@/features/auth/authStore';
import { isPasswordChangeRequired, isSessionRevoked, parseBlobBody } from './problem';
import { newRecoverySecret } from './recoverySecret';
import { withRefreshLock } from './refreshLock';
import type { RefreshRequest, TokenResponse } from './types';

export const API_BASE = '/api/v1';

/** Authenticated client used by every API module. */
export const http = axios.create({ baseURL: API_BASE, timeout: 30_000 });

/**
 * Client for `/auth/*` (login, refresh, logout). It has no interceptors, so it never sends a
 * possibly expired access token and a 401 from these endpoints never triggers a refresh.
 */
export const authHttp = axios.create({ baseURL: API_BASE, timeout: 15_000 });

/** Thrown when the session cannot be renewed; the store has been cleared (→ /login). */
export class SessionExpiredError extends Error {
  constructor(cause?: unknown) {
    super('Session expired', { cause });
    this.name = 'SessionExpiredError';
  }
}

let refreshInFlight: { refreshToken: string; promise: Promise<string> } | null = null;

/**
 * Refreshes under the lock all tabs share. Once it is held, whatever another tab stored meanwhile
 * is taken up first: its rotated token is the one the server will accept, and its sign-out or a
 * different user's sign-in ends this refresh.
 */
function doRefresh(): Promise<string> {
  return withRefreshLock(async () => {
    // Made before storage is read: from the read to the request nothing may be awaited, or this
    // tab could write its state over what another tab stored in between.
    const recovery = await newRecoverySecret();
    const stored = readStoredSession();
    const outcome = stored ? applyStoredSession(stored) : 'unchanged';
    if (outcome === 'signed-out' || outcome === 'user-changed') throw new SessionExpiredError();
    const refreshToken = useAuthStore.getState().refreshToken;
    if (!refreshToken) throw new SessionExpiredError();
    const isCurrentSession = () => useAuthStore.getState().refreshToken === refreshToken;
    const body: RefreshRequest = { refreshToken };
    if (recovery) {
      // The secret of an earlier request for this same token whose reply never arrived proves
      // this is the same client asking again. A new one is kept for this request before it
      // leaves, so that if this reply is lost as well, the next attempt can use it.
      const earlier = useAuthStore.getState().pendingRefresh;
      if (earlier?.refreshToken === refreshToken) body.recoverySecret = earlier.secret;
      body.recoveryHash = recovery.hash;
      useAuthStore.setState({ pendingRefresh: { refreshToken, secret: recovery.secret } });
    }
    try {
      const { data } = await authHttp.post<TokenResponse>('/auth/refresh', body);
      // Another tab signed out, or in as someone else, while the refresh was in flight: its
      // state stays as it wrote it, and this reply is not stored over it.
      const now = readStoredSession();
      if (now && (now.refreshToken === null || now.user?.id !== useAuthStore.getState().user?.id)) {
        applyStoredSession(now);
        // The server issued a token nobody will store: give it back, without waiting for it.
        authHttp.post('/auth/logout', { refreshToken: data.refreshToken }).catch(() => undefined);
        throw new SessionExpiredError();
      }
      // Signed out (or in as someone else) in this tab while the refresh was in flight.
      if (!isCurrentSession()) throw new SessionExpiredError();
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
        if (isCurrentSession()) useAuthStore.getState().expire();
        throw new SessionExpiredError(error);
      }
      throw error;
    }
  });
}

/**
 * Single-flight token refresh: concurrent callers share one `/auth/refresh` request
 * (refresh tokens rotate, so two parallel refreshes would invalidate each other).
 * The shared request is tied to the refresh token it was started with, so a new session
 * never reuses a refresh started for an old one.
 */
export function refreshAccessToken(): Promise<string> {
  const { refreshToken } = useAuthStore.getState();
  if (!refreshToken) return Promise.reject(new SessionExpiredError());
  if (refreshInFlight?.refreshToken !== refreshToken) {
    const promise = doRefresh().finally(() => {
      if (refreshInFlight?.promise === promise) refreshInFlight = null;
    });
    refreshInFlight = { refreshToken, promise };
  }
  return refreshInFlight.promise;
}

/** Current access token, refreshing first if only a refresh token is available. */
export async function getValidAccessToken(): Promise<string | null> {
  const { accessToken, refreshToken } = useAuthStore.getState();
  if (accessToken) return accessToken;
  if (refreshToken) return refreshAccessToken();
  return null;
}

type RetriableConfig = InternalAxiosRequestConfig & { _authRetried?: boolean };

function setBearer(config: InternalAxiosRequestConfig, token: string): void {
  const headers = AxiosHeaders.from(config.headers);
  headers.set('Authorization', `Bearer ${token}`);
  config.headers = headers;
}

http.interceptors.request.use(async (config) => {
  // After a reload only the refresh token is known: renew before sending, instead of
  // spending a guaranteed 401 round-trip.
  const token = await getValidAccessToken().catch(() => null);
  if (token) setBearer(config, token);
  return config;
});

http.interceptors.response.use(undefined, async (error: unknown) => {
  if (isAxiosError(error) && error.response) {
    // Blob requests (CSV, PDF) get their ProblemDetail as a Blob: parse it, so callers and the
    // check below see the same JSON as for any other request.
    error.response.data = await parseBlobBody(error.response.data);
    if (isPasswordChangeRequired(error.response.status, error.response.data)) {
      // Whatever the page, the route guard now sends the user to the password page.
      useAuthStore.getState().requirePasswordChange();
    }
  }
  if (!isAxiosError(error) || error.response?.status !== 401 || !error.config) {
    throw error;
  }
  const config = error.config as RetriableConfig;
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
    useAuthStore.getState().revoke();
    throw new SessionExpiredError(error);
  }
  if (config._authRetried) throw error;
  config._authRetried = true;

  // Another request already refreshed while this one was in flight: just replay it.
  const token = current && sent !== `Bearer ${current}` ? current : await refreshAccessToken();
  setBearer(config, token);
  return http(config);
});
