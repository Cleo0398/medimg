/**
 * The README screenshot tour. It follows the demo users through the app on the seeded sample
 * cases (public data only) and saves seven pictures plus a short recording of the 3D view.
 *
 * Needs the stack with the samples seeded and analysed; see `playwright.tour.config.ts`.
 * The shots: 01 X-ray viewer with the mass heatmap, 02 CT MPR with the crosshair on the
 * liver, 03 CT 3D view, 04 signed report, 05 sample gallery, 06 admin users, 07 dashboard.
 * The file names are the contract with the job that shrinks and publishes them.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  createCase,
  signInToDashboard,
  signOut,
  uniqueCode,
  upload,
  watchForErrors,
} from '../e2e-stack/support';
import { ja } from '../src/i18n/locales/ja';
import { ko } from '../src/i18n/locales/ko';
import { canvasHasContent, outDir, reviewDir, settle, shot, tourPassword } from './shots';

/** Case codes made by `tools/seed_samples.py` from the sample folders. */
const XRAY_CODE = 'SAMPLE-CXR-00000045_000'; // NIH ChestX-ray14, label "Cardiomegaly"
/** The README X-ray: NIH marked the mass with a box, and the heatmap peak falls inside it. */
const MASS_CODE = 'SAMPLE-CXR-00018101_012'; // NIH ChestX-ray14, label "Mass"
const MASS_FILE = join('cxr-00018101_012', 'xray.png');
const CT_CODE = 'SAMPLE-S0011'; // TotalSegmentator, neck to pelvis
const CT_ORGAN = /^Show liver on MPR$/i;
const VIEWPORT = { width: 1440, height: 900 };
/** Tall enough for the whole signed report at 1440 px wide. */
const REPORT_WINDOW = { width: 1440, height: 1400 };

/** Opens a sample case from the gallery, in its viewer on the latest finished run. */
async function openSample(page: Page, code: string): Promise<void> {
  await page.goto('/samples');
  await expect(page.getByRole('heading', { name: 'Sample cases' })).toBeVisible();
  await expect(page.locator('.ant-skeleton')).toHaveCount(0);
  const card = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: `Case ${code}` }) });
  if ((await card.count()) === 0) throw new Error(`sample ${code} not seeded`);
  await card.getByRole('button', { name: /^Open / }).click();
  await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
}

/** The same as `openSample`, without any language-dependent text: the card is found by its code. */
async function openSampleByCode(page: Page, code: string): Promise<void> {
  await page.goto('/samples');
  const card = page.getByRole('listitem').filter({ hasText: code });
  await expect(card.first()).toBeVisible({ timeout: 30_000 });
  await card.first().getByRole('button').first().click();
  await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
}

/** Waits until the CT volume and its organ overlay are drawn in the three views. */
async function waitForCt(page: Page): Promise<void> {
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 120_000 });
  await expect(page.getByText('Loading segmentation…')).toBeHidden({ timeout: 120_000 });
  for (const view of ['axial', 'coronal', 'sagittal']) {
    await expect(page.getByTestId(`mpr-${view}`)).toBeVisible();
  }
  await expect(page.getByTestId('structure-controls')).toBeVisible({ timeout: 60_000 });
}

/** Waits until the 3D scene has drawn something besides its background. */
async function waitFor3d(page: Page): Promise<void> {
  await expect(page.getByTestId('mesh-canvas')).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(() => canvasHasContent(page, 'mesh-canvas'), {
      message: '3D view stays empty',
      timeout: 120_000,
      intervals: [1_000, 2_000, 5_000],
    })
    .toBe(true);
}

/**
 * Accepts the first three AI findings of the open X-ray study, or, with `only`, the one finding
 * whose accept button matches it.
 */
async function acceptFindings(page: Page, only?: RegExp): Promise<void> {
  const accepts = page.getByRole('button', { name: /^Accept / });
  await expect(accepts.first()).toBeEnabled({ timeout: 60_000 });
  const names = (
    await accepts.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
  ).filter((name): name is string => !!name && (!only || only.test(name)));
  if (only) expect(names, 'accept buttons matching the filter').toHaveLength(1);
  names.splice(3);
  expect(names.length, 'findings to accept').toBeGreaterThan(0);
  for (const name of names) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByText('Accepted', { exact: true }).first()).toBeVisible();
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
  }
}

