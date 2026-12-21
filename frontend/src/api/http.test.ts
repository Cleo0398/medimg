import { delay, http as mock, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTH_STORAGE_KEY, setUserChangedHandler, useAuthStore } from '@/features/auth/authStore';
import { admin, doctor, patient, tokens } from '@/test/fixtures';
import { handBacksArrived } from '@/test/handBacks';
import { API, server } from '@/test/server';
import { authApi, patientsApi } from './endpoints';
import { isFromFormerUser, RefreshDeferredError, SessionExpiredError } from './http';

afterEach(handBacksArrived);

/** Protected endpoint that only accepts `Bearer <valid>`. */
function protectedPatient(valid: string, seen: string[] = []) {
  return mock.get(`${API}/patients/:id`, ({ request }) => {
    const auth = request.headers.get('Authorization') ?? '';
    seen.push(auth);
    if (auth !== `Bearer ${valid}`) {
      return HttpResponse.json(
        { title: 'Unauthorized', status: 401, detail: 'Token expired' },
        { status: 401 },
      );
    }
    return HttpResponse.json(patient);
  });
}

/** The 401 core-service answers once the account behind the token was locked. */
function sessionRevoked() {
  return HttpResponse.json(
    {
      type: 'https://medimg.dev/problems/session-revoked',
      title: 'Unauthorized',
      status: 401,
      detail: 'The session is no longer valid, please log in again',
    },
    { status: 401 },
  );
}

describe('a password-change answer in a tab that is behind', () => {
  it('marks the stored user without putting an older token back', async () => {
    useAuthStore.getState().setSession(tokens('good', 'T0'));
    const pending = { refreshToken: 'T1', secrets: ['k'.repeat(43)], lastSentAt: 0 };
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        state: { refreshToken: 'T1', user: tokens('x', 'T1').user, pendingRefresh: pending },
        version: 1,
      }),
    );
    server.use(
      mock.get(`${API}/patients/:id`, () =>
        HttpResponse.json(
          {
            type: 'https://medimg.dev/problems/password-change-required',
            title: 'Forbidden',
            status: 403,
          },
          { status: 403 },
        ),
      ),
    );

    await expect(patientsApi.get(patient.id)).rejects.toBeDefined();

    const state = (
      JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? '{}') as {
        state: {
          refreshToken: string;
          pendingRefresh: unknown;
          user: { passwordChangeRequired: boolean };
        };
      }
    ).state;
    expect(state.refreshToken).toBe('T1');
    expect(state.pendingRefresh).toEqual(pending);
    expect(state.user.passwordChangeRequired).toBe(true);
  });
});

function storedRecord(refreshToken: string, user: typeof doctor) {
  const raw = JSON.stringify({ state: { refreshToken, user, pendingRefresh: null }, version: 1 });
  localStorage.setItem(AUTH_STORAGE_KEY, raw);
  return raw;
}

describe('a server sign-out while another user is stored', () => {
  afterEach(() => setUserChangedHandler(null));

  it('leaves that session as it is when the account was locked', async () => {
    const userChanged = vi.fn();
    setUserChangedHandler(userChanged);
    useAuthStore.getState().setSession(tokens('good', 'T0'));
    const raw = storedRecord('T9', admin);
    server.use(mock.get(`${API}/patients/:id`, () => sessionRevoked()));

    await expect(patientsApi.get(patient.id)).rejects.toBeInstanceOf(SessionExpiredError);

    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(raw);
    expect(userChanged).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().sessionRevoked).toBe(false);
  });

  it('ends the session at once for the same user, whatever token is stored', async () => {
    useAuthStore.getState().setSession(tokens('good', 'T0'));
    storedRecord('T9', doctor);
    let refreshes = 0;
    server.use(
      mock.get(`${API}/patients/:id`, () => sessionRevoked()),
      mock.post(`${API}/auth/refresh`, () => {
        refreshes += 1;
        return HttpResponse.json(tokens('x', 'y'));
      }),
    );

    await expect(patientsApi.get(patient.id)).rejects.toBeInstanceOf(SessionExpiredError);

    expect(refreshes).toBe(0);
    expect(useAuthStore.getState().sessionRevoked).toBe(true);
    expect(useAuthStore.getState().refreshToken).toBeNull();
  });

  it("does not send a request after a reload when the stored session is another user's", async () => {
    const userChanged = vi.fn();
    setUserChangedHandler(userChanged);
    useAuthStore.getState().setSession(tokens('good', 'T0'));
    useAuthStore.setState({ accessToken: null });
    storedRecord('T9', admin);
    let sent = 0;
    server.use(
      mock.get(`${API}/patients/:id`, () => {
        sent += 1;
        return HttpResponse.json(patient);
      }),
    );

    await expect(patientsApi.get(patient.id)).rejects.toBeInstanceOf(SessionExpiredError);

    expect(sent).toBe(0);
    expect(userChanged).toHaveBeenCalledTimes(1);
  });
});

