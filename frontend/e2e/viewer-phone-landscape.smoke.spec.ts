/**
 * Real-browser check of the viewer on a phone held sideways, under 576 px wide and at most 500 px
 * high (production build, mocked API and storage). There the series sit beside the image, the image
 * area is the window less the banner and the header, and the header is one row with its tagline
 * hidden, so the image and its toolbar are whole on the first view. One pixel outside each bound,
 * and at every other window, the layout is the one the window had before. Everything is read from
 * boxes (`getBoundingClientRect`) with limits, never from line counts, because a wider font wraps
 * text that a narrower one does not.
 *
 * The toolbars' slack is read by `slackOf`: the bar's right edge less the largest right edge of any
 * control inside it, over all its rows (buttons, segmented controls, comboboxes and sliders), with
 * the bar's box height. The reads are annotations, not assertions; the limits are asserted.
 */
import { expect, test, type Page } from '@playwright/test';
import { expectCanvasDrawn } from './fixtures/canvasDrawn';
import { layoutOf, must, openCt, openMeshTab, type Layout, type Size } from './fixtures/ctViewer';
import { LANGS, MESSAGES, type Lang } from './fixtures/languages';
import { openXray, serveXray, XRAY } from './fixtures/xrayViewer';

const key = (size: Size) => `${size.width}x${size.height}`;

/** Where the fit applies, and the corner windows of its bounds. */
const FIX: Size[] = [
  { width: 568, height: 320 },
  { width: 575, height: 390 },
  { width: 552, height: 360 },
];
const CORNERS: Size[] = [
  { width: 552, height: 314 },
  { width: 575, height: 500 },
];