/** From the viewer: opens the report, fills it from the accepted findings, signs it. */
async function signReport(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open report' }).click();
  await expect(page).toHaveURL(/\/report$/);
  await page.getByRole('button', { name: 'Create report' }).click();
  await expect(page.getByText('Draft, version 1')).toBeVisible();
  await page
    .getByLabel('Impression')
    .fill(
      'AI findings reviewed on a public sample image. Demonstration report, not a clinical opinion.',
    );
  await expect(page.getByTestId('save-state')).toHaveText('All changes saved', { timeout: 15_000 });
  await page.getByRole('button', { name: /Sign and finalize/ }).click();
  await page
    .getByRole('dialog', { name: 'Sign and finalize this report?' })
    .getByRole('button', { name: 'Sign' })
    .click();
  await expect(page.getByText('Signed report, version 1')).toBeVisible({ timeout: 60_000 });
}

/** The mass X-ray as a new case of the doctor's, when the app does not let a sample be reviewed. */
async function openOwnCopyOfMass(page: Page): Promise<void> {
  const root = process.env.TOUR_SAMPLES;
  if (!root) throw new Error('TOUR_SAMPLES is not set: the sample X-ray cannot be uploaded');
  const caseId = await createCase(page, uniqueCode('TOUR-CXR'), 'README tour copy of a sample');
  await upload(
    page,
    caseId,
    { name: 'xray.png', mimeType: 'image/png', buffer: readFileSync(join(root, MASS_FILE)) },
    'Image is ready',
  );
  await page.getByRole('button', { name: 'Run AI' }).click();
  await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
  await expect(page.getByText('Done', { exact: true }).first()).toBeVisible({ timeout: 180_000 });
}

