import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import { Outlet, createMemoryRouter, RouterProvider } from 'react-router';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { AppProviders } from '@/app/AppProviders';
import { patientsApi } from '@/api/endpoints';
import { doctor, tokens } from '@/test/fixtures';
import { useProblemToast } from '@/shared/lib/useProblemToast';
import { createTestQueryClient, LocationProbe } from '@/test/render';
import { API, server } from '@/test/server';
import { useAuthStore } from './authStore';
import LoginPage from './LoginPage';
import { RequireAuth } from './RequireAuth';

function CasesProbe() {
  const cases = useQuery({
    queryKey: ['probe'],
    queryFn: () => patientsApi.list({ q: '', page: 0, size: 10 }),
  });
  return <div>{cases.isError ? 'cases failed' : 'cases page'}</div>;
}

/** A page that shows every failure of its list as a toast. */
function ToastingProbe() {
  const showProblem = useProblemToast();
  useEffect(() => {
    patientsApi.list({ q: '', page: 0, size: 10 }).catch(showProblem);
  }, [showProblem]);
  return <div>cases page</div>;
}

function renderAt(
  path: string,
  login: ReactElement = <LocationProbe />,
  cases: ReactElement = <CasesProbe />,
) {
  const router = createMemoryRouter(
    [
      { path: '/login', element: login },
      {
        path: '/',
        element: (
          <RequireAuth>
            <Outlet />
          </RequireAuth>
        ),
        children: [
          { path: 'cases', element: cases },
          { path: '*', element: <LocationProbe /> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <AppProviders queryClient={createTestQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return router;
}

const passwordChangeRequired = {
  type: 'https://medimg.example/problems/password-change-required',
  title: 'Password change required',
  status: 403,
  detail: 'Change your temporary password first',
};

describe('RequireAuth', () => {
  it('sends a signed-out user to /login, remembering the page', () => {
    const router = renderAt('/admin/users?status=LOCKED');
    expect(router.state.location.pathname).toBe('/login');
    expect(router.state.location.state).toEqual({ from: '/admin/users?status=LOCKED' });
  });

  it('names the user whose session the server ended, so that only they return to the page', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    const router = renderAt('/cases/c1');
    await screen.findByTestId('location');

    act(() => {
      useAuthStore.getState().expire({ refreshToken: 'ref', userId: doctor.id });
    });

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(router.state.location.state).toEqual({ from: '/cases/c1', user: doctor.id });
  });

  it.each(['/dashboard', '/cases', '/admin/users', '/studies/x/report'])(
    'keeps a user who must change their password on the password page (%s)',
    (path) => {
      useAuthStore
        .getState()
        .setSession(tokens('acc', 'ref', { ...doctor, passwordChangeRequired: true }));
      const router = renderAt(path);
      expect(router.state.location.pathname).toBe('/account/password');
      expect(router.state.location.state).toEqual({ from: path, user: doctor.id });
    },
  );

  it('lets a user whose password is fine through', () => {
    useAuthStore
      .getState()
      .setSession(tokens('acc', 'ref', { ...doctor, passwordChangeRequired: false }));
    const router = renderAt('/samples');
    expect(router.state.location.pathname).toBe('/samples');
  });

  it('treats sessions stored before the flag existed as not requiring a change', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    expect(renderAt('/samples').state.location.pathname).toBe('/samples');
  });

  it('moves to the password page when any API answers 403 password-change-required', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    server.use(
      mock.get(`${API}/patients`, () => HttpResponse.json(passwordChangeRequired, { status: 403 })),
    );
    const router = renderAt('/cases');

    expect(await screen.findByTestId('location')).toHaveTextContent('/account/password');
    expect(router.state.location.state).toEqual({ from: '/cases', user: doctor.id });
    expect(useAuthStore.getState().user?.passwordChangeRequired).toBe(true);
  });

  it('does not treat an ordinary 403 as a password change', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    server.use(
      mock.get(`${API}/patients`, () =>
        HttpResponse.json(
          { title: 'Forbidden', status: 403, detail: 'No permission' },
          { status: 403 },
        ),
      ),
    );
    const router = renderAt('/cases');

    expect(await screen.findByText('cases failed')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/cases');
    expect(useAuthStore.getState().user?.passwordChangeRequired).toBeUndefined();
  });

  it('signs out to the login page, which says why, when an API answers 401 session-revoked', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    let refreshCalls = 0;
    server.use(
      mock.get(`${API}/patients`, () =>
        HttpResponse.json(
          {
            type: 'https://medimg.example/problems/session-revoked',
            title: 'Unauthorized',
            status: 401,
            detail: 'The session is no longer valid, please log in again',
          },
          { status: 401 },
        ),
      ),
      mock.post(`${API}/auth/refresh`, () => {
        refreshCalls += 1;
        return HttpResponse.json({ status: 401, detail: 'Refresh token revoked' }, { status: 401 });
      }),
    );
    const router = renderAt('/cases', <LoginPage />);

    expect(
      await screen.findByText(
        'Your session was ended. Sign in again; if that fails, contact an administrator.',
      ),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/login');
    expect(router.state.location.state).toEqual({ from: '/cases', user: doctor.id });
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(refreshCalls).toBe(0);
    expect(useAuthStore.getState().refreshToken).toBeNull();
  });

  it('shows no toast for the request that met the ended session, and the sign-in page says why', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    server.use(
      mock.get(`${API}/patients`, () =>
        HttpResponse.json(
          {
            type: 'https://medimg.example/problems/session-revoked',
            title: 'Unauthorized',
            status: 401,
            detail: 'The session is no longer valid, please log in again',
          },
          { status: 401 },
        ),
      ),
    );
    const router = renderAt('/cases', <LoginPage />, <ToastingProbe />);

    expect(
      await screen.findByText(
        'Your session was ended. Sign in again; if that fails, contact an administrator.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.querySelector('.ant-message-notice')).toBeNull();
  });
});
