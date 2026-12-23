/**
 * Real-browser check of the phone menu on the production build, with a mocked API: below 992 px
 * the navigation is a menu behind one button in the header and there is no side column; from
 * 992 px the 208 px column is back and there is no button. The menu is a dialog that slides in
 * over the page: it is checked at 320, 375 and 768 px in all four languages, with the keyboard
 * alone, with the mask and the close button, when the window is widened, with the browser's Back
 * button, with reduced motion, and on a first load.
 */
import { expect, test, type Page } from '@playwright/test';
import { dashboardBody } from './fixtures/dashboard';
import { LANGS, MESSAGES, splitWords, type Lang } from './fixtures/languages';
import { expectMenuClosed, expectMenuOpen } from './fixtures/phoneMenu';

const HEIGHT = 720;
const STUDY_ID = '71717171-7171-4171-8171-717171717171';
const JOB_ID = '72727272-7272-4272-8272-727272727272';

const admin = { id: 'u1', username: 'admin', fullName: 'Admin Demo', roles: ['ADMIN'] };

const BUTTON_SIZE = 40;
const PHONE_WIDTHS = [320, 375, 768, 991] as const;
const DRAWER_WIDTHS = [320, 375, 768] as const;

const casesPage = {
  content: [],
  page: 0,
  size: 10,
  totalElements: 0,
  totalPages: 0,
};

/** Serves the pages the menu leads to for an administrator, so every entry is in the menu. */
async function serve(page: Page, lang: Lang) {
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
    ([user, language]) => {
      localStorage.setItem('medimg.lang', String(language));
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'refresh', user }, version: 1 }),
      );
    },
    [admin, lang] as const,
  );
}

async function openDashboard(page: Page, lang: Lang, width: number) {
  await page.setViewportSize({ width, height: HEIGHT });
  await serve(page, lang);
  await page.goto('/dashboard');
  await expect(page.locator('.stat-card')).toHaveCount(5);
}

const menuButton = (page: Page, lang: Lang) =>
  page.getByRole('button', { name: MESSAGES[lang].nav.openMenu });

/**
 * What the header shows at this width: one menu button, no side column, a tagline whole or gone.
 */
async function headerProblems(page: Page): Promise<string[]> {
  return page.evaluate(
    ([size]) => {
      const problems: string[] = [];
      const width = window.innerWidth;
      const header = document.querySelector('.app-header');
      if (!header) return ['no header'];
      if (document.querySelector('.app-sider')) problems.push('there is a side column');
      if (document.documentElement.scrollWidth > width) problems.push('the page scrolls sideways');
      const buttons = header.querySelectorAll('.app-header__menu');
      if (buttons.length !== 1) return [...problems, `${buttons.length} menu buttons, not one`];
      const button = buttons[0] as HTMLElement;
      if (header.firstElementChild !== button) problems.push('the menu button is not first');
      const box = button.getBoundingClientRect();
      if (Math.abs(box.width - size) > 0.5 || Math.abs(box.height - size) > 0.5)
        problems.push(`the button is ${box.width} x ${box.height}, not ${size} x ${size}`);
      const left = width < 576 ? 12 : 24;
      if (Math.abs(box.left - left) > 0.5)
        problems.push(`the button starts ${box.left} px from the edge, not ${left}`);
      if (box.right > width + 0.5 || box.bottom > window.innerHeight + 0.5)
        problems.push('the button is outside the window');

      const tagline = header.querySelector('.app-header__tagline');
      if (!tagline) return [...problems, 'no tagline'];
      let state = 'cut';
      const tagBox = tagline.getBoundingClientRect();
      if (getComputedStyle(tagline).display === 'none') state = 'hidden';
      else {
        const range = document.createRange();
        range.selectNodeContents(tagline);
        const lines = Array.from(range.getClientRects());
        if (
          lines.length > 0 &&
          lines.every(
            (r) =>
              Math.abs(r.top - (lines[0] as DOMRect).top) <= 1 &&
              r.left >= tagBox.left - 0.5 &&
              r.right <= tagBox.right + 0.5 &&
              r.top >= tagBox.top - 0.5 &&
              r.bottom <= tagBox.bottom + 0.5,
          )
        )
          state = 'whole';
      }
      // Below 576 px the tagline shares the first row with the button and stays whole; from
      // 576 px it is hidden, as it is up to 1099 px.
      const expected = width < 576 ? 'whole' : 'hidden';
      if (state !== expected) problems.push(`the tagline is ${state}, not ${expected}`);
      if (
        state === 'whole' &&
        box.left < tagBox.right - 0.5 &&
        tagBox.left < box.right - 0.5 &&
        box.top < tagBox.bottom - 0.5 &&
        tagBox.top < box.bottom - 0.5
      )
        problems.push('the button overlaps the tagline');
      return problems;
    },
    [BUTTON_SIZE] as const,
  );
}

