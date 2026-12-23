/**
 * Real-browser check of the keyboard focus rings on the production build, with a mocked API. On a
 * light surface (the white header, a card, a table, the sign-in page) the ring reached by Tab is
 * the app's teal at 2 px and keeps 3:1 against the surface it is drawn on; a click shows no ring;
 * only the focused control, or the part antd draws around it, draws an outline. The dark side menu
 * keeps its own ring. Focus is always reached with the Tab key, so `:focus-visible` applies.
 */
import { expect, test, type Page } from '@playwright/test';
import { dashboardBody } from './fixtures/dashboard';
import {
  DARK_RING,
  LIGHT_RING,
  expectNoRing,
  expectOnlyRing,
  note,
  ringsOnPage,
  tabTo,
} from './fixtures/focusRing';

const STUDY_ID = '73737373-7373-4373-8373-737373737373';
const JOB_ID = '74747474-7474-4474-8474-747474747474';
const PATIENT_ID = '75757575-7575-4575-8575-757575757575';
const HEIGHT = 800;

const admin = { id: 'u1', username: 'admin', fullName: 'Admin Demo', roles: ['ADMIN'] };

const casesPage = {
  content: [
    {
      id: PATIENT_ID,
      code: 'CASE-FOCUS',
      birthYear: 1970,
      sex: 'M',
      note: null,
      studyCount: 0,
      createdAt: '2026-11-25T08:00:00Z',
      sample: null,
      latestStudy: null,
      lastAiRun: null,
    },
  ],
  page: 0,
  size: 10,
  totalElements: 1,
  totalPages: 1,
};

/** Serves the pages these checks visit. `signedIn: false` leaves the sign-in page. */
async function serve(page: Page, { signedIn = true } = {}) {
  const api: Record<string, unknown> = {
    'POST /api/v1/auth/refresh': {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresIn: 900,
      user: admin,
    },
    'GET /api/v1/me': admin,
    'GET /api/v1/dashboard': dashboardBody(JOB_ID, STUDY_ID),
    'GET /api/v1/patients': casesPage,
  };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/')) return route.fallback();
    const body = api[`${route.request().method()} ${url.pathname}`];
    if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
    return route.fulfill({ json: body });
  });
  await page.addInitScript(
    ([user, signed]) => {
      localStorage.setItem('medimg.lang', 'en');
      if (signed)
        localStorage.setItem(
          'medimg.auth',
          JSON.stringify({ state: { refreshToken: 'refresh', user }, version: 1 }),
        );
    },
    [admin, signedIn] as const,
  );
}

async function open(page: Page, path: string, width: number, signedIn = true) {
  await page.setViewportSize({ width, height: HEIGHT });
  await serve(page, { signedIn });
  await page.goto(path);
}

/** Records one measured ring in the run's report. */
function record(label: string, ring: Parameters<typeof note>[1]) {
  test.info().annotations.push({ type: 'ring', description: note(label, ring) });
}

test('the header account and sign-out buttons have the teal ring at 1280 px', async ({ page }) => {
  await open(page, '/dashboard', 1280);
  const account = page.getByRole('button', { name: 'Account menu' });
  await expect(account).toBeVisible();

  await tabTo(page, account);
  const first = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px' });
  expect(first.contrast, 'the account button').toBeGreaterThanOrEqual(3);
  expect(first.clippedBy, 'the ring is not cut off').toBeNull();
  record('account button', first);

  await tabTo(page, page.getByRole('button', { name: 'Log out' }));
  const second = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px' });
  expect(second.contrast, 'the sign-out button').toBeGreaterThanOrEqual(3);
  expect(second.clippedBy, 'the ring is not cut off').toBeNull();
  record('sign-out button', second);
});

test('the menu button has the teal ring at 375 px', async ({ page }) => {
  await open(page, '/dashboard', 375);
  const button = page.getByRole('button', { name: 'Open menu' });
  await expect(button).toBeVisible();
  await tabTo(page, button);
  const ring = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px' });
  expect(ring.contrast, 'the menu button').toBeGreaterThanOrEqual(3);
  expect(ring.clippedBy, 'the ring is not cut off').toBeNull();
  record('menu button', ring);
});

