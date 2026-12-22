import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { Outlet, createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { AppProviders } from '@/app/AppProviders';
import ChangePasswordPage from '@/features/account/ChangePasswordPage';
import i18n, { setLanguage } from '@/i18n';
import { SAFETY_TEXTS } from '@/i18n/glossary';
import { doctor, researcher, tokens } from '@/test/fixtures';
import { chooseLanguage } from '@/test/language';
import {
  createTestQueryClient,
  LocationProbe,
  renderWithProviders,
  sessionProviders,
} from '@/test/render';
import { API, server } from '@/test/server';
import { useAuthStore } from './authStore';
import LoginPage from './LoginPage';
import { RequireAuth } from './RequireAuth';

/** A throw-away password made at run time: tests never carry a password literal. */
const freshPassword = () => `Pw-${crypto.randomUUID()}`;

async function signInWithWrongPassword(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('Username'), 'doctor');
  await user.type(screen.getByLabelText('Password'), freshPassword());
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('LoginPage', () => {
  it('fills a demo account and signs in', async () => {
    const user = userEvent.setup();
    let body: unknown = null;
    server.use(
      mock.post(`${API}/auth/login`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(tokens('acc', 'ref'));
      }),
    );

    renderWithProviders(<LoginPage />, {
      route: '/login',
      extraRoutes: [{ path: '/dashboard', element: <LocationProbe /> }],
    });

    expect(screen.getByText('Research demo only – not for diagnostic use')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /doctor/ }));
    expect(screen.getByLabelText('Username')).toHaveValue('doctor');
    expect(screen.getByLabelText('Password')).toHaveValue('Demo@12345');

    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByTestId('location')).toHaveTextContent('/dashboard');
    expect(body).toEqual({ username: 'doctor', password: 'Demo@12345' });
    expect(useAuthStore.getState().accessToken).toBe('acc');
  });

  it('offers the read-only researcher demo account', async () => {
    const user = userEvent.setup();
    let body: unknown = null;
    server.use(
      mock.post(`${API}/auth/login`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(tokens('acc', 'ref', researcher));
      }),
    );

    renderWithProviders(<LoginPage />, {
      route: '/login',
      extraRoutes: [{ path: '/dashboard', element: <LocationProbe /> }],
    });

    const account = screen.getByRole('button', { name: /researcher/ });
    expect(account).toHaveTextContent('Researcher');
    await user.click(account);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByTestId('location')).toHaveTextContent('/dashboard');
    expect(body).toEqual({ username: 'researcher', password: 'Demo@12345' });
  });

  it('explains why the user is back on the login page after the session expired', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useAuthStore.getState().expire({ refreshToken: 'ref', userId: tokens('acc', 'ref').user.id });

    renderWithProviders(<LoginPage />, { route: '/login' });
    expect(screen.getByText('Your session has expired, please sign in again.')).toBeInTheDocument();
  });

  it('says so when the user signed out in another tab, and not that the session expired', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useAuthStore.getState().signOutElsewhere();

    renderWithProviders(<LoginPage />, { route: '/login' });
    expect(screen.getByText('You signed out in another tab.')).toBeInTheDocument();
    expect(
      screen.queryByText('Your session has expired, please sign in again.'),
    ).not.toBeInTheDocument();
  });

  it('says the session was ended when the server revoked it (account locked)', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useAuthStore.getState().revoke();

    renderWithProviders(<LoginPage />, { route: '/login' });
    expect(
      screen.getByText(
        'Your session was ended. Sign in again; if that fails, contact an administrator.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Your session has expired, please sign in again.'),
    ).not.toBeInTheDocument();
  });

  it('shows the wrong-credentials text from i18n, not the server detail, on a 401', async () => {
    const user = userEvent.setup();
    server.use(
      mock.post(`${API}/auth/login`, () =>
        HttpResponse.json(
          { title: 'Unauthorized', status: 401, detail: 'Invalid username or password' },
          { status: 401 },
        ),
      ),
    );

    renderWithProviders(<LoginPage />, { route: '/login' });
    await signInWithWrongPassword(user);

    expect(await screen.findByText('Wrong username or password.')).toBeInTheDocument();
    expect(screen.getByText('Sign-in failed')).toBeInTheDocument();
    expect(screen.queryByText('Invalid username or password')).not.toBeInTheDocument();
    // Not colour alone: the error alert carries an icon.
    expect(screen.getByRole('alert').querySelector('.ant-alert-icon')).toBeInTheDocument();
    expect(useAuthStore.getState().user).toBeNull();
  });

  it('shows the wrong-credentials text in Vietnamese on a 401', async () => {
    const user = userEvent.setup();
    server.use(
      mock.post(`${API}/auth/login`, () =>
        HttpResponse.json(
          { title: 'Unauthorized', status: 401, detail: 'Invalid username or password' },
          { status: 401 },
        ),
      ),
    );
    await i18n.changeLanguage('vi');
    try {
      renderWithProviders(<LoginPage />, { route: '/login' });
      await user.type(screen.getByLabelText('Tên đăng nhập'), 'doctor');
      await user.type(screen.getByLabelText('Mật khẩu'), freshPassword());
      await user.click(screen.getByRole('button', { name: 'Đăng nhập' }));

      expect(await screen.findByText('Sai tên đăng nhập hoặc mật khẩu.')).toBeInTheDocument();
      expect(screen.queryByText('Invalid username or password')).not.toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  describe('when sign-in is throttled (429)', () => {
    const SERVER_DETAIL = 'Too many attempts. Try again later.';
    const problem = {
      type: '/problems/too-many-attempts',
      title: 'Too many attempts',
      status: 429,
      detail: SERVER_DETAIL,
    };

    it('tells the wait in minutes, rounded up, from the body', async () => {
      const user = userEvent.setup();
      server.use(
        mock.post(`${API}/auth/login`, () =>
          HttpResponse.json(
            { ...problem, retryAfterSeconds: 61 },
            { status: 429, headers: { 'Content-Type': 'application/problem+json' } },
          ),
        ),
      );
      renderWithProviders(<LoginPage />, { route: '/login' });
      await signInWithWrongPassword(user);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Too many sign-in attempts');
      // Not colour alone: the error alert carries an icon.
      expect(alert.querySelector('.ant-alert-icon')).toBeInTheDocument();
      expect(alert).toHaveTextContent('For your security, sign-in is paused. Try again in 2 min.');
      expect(screen.queryByText(SERVER_DETAIL)).not.toBeInTheDocument();
    });

    it('uses the Retry-After header when the body has no number', async () => {
      const user = userEvent.setup();
      server.use(
        mock.post(`${API}/auth/login`, () =>
          HttpResponse.json(problem, { status: 429, headers: { 'Retry-After': '900' } }),
        ),
      );
      renderWithProviders(<LoginPage />, { route: '/login' });
      await signInWithWrongPassword(user);

      expect(await screen.findByRole('alert')).toHaveTextContent('Try again in 15 min.');
    });

    it('says to wait a few minutes when there is no number at all', async () => {
      const user = userEvent.setup();
      server.use(
        mock.post(
          `${API}/auth/login`,
          () => new HttpResponse('Too Many Requests', { status: 429 }),
        ),
      );
      renderWithProviders(<LoginPage />, { route: '/login' });
      await signInWithWrongPassword(user);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        'For your security, sign-in is paused. Please wait a few minutes and try again.',
      );
    });

    it('switches the message with the language and keeps the form usable', async () => {
      const user = userEvent.setup();
      let requests = 0;
      server.use(
        mock.post(`${API}/auth/login`, () => {
          requests += 1;
          return HttpResponse.json({ ...problem, retryAfterSeconds: 900 }, { status: 429 });
        }),
      );
      try {
        renderWithProviders(<LoginPage />, { route: '/login' });
        await signInWithWrongPassword(user);
        expect(await screen.findByRole('alert')).toHaveTextContent('Try again in 15 min.');

        await act(() => i18n.changeLanguage('vi'));
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('Quá nhiều lần đăng nhập');
        expect(alert).toHaveTextContent('Vui lòng thử lại sau 15 phút.');

        expect(screen.getByRole('button', { name: 'Đăng nhập' })).toBeEnabled();
        expect(screen.getByLabelText('Tên đăng nhập')).toBeEnabled();
        expect(requests).toBe(1);
      } finally {
        await i18n.changeLanguage('en');
      }
    });
  });

  it('links to the About page inside the sign-in card, in the chosen language', async () => {
    const user = userEvent.setup();
    renderWithProviders(<LoginPage />, { route: '/login' });

    const link = screen.getByRole('link', { name: 'About MedImg: models and data' });
    expect(link).toHaveAttribute('href', '/about');
    expect(link).not.toHaveAttribute('target');
    expect(link.closest('.login-card')).not.toBeNull();
    expect(link.closest('.ant-card')).not.toBeNull();

    // It comes after the last demo account, and one Tab from there reaches it.
    const demos = screen.getAllByRole('button', { name: /^(doctor|technician|researcher|admin)/ });
    const last = demos[demos.length - 1];
    if (!last) throw new Error('no demo accounts');
    expect(last.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    last.focus();
    await user.tab();
    expect(link).toHaveFocus();

    try {
      await chooseLanguage(user, 'Tiếng Việt');
      expect(
        screen.getByRole('link', { name: 'Giới thiệu MedImg: mô hình và dữ liệu' }),
      ).toHaveAttribute('href', '/about');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('says the password was changed when the session ended with the change', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const session = { refreshToken: 'ref', userId: tokens('acc', 'ref').user.id };
    useAuthStore.getState().expire(session);
    useAuthStore.getState().signOutAfterPasswordChange(session);

    renderWithProviders(<LoginPage />, { route: '/login' });
    expect(
      screen.getByText('Your password was changed. Sign in with the new password.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Your session has expired, please sign in again.'),
    ).not.toBeInTheDocument();
  });

  it('signs in with a temporary password: the session carries the change-required flag', async () => {
    const user = userEvent.setup();
    server.use(
      mock.post(`${API}/auth/login`, () =>
        HttpResponse.json(tokens('acc', 'ref', { ...researcher, passwordChangeRequired: true })),
      ),
    );
    renderWithProviders(<LoginPage />, {
      route: '/login',
      extraRoutes: [{ path: '/dashboard', element: <LocationProbe /> }],
    });
    await user.type(screen.getByLabelText('Username'), 'researcher');
    await user.type(screen.getByLabelText('Password'), 'Temp-Pass-123');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    // The route guard (tested with RequireAuth) then keeps the user on the password page.
    expect(await screen.findByTestId('location')).toHaveTextContent('/dashboard');
    expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(true);
  });
});

describe('the notice on the sign-in page', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each(['ja', 'ko'] as const)(
    'is the agreed short sentence in %s, word for word',
    async (language) => {
      const short = SAFETY_TEXTS.find((entry) => entry.key === 'banner.demo');
      await setLanguage(language);
      renderWithProviders(<LoginPage />, { route: '/login' });

      expect(screen.getByText(short?.[language] ?? '')).toBeInTheDocument();
      expect(
        screen.getByRole('combobox', { name: language === 'ja' ? '言語' : '언어' }),
      ).toBeInTheDocument();
    },
  );
});

/** The sign-in page and the guard as in the app: any other path shows its location. */
function renderApp(entry: string | { pathname: string; state: unknown }) {
  const router = createMemoryRouter(
    [
      { path: '/login', element: <LoginPage /> },
      {
        path: '/',
        element: (
          <RequireAuth>
            <Outlet />
          </RequireAuth>
        ),
        children: [
          { path: 'account/password', element: <ChangePasswordPage /> },
          { path: '*', element: <LocationProbe /> },
        ],
      },
    ],
    { initialEntries: [entry] },
  );
  render(
    <AppProviders {...sessionProviders(createTestQueryClient())}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}

/** The server accepts the sign-in and answers with the session of `user`. */
function signInAs(user: typeof doctor, passwordChangeRequired?: boolean) {
  server.use(
    mock.post(`${API}/auth/login`, () =>
      HttpResponse.json(tokens('acc-in', 'ref-in', { ...user, passwordChangeRequired })),
    ),
  );
}

async function signInFromDemo() {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: /doctor/ }));
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

/** A is signed in on a case page when the server ends the session. */
async function serverEndsSessionOfDoctor() {
  useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  const router = renderApp('/cases/c1');
  await screen.findByTestId('location');
  act(() => {
    useAuthStore.getState().expire({ refreshToken: 'ref', userId: doctor.id });
  });
  await screen.findByRole('button', { name: 'Sign in' });
  return router;
}

describe('LoginPage, the page to return to', () => {
  it('returns the same user to the page the server ended', async () => {
    const router = await serverEndsSessionOfDoctor();
    signInAs(doctor);
    await signInFromDemo();
    await waitFor(() => expect(router.state.location.pathname).toBe('/cases/c1'));
  });

  it('lands another user on the dashboard', async () => {
    const router = await serverEndsSessionOfDoctor();
    signInAs(researcher);
    await signInFromDemo();
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard'));
  });

  it('still says why the session ended, as the notice of the sign-in page', async () => {
    await serverEndsSessionOfDoctor();
    expect(screen.getByText('Your session has expired, please sign in again.')).toBeInTheDocument();
  });

  it('honours a link opened before anyone signed in', async () => {
    const router = renderApp('/cases/c1');
    await screen.findByRole('button', { name: 'Sign in' });
    signInAs(researcher);
    await signInFromDemo();
    await waitFor(() => expect(router.state.location.pathname).toBe('/cases/c1'));
  });

  it('lands everyone on the dashboard after a sign-out the user made', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    const router = renderApp('/cases/c1');
    await screen.findByTestId('location');
    act(() => useAuthStore.getState().clear());
    await act(() => router.navigate('/login', { replace: true }));
    signInAs(doctor);
    await signInFromDemo();
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard'));
  });

  it.each([
    ['the same user', doctor, '/cases/c1'],
    ['another user', researcher, '/dashboard'],
  ])('keeps the rule on a reloaded sign-in page: %s', async (_who, user, expected) => {
    const router = renderApp({
      pathname: '/login',
      state: { from: '/cases/c1', user: doctor.id },
    });
    await screen.findByRole('button', { name: 'Sign in' });
    signInAs(user);
    await signInFromDemo();
    await waitFor(() => expect(router.state.location.pathname).toBe(expected));
  });

  it('sends a user with a temporary password to the password page, then to the page they may return to', async () => {
    const router = await serverEndsSessionOfDoctor();
    signInAs(doctor, true);
    await signInFromDemo();
    await waitFor(() => expect(router.state.location.pathname).toBe('/account/password'));
    expect(router.state.location.state).toMatchObject({ from: '/cases/c1' });
  });

  it('sends another user with a temporary password to the password page, then to the dashboard', async () => {
    const router = await serverEndsSessionOfDoctor();
    signInAs(researcher, true);
    await signInFromDemo();
    await waitFor(() => expect(router.state.location.pathname).toBe('/account/password'));
    expect(router.state.location.state).toMatchObject({ from: '/dashboard' });
  });
});