for (const lang of LANGS) {
  test(`below 992 px: one menu button, no side column, the tagline whole or hidden (${lang})`, async ({
    page,
  }) => {
    // Load at the widest and narrow step by step: the layout that is left behind is wider than the
    // one asked for, so a reading that passes cannot be the old one.
    await openDashboard(page, lang, 991);
    for (const width of [...PHONE_WIDTHS].reverse()) {
      await page.setViewportSize({ width, height: HEIGHT });
      await expect.poll(() => headerProblems(page), { message: `at ${width} px` }).toEqual([]);
      await expect(menuButton(page, lang)).toHaveAttribute('aria-expanded', 'false');
      await expect(menuButton(page, lang)).not.toHaveAttribute('aria-controls');
      await expect(page.locator('.app-nav-drawer')).toHaveCount(0);
      const left = await page
        .locator('.app-content')
        .evaluate((el) => el.getBoundingClientRect().left);
      expect(left, `the page starts at the left edge at ${width} px`).toBe(0);
    }
  });

  test(`from 992 px: no menu button, the 208 px side column (${lang})`, async ({ page }) => {
    await openDashboard(page, lang, 991);
    await expect(menuButton(page, lang)).toBeVisible();
    for (const width of [992, 1440]) {
      await page.setViewportSize({ width, height: HEIGHT });
      // The column opens over 0.2 s: until it has its final width the page is not the one this
      // width gives.
      await expect
        .poll(
          () =>
            page
              .locator('.app-sider')
              .evaluate((el) => Math.round(el.getBoundingClientRect().width)),
          { message: `the side column at ${width} px` },
        )
        .toBe(208);
      await expect(page.locator('.app-header__menu')).toHaveCount(0);
      await expect(page.locator('.app-nav-drawer')).toHaveCount(0);
      await expect(page.getByLabel(MESSAGES[lang].nav.openMenu)).toHaveCount(0);
      await expect(page.getByLabel(MESSAGES[lang].nav.mainMenu)).toHaveCount(0);
    }
  });

  test(`the menu: size, entries, current page and focus at 320, 375 and 768 px (${lang})`, async ({
    page,
  }) => {
    const words = MESSAGES[lang];
    await openDashboard(page, lang, 320);
    const entries = [
      words.nav.dashboard,
      words.nav.cases,
      words.nav.samples,
      words.nav.upload,
      words.nav.users,
      words.nav.models,
      words.nav.audit,
      words.nav.resources,
    ];
    for (const width of DRAWER_WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHT });
      const button = menuButton(page, lang);
      await expect(button).toBeVisible();
      await button.click();
      await expectMenuOpen(page, `the menu opens at ${width} px`);

      const dialog = page.getByRole('dialog', { name: words.nav.mainMenu });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute('aria-modal', 'true');
      await expect(button).toHaveAttribute('aria-expanded', 'true');
      await expect(button).toHaveAttribute(
        'aria-controls',
        (await dialog.getAttribute('id')) ?? '',
      );

      const wrapper = page.locator('.app-nav-drawer .ant-drawer-content-wrapper');
      const box = await wrapper.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, width: r.width, height: r.height, top: r.top };
      });
      expect(
        Math.abs(box.width - Math.min(280, 0.85 * width)),
        `width at ${width} px`,
      ).toBeLessThan(1.01);
      expect(box.left).toBeCloseTo(0, 0);
      expect(box.top).toBeCloseTo(0, 0);
      expect(box.height).toBeCloseTo(HEIGHT, 0);

      // The same entries as the side column, in its order, each one whole and at least 40 px tall.
      const items = dialog.locator('li.ant-menu-item');
      await expect(items).toHaveCount(entries.length);
      expect(await items.locator('.ant-menu-title-content').allInnerTexts()).toEqual(entries);
      const sizes = await items.evaluateAll((els) =>
        els.map((el) => {
          const label = el.querySelector('.ant-menu-title-content') as HTMLElement;
          return {
            height: el.getBoundingClientRect().height,
            whole: label.scrollWidth <= label.clientWidth,
            text: label.textContent,
          };
        }),
      );
      for (const entry of sizes) {
        expect(entry.height, `${entry.text} is 40 px tall`).toBeGreaterThanOrEqual(39.5);
        expect(entry.whole, `${entry.text} is whole at ${width} px`).toBe(true);
      }
      await expect(dialog.locator('.ant-menu-item-group-title')).toHaveText(words.nav.admin);
      await expect(dialog.getByRole('link', { name: words.common.appName })).toHaveAttribute(
        'href',
        '/dashboard',
      );
      if (lang === 'ko') {
        expect(await page.locator('.app-nav-drawer').evaluate(splitWords)).toEqual([]);
      }

      // The page being shown is marked, and it has the focus, with a visible ring.
      const current = dialog.locator('[role="menuitem"][aria-current="page"]');
      await expect(current).toHaveCount(1);
      await expect(current).toContainText(words.nav.dashboard);
      await expect(current).toBeFocused();

      await page.keyboard.press('Escape');
      await expectMenuClosed(page);
      await expect(button).toBeFocused();
      await expect(button).toHaveAttribute('aria-expanded', 'false');
    }
  });
}