test.describe.serial('README screenshot tour', () => {
  let page: Page;
  let problems: string[];
  let ctViewerUrl = '';

  test.beforeAll(async ({ browser }) => {
    outDir();
    page = await browser.newPage();
    problems = watchForErrors(page);
    await signInToDashboard(page, 'doctor', tourPassword());
  });

  test.afterAll(async () => {
    await page.close();
  });

  test('05 the sample gallery', async () => {
    await page.goto('/samples');
    await expect(page.getByRole('heading', { name: 'Sample cases' })).toBeVisible();
    await expect(
      page.getByRole('listitem').filter({ hasText: 'Case SAMPLE-' }).first(),
    ).toBeVisible();
    // Every thumbnail drawn, none broken.
    await expect
      .poll(() =>
        page
          .locator('.sample-card__thumb')
          .evaluateAll((els) =>
            els.every((el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0),
          ),
      )
      .toBe(true);
    // A taller window for this shot, so that the side menu and all the cards fit without scrolling.
    await page.setViewportSize({ width: VIEWPORT.width, height: 1500 });
    await shot(page, '05-samples', problems);
    await page.setViewportSize(VIEWPORT);
  });

  test('01 the X-ray viewer with the mass heatmap', async () => {
    await openSample(page, MASS_CODE);
    await expect(page.getByText('Done', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('viewer-loading')).toBeHidden({ timeout: 60_000 });
    // The Mass finding: its heatmap can be checked against the box NIH marked on this image.
    const toggle = page.locator('button.finding-toggle').filter({ hasText: /\bmass\b/i });
    await expect(toggle).toHaveCount(1);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
    await shot(page, '01-xray-viewer', problems);
  });

  test('02 and 03 the CT viewer and the 3D view', async () => {
    await openSample(page, CT_CODE);
    ctViewerUrl = page.url();
    await waitForCt(page);
    // Put the crosshair on the liver, so that the three views show the organ colours.
    await page.getByRole('button', { name: CT_ORGAN }).click();
    await expect(page.getByTestId('mpr-crosshair')).toBeVisible();
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
    await shot(page, '02-ct-mpr', problems);

    await page.getByRole('tab', { name: '3D' }).click();
    await waitFor3d(page);
    await page.getByRole('button', { name: 'Fit' }).click();
    await waitFor3d(page);
    await shot(page, '03-ct-3d', problems);
  });

  test('04 the signed report', async () => {
    await openSample(page, MASS_CODE);
    // The report accepts the Mass finding only: the finding this sample's picture is about.
    const mass = /\bmass\b/i;
    try {
      await acceptFindings(page, mass);
      await signReport(page);
    } catch (error) {
      // The sample belongs to the admin who seeded it; if the app refuses the doctor's review or
      // report on it, the same picture is reviewed as the doctor's own case instead.
      console.log(`review on the sample failed (${String(error)}); using an own copy`);
      await openOwnCopyOfMass(page);
      await acceptFindings(page, mass);
      await signReport(page);
    }
    // The whole signed report, down to its impression. The clip ends 8 px into the 16 px gap below
    // the card, so the key images card stays out.
    await page.setViewportSize(REPORT_WINDOW);
    await page.evaluate(() => window.scrollTo(0, 0));
    const report = page
      .locator('.report-page__main .ant-card')
      .filter({ has: page.getByText('Signed report, version 1') });
    await expect(report).toHaveCount(1);
    await settle(page);
    const box = await report.boundingBox();
    if (!box) throw new Error('the signed report is not on the page');
    const height = Math.ceil(box.y + box.height + 8);
    expect(height, 'the signed report fits the window').toBeLessThanOrEqual(REPORT_WINDOW.height);
    const keyImages = page
      .locator('.report-page__main .ant-card')
      .filter({ has: page.getByText('Key images', { exact: true }) });
    const next = await keyImages.boundingBox();
    if (next) expect(height, 'the key images card stays out').toBeLessThanOrEqual(next.y);
    await shot(page, '04-review-report', problems, {
      clip: { x: 0, y: 0, width: REPORT_WINDOW.width, height },
    });
    await page.setViewportSize(VIEWPORT);
  });

  test('07 the dashboard', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    await expect(page.getByText('Loading charts…')).toBeHidden({ timeout: 60_000 });
    await shot(page, '07-dashboard', problems);
  });

  test('06 the admin users page', async () => {
    await signOut(page);
    await signInToDashboard(page, 'admin', tourPassword());
    await page.goto('/admin/users');
    await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible();
    await expect(page.getByRole('row').nth(1)).toBeVisible();
    await shot(page, '06-admin', problems);
  });

  test('the 3D clip: turn the organs, click one, land on the MPR', async ({ browser }) => {
    test.setTimeout(600_000);
    expect(ctViewerUrl, 'the CT viewer address from the CT shot').not.toBe('');
    // A second context records the video; it starts signed in as the doctor of the first one.
    await signOut(page);
    await signInToDashboard(page, 'doctor', tourPassword());
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      locale: 'en-US',
      timezoneId: 'Asia/Ho_Chi_Minh',
      colorScheme: 'light',
      reducedMotion: 'reduce',
      storageState: await page.context().storageState(),
      recordVideo: { dir: mkdtempSync(join(tmpdir(), 'tour-video-')), size: VIEWPORT },
    });
    let clipProblems: string[] = [];
    let startMs = 0;
    let endMs = 0;
    const video = await (async () => {
      // The video starts when the page is made, so the clock starts just before it.
      const began = Date.now();
      const clipPage = await context.newPage();
      clipProblems = watchForErrors(clipPage);
      await clipPage.goto(ctViewerUrl);
      await waitForCt(clipPage);
      await clipPage.getByRole('tab', { name: '3D' }).click();
      await waitFor3d(clipPage);
      await clipPage.mouse.move(0, 0);
      await clipPage.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await clipPage.waitForTimeout(1_300);

      const box = await clipPage.getByTestId('mesh-canvas').boundingBox();
      if (!box) throw new Error('3D canvas has no size');
      const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      startMs = Date.now() - began;

      // A short turn to the left, two seconds by the clock (a slow runner draws fewer steps).
      await clipPage.mouse.move(centre.x + 100, centre.y);
      await clipPage.mouse.down();
      const turnStart = Date.now();
      for (let step = 1; Date.now() - turnStart < 2_000; step += 1) {
        await clipPage.mouse.move(centre.x + 100 - step * 5, centre.y + step);
        await clipPage.waitForTimeout(60);
      }
      await clipPage.mouse.up();
      await clipPage.waitForTimeout(300);

      // Click near the middle of the body until a structure is hit and the MPR opens.
      const spots = [
        [0, 0],
        [-40, 10],
        [40, 10],
        [0, -50],
        [0, 50],
        [-80, 0],
        [80, 0],
      ] as const;
      const mprTab = clipPage.getByRole('tab', { name: 'MPR', selected: true });
      let landed = false;
      for (const [dx, dy] of spots) {
        await clipPage.mouse.click(centre.x + dx, centre.y + dy);
        landed = await mprTab
          .waitFor({ state: 'visible', timeout: 2_000 })
          .then(() => true)
          .catch(() => false);
        if (landed) break;
      }
      expect(landed, 'a click on the 3D view opens the MPR').toBe(true);
      await expect(clipPage.getByTestId('mpr-axial')).toBeVisible();
      await expect(clipPage.getByTestId('mpr-crosshair')).toBeVisible();
      // Let the slices and the crosshair be drawn, then mark the end: the GIF ends about 1 s after.
      await clipPage.waitForTimeout(500);
      endMs = Date.now() - began;
      return clipPage.video();
    })();
    await context.close();
    expect(clipProblems).toEqual([]);
    if (!video) throw new Error('no video was recorded');
    await video.saveAs(join(outDir(), '3d.webm'));
    await video.delete();
    writeFileSync(join(outDir(), '3d-cues.json'), JSON.stringify({ startMs, endMs }));
    expect(endMs, 'the clip ends after it starts').toBeGreaterThan(startMs);
    expect(problems).toEqual([]);
  });
});