describe('a refresh refused after another tab signed in again', () => {
  it('replays the waiting request with the session that was stored meanwhile', async () => {
    useAuthStore.getState().setSession(tokens('expired', 'T0'));
    const sent: string[] = [];
    server.use(
      protectedPatient('fresh'),
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        sent.push(((await request.json()) as { refreshToken: string }).refreshToken);
        if (sent.length === 1) {
          storedRecord('T9', doctor);
          return HttpResponse.json({ title: 'Unauthorized', status: 401 }, { status: 401 });
        }
        return HttpResponse.json(tokens('fresh', 'T10'));
      }),
    );

    await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);

    expect(sent).toEqual(['T0', 'T9']);
    expect(useAuthStore.getState().refreshToken).toBe('T10');
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });
});

describe('an accepted refresh after the same user signed in again', () => {
  it('replays the waiting request with the stored session, and gives the first reply back', async () => {
    Object.defineProperty(navigator, 'locks', {
      value: { request: (_n: string, _o: unknown, task: () => Promise<unknown>) => task() },
      configurable: true,
    });
    try {
      useAuthStore.getState().setSession(tokens('expired', 'T0'));
      const sent: string[] = [];
      const givenBack: unknown[] = [];
      server.use(
        protectedPatient('acc-2'),
        mock.post(`${API}/auth/logout`, async ({ request }) => {
          givenBack.push(await request.json());
          return new HttpResponse(null, { status: 204 });
        }),
        mock.post(`${API}/auth/refresh`, async ({ request }) => {
          sent.push(((await request.json()) as { refreshToken: string }).refreshToken);
          if (sent.length === 1) {
            storedRecord('T9', doctor);
            return HttpResponse.json(tokens('acc-new', 'ref-new'));
          }
          return HttpResponse.json(tokens('acc-2', 'ref-2'));
        }),
      );

      await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);

      expect(sent).toEqual(['T0', 'T9']);
      await handBacksArrived();
      await expect.poll(() => givenBack).toEqual([{ refreshToken: 'ref-new' }]);
      expect(useAuthStore.getState().refreshToken).toBe('ref-2');
    } finally {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });
});

describe('a third session during the second refresh', () => {
  it('replays the request with the second access token and sends no third refresh', async () => {
    Object.defineProperty(navigator, 'locks', {
      value: { request: (_n: string, _o: unknown, task: () => Promise<unknown>) => task() },
      configurable: true,
    });
    try {
      useAuthStore.getState().setSession(tokens('expired', 'T0'));
      const sent: string[] = [];
      const seen: string[] = [];
      server.use(
        protectedPatient('acc-2', seen),
        mock.post(`${API}/auth/logout`, () => new HttpResponse(null, { status: 204 })),
        mock.post(`${API}/auth/refresh`, async ({ request }) => {
          sent.push(((await request.json()) as { refreshToken: string }).refreshToken);
          if (sent.length === 1) {
            storedRecord('T9', doctor);
            return HttpResponse.json(tokens('acc-new', 'ref-new'));
          }
          storedRecord('T10', doctor);
          return HttpResponse.json(tokens('acc-2', 'ref-2'));
        }),
      );

      await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);

      expect(sent).toEqual(['T0', 'T9']);
      expect(seen).toEqual(['Bearer expired', 'Bearer acc-2']);
      const s = useAuthStore.getState();
      expect(s.refreshToken).toBe('T10');
      expect(s.accessToken).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });
});