/** Which of the three stops of the menu has the focus, and whether it shows a ring. */
async function stop(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || !el.closest('.app-nav-drawer')) return { kind: 'outside', ring: false };
    const style = getComputedStyle(el);
    const ring =
      (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) ||
      style.boxShadow !== 'none';
    let kind = 'other';
    if (el.matches('.app-sider__brand')) kind = 'brand';
    else if (el.matches('.app-nav-drawer__close')) kind = 'close';
    else if (el.matches('[role="menuitem"]')) kind = 'entry';
    return { kind, ring };
  });
}

test('with the keyboard alone at 320 px: open, cycle inside, Escape, choose an entry (en)', async ({
  page,
}) => {
  await openDashboard(page, 'en', 320);
  const button = menuButton(page, 'en');
  const drawer = page.locator('.app-nav-drawer');

  // The button is the first stop of the page.
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
  await expectMenuOpen(page);
  await expect(drawer.locator('[aria-current="page"]')).toBeFocused();

  // Tab goes brand, close button, the entries (landing on an entry), and round again.
  const forward: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab');
    const now = await stop(page);
    expect(now.ring, `a ring on stop ${i + 1} going forward (${now.kind})`).toBe(true);
    forward.push(now.kind);
  }
  expect(forward).toEqual(['brand', 'close', 'entry', 'brand']);
  const backward: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Shift+Tab');
    const now = await stop(page);
    expect(now.ring, `a ring on stop ${i + 1} going back (${now.kind})`).toBe(true);
    backward.push(now.kind);
  }
  expect(backward).toEqual(['entry', 'close', 'brand', 'entry']);

  await page.keyboard.press('Escape');
  await expectMenuClosed(page);
  await expect(button).toBeFocused();

  // Open again: Enter on the current entry, ArrowDown to the next, Enter to choose it.
  await page.keyboard.press('Enter');
  await expectMenuOpen(page);
  await expect(drawer.locator('[aria-current="page"]')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/cases$/);
  await expectMenuClosed(page);
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
});

test('Space chooses an entry at 320 px and its key release does not open the menu again (en)', async ({
  page,
}) => {
  await openDashboard(page, 'en', 320);
  const button = menuButton(page, 'en');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expectMenuOpen(page);
  await page.keyboard.press('ArrowDown');
  await expect(
    page.locator('.app-nav-drawer [role="menuitem"]', { hasText: /^Cases$/ }),
  ).toBeFocused();

  // The key goes down on the entry, which closes the menu and puts the focus on the button; the
  // key then comes up on the button, which must not count as a press.
  await page.keyboard.down('Space');
  await expect(page).toHaveURL(/\/cases$/);
  await expectMenuClosed(page);
  await expect(button).toBeFocused();
  await page.keyboard.up('Space');
  await page.waitForTimeout(500);
  await expectMenuClosed(page);
  await expect(button).toHaveAttribute('aria-expanded', 'false');
});