/** One pixel outside each bound, and 576 x 390, where the rule from 576 px takes over. */
const BOUNDS: Size[] = [
  { width: 551, height: 390 },
  { width: 575, height: 501 },
  { width: 575, height: 313 },
];
const BESIDE: Size[] = [
  { width: 576, height: 390 },
  { width: 800, height: 600 },
  { width: 1024, height: 600 },
];
const STACKED: Size[] = [
  { width: 320, height: 800 },
  { width: 375, height: 667 },
  { width: 375, height: 800 },
  { width: 390, height: 844 },
  { width: 540, height: 360 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
];
const COLUMNS: Size[] = [
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
];

/** The image area's floors at the two windows with their own 3D floors; 70 % of the window less 0.5 elsewhere. */
const AREA_FLOOR: Record<string, number> = { '575x390': 272.5, '568x320': 223.5 };
/** The 3D area's and the scene's floors at 552x360, 575x390 and 568x320, before any growth of the rows above. */
const MESH_FLOOR: Record<string, { area: number; scene: number; image: number }> = {
  // Read at exactly this window on the build before the rule: the stacked layout's image area,
  // 3D area and scene.
  '552x360': { area: 113.5, scene: 73.5, image: 251.5 },
  '575x390': { area: 134.5, scene: 94.5, image: 272.5 },
  '568x320': { area: 85.5, scene: 45.5, image: 223.5 },
};

/**
 * The canvas under the bars. 65 px at every fix window and the 575 x 500 corner; the 552 x 314
 * corner has an image area of 220 px, so a font that wraps the hint leaves less, and 40 px still
 * catches a canvas that collapses.
 */
const canvasFloor = (size: Size) => (key(size) === '552x314' ? 40 : 65);

/**
 * The MPR views under their toolbar. At 568 x 320 the CT viewer bar can take its 79 px shape on a
 * wider font, which leaves 53 px, so the floor is 50 there; 40 px at the 552 x 314 corner, as for
 * the canvas; 65 px elsewhere.
 */
const mprFloor = (size: Size) => (key(size) === '568x320' ? 50 : key(size) === '552x314' ? 40 : 65);

const areaFloor = (size: Size) => AREA_FLOOR[key(size)] ?? size.height * 0.7 - 0.5;

interface Extra {
  scrollHeight: number;
  scrollWidth: number;
  clientWidth: number;
  tagline: string | null;
  canvas: { top: number; bottom: number; height: number } | null;
}

async function extraOf(page: Page): Promise<Extra> {
  return page.evaluate(() => {
    const tagline = document.querySelector('.app-header__tagline');
    const canvas = document.querySelector('.viewer-page__canvas')?.getBoundingClientRect();
    return {
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      tagline: tagline ? getComputedStyle(tagline).display : null,
      canvas: canvas ? { top: canvas.top, bottom: canvas.bottom, height: canvas.height } : null,
    };
  });
}

/** The bar's height, its controls and its slack, as the file's header defines them. */
async function slackOf(page: Page, selector: string, label: string) {
  const read = await page.evaluate((query) => {
    const bars = Array.from(document.querySelectorAll(query)).filter(
      (el) => el.getBoundingClientRect().height > 0,
    );
    const bar = bars.at(-1);
    if (!bar) return null;
    const r = bar.getBoundingClientRect();
    const last = Array.from(
      bar.querySelectorAll('button, .ant-segmented, [role="combobox"], [role="slider"]'),
    )
      .map((el) => el.getBoundingClientRect())
      .filter((c) => c.width > 0 && c.height > 0)
      .reduce((end, c) => Math.max(end, c.right), 0);
    return { height: r.height, level: bar.className.toString(), slack: r.right - last };
  }, selector);
  const bar = must(read, `${label}: the bar`);
  test.info().annotations.push({
    type: 'slack',
    description: `${label}: ${selector} height ${Math.round(bar.height * 10) / 10} slack ${Math.round(bar.slack * 10) / 10} ${bar.level}`,
  });
  return bar;
}

/** The image area is under the header, ends in the window, and is not shorter than its floor. */
function expectFit(l: Layout, size: Size, label: string) {
  const header = must(l.header, `${label}: the header`);
  const area = must(l.area, `${label}: the image area`);
  expect.soft(l.scrollY, `${label}: the page opens at the top`).toBe(0);
  expect
    .soft(area.top, `${label}: the area starts at or below the header`)
    .toBeGreaterThanOrEqual(header.bottom - 0.5);
  expect
    .soft(area.bottom, `${label}: the area ends in the window`)
    .toBeLessThanOrEqual(l.innerHeight + 0.5);
  expect
    .soft(area.height, `${label}: the area is not shorter than its floor`)
    .toBeGreaterThanOrEqual(areaFloor(size));
  for (const [name, inner] of [
    ...l.bars.map((b) => ['the viewer bar', b] as const),
    ...l.toolbars.map((b) => ['a toolbar', b] as const),
  ]) {
    expect
      .soft(inner.top, `${label}: ${name} starts in the area`)
      .toBeGreaterThanOrEqual(area.top - 0.5);
    expect
      .soft(inner.bottom, `${label}: ${name} ends in the area`)
      .toBeLessThanOrEqual(area.bottom + 0.5);
    expect
      .soft(inner.right, `${label}: ${name} ends inside its column`)
      .toBeLessThanOrEqual(area.right + 0.5);
  }
}

/** The series are a column beside the image. */
function expectBeside(l: Layout, label: string) {
  const series = must(l.series, `${label}: the series`);
  const area = must(l.area, `${label}: the image area`);
  expect
    .soft(series.right, `${label}: the series are left of the image`)
    .toBeLessThanOrEqual(area.left + 0.5);
  expect.soft(series.width, `${label}: the column is 96 px wide`).toBeCloseTo(96, 0);
}

/** The series are a strip above the image. */
function expectStrip(l: Layout, label: string) {
  const series = must(l.series, `${label}: the series`);
  const area = must(l.area, `${label}: the image area`);
  expect
    .soft(series.bottom, `${label}: the series are above the image`)
    .toBeLessThanOrEqual(area.top + 0.5);
}

/**
 * Sets the window, reads the page from its top, and waits for the page to settle at the new size:
 * two animation frames, so the observers have run, then the header's published height equal to its
 * box, as the first frame of a fresh page would have it. The `drawn` element is still there: the
 * X-ray canvas unless the caller names another.
 */
async function resizeAndWait(page: Page, size: Size, drawn = '.image-viewer canvas') {
  await page.setViewportSize(size);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const header = document.querySelector('.app-header');
          const published = getComputedStyle(document.documentElement)
            .getPropertyValue('--header-h')
            .trim();
          return header
            ? published === `${Math.ceil(header.getBoundingClientRect().height)}px`
            : false;
        }),
      { message: "the header's published height matches its box" },
    )
    .toBe(true);
  await expect(page.locator(drawn).first()).toBeVisible();
}