describe('a request made while nobody is signed in', () => {
  /** `GET /patients/:id` that answers 401 once `release()` has run; every send is recorded. */
  function held401(seen: Array<string | null>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      mock.get(`${API}/patients/:id`, async ({ request }) => {
        seen.push(request.headers.get('Authorization'));
        if (seen.length > 1) return HttpResponse.json(patient);
        await gate;
        return HttpResponse.json({ status: 401 }, { status: 401 });
      }),
    );
    return release;
  }

  function countRefreshes() {
    const refreshes = { count: 0 };
    server.use(
      mock.post(`${API}/auth/refresh`, () => {
        refreshes.count += 1;
        return HttpResponse.json(tokens('x', 'y'));
      }),
    );
    return refreshes;
  }

  it.each([
    ['another user', () => tokens('acc-admin', 'A1', admin)],
    ['the doctor', () => tokens('acc-doc', 'D1', doctor)],
  ])('is not sent again when %s signs in before its answer', async (_who, session) => {
    const seen: Array<string | null> = [];
    const release = held401(seen);
    const refreshes = countRefreshes();

    const request = patientsApi.get(patient.id);
    await expect.poll(() => seen.length).toBe(1);
    useAuthStore.getState().setSession(session());
    release();

    await expect(request).rejects.toBeInstanceOf(SessionExpiredError);

    expect(seen).toEqual([null]);
    expect(refreshes.count).toBe(0);
    const s = useAuthStore.getState();
    expect(s.accessToken).toBe(session().accessToken);
    expect(s.refreshToken).toBe(session().refreshToken);
  });

  it('is refused the same way when nobody signs in', async () => {
    const seen: Array<string | null> = [];
    const release = held401(seen);
    const refreshes = countRefreshes();

    const request = patientsApi.get(patient.id);
    await expect.poll(() => seen.length).toBe(1);
    release();

    await expect(request).rejects.toBeInstanceOf(SessionExpiredError);
    expect(seen).toEqual([null]);
    expect(refreshes.count).toBe(0);
  });
});

describe('a request made when only a refresh token is known', () => {
  it('is renewed and sent again after its 401, as before', async () => {
    useAuthStore.getState().setSession(tokens('old', 'R0'));
    useAuthStore.setState({ accessToken: null });
    const seen: Array<string | null> = [];
    let refreshes = 0;
    server.use(
      mock.get(`${API}/patients/:id`, ({ request }) => {
        seen.push(request.headers.get('Authorization'));
        return seen.length === 1
          ? HttpResponse.json({ status: 401 }, { status: 401 })
          : HttpResponse.json(patient);
      }),
      mock.post(`${API}/auth/refresh`, () => {
        refreshes += 1;
        return HttpResponse.json(tokens(`acc-${refreshes}`, `R${refreshes}`));
      }),
    );

    await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);

    expect(seen).toEqual(['Bearer acc-1', 'Bearer acc-2']);
    expect(refreshes).toBe(2);
  });
});

