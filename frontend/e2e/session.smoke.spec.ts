/**
 * The session across tabs, in a real browser with its own Web Lock (production build, mocked API).
 * A refresh the server refuses while another tab has stored a newer session of the same user is
 * followed by one refresh with that session, and the page carries on without a sign-in.
 */
import { expect, test } from '@playwright/test';

const user = {
  id: 'u1',
  username: 'doctor',
  fullName: 'Dr. Demo Nguyen Van An',
  roles: ['DOCTOR'],
};

const LOCK_NAME = 'medimg.auth.refresh';

const patient = {
  id: '61616161-6161-4161-8161-616161616161',
  code: 'CASE-SESSION',
  birthYear: 1970,
  sex: 'M',
  note: null,
  studyCount: 0,
  createdAt: '2026-11-25T08:00:00Z',
  sample: null,
  latestStudy: null,
  lastAiRun: null,
};

test('a refresh refused while another tab stored a newer session is followed by one with that session', async ({
  page,
}) => {
  const sentTokens: string[] = [];
  const listAuth: (string | undefined)[] = [];
  let firstSeen!: () => void;
  const firstRefreshHeld = new Promise<void>((resolve) => (firstSeen = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/v1/auth/refresh') {
      const { refreshToken } = request.postDataJSON() as { refreshToken: string };
      sentTokens.push(refreshToken);
      if (sentTokens.length === 1) {
        // The server has not answered yet: another tab signs in again meanwhile.
        firstSeen();
        await gate;
        return route.fulfill({
          status: 401,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            title: 'Unauthorized',
            status: 401,
            detail: 'Refresh token used',
          }),
        });
      }
      if (refreshToken !== 'newer') {
        return route.fulfill({ status: 401, json: { title: 'Unauthorized', status: 401 } });
      }
      return route.fulfill({
        json: { accessToken: 'access-2', refreshToken: 'after', expiresIn: 900, user },
      });
    }
    if (path === '/api/v1/me') return route.fulfill({ json: user });
    if (path === '/api/v1/patients') {
      listAuth.push(request.headers()['authorization']);
      return route.fulfill({
        json: { content: [patient], page: 0, size: 10, totalElements: 1, totalPages: 1 },
      });
    }
    return route.fulfill({ status: 404, json: { status: 404 } });
  });

  // Records every use of the browser's own lock, and passes it on to it.
  await page.addInitScript(
    ([u]) => {
      localStorage.setItem('medimg.lang', 'en');
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'older', user: u }, version: 1 }),
      );
      const names: string[] = [];
      Reflect.set(window, '__lockRequests', names);
      const locks = navigator.locks as unknown as
        { request: (...args: unknown[]) => unknown } | undefined;
      if (locks) {
        const real = locks.request.bind(locks);
        locks.request = (...args: unknown[]) => {
          names.push(String(args[0]));
          return real(...args);
        };
      }
    },
    [user] as const,
  );

  await page.goto('/cases');
  await firstRefreshHeld;
  // The browser's own lock has to be there, or the test would prove nothing about it.
  expect(await page.evaluate(() => typeof navigator.locks?.request)).toBe('function');

  // A second page of the same browser stores the newer session, so the first one gets a real
  // `storage` event.
  const other = await page.context().newPage();
  await other.route('**/blank.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>blank</title>' }),
  );
  await other.goto('/blank.html');
  await other.evaluate((u) => {
    localStorage.setItem(
      'medimg.auth',
      JSON.stringify({ state: { refreshToken: 'newer', user: u }, version: 1 }),
    );
  }, user);
  await page.waitForFunction(() => localStorage.getItem('medimg.auth')?.includes('"newer"'));
  release();

  await expect(page.getByRole('link', { name: 'CASE-SESSION' })).toBeVisible();
  expect(page.url()).not.toContain('/login');
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);

  // Two refreshes, the refused token first and then the stored one, and the list asked for with
  // the second access token.
  expect(sentTokens).toEqual(['older', 'newer']);
  expect(listAuth.length).toBeGreaterThan(0);
  expect(new Set(listAuth)).toEqual(new Set(['Bearer access-2']));
  const lockRequests = await page.evaluate(() => Reflect.get(window, '__lockRequests') as string[]);
  expect(lockRequests).toEqual([LOCK_NAME, LOCK_NAME]);
});
