import { expect, test } from '@playwright/test';
import { signInToDashboard, watchForErrors } from './support';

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