describe('a request made as one user', () => {
  /** Another user takes over this tab: the first one logs out and an admin signs in. */
  function adminTakesOver() {
    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('acc-admin', 'A1', admin));
  }

  /** `GET /patients/:id`, answered once `release()` has run with `answer`. */
  function slowPatient(answer: () => Response, seen: string[]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      mock.get(`${API}/patients/:id`, async ({ request }) => {
        seen.push(request.headers.get('Authorization') ?? '');
        if (seen.length > 1) return HttpResponse.json(patient);
        await gate;
        return answer();
      }),
    );
    return release;
  }

  it.each([
    ['an expired token', () => HttpResponse.json({ status: 401 }, { status: 401 })],
    ['a locked account', () => sessionRevoked()],
  ])('is not replayed as the new user after %s', async (_case, answer) => {
    useAuthStore.getState().setSession(tokens('acc-doc', 'D1'));
    const seen: string[] = [];
    const release = slowPatient(answer, seen);
    let refreshes = 0;
    server.use(
      mock.post(`${API}/auth/refresh`, () => {
        refreshes += 1;
        return HttpResponse.json(tokens('x', 'y'));
      }),
    );

    const request = patientsApi.get(patient.id);
    await expect.poll(() => seen.length).toBe(1);
    adminTakesOver();
    release();

    await expect(request).rejects.toBeInstanceOf(SessionExpiredError);

    expect(seen).toEqual(['Bearer acc-doc']);
    expect(refreshes).toBe(0);
    const s = useAuthStore.getState();
    expect(s.refreshToken).toBe('A1');
    expect(s.accessToken).toBe('acc-admin');
    expect(s.sessionRevoked).toBe(false);
  });

  it('does not send the new user to the password page', async () => {
    useAuthStore.getState().setSession(tokens('acc-doc', 'D1'));
    const seen: string[] = [];
    const release = slowPatient(
      () =>
        HttpResponse.json(
          { type: 'https://medimg.dev/problems/password-change-required', status: 403 },
          { status: 403 },
        ),
      seen,
    );

    const request = patientsApi.get(patient.id);
    await expect.poll(() => seen.length).toBe(1);
    adminTakesOver();
    const stored = localStorage.getItem(AUTH_STORAGE_KEY);
    release();

    await expect(request).rejects.toMatchObject({ response: { status: 403 } });

    expect(useAuthStore.getState().user).toEqual(admin);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(stored);
  });

  it('is still replayed when the same user signed in again meanwhile', async () => {
    useAuthStore.getState().setSession(tokens('acc-doc', 'D1'));
    const seen: string[] = [];
    const release = slowPatient(() => HttpResponse.json({ status: 401 }, { status: 401 }), seen);

    const request = patientsApi.get(patient.id);
    await expect.poll(() => seen.length).toBe(1);
    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('acc-doc-2', 'D2'));
    release();

    await expect(request).resolves.toEqual(patient);

    expect(seen).toEqual(['Bearer acc-doc', 'Bearer acc-doc-2']);
  });

  it('is not sent as the new user while its refresh waits for the lock', async () => {
    let open!: () => void;
    let waiting = 0;
    const gate = new Promise<void>((resolve) => (open = resolve));
    Object.defineProperty(navigator, 'locks', {
      value: {
        request: (_n: string, _o: unknown, task: () => Promise<unknown>) => {
          waiting += 1;
          return gate.then(task);
        },
      },
      configurable: true,
    });
    try {
      useAuthStore.getState().setSession(tokens('acc-doc', 'D1'));
      useAuthStore.setState({ accessToken: null });
      let sent = 0;
      let refreshes = 0;
      server.use(
        mock.get(`${API}/patients/:id`, () => {
          sent += 1;
          return HttpResponse.json(patient);
        }),
        mock.post(`${API}/auth/refresh`, () => {
          refreshes += 1;
          return HttpResponse.json(tokens('x', 'y'));
        }),
      );

      const request = patientsApi.get(patient.id);
      await expect.poll(() => waiting).toBe(1);
      adminTakesOver();
      open();

      await expect(request).rejects.toBeInstanceOf(SessionExpiredError);

      expect(sent).toBe(0);
      expect(refreshes).toBe(0);
      expect(useAuthStore.getState().refreshToken).toBe('A1');
      expect(useAuthStore.getState().accessToken).toBe('acc-admin');
    } finally {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });
});