test('vi screens at 1440 and 1280', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  await context.addInitScript(() => localStorage.setItem('medimg.lang', 'vi'));
  const viPage = await context.newPage();
  const viProblems = watchForErrors(viPage);
  try {
    reviewDir();
    await viPage.goto('/login');
    await expect(viPage.getByLabel('Tên đăng nhập', { exact: true })).toBeVisible();
    await shot(viPage, 'vi-login', viProblems, {}, reviewDir);

    await viPage.getByLabel('Tên đăng nhập', { exact: true }).fill('doctor');
    await viPage.getByLabel('Mật khẩu', { exact: true }).fill(tourPassword());
    await viPage.getByRole('button', { name: 'Đăng nhập' }).click();
    await expect(viPage).not.toHaveURL(/\/login/, { timeout: 30_000 });

    // The X-ray sample with its finished run: the findings table shows the Vietnamese names.
    await openSampleByCode(viPage, XRAY_CODE);
    await expect(viPage.getByTestId('viewer-loading')).toBeHidden({ timeout: 60_000 });
    await expect(viPage.locator('.findings__label-col .finding-label').first()).toBeVisible({
      timeout: 60_000,
    });
    await shot(viPage, 'vi-xray-viewer-1280', viProblems, {}, reviewDir);

    await viPage.setViewportSize({ width: 1440, height: 900 });
    await shot(viPage, 'vi-xray-viewer-1440', viProblems, {}, reviewDir);

    // A dialog opened from the viewer, shot while open and closed without saving.
    await viPage.getByTestId('manual-findings').getByRole('button').first().click();
    const dialog = viPage.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await shot(viPage, 'vi-dark-modal', viProblems, {}, reviewDir);
    await viPage.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // The toolbar at 1150: the view actions are in the More tools menu.
    await viPage.setViewportSize({ width: 1150, height: 800 });
    const more = viPage.getByRole('button', { name: 'Thêm công cụ' });
    await more.click();
    const dropdown = viPage.locator('.ant-dropdown:not(.ant-dropdown-hidden)');
    await expect(dropdown).toBeVisible();
    await shot(viPage, 'vi-more-tools-1150', viProblems, {}, reviewDir);
    await viPage.keyboard.press('Escape');
    await expect(dropdown).toBeHidden();
    await viPage.setViewportSize({ width: 1280, height: 800 });

    // The CT sample in the MPR, with the crosshair on the liver.
    await openSampleByCode(viPage, CT_CODE);
    await expect(viPage.getByTestId('structure-controls')).toBeVisible({ timeout: 120_000 });
    for (const view of ['axial', 'coronal', 'sagittal']) {
      await expect(viPage.getByTestId(`mpr-${view}`)).toBeVisible();
    }
    await viPage
      .getByTestId('structure-liver')
      .locator('.structure-row__main button')
      .last()
      .click();
    await expect(viPage.getByTestId('mpr-crosshair')).toBeVisible();
    await viPage.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
    await shot(viPage, 'vi-ct-mpr-1280', viProblems, {}, reviewDir);
    // The bar above the CT image on its own, to check the labelled report buttons fit.
    const barBox = await viPage.locator('.viewer-bar--tabs').boundingBox();
    expect(barBox).not.toBeNull();
    if (barBox) await shot(viPage, 'vi-ct-bar-1280', viProblems, { clip: barBox }, reviewDir);
    await viPage.setViewportSize({ width: 1440, height: 900 });
    await shot(viPage, 'vi-ct-mpr-1440', viProblems, {}, reviewDir);
    expect(viProblems).toEqual([]);
  } finally {
    await context.close();
  }
});

