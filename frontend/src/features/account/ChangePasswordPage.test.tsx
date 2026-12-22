import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { useState, type ReactElement } from 'react';
import { Outlet, createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/AppProviders';
import { AUTH_STORAGE_KEY, setUserChangedHandler, useAuthStore } from '@/features/auth/authStore';
import { RequireAuth } from '@/features/auth/RequireAuth';
import i18n from '@/i18n';
import { admin, doctor, tokens } from '@/test/fixtures';
import { createTestQueryClient, LocationProbe } from '@/test/render';
import { API, server } from '@/test/server';
import { changeUser, quiet, recordRequests, renewTokens } from '@/test/userChange';
import ChangePasswordPage from './ChangePasswordPage';

const NEW_PASSWORD = 'Sunrise2026x';

/** The page and a button that takes it away while the app stays. */
function PageThenAway() {
  const [shown, setShown] = useState(true);
  return (
    <>
      {shown && <ChangePasswordPage />}
      <button onClick={() => setShown(false)}>Leave the page</button>
    </>
  );
}

/** The real guard around the page, as in the router: every other path shows its location. */
function renderAt(path: string, state?: unknown, page: ReactElement = <ChangePasswordPage />) {
  const router = createMemoryRouter(
    [
      { path: '/login', element: <div>login page</div> },
      {
        path: '/',
        element: (
          <RequireAuth>
            <Outlet />
          </RequireAuth>
        ),
        children: [
          { path: 'account/password', element: page },
          { path: '*', element: <LocationProbe /> },
        ],
      },
    ],
    { initialEntries: [state === undefined ? path : { pathname: path, state }] },
  );
  render(
    <AppProviders queryClient={createTestQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}

/** `POST /me/password` answering `status` (204 by default), recording the bodies. */
function passwordEndpoint(
  answer: () => Response | Promise<Response> = () => new HttpResponse(null, { status: 204 }),
) {
  const bodies: unknown[] = [];
  server.use(
    mock.post(`${API}/me/password`, async ({ request }) => {
      bodies.push(await request.json());
      return answer();
    }),
  );
  return bodies;
}

function refreshEndpoint(user = doctor) {
  const calls: unknown[] = [];
  server.use(
    mock.post(`${API}/auth/refresh`, async ({ request }) => {
      calls.push(await request.json());
      return HttpResponse.json(
        tokens('acc-2', 'ref-2', { ...user, passwordChangeRequired: false }),
      );
    }),
  );
  return calls;
}

async function fill(current: string, next: string, confirm = next) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Current password'), current);
  await user.type(screen.getByLabelText('New password'), next);
  await user.type(screen.getByLabelText('Repeat the new password'), confirm);
  return user;
}

/** A 422 ProblemDetail of type `https://medimg.dev/problems/<slug>`, as core-service sends it. */
function problem422(slug: string, detail: string, extensions: Record<string, unknown> = {}) {
  return HttpResponse.json(
    {
      type: `https://medimg.dev/problems/${slug}`,
      title: 'Unprocessable Entity',
      status: 422,
      detail,
      instance: '/api/v1/me/password',
      ...extensions,
    },
    { status: 422 },
  );
}

/** The form item (label, input and its messages) of the field labelled `label`. */
function formItemOf(label: string): HTMLElement {
  const item = screen.getByLabelText(label).closest<HTMLElement>('.ant-form-item');
  if (!item) throw new Error(`no form item for ${label}`);
  return item;
}

function signIn(passwordChangeRequired: boolean) {
  useAuthStore.getState().setSession(tokens('acc', 'ref', { ...doctor, passwordChangeRequired }));
}

describe('ChangePasswordPage', () => {
  afterEach(() => setUserChangedHandler(null));

  it('changes the password, renews the session and stays on the page', async () => {
    signIn(false);
    const bodies = passwordEndpoint();
    const refreshes = refreshEndpoint();
    const router = renderAt('/account/password');

    expect(screen.getByRole('heading', { name: /Change password/ })).toBeInTheDocument();
    const user = await fill('Demo@12345', NEW_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(await screen.findByText('Password changed')).toBeInTheDocument();
    expect(bodies).toEqual([{ currentPassword: 'Demo@12345', newPassword: NEW_PASSWORD }]);
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]).toMatchObject({ refreshToken: 'ref' });
    expect(useAuthStore.getState().accessToken).toBe('acc-2');
    expect(router.state.location.pathname).toBe('/account/password');
    // The form is emptied: nothing stays in the fields.
    expect(screen.getByLabelText('New password')).toHaveValue('');
  });

  it('checks the policy before sending: length, letters and digits, username, current password, repeat', async () => {
    signIn(false);
    const bodies = passwordEndpoint();
    renderAt('/account/password');
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Current password'), 'Demo@12345');
    const next = screen.getByLabelText('New password');
    await user.type(next, 'short1');
    expect(await screen.findByText('Use at least 10 characters')).toBeInTheDocument();

    await user.clear(next);
    await user.type(next, 'onlyletters');
    expect(await screen.findByText('Add at least one digit')).toBeInTheDocument();

    await user.clear(next);
    await user.type(next, '1234567890');
    expect(await screen.findByText('Add at least one letter')).toBeInTheDocument();

    await user.clear(next);
    await user.type(next, 'myDOCTOR2026');
    expect(await screen.findByText('Must not contain your username')).toBeInTheDocument();

    await user.clear(next);
    await user.type(next, 'Demo@12345');
    expect(await screen.findByText('Must differ from the current password')).toBeInTheDocument();

    // 25 characters but 73 bytes in UTF-8: over BCrypt's limit.
    await user.clear(next);
    await user.click(next);
    await user.paste(`${'ậ'.repeat(24)}1`);
    expect(
      await within(formItemOf('New password')).findByText(
        'Too long: at most 72 bytes (accented letters and emoji count 2 to 4)',
      ),
    ).toBeInTheDocument();

    await user.clear(next);
    await user.type(next, NEW_PASSWORD);
    await user.type(screen.getByLabelText('Repeat the new password'), `${NEW_PASSWORD}!`);
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('The two passwords differ')).toBeInTheDocument();
    expect(bodies).toEqual([]);
  });

  it('re-checks "differs from current" when the current password is edited afterwards', async () => {
    signIn(false);
    passwordEndpoint();
    renderAt('/account/password');
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('New password'), NEW_PASSWORD);
    await user.type(screen.getByLabelText('Current password'), NEW_PASSWORD);
    expect(await screen.findByText('Must differ from the current password')).toBeInTheDocument();
  });

  it('shows a wrong current password (422) on its field and keeps the session', async () => {
    signIn(false);
    passwordEndpoint(() => problem422('wrong-current-password', 'The current password is wrong'));
    renderAt('/account/password');
    const user = await fill('wrong-password', NEW_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(
      await within(formItemOf('Current password')).findByText(
        'The current password is not correct',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('The current password is wrong')).not.toBeInTheDocument();
    expect(useAuthStore.getState().accessToken).toBe('acc');
    expect(screen.queryByText('login page')).not.toBeInTheDocument();
  });

  it('shows the rules the server refused (422 password-policy) on the new password', async () => {
    signIn(false);
    passwordEndpoint(() =>
      problem422('password-policy', 'The new password does not meet the policy', {
        violations: ['NO_DIGIT', 'SAME_AS_CURRENT', 'SOMETHING_NEW'],
      }),
    );
    renderAt('/account/password');
    const user = await fill('Demo@12345', NEW_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    const field = formItemOf('New password');
    expect(await within(field).findByText('Add at least one digit')).toBeInTheDocument();
    expect(within(field).getByText('Must differ from the current password')).toBeInTheDocument();
    // Not mistaken for a wrong current password, and not repeated above the form.
    expect(screen.queryByText('The current password is not correct')).not.toBeInTheDocument();
    expect(screen.queryByText('The new password does not meet the policy')).not.toBeInTheDocument();
  });

  it('shows a 422 it cannot place on a field above the form', async () => {
    signIn(false);
    passwordEndpoint(() => problem422('account-busy', 'Try again in a minute'));
    renderAt('/account/password');
    const user = await fill('Demo@12345', NEW_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(await screen.findByText('Try again in a minute')).toBeInTheDocument();
    expect(screen.queryByText('The current password is not correct')).not.toBeInTheDocument();
  });

  it('shows a policy refusal without any known rule above the form', async () => {
    signIn(false);
    passwordEndpoint(() =>
      problem422('password-policy', 'The new password is too common', {
        violations: ['TOO_COMMON'],
      }),
    );
    renderAt('/account/password');
    const user = await fill('Demo@12345', NEW_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(await screen.findByText('The new password is too common')).toBeInTheDocument();
  });

  it('puts server field errors on their field', async () => {
    signIn(false);
    passwordEndpoint(() =>
      HttpResponse.json(
        {
          status: 400,
          detail: 'Validation failed',
          errors: [{ field: 'newPassword', message: 'must not be a common password' }],
        },
        { status: 400 },
      ),
    );
    renderAt('/account/password');
    const user = await fill('Demo@12345', NEW_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(await screen.findByText(i18n.t('errors.field'))).toBeInTheDocument();
    expect(screen.getByText('must not be a common password')).toHaveAttribute('lang', 'en');
    // The sentence is above the form, in the alert; the field holds only the short line.
    const sentence = screen.getByText('must not be a common password');
    expect(sentence.closest('.problem-alert')).not.toBeNull();
    expect(sentence.closest('.ant-form-item')).toBeNull();
  });

  it('shows other failures above the form', async () => {
    signIn(false);
    passwordEndpoint(() =>
      HttpResponse.json(
        { status: 500, title: 'Internal error', detail: 'Database down' },
        { status: 500 },
      ),
    );
    renderAt('/account/password');
    const user = await fill('Demo@12345', NEW_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(await screen.findByText(i18n.t('errors.server', { status: 500 }))).toBeInTheDocument();
    expect(screen.getByText('Database down')).toHaveAttribute('lang', 'en');
  });

  it('disables the form while the change is in flight (no double submit)', async () => {
    signIn(false);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bodies = passwordEndpoint(async () => {
      await gate;
      return new HttpResponse(null, { status: 204 });
    });
    refreshEndpoint();
    renderAt('/account/password');
    const user = await fill('Demo@12345', NEW_PASSWORD);
    const submit = screen.getByRole('button', { name: 'Change password' });
    await user.click(submit);

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(screen.getByLabelText('New password')).toBeDisabled();
    await user.click(submit);
    release();
    expect(await screen.findByText('Password changed')).toBeInTheDocument();
    expect(bodies).toHaveLength(1);
  });

  describe.each([
    ['voluntary change', false],
    ['forced change', true],
  ])('throttled (429), %s', (_name, forced) => {
    const SERVER_DETAIL = 'Too many attempts. Try again later.';
    const body = {
      type: 'https://medimg.dev/problems/too-many-attempts',
      title: 'Too many attempts',
      status: 429,
      detail: SERVER_DETAIL,
    };

    /** Submits wrong current passwords (generated at run time) and returns the throttle alert. */
    async function submitThrottled(answer: () => Response) {
      signIn(forced);
      const bodies = passwordEndpoint(answer);
      const router = renderAt('/account/password');
      const user = await fill(`Cur-${crypto.randomUUID()}`, NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));
      const alert = await screen.findByText(/Too many wrong current passwords/);
      return { alert: alert.closest('[role="alert"]') as HTMLElement, bodies, router };
    }

    it('tells the wait in minutes from the body, hides the server detail, keeps the session', async () => {
      const { alert, bodies, router } = await submitThrottled(() =>
        HttpResponse.json({ ...body, retryAfterSeconds: 900 }, { status: 429 }),
      );
      expect(alert).toHaveTextContent('Too many wrong current passwords. Try again in 15 min.');
      // Not colour alone: the error alert carries an icon.
      expect(alert.querySelector('.ant-alert-icon')).toBeInTheDocument();
      expect(screen.queryByText(SERVER_DETAIL)).not.toBeInTheDocument();
      expect(bodies).toHaveLength(1);
      expect(useAuthStore.getState().accessToken).toBe('acc');
      expect(router.state.location.pathname).toBe('/account/password');
      expect(screen.queryByText('login page')).not.toBeInTheDocument();
    });

    it('uses the Retry-After header when the body has no number', async () => {
      const { alert } = await submitThrottled(() =>
        HttpResponse.json(body, { status: 429, headers: { 'Retry-After': '120' } }),
      );
      expect(alert).toHaveTextContent('Try again in 2 min.');
    });

    it('says to wait a few minutes when there is no number at all', async () => {
      const { alert } = await submitThrottled(
        () => new HttpResponse('Too Many Requests', { status: 429 }),
      );
      expect(alert).toHaveTextContent(
        'Too many wrong current passwords. Please wait a few minutes and try again.',
      );
    });
  });

  describe('forced change (temporary password)', () => {
    it('keeps every route on the password page, then returns to the requested page', async () => {
      signIn(true);
      passwordEndpoint();
      refreshEndpoint();
      const router = renderAt('/cases?q=x');

      expect(
        await screen.findByRole('heading', { name: /Choose a new password/ }),
      ).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/account/password');
      expect(screen.getByText(/You signed in with a temporary password/)).toBeInTheDocument();

      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));

      expect(await screen.findByTestId('location')).toHaveTextContent('/cases?q=x');
      expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(false);
    });

    it.each([
      ['the same user', doctor.id, '/cases?q=x'],
      ['another user', 'someone-else', '/dashboard'],
    ])('returns to the requested page only for %s', async (_who, owner, expected) => {
      signIn(true);
      passwordEndpoint();
      refreshEndpoint();
      renderAt('/account/password', { from: '/cases?q=x', user: owner });

      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));
      expect(await screen.findByTestId('location')).toHaveTextContent(expected);
    });

    it('lands on the dashboard when no page was requested', async () => {
      signIn(true);
      passwordEndpoint();
      refreshEndpoint();
      renderAt('/account/password');

      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));
      expect(await screen.findByTestId('location')).toHaveTextContent('/dashboard');
    });

    it('stays forced when the change fails', async () => {
      signIn(true);
      passwordEndpoint(() => problem422('wrong-current-password', 'wrong'));
      const router = renderAt('/dashboard');
      const user = await fill('bad', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));

      expect(await screen.findByText('The current password is not correct')).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/account/password');
      expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(true);
    });

    it("leaves another user's stored session alone when the renewal after the change is refused", async () => {
      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      signIn(true);
      passwordEndpoint();
      const stored = JSON.stringify({
        state: { refreshToken: 'T9', user: admin, pendingRefresh: null },
        version: 1,
      });
      server.use(
        mock.post(`${API}/auth/refresh`, () => {
          localStorage.setItem(AUTH_STORAGE_KEY, stored);
          return HttpResponse.json(
            { status: 401, detail: 'Refresh token revoked' },
            { status: 401 },
          );
        }),
      );
      renderAt('/account/password');
      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));

      await waitFor(() => expect(userChanged).toHaveBeenCalled());
      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(stored);
      expect(useAuthStore.getState().passwordChangedSignIn).toBe(false);
    });

    it('renews with a session another tab stored when the first renewal is refused', async () => {
      signIn(true);
      passwordEndpoint();
      const sent: string[] = [];
      server.use(
        mock.post(`${API}/auth/refresh`, async ({ request }) => {
          sent.push(((await request.json()) as { refreshToken: string }).refreshToken);
          if (sent.length === 1) {
            localStorage.setItem(
              AUTH_STORAGE_KEY,
              JSON.stringify({
                state: {
                  refreshToken: 'T9',
                  user: { ...doctor, passwordChangeRequired: true },
                  pendingRefresh: null,
                },
                version: 1,
              }),
            );
            return HttpResponse.json(
              { status: 401, detail: 'Refresh token revoked' },
              { status: 401 },
            );
          }
          return HttpResponse.json(
            tokens('acc-2', 'ref-2', { ...doctor, passwordChangeRequired: false }),
          );
        }),
      );
      const router = renderAt('/account/password');
      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));

      expect(await screen.findByText('Password changed')).toBeInTheDocument();
      expect(sent).toEqual(['ref', 'T9']);
      expect(router.state.location.pathname).not.toBe('/login');
      expect(useAuthStore.getState().passwordChangedSignIn).toBe(false);
    });

    it('changes nothing for the next user when the change is answered after the user changed', async () => {
      signIn(true);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      passwordEndpoint(async () => {
        await held;
        return new HttpResponse(null, { status: 204 });
      });
      refreshEndpoint();
      const rec = recordRequests();
      const router = renderAt('/account/password');
      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));
      await waitFor(() => expect(rec.all.some((r) => r.path.endsWith('/me/password'))).toBe(true));

      changeUser({ ...admin, passwordChangeRequired: true });
      await quiet();
      const from = rec.all.length;
      release();
      await quiet();
      rec.stop();

      expect(rec.since(from)).toEqual([]);
      expect(screen.queryByText('Password changed')).not.toBeInTheDocument();
      expect(document.querySelector('.ant-message-notice')).toBeNull();
      expect(router.state.location.pathname).toBe('/account/password');
      expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(true);
    });

    it('changes nothing for the next user when the renewal is answered after the user changed', async () => {
      signIn(true);
      passwordEndpoint();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const rec = recordRequests();
      server.use(
        mock.post(`${API}/auth/refresh`, async () => {
          await held;
          return HttpResponse.json(
            tokens('acc-2', 'ref-2', { ...doctor, passwordChangeRequired: false }),
          );
        }),
      );
      const router = renderAt('/account/password');
      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));
      await waitFor(() => expect(rec.all.some((r) => r.path.endsWith('/auth/refresh'))).toBe(true));

      changeUser({ ...admin, passwordChangeRequired: true });
      await quiet();
      const from = rec.all.length;
      release();
      await quiet();
      rec.stop();

      // The session the late renewal made for the first user is ended on the server: the only request.
      expect(rec.since(from).map((r) => `${r.method} ${r.path}`)).toEqual([
        'POST /api/v1/auth/logout',
      ]);
      expect(screen.queryByText('Password changed')).not.toBeInTheDocument();
      expect(document.querySelector('.ant-message-notice')).toBeNull();
      expect(router.state.location.pathname).toBe('/account/password');
      expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(true);
    });

    it.each([
      ['a server error', () => new HttpResponse(null, { status: 503 })],
      ['a network error', () => HttpResponse.error()],
    ])(
      'changes nothing for the next user when the renewal fails with %s after the user changed',
      async (_how, fail) => {
        signIn(true);
        passwordEndpoint();
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const rec = recordRequests();
        server.use(
          mock.post(`${API}/auth/refresh`, async () => {
            await held;
            return fail();
          }),
        );
        const router = renderAt('/account/password');
        const user = await fill('Temp-Pass-123', NEW_PASSWORD);
        await user.click(screen.getByRole('button', { name: 'Change password' }));
        await waitFor(() =>
          expect(rec.all.some((r) => r.path.endsWith('/auth/refresh'))).toBe(true),
        );

        changeUser({ ...admin, passwordChangeRequired: true });
        await quiet();
        const from = rec.all.length;
        release();
        await quiet();
        rec.stop();

        expect(rec.since(from)).toEqual([]);
        expect(screen.queryByText('Password changed')).not.toBeInTheDocument();
        expect(document.querySelector('.ant-message-notice')).toBeNull();
        expect(router.state.location.pathname).toBe('/account/password');
        expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(true);
      },
    );

    it('still renews the session when the page was left before the change was answered', async () => {
      signIn(true);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      passwordEndpoint(async () => {
        await held;
        return new HttpResponse(null, { status: 204 });
      });
      const refreshes = refreshEndpoint();
      renderAt('/account/password', undefined, <PageThenAway />);
      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));
      await waitFor(() => expect(screen.getByLabelText('New password')).toBeDisabled());

      await user.click(screen.getByRole('button', { name: 'Leave the page' }));
      release();

      expect(await screen.findByText('Password changed')).toBeInTheDocument();
      expect(refreshes).toHaveLength(1);
      expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(false);
    });

    it('goes on for the same user who gets new tokens while the change is answered', async () => {
      signIn(true);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      passwordEndpoint(async () => {
        await held;
        return new HttpResponse(null, { status: 204 });
      });
      refreshEndpoint();
      renderAt('/account/password');
      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));
      await waitFor(() => expect(screen.getByLabelText('New password')).toBeDisabled());

      renewTokens({ ...doctor, passwordChangeRequired: true });
      release();

      expect(await screen.findByTestId('location')).toHaveTextContent('/dashboard');
      expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(false);
    });

    it('asks to sign in again when the server ended the session with the change', async () => {
      signIn(true);
      passwordEndpoint();
      server.use(
        mock.post(`${API}/auth/refresh`, () =>
          HttpResponse.json({ status: 401, detail: 'Refresh token revoked' }, { status: 401 }),
        ),
      );
      renderAt('/account/password');
      const user = await fill('Temp-Pass-123', NEW_PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Change password' }));

      expect(await screen.findByText('login page')).toBeInTheDocument();
      const state = useAuthStore.getState();
      expect(state.user).toBeNull();
      expect(state.passwordChangedSignIn).toBe(true);
      expect(state.sessionExpired).toBe(false);
    });
  });

  it('lists the policy for assistive technology next to the new password field', () => {
    signIn(false);
    renderAt('/account/password');
    const policy = document.getElementById('password-policy');
    expect(policy).not.toBeNull();
    expect(within(policy as HTMLElement).getByText(/at least 10 characters/)).toBeInTheDocument();
    expect(within(policy as HTMLElement).getByText(/at most 72 bytes/)).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toHaveAttribute(
      'aria-describedby',
      'password-policy',
    );
  });
});