describe('http client auth', () => {
  it('attaches the access token as a Bearer header', async () => {
    useAuthStore.getState().setSession(tokens('good', 'r1'));
    const seen: string[] = [];
    server.use(protectedPatient('good', seen));

    await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);
    expect(seen).toEqual(['Bearer good']);
  });

  it('refreshes once for concurrent 401s (single-flight) and replays every request', async () => {
    useAuthStore.getState().setSession(tokens('expired', 'r1'));
    let refreshCalls = 0;
    const refreshBodies: unknown[] = [];
    server.use(
      protectedPatient('fresh'),
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        refreshCalls += 1;
        refreshBodies.push(await request.json());
        await delay(50);
        return HttpResponse.json(tokens('fresh', 'r2'));
      }),
    );

    const results = await Promise.all([
      patientsApi.get(patient.id),
      patientsApi.get(patient.id),
      patientsApi.get(patient.id),
    ]);

    expect(results).toEqual([patient, patient, patient]);
    expect(refreshCalls).toBe(1);
    expect(refreshBodies).toEqual([
      { refreshToken: 'r1', recoveryHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string },
    ]);
    expect(useAuthStore.getState().accessToken).toBe('fresh');
    expect(useAuthStore.getState().refreshToken).toBe('r2');
  });

  it('logs out when the refresh is rejected', async () => {
    useAuthStore.getState().setSession(tokens('expired', 'revoked'));
    server.use(
      protectedPatient('never'),
      mock.post(`${API}/auth/refresh`, () =>
        HttpResponse.json(
          { title: 'Unauthorized', status: 401, detail: 'Refresh token revoked' },
          { status: 401 },
        ),
      ),
    );

    const outcomes = await Promise.allSettled([
      patientsApi.get(patient.id),
      patientsApi.get(patient.id),
    ]);

    for (const o of outcomes) {
      expect(o.status).toBe('rejected');
      if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(SessionExpiredError);
    }
    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(s.sessionExpired).toBe(true);
  });

  it('ends the session without a refresh when the server revoked it (account locked)', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'r1'));
    let refreshCalls = 0;
    server.use(
      mock.get(`${API}/patients/:id`, () => sessionRevoked()),
      mock.post(`${API}/auth/refresh`, () => {
        refreshCalls += 1;
        return HttpResponse.json(tokens('fresh', 'r2'));
      }),
    );

    const outcomes = await Promise.allSettled([
      patientsApi.get(patient.id),
      patientsApi.get(patient.id),
    ]);

    for (const o of outcomes) {
      expect(o.status).toBe('rejected');
      if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(SessionExpiredError);
    }
    expect(refreshCalls).toBe(0);
    const s = useAuthStore.getState();
    expect(s.user).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(s.sessionRevoked).toBe(true);
    expect(s.sessionExpired).toBe(false);
  });

  it('keeps a newer session when an older one is answered session-revoked', async () => {
    useAuthStore.getState().setSession(tokens('old', 'r1'));
    const seen: string[] = [];
    server.use(
      mock.get(`${API}/patients/:id`, ({ request }) => {
        const auth = request.headers.get('Authorization') ?? '';
        seen.push(auth);
        if (auth === 'Bearer new') return HttpResponse.json(patient);
        // Someone else signed in on this browser while the request was in flight.
        useAuthStore.getState().setSession(tokens('new', 'r-new'));
        return sessionRevoked();
      }),
    );

    await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);
    expect(seen).toEqual(['Bearer old', 'Bearer new']);
    expect(useAuthStore.getState().accessToken).toBe('new');
    expect(useAuthStore.getState().sessionRevoked).toBe(false);
  });

  it('after a reload (refresh token only) renews before the first call, no 401 round-trip', async () => {
    useAuthStore.setState({ accessToken: null, refreshToken: 'r1', user: tokens('x', 'r1').user });
    const seen: string[] = [];
    let refreshCalls = 0;
    server.use(
      protectedPatient('fresh', seen),
      mock.post(`${API}/auth/refresh`, () => {
        refreshCalls += 1;
        return HttpResponse.json(tokens('fresh', 'r2'));
      }),
    );

    await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);
    expect(refreshCalls).toBe(1);
    expect(seen).toEqual(['Bearer fresh']);
  });

  it('sends login without a stale Authorization header', async () => {
    useAuthStore.setState({ accessToken: 'stale', refreshToken: null, user: null });
    let auth: string | null = 'unset';
    server.use(
      mock.post(`${API}/auth/login`, ({ request }) => {
        auth = request.headers.get('Authorization');
        return HttpResponse.json(tokens('a', 'b'));
      }),
    );

    await authApi.login({ username: 'doctor', password: 'x' });
    expect(auth).toBeNull();
  });

  it('logout needs no access token: no refresh, no Authorization header', async () => {
    useAuthStore.setState({
      accessToken: 'expired',
      refreshToken: 'r1',
      user: tokens('x', 'r1').user,
    });
    let refreshCalls = 0;
    let seen: { auth: string | null; body: unknown } | null = null;
    server.use(
      mock.post(`${API}/auth/refresh`, () => {
        refreshCalls += 1;
        return HttpResponse.json(tokens('fresh', 'r2'));
      }),
      mock.post(`${API}/auth/logout`, async ({ request }) => {
        seen = { auth: request.headers.get('Authorization'), body: await request.json() };
        return new HttpResponse(null, { status: 204 });
      }),
    );

    await authApi.logout('r1');
    expect(seen).toEqual({ auth: null, body: { refreshToken: 'r1' } });
    expect(refreshCalls).toBe(0);
  });

  it('does not try to refresh when the login itself returns 401', async () => {
    let refreshCalls = 0;
    server.use(
      mock.post(`${API}/auth/login`, () =>
        HttpResponse.json(
          { title: 'Unauthorized', status: 401, detail: 'Bad credentials' },
          { status: 401 },
        ),
      ),
      mock.post(`${API}/auth/refresh`, () => {
        refreshCalls += 1;
        return HttpResponse.json(tokens('a', 'b'));
      }),
    );

    await expect(authApi.login({ username: 'doctor', password: 'nope' })).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(refreshCalls).toBe(0);
  });
});

