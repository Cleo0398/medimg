/**
 * Real-browser check that the dashboard's custom-period calendar keeps the month the user moved to
 * when the page's data arrives while the calendar is open (production build, mocked API). The
 * dashboard response is held until the calendar is open and next month has been clicked, then
 * released, so the check does not depend on timing.
 */
import { expect, test } from '@playwright/test';
import { dashboardBody } from './fixtures/dashboard';

const STUDY_ID = '95959595-9595-4595-8595-959595959595';
const JOB_ID = '96969696-9696-4696-8696-969696969696';

const doctor = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

const PANEL_TWO =
  '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden) .ant-picker-panel:nth-child(2)';

test('the calendar keeps the month the user moved to when the figures arrive', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api: Record<string, unknown> = {
    'POST /api/v1/auth/refresh': {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresIn: 900,
      user: doctor,
    },
    'GET /api/v1/me': doctor,
    // The zone the server counts days in: the browser's own, so the allowed days match.
    'GET /api/v1/settings': { zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    'GET /api/v1/dashboard': dashboardBody(JOB_ID, STUDY_ID),
  };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return route.fallback();
    const body = api[`${request.method()} ${url.pathname}`];
    if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
    if (url.pathname === '/api/v1/dashboard') await held;
    return route.fulfill({ json: body });
  });
  await page.addInitScript((u) => {
    localStorage.setItem('medimg.lang', 'en');
    localStorage.setItem(
      'medimg.auth',
      JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
    );
  }, doctor);

  await page.goto('/dashboard?from=2026-01-01&to=2026-01-15');
  await page.locator('.dashboard__range .ant-picker-range input').first().click();
  const heading = page.locator(`${PANEL_TWO} .ant-picker-header-view`);
  await expect(heading).toContainText('Feb');
  await page.locator(`${PANEL_TWO} .ant-picker-header-next-btn`).click();
  await expect(heading).toContainText('Mar');
  // Nothing has been drawn from the response yet.
  await expect(page.locator('.stat-card')).toHaveCount(0);

  release();
  await expect(page.locator('.stat-card')).toHaveCount(5);
  // The chart is drawn on a later render than the cards, after the picker has had its turn.
  await expect(page.getByTestId('daily-chart')).toBeVisible();
  await expect(heading).toContainText('Mar');
});
