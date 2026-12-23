/**
 * Real-browser check of the focus of the light pages' fields under forced colours (production
 * build, mocked API). Forced colours drop the shadow that shows a focused field and paint every
 * border alike, so a focused field takes a 2 px outline in the system highlight colour, one pixel
 * off, by Tab and by click alike. The colour is compared with `Highlight` as the browser resolves
 * it. In normal colours the fields keep antd's own focus border and shadow.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { dashboardBody } from './fixtures/dashboard';
import {
  LIGHT_RING,
  expectNoRing,
  expectOnlyRing,
  fieldLook,
  note,
  ringsOnPage,
  tabTo,
  tabWithin,
} from './fixtures/focusRing';

const STUDY_ID = '73737373-7373-4373-8373-737373737373';
const JOB_ID = '74747474-7474-4474-8474-747474747474';
const PATIENT_ID = '75757575-7575-4575-8575-757575757575';
const HEIGHT = 900;

const admin = { id: 'u1', username: 'admin', fullName: 'Admin Demo', roles: ['ADMIN'] };

const emptyPage = { content: [], page: 0, size: 20, totalElements: 0, totalPages: 0 };

const casesPage = {
  content: [
    {
      id: PATIENT_ID,
      code: 'CASE-FIELD',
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

const usersPage = {
  content: [
    {
      id: 'c0c0c0c0-c0c0-4c0c-8c0c-000000000001',
      username: 'admin',
      fullName: 'Admin Demo',
      email: null,
      roles: ['ADMIN'],
      status: 'ACTIVE',
      passwordChangeRequired: false,
      version: 0,
      lastLoginAt: null,
      createdAt: '2026-11-25T08:00:00Z',
    },
  ],
  page: 0,
  size: 20,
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
    'GET /api/v1/settings': { zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    'GET /api/v1/dashboard': dashboardBody(JOB_ID, STUDY_ID),
    'GET /api/v1/patients': casesPage,
    'GET /api/v1/admin/users': usersPage,
    'GET /api/v1/admin/audit': emptyPage,
    'GET /api/v1/admin/audit/actions': ['LOGIN_FAILED'],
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

async function open(
  page: Page,
  path: string,
  { width = 1440, signedIn = true, forced = true } = {},
) {
  if (forced) await page.emulateMedia({ forcedColors: 'active' });
  await page.setViewportSize({ width, height: width < 600 ? 800 : HEIGHT });
  await serve(page, { signedIn });
  await page.goto(path);
}

/** A system colour as the browser resolves it, from a probe that also checks border and outline agree. */
async function systemColour(page: Page, name: string) {
  const resolved = await page.evaluate((colour) => {
    const probe = document.createElement('div');
    probe.style.cssText = `border: 1px solid ${colour}; outline: 1px solid ${colour};`;
    document.body.append(probe);
    const style = getComputedStyle(probe);
    const found = { border: style.borderTopColor, outline: style.outlineColor };
    probe.remove();
    return found;
  }, name);
  expect(resolved.border).toBe(resolved.outline);
  return resolved.outline;
}

function record(label: string, ring: Parameters<typeof note>[1]) {
  test.info().annotations.push({ type: 'ring', description: note(label, ring) });
}

/** The border of a field before and after its focus, for the record of the run. */
function recordBorder(
  label: string,
  before: { colour: string; width: string },
  after: { colour: string; width: string },
) {
  test.info().annotations.push({
    type: 'border',
    description: `${label}: ${before.width} ${before.colour} before, ${after.width} ${after.colour} after`,
  });
}

/**
 * After the focus: one element draws an outline, a 2 px solid one in `Highlight`, one pixel off,
 * that nothing clips and that keeps 3:1 on its surface. antd's fields ease their state in, so the
 * outline is awaited in its final colour first.
 */
async function expectFieldRing(
  page: Page,
  label: string,
  { around = true, highlight }: { around?: boolean; highlight: string },
) {
  await expect
    .poll(async () => (await ringsOnPage(page)).map((r) => `${r.width} ${r.colour}`))
    .toEqual([`2px ${highlight}`]);
  const ring = await expectOnlyRing(page, { colour: highlight, offset: '1px', around });
  expect(ring.clippedBy, `${label}: the ring is not cut off`).toBeNull();
  expect(ring.contrast, label).toBeGreaterThanOrEqual(3);
  record(label, ring);
  return ring;
}