/** A browser context in Vietnamese with the doctor signed in, for the review pictures. */
async function viDoctorContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  await context.addInitScript(() => localStorage.setItem('medimg.lang', 'vi'));
  return context;
}

async function signInVi(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Tên đăng nhập', { exact: true }).fill('doctor');
  await page.getByLabel('Mật khẩu', { exact: true }).fill(tourPassword());
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
}

const REVIEW_SIZES = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 768, height: 900 },
  { width: 320, height: 720 },
] as const;

test('vi cases list, case page and dashboard', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await viDoctorContext(browser);
  const page = await context.newPage();
  const problems = watchForErrors(page);
  try {
    reviewDir();
    await signInVi(page);

    // The cases list with the seeded samples, at the four review widths.
    for (const size of REVIEW_SIZES) {
      await page.setViewportSize(size);
      await page.goto('/cases');
      await expect(page.getByRole('link', { name: XRAY_CODE })).toBeVisible({ timeout: 30_000 });
      await shot(
        page,
        `vi-cases-${size.width}`,
        problems,
        { fullPage: size.width <= 768 },
        reviewDir,
      );
    }

    // A search that matches nothing.
    for (const size of REVIEW_SIZES) {
      await page.setViewportSize(size);
      await page.goto('/cases?q=khong-co-ca-nao-ten-nhu-vay');
      await expect(page.getByRole('button', { name: 'Xoá tìm kiếm' })).toBeVisible();
      await shot(page, `vi-cases-no-match-${size.width}`, problems, {}, reviewDir);
    }

    // The dashboard.
    for (const size of REVIEW_SIZES.slice(0, 2)) {
      await page.setViewportSize(size);
      await page.goto('/dashboard');
      await expect(page.locator('.stat-card')).toHaveCount(5);
      await expect(page.getByTestId('daily-chart')).toBeVisible({ timeout: 30_000 });
      await shot(page, `vi-dashboard-${size.width}`, problems, { fullPage: true }, reviewDir);
    }

    // The case page of the X-ray sample.
    for (const size of [REVIEW_SIZES[0], REVIEW_SIZES[3]]) {
      await page.setViewportSize(size);
      await page.goto(`/cases?q=${XRAY_CODE}`);
      await page.getByRole('link', { name: XRAY_CODE }).click();
      await expect(page.getByRole('region', { name: 'Thông tin ca' })).toBeVisible();
      await expect(page.locator('.study-card')).toBeVisible({ timeout: 30_000 });
      await shot(page, `vi-case-page-${size.width}`, problems, { fullPage: true }, reviewDir);
    }
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
});