test('a dashboard control and a cases list control have the teal ring at 1280 px', async ({
  page,
}) => {
  await open(page, '/dashboard', 1280);
  await expect(page.locator('.stat-card')).toHaveCount(5);
  // The period switch: antd draws its ring on the item around the focused radio.
  await tabTo(page, page.getByRole('radio', { name: '30 days' }));
  const range = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px', around: true });
  expect(range.contrast, 'the period switch').toBeGreaterThanOrEqual(3);
  expect(range.clippedBy, 'the ring is not cut off').toBeNull();
  record('period switch item', range);

  await tabTo(page, page.getByRole('link', { name: 'Open' }));
  const recent = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px' });
  expect(recent.contrast, 'the link of the recent jobs').toBeGreaterThanOrEqual(3);
  record('recent jobs link', recent);

  await page.goto('/cases');
  await expect(page.getByRole('link', { name: 'CASE-FOCUS' })).toBeVisible();
  await tabTo(page, page.getByRole('link', { name: 'CASE-FOCUS' }));
  const link = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px' });
  expect(link.contrast, 'the case link').toBeGreaterThanOrEqual(3);
  record('case link', link);

  // The first control of the pager that can take the focus: its page 1 item or the link inside.
  await tabTo(
    page,
    page
      .locator('.ant-pagination')
      .locator('button:not(:disabled), a[href], [tabindex="0"]')
      .first(),
  );
  const item = await ringsOnPage(page);
  expect(item.map((r) => r.element)).toHaveLength(1);
  const [paging] = item;
  if (!paging) throw new Error('no ring on the pagination item');
  expect(paging.aroundFocus, 'the ring is on the page item or its link').toBe(true);
  expect({ width: paging.width, style: paging.style, colour: paging.colour }).toEqual({
    width: '2px',
    style: 'solid',
    colour: LIGHT_RING,
  });
  expect(paging.contrast, 'the pagination item').toBeGreaterThanOrEqual(3);
  record('pagination item', paging);
});

test('the sign-in button has the teal ring with a 2 px gap, and the fields keep theirs', async ({
  page,
}) => {
  for (const width of [1280, 375]) {
    await open(page, '/login', width, false);
    const submit = page.getByRole('button', { name: 'Sign in' });
    await expect(submit).toBeVisible();
    await tabTo(page, submit);
    const ring = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '2px' });
    expect(ring.contrast, `the sign-in button at ${width} px`).toBeGreaterThanOrEqual(3);
    expect(ring.clippedBy, 'the ring is not cut off').toBeNull();
    record(`sign-in button at ${width} px`, ring);
    await page.unrouteAll();
  }
});

test('a sign-in field and a demo account tile draw no outline of their own', async ({ page }) => {
  await open(page, '/login', 1280, false);
  await tabTo(page, page.getByRole('textbox', { name: 'Username' }));
  await expectNoRing(page);
  const shadow = await page
    .locator('.ant-input-affix-wrapper-focused')
    .evaluate((el) => getComputedStyle(el).boxShadow);
  expect(shadow, 'the field shows its focus by its border and shadow').not.toBe('none');

  await tabTo(page, page.locator('.demo-account').first());
  await expectNoRing(page);
});

test('the side menu keeps its own ring on the dark surface at 1280 px', async ({ page }) => {
  await open(page, '/dashboard', 1280);
  const brand = page.locator('.app-sider__brand');
  await expect(brand).toBeVisible();
  await tabTo(page, brand);
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '-2px' });
  record('side menu brand', ring);
});

test('a click shows no ring on a button, an item or a link', async ({ page }) => {
  await open(page, '/dashboard', 1280);
  await expect(page.locator('.stat-card')).toHaveCount(5);
  await page.getByRole('button', { name: 'Account menu' }).click();
  await expectNoRing(page);
  await page.keyboard.press('Escape');
  await page
    .locator('label.ant-segmented-item', { has: page.getByRole('radio', { name: '30 days' }) })
    .click();
  await expectNoRing(page);

  await page.goto('/cases');
  await expect(page.getByRole('link', { name: 'CASE-FOCUS' })).toBeVisible();
  await page.locator('.ant-pagination-item-1').click();
  await expectNoRing(page);
});

test('a click on the sign-in button shows no ring', async ({ page }) => {
  await open(page, '/login', 1280, false);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expectNoRing(page);
});

test('with forced colours the header ring is still a solid 2 px outline', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await open(page, '/dashboard', 1280);
  const account = page.getByRole('button', { name: 'Account menu' });
  await expect(account).toBeVisible();
  await tabTo(page, account);
  const rings = await ringsOnPage(page);
  expect(rings.map((r) => `${r.width} ${r.style}`)).toEqual(['2px solid']);
});