describe('a refresh the spacing holds back', () => {
  const NOW = Date.parse('2026-03-01T09:00:00Z');

  /** Two sends of token `T0` have had no reply, the last one just now. */
  function twoUnconfirmedSends({ reloaded = false } = {}) {
    useAuthStore.getState().setSession(tokens('expired', 'T0'));
    // Written before the record: a store write puts the whole persisted part back.
    if (reloaded) useAuthStore.setState({ accessToken: null });
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        state: {
          refreshToken: 'T0',
          user: doctor,
          pendingRefresh: {
            refreshToken: 'T0',
            secrets: ['a'.repeat(43), 'b'.repeat(43)],
            lastSentAt: NOW,
          },
        },
        version: 1,
      }),
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  }

  function serveRefreshes() {
    const bodies: unknown[] = [];
    server.use(
      mock.post(`${API}/auth/refresh`, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(tokens('fresh', 'T1'));
      }),
    );
    return bodies;
  }

  afterEach(() => vi.useRealTimers());

  it('sends no request without a token after a reload, and keeps the session', async () => {
    twoUnconfirmedSends({ reloaded: true });
    const seen: string[] = [];
    server.use(protectedPatient('fresh', seen));
    const refreshes = serveRefreshes();

    await expect(patientsApi.get(patient.id)).rejects.toBeInstanceOf(RefreshDeferredError);

    expect(seen).toEqual([]);
    expect(refreshes).toEqual([]);
    const s = useAuthStore.getState();
    expect(s.refreshToken).toBe('T0');
    expect(s.sessionExpired).toBe(false);
  });

  it('rejects the request with the same error when its 401 starts the refresh', async () => {
    twoUnconfirmedSends();
    const seen: string[] = [];
    server.use(protectedPatient('fresh', seen));
    const refreshes = serveRefreshes();

    await expect(patientsApi.get(patient.id)).rejects.toBeInstanceOf(RefreshDeferredError);

    expect(seen).toEqual(['Bearer expired']);
    expect(refreshes).toEqual([]);
    expect(useAuthStore.getState().refreshToken).toBe('T0');
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  it('is answered once the gap has passed, with every secret of the list', async () => {
    twoUnconfirmedSends({ reloaded: true });
    server.use(protectedPatient('fresh'));
    const refreshes = serveRefreshes();

    await expect(patientsApi.get(patient.id)).rejects.toBeInstanceOf(RefreshDeferredError);
    vi.setSystemTime(NOW + 2000);
    await expect(patientsApi.get(patient.id)).resolves.toEqual(patient);

    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]).toMatchObject({
      refreshToken: 'T0',
      recoverySecrets: ['a'.repeat(43), 'b'.repeat(43)],
    });
  });
});

describe('the language of server messages', () => {
  it('asks for English on a protected request and on a sign-in', async () => {
    useAuthStore.setState({ accessToken: 'a', refreshToken: 'r', user: tokens('a', 'r').user });
    const seen: Array<string | null> = [];
    server.use(
      mock.get(`${API}/patients/:id`, ({ request }) => {
        seen.push(request.headers.get('Accept-Language'));
        return HttpResponse.json(patient);
      }),
      mock.post(`${API}/auth/login`, ({ request }) => {
        seen.push(request.headers.get('Accept-Language'));
        return HttpResponse.json(tokens('a', 'b'));
      }),
    );

    await patientsApi.get(patient.id);
    await authApi.login({ username: 'doctor', password: 'x' });
    expect(seen).toEqual(['en', 'en']);
  });
});

describe('a refresh that fails after the user of the request has gone', () => {
  const FAILURES = {
    'a server error': () => HttpResponse.json({ status: 503 }, { status: 503 }),
    'no connection': () => HttpResponse.error(),
  } as const;

  const CHANGES = {
    'the user signs out': () => useAuthStore.getState().clear(),
    'another user signs in': () => useAuthStore.getState().setSession(tokens('b', 'rb', admin)),
  } as const;

  for (const [failure, answer] of Object.entries(FAILURES)) {
    for (const [change, run] of Object.entries(CHANGES)) {
      it(`ends as a session that is over for that request when ${change} and the refresh meets ${failure}`, async () => {
        useAuthStore.setState({ accessToken: 'old', refreshToken: 'r1', user: doctor });
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        server.use(
          protectedPatient('fresh'),
          mock.post(`${API}/auth/refresh`, async () => {
            await held;
            return answer();
          }),
        );

        const request = patientsApi.get(patient.id).catch((e: unknown) => e);
        await new Promise((r) => setTimeout(r, 50));
        run();
        release();
        const error = await request;

        expect(error).toBeInstanceOf(SessionExpiredError);
        expect((error as SessionExpiredError).session.userId).toBe(doctor.id);
        expect(isFromFormerUser(error)).toBe(true);
      });
    }
  }
});