const wrapper = (page: Page, field: Locator) =>
  page.locator('.ant-input-affix-wrapper, .ant-input-number', { has: field }).first();

const box = async (target: Locator) => {
  const found = await target.boundingBox();
  if (!found) throw new Error('the field has no box');
  return found;
};

const settled = (dialog: Locator) => expect(dialog).not.toHaveClass(/ant-zoom-/);

test.describe('forced colours', () => {
  test('the sign-in fields show the outline by Tab', async ({ page }) => {
    await open(page, '/login', { signedIn: false });
    const highlight = await systemColour(page, 'Highlight');
    for (const name of ['Username', 'Password']) {
      const field = page.getByLabel(name, { exact: true });
      const outer = wrapper(page, field);
      await expect(outer).toBeVisible();
      const before = await box(outer);
      await tabTo(page, field);
      await expectFieldRing(page, name, { highlight });
      expect((await fieldLook(outer)).width).toBe('1px');
      expect(await box(outer)).toEqual(before);
    }
  });

  test('the same fields show it by a click', async ({ page }) => {
    await open(page, '/login', { signedIn: false });
    const highlight = await systemColour(page, 'Highlight');
    for (const name of ['Username', 'Password']) {
      await page.getByLabel(name, { exact: true }).click();
      await expectFieldRing(page, `${name} by click`, { highlight });
    }
  });

  test('the cases search shows it beside its button', async ({ page }) => {
    await open(page, '/cases');
    const highlight = await systemColour(page, 'Highlight');
    const search = page.getByPlaceholder('Search by case code or note');
    await expect(page.getByRole('link', { name: 'CASE-FIELD' })).toBeVisible();
    await tabTo(page, search);
    await expectFieldRing(page, 'cases search', { highlight });
  });

  test("the new case dialog's number and text fields show it", async ({ page }) => {
    await open(page, '/cases');
    const highlight = await systemColour(page, 'Highlight');
    await page.getByRole('button', { name: 'New case' }).click();
    await settled(page.getByRole('dialog'));
    await tabWithin(page, page.getByRole('spinbutton', { name: 'Birth year' }));
    await expectFieldRing(page, 'birth year', { highlight });
    await tabWithin(page, page.getByRole('textbox', { name: 'Note' }));
    await expectFieldRing(page, 'note', { highlight });
  });

  test('a plain field shows it on the field itself, by Tab and by a click', async ({ page }) => {
    await open(page, '/admin/users');
    const highlight = await systemColour(page, 'Highlight');
    await page.getByRole('button', { name: 'New user' }).click();
    await settled(page.getByRole('dialog'));
    const username = page.getByRole('textbox', { name: 'Username' });
    await tabWithin(page, username);
    await expectFieldRing(page, 'username by Tab', { around: false, highlight });
    await page.keyboard.press('Shift+Tab');
    await username.click();
    await expectFieldRing(page, 'username by click', { around: false, highlight });
  });

  test("the users page's role list shows it closed and open", async ({ page }) => {
    await open(page, '/admin/users');
    const highlight = await systemColour(page, 'Highlight');
    const role = page.getByRole('combobox', { name: 'Role' });
    await expect(page.getByRole('row', { name: /admin/ })).toBeVisible();
    await tabTo(page, role);
    await expectFieldRing(page, 'role closed', { highlight });
    await page.keyboard.press('ArrowDown');
    await expect(role).toHaveAttribute('aria-expanded', 'true');
    await expectFieldRing(page, 'role open', { highlight });
    await page.keyboard.press('Escape');
    await expect(role).toHaveAttribute('aria-expanded', 'false');
    await expectFieldRing(page, 'role closed again', { highlight });
    await role.click();
    await expect(role).toHaveAttribute('aria-expanded', 'true');
    await expectFieldRing(page, 'role open by click', { highlight });
    await page.keyboard.press('Escape');
  });

  test("the audit log's entity type field shows it closed and open", async ({ page }) => {
    await open(page, '/admin/audit');
    const highlight = await systemColour(page, 'Highlight');
    const entity = page.getByRole('combobox', { name: 'Entity type' });
    await expect(entity).toBeVisible();
    await tabTo(page, entity);
    await expectFieldRing(page, 'entity type closed', { highlight });
    await page.keyboard.press('ArrowDown');
    await expect(entity).toHaveAttribute('aria-expanded', 'true');
    await expectFieldRing(page, 'entity type open', { highlight });
    await page.keyboard.press('Escape');
  });

  test("the dashboard's date range shows it on either input", async ({ page }) => {
    await open(page, '/dashboard?from=2026-01-01&to=2026-01-15');
    const highlight = await systemColour(page, 'Highlight');
    const inputs = page.locator('.dashboard__range .ant-picker-range input');
    await expect(inputs).toHaveCount(2);
    await tabTo(page, inputs.first());
    await expectFieldRing(page, 'range start', { highlight });
    await page.keyboard.press('Tab');
    await expectFieldRing(page, 'range end', { highlight });
    await page.keyboard.press('Escape');
    await inputs.nth(1).click();
    await expectFieldRing(page, 'range end by click', { highlight });
  });

  test('the date range marks its active input with the bar and the selected text', async ({
    page,
  }) => {
    await open(page, '/dashboard?from=2026-01-01&to=2026-01-15');
    const inputs = page.locator('.dashboard__range .ant-picker-range input');
    const parts = page.locator('.dashboard__range .ant-picker-input');
    const bar = page.locator('.dashboard__range .ant-picker-active-bar');
    await expect(inputs).toHaveCount(2);
    for (const index of [0, 1]) {
      if (index === 0) await tabTo(page, inputs.first());
      else await page.keyboard.press('Tab');
      await expect(parts.nth(index)).toHaveClass(/ant-picker-input-active/);
      await expect(parts.nth(1 - index)).not.toHaveClass(/ant-picker-input-active/);
      await expect.poll(async () => bar.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
      const target = await box(inputs.nth(index));
      await expect
        .poll(async () => {
          const found = await box(bar);
          return Math.abs(found.x - target.x) <= 1 && Math.abs(found.width - target.width) <= 1;
        })
        .toBe(true);
      await expect
        .poll(async () =>
          inputs.nth(index).evaluate((el) => {
            const field = el as HTMLInputElement;
            return field.selectionStart === 0 && field.selectionEnd === field.value.length;
          }),
        )
        .toBe(true);
    }
  });

  test('a focused field in an error state shows the outline and keeps its message', async ({
    page,
  }) => {
    await open(page, '/login', { signedIn: false });
    const highlight = await systemColour(page, 'Highlight');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const message = page.getByText('Enter your username');
    await expect(message).toBeVisible();
    const username = page.getByLabel('Username', { exact: true });
    const outer = wrapper(page, username);
    await expect(outer).toHaveClass(/ant-input-status-error/);
    const before = await fieldLook(outer);
    expect(before.width).toBe('1px');
    await tabTo(page, username);
    await expectFieldRing(page, 'sign-in username in error', { highlight });
    const after = await fieldLook(outer);
    recordBorder('sign-in username in error', before, after);
    expect({ colour: after.colour, width: after.width }).toEqual({
      colour: before.colour,
      width: before.width,
    });
    await expect(message).toBeVisible();
  });

  test('a plain field in an error state shows it too', async ({ page }) => {
    await open(page, '/admin/users');
    const highlight = await systemColour(page, 'Highlight');
    await page.getByRole('button', { name: 'New user' }).click();
    await settled(page.getByRole('dialog'));
    await page.getByRole('button', { name: 'Create user' }).click();
    await expect(page.getByText('Enter a username')).toBeVisible();
    const username = page.getByRole('textbox', { name: 'Username' });
    await expect(username).toHaveClass(/ant-input-status-error/);
    const before = await fieldLook(username);
    expect(before.width).toBe('1px');
    await tabWithin(page, username);
    await expectFieldRing(page, 'username in error', { around: false, highlight });
    const after = await fieldLook(username);
    recordBorder('username in error', before, after);
    // A focused plain input's own 1 px border reads in the system highlight under forced colours, with or without the outline.
    expect({ colour: after.colour, width: after.width }).toEqual({
      colour: highlight,
      width: '1px',
    });
    await expect(page.getByText('Enter a username')).toBeVisible();
  });

  test('a checkbox and a filled button keep their indicator', async ({ page }) => {
    await open(page, '/admin/users');
    const canvasText = await systemColour(page, 'CanvasText');
    const highlight = await systemColour(page, 'Highlight');
    await page.getByRole('button', { name: 'New user' }).click();
    await settled(page.getByRole('dialog'));
    await tabWithin(page, page.getByRole('dialog').getByRole('checkbox').first());
    const checkbox = await expectOnlyRing(page, {
      colour: canvasText,
      offset: '1px',
      around: true,
    });
    record('checkbox', checkbox);
    await tabWithin(page, page.getByRole('button', { name: 'Create user' }));
    const button = await expectOnlyRing(page, { colour: highlight, offset: '2px' });
    record('filled button', button);
  });

  test('nothing clips the outline at 375 px', async ({ page }) => {
    await open(page, '/cases', { width: 375 });
    const highlight = await systemColour(page, 'Highlight');
    await expect(page.getByRole('link', { name: 'CASE-FIELD' })).toBeVisible();
    await tabTo(page, page.getByPlaceholder('Search by case code or note'));
    await expectFieldRing(page, 'cases search at 375', { highlight });

    await page.goto('/admin/users');
    await expect(page.getByRole('combobox', { name: 'Role' })).toBeVisible();
    await tabTo(page, page.getByRole('combobox', { name: 'Role' }));
    await expectFieldRing(page, 'role at 375', { highlight });

    await page.goto('/dashboard?from=2026-01-01&to=2026-01-15');
    const inputs = page.locator('.dashboard__range .ant-picker-range input');
    await expect(inputs).toHaveCount(2);
    await tabTo(page, inputs.first());
    await expectFieldRing(page, 'range at 375', { highlight });
    await page.keyboard.press('Escape');

    await page.goto('/admin/audit');
    await expect(page.getByRole('combobox', { name: 'Entity type' })).toBeVisible();
    await tabTo(page, page.getByRole('combobox', { name: 'Entity type' }));
    await expectFieldRing(page, 'entity type at 375', { highlight });
  });
});

test.describe('normal colours', () => {
  const FOCUS_SHADOW = 'rgba(2, 68, 62, 0.3) 0px 0px 0px 2px';

  test('the sign-in field keeps its own focus border and shadow', async ({ page }) => {
    await open(page, '/login', { signedIn: false, forced: false });
    const username = page.getByLabel('Username', { exact: true });
    const outer = wrapper(page, username);
    await tabTo(page, username);
    await expect.poll(async () => (await fieldLook(outer)).colour).toBe(LIGHT_RING);
    expect(await fieldLook(outer)).toMatchObject({
      width: '1px',
      shadow: FOCUS_SHADOW,
      outline: 'none',
    });
    await expectNoRing(page);
  });

  test('a list keeps its own focus border and shadow', async ({ page }) => {
    await open(page, '/admin/users', { forced: false });
    const role = page.getByRole('combobox', { name: 'Role' });
    const select = page.locator('.ant-select', { has: role }).first();
    await tabTo(page, role);
    await expect.poll(async () => (await fieldLook(select)).colour).toBe(LIGHT_RING);
    expect(await fieldLook(select)).toMatchObject({
      width: '1px',
      shadow: FOCUS_SHADOW,
      outline: 'none',
    });
    await expectNoRing(page);
  });

  test('the date range keeps its own focus border and shadow', async ({ page }) => {
    await open(page, '/dashboard?from=2026-01-01&to=2026-01-15', { forced: false });
    const inputs = page.locator('.dashboard__range .ant-picker-range input');
    const range = page.locator('.dashboard__range .ant-picker-range');
    await tabTo(page, inputs.first());
    await expect.poll(async () => (await fieldLook(range)).colour).toBe(LIGHT_RING);
    expect(await fieldLook(range)).toMatchObject({
      width: '1px',
      shadow: FOCUS_SHADOW,
      outline: 'none',
    });
    await expectNoRing(page);
  });

  test('a plain field in the new user dialog draws no outline', async ({ page }) => {
    await open(page, '/admin/users', { forced: false });
    await page.getByRole('button', { name: 'New user' }).click();
    await settled(page.getByRole('dialog'));
    await tabWithin(page, page.getByRole('textbox', { name: 'Username' }));
    await expectNoRing(page);
  });
});
