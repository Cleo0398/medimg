import { expect, test, type Page } from '@playwright/test';
import { DEMO_PASSWORD, signInToDashboard, watchForErrors } from './support';

test('two tabs keep their session across a refresh', async ({ page: tabA }) => {
  const problems = watchForErrors(tabA);
  await signInToDashboard(tabA, 'doctor');

  const context = tabA.context();
  await context.addInitScript(() => localStorage.setItem('medimg.lang', 'en'));
  const tabB = await context.newPage();
  await tabB.goto('/cases');
  await expect(tabB.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();

  // Tab A reloads: it has no access token yet, so it refreshes and rotates the refresh token.
  const rotated = tabA.waitForResponse((r) => r.url().includes('/api/v1/auth/refresh'));
  await tabA.reload();
  expect((await rotated).status()).toBe(200);
  await expect(tabA.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();

  // Tab B's next call is answered 401 once, so it has to refresh without a reload. It must use the
  // token tab A stored; the old one would be refused as a reuse and end both sessions.
  let refused = false;
  await tabB.route(/\/api\/v1\/patients(\?|$)/, (route) => {
    if (refused) return route.continue();
    refused = true;
    return route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ title: 'Unauthorized', status: 401, detail: 'Token expired' }),
    });
  });
  const replayedRefresh = tabB.waitForResponse((r) => r.url().includes('/api/v1/auth/refresh'));
  const replayedList = tabB.waitForResponse(
    (r) => /\/api\/v1\/patients(\?|$)/.test(r.url()) && r.status() === 200,
  );
  await tabB.getByPlaceholder('Search by case code or note').fill('a');
  await tabB.getByPlaceholder('Search by case code or note').press('Enter');

  expect((await replayedRefresh).status()).toBe(200);
  expect(refused).toBe(true);
  await replayedList;
  await expect(tabB.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();
  expect(tabB.url()).not.toContain('/login');

  await tabA.reload();
  await expect(tabA.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  expect(tabA.url()).not.toContain('/login');
  expect(problems).toEqual([]);
});

const PATIENTS = /\/api\/v1\/patients(\?|$)/;

async function openSecondTab(first: Page, path: string): Promise<Page> {
  const second = await first.context().newPage();
  await second.goto(path);
  return second;
}

test('a sign-out in one tab signs the other tab out, with a notice', async ({ page: tabA }) => {
  const problems = watchForErrors(tabA);
  await signInToDashboard(tabA, 'doctor');
  const tabB = await openSecondTab(tabA, '/cases');
  await expect(tabB.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();

  // Tab B signs out through the page, so the server logout runs too.
  const loggedOut = tabB.waitForResponse(
    (r) => r.url().includes('/api/v1/auth/logout') && r.request().method() === 'POST',
  );
  await tabB.getByRole('button', { name: 'Log out', exact: true }).click();
  expect((await loggedOut).ok()).toBe(true);

  await expect(tabA).toHaveURL(/\/login/);
  await expect(tabA.getByText('You signed out in another tab.', { exact: true })).toBeVisible();
  expect(problems).toEqual([]);
});

test("another user's sign-in in one tab sends the other tab to the dashboard", async ({
  page: tabA,
}) => {
  const problems = watchForErrors(tabA);
  await signInToDashboard(tabA, 'doctor');
  await tabA.goto('/cases');
  await expect(tabA.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();
  await expect(tabA.getByRole('menuitem', { name: /Resources/ })).toHaveCount(0);

  const tabB = await openSecondTab(tabA, '/cases');
  const login = await tabB.request.post('/api/v1/auth/login', {
    data: { username: 'admin', password: DEMO_PASSWORD },
  });
  expect(login.status()).toBe(200);
  const session = (await login.json()) as { refreshToken: string; user: unknown };
  await tabB.evaluate(
    ([refreshToken, user]) =>
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken, user, pendingRefresh: null }, version: 1 }),
      ),
    [session.refreshToken, session.user] as const,
  );

  await expect(tabA.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  await expect(tabA.getByRole('menuitem', { name: /Resources/ })).toBeVisible();
  expect(problems).toEqual([]);
});