test('vi cases list with no cases at all', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await viDoctorContext(browser);
  // Only this review picture needs a list with no cases; the stack always has its samples.
  await context.route(/\/api\/v1\/patients(\?.*)?$/, (route) =>
    route.fulfill({
      json: { content: [], page: 0, size: 10, totalElements: 0, totalPages: 0 },
    }),
  );
  const page = await context.newPage();
  const problems = watchForErrors(page);
  try {
    reviewDir();
    await signInVi(page);
    for (const size of [REVIEW_SIZES[0], REVIEW_SIZES[3]]) {
      await page.setViewportSize(size);
      await page.goto('/cases');
      await expect(page.getByText('Chưa có ca nào')).toBeVisible();
      await shot(page, `vi-cases-empty-${size.width}`, problems, {}, reviewDir);
    }
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
});

/** The Japanese and Korean texts the review pictures need, from the files the app itself reads. */
const CJK_REVIEW = [
  { code: 'ja', locale: 'ja-JP', words: ja },
  { code: 'ko', locale: 'ko-KR', words: ko },
] as const;

for (const { code, locale, words } of CJK_REVIEW) {
  test(`${code} cases list, X-ray viewer and CT MPR`, async ({ browser }) => {
    test.setTimeout(300_000);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      locale,
      timezoneId: 'Asia/Ho_Chi_Minh',
      colorScheme: 'light',
      reducedMotion: 'reduce',
    });
    await context.addInitScript((lang) => localStorage.setItem('medimg.lang', lang), code);
    const page = await context.newPage();
    const problems = watchForErrors(page);
    try {
      reviewDir();
      await page.goto('/login');
      await page.getByLabel(words.auth.username, { exact: true }).fill('doctor');
      await page.getByLabel(words.auth.password, { exact: true }).fill(tourPassword());
      await page.getByRole('button', { name: words.auth.submit }).click();
      await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
      await expect(page.locator('html')).toHaveAttribute('lang', code);

      // The cases list; the Korean one is also shot stacked, at 320.
      await page.goto('/cases');
      await expect(page.getByRole('link', { name: XRAY_CODE })).toBeVisible({ timeout: 30_000 });
      await shot(page, `${code}-cases-1440`, problems, {}, reviewDir);
      if (code === 'ko') {
        await page.setViewportSize({ width: 320, height: 720 });
        await page.goto('/cases');
        await expect(page.getByRole('link', { name: XRAY_CODE })).toBeVisible({ timeout: 30_000 });
        await shot(page, 'ko-cases-320', problems, { fullPage: true }, reviewDir);
        await page.setViewportSize({ width: 1440, height: 900 });
      }

      // The X-ray sample with its finished run: the findings table and the AI panel.
      await openSampleByCode(page, XRAY_CODE);
      await expect(page.getByTestId('viewer-loading')).toBeHidden({ timeout: 60_000 });
      await expect(page.locator('.findings__label-col .finding-label').first()).toBeVisible({
        timeout: 60_000,
      });
      await shot(page, `${code}-xray-viewer-1440`, problems, {}, reviewDir);

      // The CT sample in the MPR, with the crosshair on the liver.
      await openSampleByCode(page, CT_CODE);
      await expect(page.getByTestId('structure-controls')).toBeVisible({ timeout: 120_000 });
      for (const view of ['axial', 'coronal', 'sagittal']) {
        await expect(page.getByTestId(`mpr-${view}`)).toBeVisible();
      }
      await page
        .getByTestId('structure-liver')
        .locator('.structure-row__main button')
        .last()
        .click();
      await expect(page.getByTestId('mpr-crosshair')).toBeVisible();
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
      await shot(page, `${code}-ct-mpr-1440`, problems, {}, reviewDir);
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  });
}