interface MprRead {
  toolbar: Box | null;
  grid: Box | null;
  hint: Box | null;
  aria: string;
}

interface Box {
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/** The MPR toolbar, the views and the hint under them, with the MPR view's accessibility tree. */
async function mprOf(page: Page): Promise<MprRead> {
  const boxes = await page.evaluate(() => {
    const box = (query: string) => {
      const el = document.querySelector(query);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    return {
      toolbar: box('.mpr-view > .viewer-toolbar'),
      grid: box('.mpr-view__grid'),
      hint: box('.mpr-view > .viewer-page__hint'),
    };
  });
  return { ...boxes, aria: await page.locator('.mpr-view').ariaSnapshot() };
}

/** The first part of the MPR hint, which every language separates from the rest with " · ". */
const mprHintStart = (lang: Lang) => MESSAGES[lang].viewer.mpr.hint.split(' · ')[0] as string;

/** The header is one row with its tagline hidden, and its controls are whole and named. */
async function expectOneRowHeader(page: Page, l: Layout, lang: Lang, label: string) {
  const header = must(l.header, `${label}: the header`);
  const extra = await extraOf(page);
  expect.soft(header.height, `${label}: one row, at most 65 high`).toBeLessThanOrEqual(65);
  expect.soft(extra.tagline, `${label}: the tagline is hidden`).toBe('none');
  const m = MESSAGES[lang];
  const controls = [
    page.getByRole('button', { name: m.nav.openMenu }),
    page
      .getByRole('combobox', { name: m.header.language })
      .locator('xpath=ancestor::*[contains(@class, "lang-select__control")][1]'),
    page.getByRole('button', { name: m.header.account }),
    page.getByRole('button', { name: m.header.logout }),
  ];
  for (const control of controls) {
    await expect(control, `${label}: a header control is visible`).toBeVisible();
    const box = must(await control.boundingBox(), `${label}: a header control's box`);
    expect.soft(box.width, `${label}: wide enough to press`).toBeGreaterThanOrEqual(24);
    expect.soft(box.height, `${label}: high enough to press`).toBeGreaterThanOrEqual(24);
    expect
      .soft(box.y, `${label}: inside the header at the top`)
      .toBeGreaterThanOrEqual(header.top - 0.5);
    expect
      .soft(box.y + box.height, `${label}: inside the header at the bottom`)
      .toBeLessThanOrEqual(header.bottom + 0.5);
    expect
      .soft(box.x + box.width, `${label}: inside the window`)
      .toBeLessThanOrEqual(l.innerWidth + 0.5);
  }
}

/** The header keeps its two rows and its tagline. */
async function expectTwoRowHeader(page: Page, l: Layout, label: string) {
  const header = must(l.header, `${label}: the header`);
  const extra = await extraOf(page);
  expect.soft(header.height, `${label}: two rows`).toBeGreaterThan(70);
  expect.soft(extra.tagline, `${label}: the tagline is shown`).not.toBe('none');
}

test.describe('the X-ray viewer on a phone held sideways', () => {
  for (const size of [...FIX, ...CORNERS]) {
    test(`fits the window at ${key(size)}, with the panel shown and hidden`, async ({ page }) => {
      await openXray(page, size);
      const shown = await layoutOf(page);
      expectFit(shown, size, `${key(size)} panel shown`);
      expectBeside(shown, `${key(size)} panel shown`);
      const extra = await extraOf(page);
      const canvas = must(extra.canvas, 'the canvas');
      const area = must(shown.area, 'the area');
      expect
        .soft(canvas.bottom, 'the canvas is inside the area')
        .toBeLessThanOrEqual(area.bottom + 0.5);
      expect
        .soft(canvas.height, `the canvas is at least ${canvasFloor(size)} high`)
        .toBeGreaterThanOrEqual(canvasFloor(size));
      expect.soft(extra.scrollWidth, 'no horizontal scroll').toBeLessThanOrEqual(extra.clientWidth);
      await slackOf(page, '.viewer-page__center .viewer-toolbar', `${key(size)} X-ray toolbar`);
      const toolbar = must(shown.toolbars[0], 'the X-ray toolbar');
      expect.soft(toolbar.height, 'the X-ray toolbar is at most 80 high').toBeLessThanOrEqual(80);
      const hint = await page.evaluate(() => {
        const r = document
          .querySelector('.viewer-page__center .viewer-page__hint')
          ?.getBoundingClientRect();
        return r ? { width: r.width, height: r.height } : null;
      });
      expect.soft(hint?.height ?? 0, 'the X-ray hint is shown').toBeGreaterThanOrEqual(20);
      expect
        .soft(hint?.width ?? 0, 'the X-ray hint runs along the area')
        .toBeGreaterThanOrEqual(area.width / 2);

      await page.locator('.panel-handle').click();
      await expect(page.locator('.viewer-page__ai')).toBeHidden();
      // The click brought the handle into view; the page is read from its top again.
      await page.evaluate(() => window.scrollTo(0, 0));
      const hidden = await layoutOf(page);
      expectFit(hidden, size, `${key(size)} panel hidden`);
      expectBeside(hidden, `${key(size)} panel hidden`);
    });
  }

  for (const size of FIX) {
    test(`has a one-row header at ${key(size)}`, async ({ page }) => {
      await openXray(page, size);
      const l = await layoutOf(page);
      const banner = must(l.banner, 'the banner');
      expect.soft(banner.height, 'the banner keeps its 30 px').toBeCloseTo(30, 0);
      await expectOneRowHeader(page, l, 'en', `${key(size)} en`);
    });
  }

  for (const lang of LANGS) {
    test(`has a one-row header and a one-line banner at 568 x 320 in ${lang}`, async ({ page }) => {
      const size = { width: 568, height: 320 };
      await openXray(page, size, { lang });
      const l = await layoutOf(page);
      const banner = must(l.banner, 'the banner');
      expect.soft(banner.height, `${lang}: the banner keeps its 30 px`).toBeCloseTo(30, 0);
      expect.soft(banner.top, `${lang}: the banner is at the top`).toBe(0);
      await expectOneRowHeader(page, l, lang, `568x320 ${lang}`);
      expectFit(l, size, `568x320 ${lang}`);
    });
  }

  test('keeps a header with a 64-character account name on one row', async ({ page }) => {
    const size = { width: 552, height: 360 };
    const fullName = Array.from({ length: 64 }, (_, n) => String.fromCharCode(97 + (n % 26))).join(
      '',
    );
    await openXray(page, size, { fullName });
    const l = await layoutOf(page);
    await expectOneRowHeader(page, l, 'en', '552x360 long name');
    const label = page.locator('.app-header__user');
    const cut = await label.evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(cut, 'the name is cut by its ellipsis').toBe(true);
    const extra = await extraOf(page);
    expect(extra.scrollWidth, 'no horizontal scroll').toBeLessThanOrEqual(extra.clientWidth);
  });

  test('fits the window when the app goes from the cases list to a study, with no reload', async ({
    page,
  }) => {
    const size = { width: 568, height: 320 };
    await page.setViewportSize(size);
    await serveXray(page);
    await page.goto('/cases');
    await expect(page.locator('.app-header')).toBeVisible();
    const list = await layoutOf(page);
    await expectTwoRowHeader(page, list, 'the cases list');

    await page.evaluate((id) => {
      history.pushState({}, '', `/studies/${id}`);
      dispatchEvent(new PopStateEvent('popstate'));
    }, XRAY.study);
    await expect(page.locator('.series-thumb')).toHaveCount(XRAY.series.length);
    await expect(page.locator('.image-viewer canvas').first()).toBeVisible();
    const study = await layoutOf(page);
    expectFit(study, size, 'the study after the list');
    await expectOneRowHeader(page, study, 'en', 'the study after the list');

    await page.evaluate(() => history.back());
    await expect(page.locator('.series-thumb')).toHaveCount(0);
    const back = await layoutOf(page);
    await expectTwoRowHeader(page, back, 'the list again');
    const content = await page.evaluate(
      () =>
        document.querySelector('.app-main > .ant-layout-content')?.getBoundingClientRect().top ??
        null,
    );
    expect(content, 'nothing sits between the header and the page').toBeCloseTo(
      back.header?.bottom ?? -1,
      0,
    );
  });

  test('reaches the panel, and every thumbnail by Tab, with the tab order of the layout', async ({
    page,
  }) => {
    const size = { width: 568, height: 320 };
    await openXray(page, size);
    const first = await layoutOf(page);
    expect(first.scrollY, 'the page opens at the top').toBe(0);
    const order: string[] = [];
    const reached: number[] = [];
    await page.mouse.click(1, 1);
    for (let n = 0; n < 90; n += 1) {
      await page.keyboard.press('Tab');
      const at = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return null;
        const region = el.closest('.app-header')
          ? 'header'
          : el.closest('.viewer-page__series')
            ? 'series'
            : el.closest('.viewer-page__center')
              ? 'image'
              : el.closest('.viewer-page__ai, .panel-handle')
                ? 'panel'
                : 'other';
        const thumbs = Array.from(document.querySelectorAll('.series-thumb'));
        const series = document.querySelector('.viewer-page__series')?.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const index = thumbs.indexOf(el);
        const whole =
          !!series &&
          r.left >= series.left - 0.5 &&
          r.right <= series.right + 0.5 &&
          r.top >= series.top - 0.5 &&
          r.bottom <= series.bottom + 0.5;
        return { region, index, whole };
      });
      if (!at) continue;
      if (order.at(-1) !== at.region) order.push(at.region);
      if (at.index >= 0) {
        reached.push(at.index);
        expect.soft(at.whole, `thumbnail ${at.index} is whole in the column`).toBe(true);
      }
      if (at.region === 'panel') break;
    }
    expect(
      order.filter((r) => r !== 'other'),
      'header, then the series, then the image, then the panel',
    ).toEqual(['header', 'series', 'image', 'panel']);
    expect(reached, 'every thumbnail is reached, in order').toEqual([0, 1, 2, 3, 4, 5]);

    await page.locator('.panel-handle').scrollIntoViewIfNeeded();
    const aiLast = page.locator('.viewer-page__ai [aria-pressed], .viewer-page__ai button').last();
    await aiLast.scrollIntoViewIfNeeded();
    await expect(aiLast, 'the last item of the panel can be reached').toBeVisible();
  });

  test('keeps the layout the window had one pixel outside the bounds', async ({ page }) => {
    await openXray(page, BOUNDS[0] as Size);
    for (const size of BOUNDS) {
      await resizeAndWait(page, size);
      const l = await layoutOf(page);
      expectStrip(l, key(size));
      await expectTwoRowHeader(page, l, key(size));
      const extra = await extraOf(page);
      test.info().annotations.push({
        type: 'rest',
        description: `${key(size)}: ${JSON.stringify({
          header: l.header,
          banner: l.banner,
          series: l.series,
          area: l.area,
          bars: l.bars,
          toolbars: l.toolbars,
          scrollHeight: extra.scrollHeight,
        })}`,
      });
    }
    await resizeAndWait(page, { width: 576, height: 390 });
    const beside = await layoutOf(page);
    expectBeside(beside, '576x390');
    expectFit(beside, { width: 576, height: 390 }, '576x390');
  });

  test('keeps the layout of every other window', async ({ page }) => {
    const windows = [...STACKED, ...BESIDE, ...COLUMNS];
    await openXray(page, windows[0] as Size);
    for (const size of windows) {
      await resizeAndWait(page, size);
      const l = await layoutOf(page);
      const extra = await extraOf(page);
      const label = key(size);
      if (STACKED.some((s) => key(s) === label)) expectStrip(l, label);
      if (BESIDE.some((s) => key(s) === label)) expectBeside(l, label);
      if (COLUMNS.some((s) => key(s) === label)) {
        const series = must(l.series, `${label}: the series`);
        const area = must(l.area, `${label}: the image area`);
        expect
          .soft(series.right, `${label}: the series are left of the image`)
          .toBeLessThanOrEqual(area.left + 0.5);
      }
      test.info().annotations.push({
        type: 'rest',
        description: `${label}: ${JSON.stringify({
          header: l.header,
          banner: l.banner,
          series: l.series,
          area: l.area,
          bars: l.bars,
          toolbars: l.toolbars,
          handle: l.handle,
          ai: l.ai,
          scrollHeight: extra.scrollHeight,
          canvas: extra.canvas,
        })}`,
      });
    }
  });
});