test('a refresh whose reply never arrives is recovered by the next one', async ({ page: tabA }) => {
  await signInToDashboard(tabA, 'admin');
  await tabA.goto('/cases');
  await expect(tabA.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();
  const tabB = await openSecondTab(tabA, '/cases');
  await expect(tabB.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();

  // The server rotates the token, but tab A never sees the answer.
  let rotated!: () => void;
  const serverRotated = new Promise<void>((resolve) => (rotated = resolve));
  let lost = false;
  await tabA.route('**/api/v1/auth/refresh', async (route) => {
    if (lost) return route.continue();
    lost = true;
    await route.fetch();
    rotated();
    return route.abort();
  });
  // An aborted request has no response, so the first one is the recovery made by the page's own
  // retry, with the secret of the lost request.
  const recovered = tabA.waitForResponse((r) => r.url().includes('/api/v1/auth/refresh'));
  await tabA.reload();
  await serverRotated;
  expect((await recovered).status()).toBe(200);
  await tabA.unroute('**/api/v1/auth/refresh');

  const list = tabA.waitForResponse((r) => PATIENTS.test(r.url()) && r.status() === 200);
  await tabA.reload();
  await list;
  await expect(tabA.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();
  expect(tabA.url()).not.toContain('/login');

  // Tab B follows with a refresh of its own, on the token tab A stored.
  let refused = false;
  await tabB.route(PATIENTS, (route) => {
    if (refused) return route.continue();
    refused = true;
    return route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ title: 'Unauthorized', status: 401, detail: 'Token expired' }),
    });
  });
  const refreshedB = tabB.waitForResponse((r) => r.url().includes('/api/v1/auth/refresh'));
  const listB = tabB.waitForResponse((r) => PATIENTS.test(r.url()) && r.status() === 200);
  await tabB.getByPlaceholder('Search by case code or note').fill('a');
  await tabB.getByPlaceholder('Search by case code or note').press('Enter');
  expect((await refreshedB).status()).toBe(200);
  await listB;
  expect(tabB.url()).not.toContain('/login');

  // The recovery is on the audit log; it is written asynchronously.
  await expect(async () => {
    await tabA.goto('/admin/audit?action=REFRESH_TOKEN_RECOVERED');
    await expect(
      tabA
        .getByRole('cell', { name: 'Session recovered after a lost refresh reply', exact: true })
        .first(),
    ).toBeVisible({
      timeout: 2_000,
    });
  }).toPass({ timeout: 30_000 });
});

test('two refreshes in a row that get no reply still leave the user signed in', async ({
  page: tabA,
}) => {
  await signInToDashboard(tabA, 'doctor');
  await tabA.goto('/cases');
  await expect(tabA.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();
  const tabB = await openSecondTab(tabA, '/cases');
  await expect(tabB.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();

  // The first refresh reaches the server, which rotates the token, and its reply is thrown away.
  // The second never leaves the browser, so the server has to recover the session from the list of
  // secrets that the third carries.
  type RefreshBody = { recoverySecrets?: string[] };
  const bodies: RefreshBody[] = [];
  await tabA.route('**/api/v1/auth/refresh', async (route) => {
    const send = bodies.push(route.request().postDataJSON() as RefreshBody);
    if (send === 1) await route.fetch();
    if (send <= 2) return route.abort();
    return route.continue();
  });

  // One reload: the page's own retry makes the third send once the gap after the second has
  // passed. Retries pause in a hidden page.
  await tabA.bringToFront();
  const list = tabA.waitForResponse((r) => PATIENTS.test(r.url()) && r.status() === 200, {
    timeout: 30_000,
  });
  await tabA.reload();
  await list;
  await expect(tabA.getByRole('heading', { name: 'Cases', exact: true })).toBeVisible();
  expect(tabA.url()).not.toContain('/login');

  // The recovering send is the third. It proves itself with the secrets of both sends before it.
  expect(bodies).toHaveLength(3);
  expect(bodies[0]?.recoverySecrets).toBeUndefined();
  expect(bodies[1]?.recoverySecrets).toHaveLength(1);
  expect(bodies[2]?.recoverySecrets).toHaveLength(2);

  // The other tab still has its session: its next refresh uses the token tab A stored.
  let refused = false;
  await tabB.route(PATIENTS, (route) => {
    if (refused) return route.continue();
    refused = true;
    return route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ title: 'Unauthorized', status: 401, detail: 'Token expired' }),
    });
  });
  const refreshedB = tabB.waitForResponse((r) => r.url().includes('/api/v1/auth/refresh'));
  const listB = tabB.waitForResponse((r) => PATIENTS.test(r.url()) && r.status() === 200);
  await tabB.getByPlaceholder('Search by case code or note').fill('a');
  await tabB.getByPlaceholder('Search by case code or note').press('Enter');
  expect((await refreshedB).status()).toBe(200);
  await listB;
  expect(tabB.url()).not.toContain('/login');
});
