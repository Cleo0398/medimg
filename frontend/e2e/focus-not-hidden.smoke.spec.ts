/**
 * Real-browser check that a control reached with the keyboard is never under the fixed demo banner
 * or the sticky header (production build, mocked API). On a cases list of 40 rows, Tab forward and
 * Shift+Tab backward stop on every link: the top of the focus ring is at or below the header's
 * bottom edge, the element is inside the window, and a stop that was already in view does not
 * scroll the page. The About page's skip link and its section links land below the banner, and the
 * banner has an opaque background under forced colours. Focus is moved by key presses only.
 */
import { expect, test, type Page } from '@playwright/test';

const PATIENT_ID = '91919191-9191-4191-8191-919191919191';
const ROWS = 40;

const admin = { id: 'u1', username: 'admin', fullName: 'Admin Demo', roles: ['ADMIN'] };
/** A name long enough to wrap the header at phone widths, which makes it tallest. */
const doctor = {
  id: 'u2',
  username: 'doctor',
  fullName: 'Dr. Alexandra Montgomery-Wellington Fitzgerald-Harrington',
  roles: ['DOCTOR'],
};

const casesPage = {
  content: Array.from({ length: ROWS }, (_, n) => ({
    id: `${PATIENT_ID.slice(0, -2)}${String(n).padStart(2, '0')}`,
    code: `CASE-${String(n + 1).padStart(3, '0')}`,
    birthYear: 1950 + n,
    sex: n % 2 ? 'F' : 'M',
    note: null,
    studyCount: 0,
    createdAt: '2026-11-25T08:00:00Z',
    sample: null,
    latestStudy: null,
    lastAiRun: null,
  })),
  page: 0,
  size: 50,
  totalElements: ROWS,
  totalPages: 1,
};

async function serve(page: Page, user: typeof admin) {
  const api: Record<string, unknown> = {
    'POST /api/v1/auth/refresh': {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresIn: 900,
      user,
    },
    'GET /api/v1/me': user,
    'GET /api/v1/patients': casesPage,
  };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/')) return route.fallback();
    const body = api[`${route.request().method()} ${url.pathname}`];
    if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
    return route.fulfill({ json: body });
  });
  await page.addInitScript((u) => {
    localStorage.setItem('medimg.lang', 'en');
    localStorage.setItem(
      'medimg.auth',
      JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
    );
  }, user);
}

async function openCases(page: Page, width: number, height: number, user = admin) {
  await page.setViewportSize({ width, height });
  await serve(page, user);
  await page.goto('/cases?size=50');
  await expect(page.locator('a.cases-table__code')).toHaveCount(ROWS);
}

interface Stop {
  label: string;
  /** The element is in the page's content, not in the side menu, the header or the banner. */
  inContent: boolean;
  top: number;
  bottom: number;
  /** The top of the ring: the element's top less the outline's width and positive offset. */
  ringTop: number;
  headerBottom: number;
  innerHeight: number;
  scrollY: number;
}

/** Where the focused element is, and where the header ends, right now. */
async function stopNow(page: Page): Promise<Stop> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const reach =
      Number.parseFloat(style.outlineWidth) + Math.max(Number.parseFloat(style.outlineOffset), 0);
    const header = document.querySelector('.app-header')?.getBoundingClientRect();
    return {
      label: `${el.tagName.toLowerCase()} ${(el.textContent ?? '').trim().slice(0, 24)}`,
      inContent: !el.closest('.app-sider, .app-header, .app-nav-drawer, .demo-banner'),
      top: box.top,
      bottom: box.bottom,
      ringTop: box.top - reach,
      headerBottom: header?.bottom ?? 0,
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
    };
  });
}

const lastLink = (page: Page) => page.locator('a.cases-table__code').last();
const isFocused = (link: ReturnType<typeof lastLink>) =>
  link.evaluate((el) => el === document.activeElement);

/** Tab from the page's start (a click on the banner) until the last case link has the focus. */
async function tabToEnd(page: Page, onStop?: (before: Stop) => Promise<void> | void) {
  await page.mouse.click(1, 1);
  const last = lastLink(page);
  for (let n = 0; n < 200; n += 1) {
    const before = await stopNow(page);
    await page.keyboard.press('Tab');
    if (onStop) await onStop(before);
    if (await isFocused(last)) return;
  }
  throw new Error('Tab did not reach the last case link');
}