test.describe('the CT viewer on a phone held sideways', () => {
  for (const size of FIX) {
    test(`fits the window at ${key(size)} on the MPR tab and the 3D tab`, async ({ page }) => {
      await openCt(page, size);
      const mpr = await layoutOf(page);
      expectFit(mpr, size, `${key(size)} MPR`);
      expectBeside(mpr, `${key(size)} MPR`);
      const bar = must(mpr.bars[0], 'the CT viewer bar');
      expect
        .soft(bar.height, 'the CT viewer bar is at most two rows, 80 px')
        .toBeLessThanOrEqual(80);
      await slackOf(page, '.viewer-page__center .viewer-bar', `${key(size)} CT viewer bar`);
      const grid = must(await page.locator('.mpr-view__grid').boundingBox(), 'the MPR views');
      const area = must(mpr.area, 'the area');
      expect
        .soft(grid.y + grid.height, 'the views end in the area')
        .toBeLessThanOrEqual(area.bottom + 0.5);

      await openMeshTab(page);
      const mesh = await layoutOf(page);
      expectFit(mesh, size, `${key(size)} 3D`);
      const image = must(mesh.area, 'the area');
      const body = must(mesh.body, 'the 3D area');
      const scene = must(mesh.scene, 'the scene');
      const floors = MESH_FLOOR[key(size)];
      const chrome = body.top - image.top;
      const growth = floors ? Math.max(0, chrome - (floors.image - floors.area)) : 0;
      if (floors) {
        expect
          .soft(body.height, `${key(size)}: the 3D area keeps its floor`)
          .toBeGreaterThanOrEqual(floors.area - growth);
        expect
          .soft(scene.height, `${key(size)}: the scene keeps its floor`)
          .toBeGreaterThanOrEqual(floors.scene - growth);
      }
      expect
        .soft(scene.height * 2, `${key(size)}: the scene is at least half the 3D area`)
        .toBeGreaterThanOrEqual(body.height - 1);
      expect
        .soft(body.bottom, `${key(size)}: the 3D area ends in the image area`)
        .toBeLessThanOrEqual(image.bottom + 0.5);
      expect(mesh.fold, `${key(size)}: the clipping panel is folded`).toBe(true);
      const foldBar = must(mesh.foldBar, 'the fold bar');
      expect.soft(foldBar.height, `${key(size)}: the bar is 40 high`).toBeCloseTo(40, 0);
      await slackOf(page, '.viewer-page__center .viewer-toolbar', `${key(size)} 3D toolbar`);

      await page.locator('.mesh-view__fold').click();
      const open = await layoutOf(page);
      const clip = must(open.clip, 'the sheet');
      expect
        .soft(clip.bottom, `${key(size)}: the sheet ends in the image area`)
        .toBeLessThanOrEqual(image.bottom + 0.5);
      expect
        .soft(clip.height, `${key(size)}: the sheet is at least 25 high`)
        .toBeGreaterThanOrEqual(25);
    });
  }

  for (const lang of LANGS) {
    test(`gives the MPR views the area under their toolbar at every window of the rule in ${lang}`, async ({
      page,
    }) => {
      await openCt(page, FIX[0] as Size, { lang });
      for (const size of [...FIX, ...CORNERS]) {
        const label = `${key(size)} ${lang}`;
        await resizeAndWait(page, size, '.mpr-view__grid');
        const l = await layoutOf(page);
        const m = await mprOf(page);
        const area = must(l.area, `${label}: the image area`);
        const toolbar = must(m.toolbar, `${label}: the MPR toolbar`);
        const grid = must(m.grid, `${label}: the MPR views`);
        const hint = must(m.hint, `${label}: the MPR hint`);
        expect
          .soft(Math.abs(grid.top - toolbar.bottom), `${label}: the views start at the toolbar`)
          .toBeLessThanOrEqual(0.5);
        expect
          .soft(Math.abs(area.bottom - grid.bottom), `${label}: the views end at the area`)
          .toBeLessThanOrEqual(0.5);
        expect
          .soft(grid.height, `${label}: the views are at least ${mprFloor(size)} high`)
          .toBeGreaterThanOrEqual(mprFloor(size));
        expect.soft(hint.width, `${label}: the hint is not displayed`).toBeLessThanOrEqual(1);
        expect.soft(hint.height, `${label}: the hint is not displayed`).toBeLessThanOrEqual(1);
        expect.soft(m.aria, `${label}: the hint is still read`).toContain(mprHintStart(lang));
        const bar = await slackOf(page, '.mpr-view > .viewer-toolbar', `${label} MPR toolbar`);
        test.info().annotations.push({
          type: 'mpr',
          description: `${label}: views ${Math.round(grid.height * 10) / 10} high, toolbar ${bar.level} slack ${Math.round(bar.slack * 10) / 10}`,
        });
      }
    });
  }

  test('turns from portrait to landscape and back, with the views drawn at each size', async ({
    page,
  }) => {
    const portrait = { width: 320, height: 568 };
    const landscape = { width: 568, height: 320 };
    const overlays = '.mpr-view__hud, .mpr-view__label, .mpr-view__badge, .mpr-view__status';
    await openCt(page, portrait);
    const before = await layoutOf(page);
    await expectCanvasDrawn(page, page.locator('.mpr-view__grid'), overlays, 'portrait');

    await page.setViewportSize(landscape);
    await page.evaluate(() => window.scrollTo(0, 0));
    const turned = await layoutOf(page);
    expectFit(turned, landscape, 'turned to landscape');
    expectBeside(turned, 'turned to landscape');
    await expectOneRowHeader(page, turned, 'en', 'turned to landscape');
    await expectCanvasDrawn(page, page.locator('.mpr-view__grid'), overlays, 'landscape');

    await page.setViewportSize(portrait);
    await page.evaluate(() => window.scrollTo(0, 0));
    const again = await layoutOf(page);
    expectStrip(again, 'turned back');
    expect
      .soft(again.header?.height, 'the header is as it was')
      .toBeCloseTo(before.header?.height ?? 0, 0);
    await expectCanvasDrawn(page, page.locator('.mpr-view__grid'), overlays, 'portrait again');
  });

  test('keeps the CT viewer as it is at the windows the rule does not reach', async ({ page }) => {
    for (const size of [
      ...BOUNDS.slice(0, 1),
      { width: 576, height: 390 },
      { width: 320, height: 800 },
    ]) {
      await openCt(page, size);
      const l = await layoutOf(page);
      const label = key(size);
      if (size.width >= 576) expectBeside(l, label);
      else expectStrip(l, label);
      await slackOf(page, '.viewer-page__center .viewer-bar', `${label} CT viewer bar`);
      const mpr = await mprOf(page);
      expect
        .soft(mpr.hint?.height ?? 0, `${label}: the MPR hint is shown`)
        .toBeGreaterThanOrEqual(20);
      expect.soft(mpr.aria, `${label}: the hint is read`).toContain(mprHintStart('en'));
      await openMeshTab(page);
      await slackOf(page, '.viewer-page__center .viewer-toolbar', `${label} 3D toolbar`);
      const extra = await extraOf(page);
      const mesh = await layoutOf(page);
      test.info().annotations.push({
        type: 'rest',
        description: `${label} CT: ${JSON.stringify({ header: mesh.header, area: mesh.area, body: mesh.body, scene: mesh.scene, scrollHeight: extra.scrollHeight })}`,
      });
      await page.unrouteAll();
    }
  });
});