test("the menu button's icon is 20 px (en)", async ({ page }) => {
  await openDashboard(page, 'en', 320);
  const icon = await page
    .locator('.app-header__menu .anticon')
    .evaluate((el) => getComputedStyle(el).fontSize);
  expect(icon, 'the icon of the menu button').toBe('20px');
});

test("an entry's focus ring in the menu is a 2 px teal outline (en)", async ({ page }) => {
  await openDashboard(page, 'en', 320);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expectMenuOpen(page);
  const ring = await page
    .locator('.app-nav-drawer [role="menuitem"]:focus-visible')
    .evaluate((el) => {
      const style = getComputedStyle(el);
      return { width: style.outlineWidth, style: style.outlineStyle, colour: style.outlineColor };
    });
  expect(ring, 'the focus ring of an entry').toEqual({
    width: '2px',
    style: 'solid',
    colour: 'rgb(92, 200, 207)',
  });
});

test('a tap on the mask and the close button close the menu at 375 px (en)', async ({ page }) => {
  await openDashboard(page, 'en', 375);
  const button = menuButton(page, 'en');

  await button.click();
  await expectMenuOpen(page);
  // Right of the 280 px panel: the dimmed page.
  await page.locator('.app-nav-drawer .ant-drawer-mask').click({ position: { x: 340, y: 360 } });
  await expectMenuClosed(page);
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-expanded', 'false');

  await button.click();
  await expectMenuOpen(page);
  await page.getByRole('button', { name: 'Close menu' }).click();
  await expectMenuClosed(page);
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
});

test('widening the window closes the menu and brings the side column back (en)', async ({
  page,
}) => {
  await openDashboard(page, 'en', 375);
  const button = menuButton(page, 'en');
  await button.click();
  await expectMenuOpen(page);

  await page.setViewportSize({ width: 1280, height: 800 });
  await expectMenuClosed(page);
  await expect(page.locator('.ant-drawer-mask')).toHaveCount(0);
  await expect
    .poll(
      () =>
        page.locator('.app-sider').evaluate((el) => Math.round(el.getBoundingClientRect().width)),
      {
        message: 'the side column at 1280 px',
      },
    )
    .toBe(208);
  await expect(page.locator('.app-header__menu')).toHaveCount(0);
  // Opening the menu locks the page's scroll; nothing of that is left behind.
  expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');

  await page.setViewportSize({ width: 375, height: HEIGHT });
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expectMenuClosed(page);
});

test("the browser's Back button closes the menu (en)", async ({ page }) => {
  await openDashboard(page, 'en', 375);
  const button = menuButton(page, 'en');
  await button.click();
  await expectMenuOpen(page);
  await page.locator('.app-nav-drawer .ant-menu-item', { hasText: /^Cases$/ }).click();
  await expect(page).toHaveURL(/\/cases$/);
  await expectMenuClosed(page);

  await button.click();
  await expectMenuOpen(page, 'the menu opens on the cases page');
  await page.goBack();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expectMenuClosed(page);
  await expect(button).toHaveAttribute('aria-expanded', 'false');
});

test('with reduced motion the menu has no transition (en)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openDashboard(page, 'en', 375);
  await menuButton(page, 'en').click();
  await expectMenuOpen(page);
  const duration = await page
    .locator('.app-nav-drawer .ant-drawer-content-wrapper')
    .evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(duration, 'the transition of the menu panel').toBe('0s');
});

/** Records whether a side column is ever added to the page, from the first node on. */
async function watchForSider(page: Page) {
  await page.addInitScript(() => {
    const seen = { sider: false };
    (window as unknown as { __sider: typeof seen }).__sider = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (
            node instanceof Element &&
            (node.matches('.ant-layout-sider') || node.querySelector('.ant-layout-sider'))
          )
            seen.sider = true;
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
}

const sawSider = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sider: { sider: boolean } }).__sider.sider);

test('a first load at 375 px never draws the side column (en)', async ({ page }) => {
  await watchForSider(page);
  await openDashboard(page, 'en', 375);
  await expect(menuButton(page, 'en')).toBeVisible();
  expect(await sawSider(page)).toBe(false);
});

test('the same watch sees the side column on a first load at 1280 px (en)', async ({ page }) => {
  await watchForSider(page);
  await openDashboard(page, 'en', 1280);
  await expect(page.locator('.app-sider')).toBeVisible();
  expect(await sawSider(page)).toBe(true);
});