function expectClear(stop: Stop) {
  expect(stop.ringTop, `${stop.label}: its ring starts below the header`).toBeGreaterThanOrEqual(
    stop.headerBottom - 0.5,
  );
  expect(stop.bottom, `${stop.label}: it ends inside the window`).toBeLessThanOrEqual(
    stop.innerHeight + 0.5,
  );
}

const VIEWPORTS = [
  { name: '1280 x 600', width: 1280, height: 600, user: admin },
  { name: '375 x 667 with a long name', width: 375, height: 667, user: doctor },
];

for (const { name, width, height, user } of VIEWPORTS) {
  test.describe(`cases list at ${name}`, () => {
    test('forward: every stop in the content is clear of the header, and none scrolls needlessly', async ({
      page,
    }) => {
      await openCases(page, width, height, user);
      const seen: string[] = [];
      await tabToEnd(page, async (before) => {
        const after = await stopNow(page);
        if (!after.inContent) return;
        seen.push(after.label);
        expectClear(after);
        // Where the control was before the key press, with the 8 px of scroll padding kept clear.
        const scrolled = after.scrollY - before.scrollY;
        const wasInView =
          after.top + scrolled >= after.headerBottom + 8 &&
          after.bottom + scrolled <= after.innerHeight;
        if (wasInView) expect(after.scrollY, `${after.label} was in view`).toBe(before.scrollY);
      });
      expect(seen.length).toBeGreaterThanOrEqual(ROWS);
    });

    test('backward: Shift+Tab from the last link to the first keeps every stop clear of the header', async ({
      page,
    }) => {
      await openCases(page, width, height, user);
      await tabToEnd(page);
      const first = page.locator('a.cases-table__code').first();
      let stops = 0;
      for (let n = 0; n < 200; n += 1) {
        await page.keyboard.press('Shift+Tab');
        const stop = await stopNow(page);
        if (stop.inContent) {
          stops += 1;
          expectClear(stop);
        }
        if (await isFocused(first)) break;
      }
      expect(await isFocused(first)).toBe(true);
      // The last link is where the pass starts.
      expect(stops).toBeGreaterThanOrEqual(ROWS - 1);
    });
  });
}

for (const width of [1280, 375]) {
  test(`About at ${width} px: the skip link and a section link land below the banner`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await serve(page, admin);
    await page.goto('/about');
    await expect(page.locator('.about-skip')).toBeAttached();
    const bannerBottom = () =>
      page.locator('.demo-banner').evaluate((el) => el.getBoundingClientRect().bottom);
    const topOf = (selector: string) =>
      page.locator(selector).evaluate((el) => el.getBoundingClientRect().top);

    await page.keyboard.press('Tab');
    await expect(page.locator('.about-skip')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main')).toBeFocused();
    // The window's top is 8 px above `#main`: the room kept for a ring.
    await expect
      .poll(async () => Math.abs((await topOf('#main')) - (await bannerBottom()) - 8))
      .toBeLessThanOrEqual(1);

    const models = page.locator('.about-nav a', { hasText: 'AI models' });
    for (
      let n = 0;
      n < 12 && !(await models.evaluate((el) => el === document.activeElement));
      n += 1
    )
      await page.keyboard.press('Tab');
    await expect(models).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#models')).toBeFocused();
    await expect
      .poll(async () => Math.abs((await topOf('#models')) - (await bannerBottom()) - 16))
      .toBeLessThanOrEqual(1);
  });
}

test('the banner is opaque under forced colours and keeps its height', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await openCases(page, 1280, 600);
  const banner = await page.locator('.demo-banner').evaluate((el) => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, height: el.getBoundingClientRect().height };
  });
  const alpha = banner.background.match(/[\d.]+/g)?.[3];
  expect(alpha === undefined || Number(alpha) === 1, banner.background).toBe(true);
  expect(banner.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(banner.height).toBe(30);
});
