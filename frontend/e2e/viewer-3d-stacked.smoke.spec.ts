/**
 * Real-browser check of the CT viewer's 3D tab on stacked windows, 576 to 1100 px wide (production
 * build, mocked API and storage). The clipping panel lies under the scene and takes its own height
 * up to half of the 3D area; beyond that it scrolls inside its row, so the scene keeps at least
 * half of the area. Where the panel needs less, as on a tall or portrait window, the scene keeps the
 * rest. Every box is read after fonts have loaded, the page's finite animations have finished and two
 * reads in a row agree.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  chooseLanguage,
  expectBuffer,
  expectMeshDrawn,
  expectSame,
  key,
  layoutOf,
  must,
  openCt,
  openMeshTab,
  openMprTab,
  resizeTo,
  sliders,
  SLIDER_NAMES,
  type Layout,
  type Size,
} from './fixtures/ctViewer';
import { handleLook, tabTo } from './fixtures/focusRing';
import { LANGS, MESSAGES, type Lang } from './fixtures/languages';

const PANEL = 240;
const BAR = 40;
/** The viewer's image area on a stacked window, as a share of the window's height. */
const SHARE = 0.7;
/** What the 3D area gives up of the image area: the viewer bar, the tabs and the toolbar. */
const CHROME = 92;

/** Windows where the panel's row is capped at half of the 3D area. */
const CAPPED: Size[] = [
  { width: 1100, height: 707 },
  { width: 1024, height: 707 },
  { width: 576, height: 707 },
  { width: 1024, height: 768 },
  { width: 800, height: 768 },
  { width: 1024, height: 800 },
];

/** Where the cap lets go, in English: the scene is the same on either side within a pixel. */
const EDGE: Size[] = [
  { width: 576, height: 811 },
  { width: 1100, height: 811 },
  { width: 576, height: 812 },
  { width: 1100, height: 812 },
];

/** Under 314 px high the stacked layout is kept and the cap still applies. */
const SHORT: Size = { width: 800, height: 313 };

/** Windows where the panel needs less than half of the area. */
const KEPT: Size[] = [
  { width: 768, height: 1024 },
  { width: 600, height: 1024 },
];

/** Windows where the panel is beside the scene. */
const BESIDE: Size[] = [
  { width: 1101, height: 768 },
  { width: 1024, height: 600 },
  { width: 576, height: 501 },
  { width: 1100, height: 706 },
];

const FOLDED: Size = { width: 575, height: 768 };

function record(label: string, layout: Layout) {
  test.info().annotations.push({
    type: 'fit',
    description:
      `${label}: area ${layout.area?.height}, body ${layout.body?.height}, ` +
      `scene ${layout.scene?.width} x ${layout.scene?.height}, ` +
      `clip ${layout.clip?.height} scroll ${layout.clip?.scrollHeight}/${layout.clip?.clientHeight}, ` +
      `rows ${layout.rows.join(' ')}, header ${layout.header?.height}`,
  });
}

/** The panel's own height: its scroll height and the 1 px border above it. */
const panelHeight = (layout: Layout, label: string) =>
  must(layout.clip, `${label}: the panel`).scrollHeight + 1;

interface ShareOptions {
  /** The cap binds: the panel needs more than half of the 3D area. */
  binds?: boolean;
  /** The panel needs no more than half of the 3D area. */
  free?: boolean;
}

/**
 * The 3D tab on a stacked window: the image area is 70 percent of the window and the 3D area runs
 * from the toolbar to its bottom; the panel is under the scene and spans the area; the scene is the
 * area less the panel's own height, and at least half of the area.
 */
function expectShare(layout: Layout, label: string, options: ShareOptions = {}) {
  const area = must(layout.area, `${label}: the image area`);
  const body = must(layout.body, `${label}: the 3D area`);
  const scene = must(layout.scene, `${label}: the scene`);
  const clip = must(layout.clip, `${label}: the panel`);
  const toolbar = must(layout.toolbars.at(-1), `${label}: the 3D toolbar`);
  const panel = panelHeight(layout, label);
  const expected = Math.max(body.height - panel, body.height / 2);
  expect.soft(layout.fold, `${label}: not folded`).toBe(false);
  expect.soft(layout.foldBar, `${label}: no bar`).toBeNull();
  expect
    .soft(area.height, `${label}: the image area is 70 percent of the window`)
    .toBeCloseTo(SHARE * layout.innerHeight, 0);
  expect
    .soft(body.top, `${label}: the 3D area starts at the toolbar's bottom`)
    .toBeCloseTo(toolbar.bottom, 0);
  expect
    .soft(body.bottom, `${label}: the 3D area ends at the image area's bottom`)
    .toBeCloseTo(area.bottom, 0);
  expect
    .soft(Math.abs(scene.height - expected), `${label}: the scene is ${expected} high`)
    .toBeLessThanOrEqual(1);
  expect
    .soft(scene.height, `${label}: the scene is at least half the 3D area`)
    .toBeGreaterThanOrEqual(body.height / 2 - 0.5);
  expect
    .soft(scene.width, `${label}: the scene is at least half the image area wide`)
    .toBeGreaterThanOrEqual(area.width / 2 - 0.5);
  expect.soft(scene.width, `${label}: the scene spans the 3D area`).toBeCloseTo(body.width, 0);
  expect
    .soft(clip.top, `${label}: the panel starts at the scene's bottom`)
    .toBeCloseTo(scene.bottom, 0);
  expect.soft(clip.width, `${label}: the panel spans the 3D area`).toBeCloseTo(body.width, 0);
  expect
    .soft(clip.bottom, `${label}: the panel ends at the 3D area's bottom`)
    .toBeCloseTo(body.bottom, 0);
  expect.soft(layout.rows.length, `${label}: two rows`).toBe(2);
  expect
    .soft(Math.abs((layout.rows[0] ?? 0) - scene.height), `${label}: the first row is the scene`)
    .toBeLessThanOrEqual(1);
  expect
    .soft(Math.abs((layout.rows[1] ?? 0) - clip.height), `${label}: the second row is the panel`)
    .toBeLessThanOrEqual(1);
  expect.soft(layout.scrollY, `${label}: at the top`).toBe(0);
  if (options.binds) {
    expect
      .soft(panel, `${label}: the panel needs more than half of the area (${panel})`)
      .toBeGreaterThan(body.height / 2);
    expect
      .soft(clip.scrollHeight, `${label}: the panel scrolls in its row`)
      .toBeGreaterThan(clip.clientHeight);
  }
  if (options.free) {
    expect
      .soft(panel, `${label}: the panel needs no more than half of the area (${panel})`)
      .toBeLessThanOrEqual(body.height / 2 + 0.5);
    expect
      .soft(clip.scrollHeight, `${label}: the panel does not scroll`)
      .toBeLessThanOrEqual(clip.clientHeight + 0.5);
  }
}

/** The panel is a 240 px column beside a scene as tall as the 3D area. */
function expectBeside(layout: Layout, label: string) {
  const body = must(layout.body, `${label}: the 3D area`);
  const scene = must(layout.scene, `${label}: the scene`);
  const clip = must(layout.clip, `${label}: the panel`);
  expect.soft(layout.fold, `${label}: not folded`).toBe(false);
  expect.soft(clip.width, `${label}: the panel is 240 px`).toBeCloseTo(PANEL, 0);
  expect.soft(clip.left, `${label}: beside the scene`).toBeCloseTo(scene.right, 0);
  expect.soft(scene.height, `${label}: the scene is the area's height`).toBeCloseTo(body.height, 0);
}

/** The phone's fold: the panel is behind a 40 px bar, and the scene is the area less the bar. */
function expectFolded(layout: Layout, label: string) {
  const body = must(layout.body, `${label}: the 3D area`);
  const scene = must(layout.scene, `${label}: the scene`);
  expect.soft(layout.fold, `${label}: folded`).toBe(true);
  expect.soft(layout.foldBar, `${label}: the bar is on the page`).not.toBeNull();
  expect.soft(layout.clip?.width ?? 0, `${label}: the panel is folded`).toBe(0);
  expect
    .soft(scene.height, `${label}: the scene is the area less the bar`)
    .toBeCloseTo(body.height - BAR, 0);
}

/** The scene's height at a window, read once it has settled. */
async function sceneAt(page: Page, size: Size, label: string) {
  await resizeTo(page, size);
  const layout = await layoutOf(page);
  record(label, layout);
  return layout;
}

/**
 * The scene one pixel higher is the same within a pixel where the cap lets go, and at least half the
 * area at both heights.
 */
function expectContinuous(lower: Layout, higher: Layout, label: string) {
  const a = must(lower.scene, `${label}: the scene`);
  const b = must(higher.scene, `${label}: the scene one pixel higher`);
  const delta = b.height - a.height;
  expect.soft(delta, `${label}: the scene does not shrink (${delta})`).toBeGreaterThanOrEqual(0);
  expect
    .soft(delta, `${label}: the scene grows by no more than a pixel (${delta})`)
    .toBeLessThanOrEqual(1);
  for (const layout of [lower, higher]) {
    const body = must(layout.body, `${label}: the 3D area`);
    expect
      .soft(must(layout.scene, `${label}: the scene`).height, `${label}: at least half`)
      .toBeGreaterThanOrEqual(body.height / 2 - 0.5);
  }
}

/** The height where the cap lets go for a panel of `panel` px, as the window's height. */
const letGo = (panel: number) => Math.floor((2 * panel + CHROME) / SHARE);

interface Thumb {
  above: number;
  below: number;
  scrollTop: number;
  scrollY: number;
}

/**
 * The panel's six thumbs in order by Tab, each with its name, its ring whole and at least 8 px
 * inside the panel at either edge. With `move`, an arrow key moves each thumb one step and back.
 * Returns the largest scroll the panel was at, and the largest page scroll.
 */
async function walkThumbs(page: Page, lang: Lang, label: string, move: boolean, seen = false) {
  /** The focused thumb is whole in the window and not under the sticky header. */
  const expectSeen = async (thumb: Locator, name: string) => {
    if (!seen) return;
    await expect(thumb, `${name}: the focused thumb is whole in the window`).toBeInViewport({
      ratio: 1,
    });
    const headerBottom = await page
      .locator('.app-header')
      .evaluate((el) => el.getBoundingClientRect().bottom);
    const thumbTop = await thumb.evaluate((el) => el.getBoundingClientRect().top);
    expect(
      thumbTop,
      `${name}: the focused thumb is below the sticky header`,
    ).toBeGreaterThanOrEqual(headerBottom - 0.5);
  };
  const names = await sliders(page).evaluateAll((all) =>
    all.map((el) => el.getAttribute('aria-label')),
  );
  expect(names, `${label}: the six thumbs in the page's order`).toEqual(SLIDER_NAMES(lang));
  const thumbs = await sliders(page).all();
  let panelScroll = 0;
  let pageScroll = 0;
  for (const [n, thumb] of thumbs.entries()) {
    const name = `${label} thumb ${n + 1}`;
    if (n === 0) await tabTo(page, thumb);
    else await page.keyboard.press('Tab');
    await expect(thumb, `${name}: Tab reaches it`).toBeFocused();
    await expectSeen(thumb, name);
    const at = await thumb.evaluate((el): Thumb => {
      const panel = el.closest('.mesh-view__clip') as Element;
      const r = el.getBoundingClientRect();
      const p = panel.getBoundingClientRect();
      return {
        above: r.top - p.top,
        below: p.bottom - r.bottom,
        scrollTop: panel.scrollTop,
        scrollY: window.scrollY,
      };
    });
    expect.soft(at.above, `${name}: 8 px inside the panel's top`).toBeGreaterThanOrEqual(7.5);
    expect.soft(at.below, `${name}: 8 px inside the panel's bottom`).toBeGreaterThanOrEqual(7.5);
    expect.soft((await handleLook(thumb)).clippedBy, `${name}: nothing cuts the ring`).toBeNull();
    panelScroll = Math.max(panelScroll, at.scrollTop);
    pageScroll = Math.max(pageScroll, at.scrollY);
    if (!move) continue;
    const start = Number(await thumb.getAttribute('aria-valuenow'));
    const from = n % 2 === 0;
    await page.keyboard.press(from ? 'ArrowRight' : 'ArrowLeft');
    expect
      .soft(Number(await thumb.getAttribute('aria-valuenow')), `${name}: the arrow key moves it`)
      .toBe(from ? start + 1 : start - 1);
    await expectSeen(thumb, `${name} after the arrow key`);
    await page.keyboard.press(from ? 'ArrowLeft' : 'ArrowRight');
    expect.soft(Number(await thumb.getAttribute('aria-valuenow')), `${name}: and back`).toBe(start);
    await expectSeen(thumb, `${name} after the arrow key back`);
  }
  return { panelScroll, pageScroll };
}

/**
 * Every part of the panel (the legend, the axes' labels and ranges, the thumbs and the hint) lies
 * whole inside the panel at some scroll position of the panel alone.
 */
async function expectReachable(page: Page, label: string) {
  const result = await page.evaluate(() => {
    const panel = document.querySelector('.mesh-view__clip') as HTMLElement;
    const parts = Array.from(
      panel.querySelectorAll(
        'legend, .mesh-view__axis-label, .mesh-view__axis-range, [role="slider"], .mesh-view__hint',
      ),
    );
    const seen = new Set<Element>();
    const step = Math.max(panel.clientHeight / 2, 8);
    const end = panel.scrollHeight - panel.clientHeight;
    for (let top = 0; top <= end + step; top += step) {
      panel.scrollTop = Math.min(top, end);
      const p = panel.getBoundingClientRect();
      for (const el of parts) {
        const r = el.getBoundingClientRect();
        if (r.top >= p.top - 0.5 && r.bottom <= p.bottom + 0.5) seen.add(el);
      }
    }
    panel.scrollTop = 0;
    return {
      total: parts.length,
      unreached: parts.filter((el) => !seen.has(el)).map((el) => el.className || el.tagName),
    };
  });
  expect.soft(result.total, `${label}: the panel's parts`).toBeGreaterThanOrEqual(14);
  expect
    .soft(result.unreached, `${label}: every part is reached by scrolling the panel`)
    .toEqual([]);
}

/**
 * Moves the first thumb by the pointer; the range follows. With the panel scrolled to its end,
 * Clear clipping is enabled and whole in the window and the model is drawn; at scroll 0 the active
 * clip's tag shows; Clear clipping clears it.
 */
async function expectClipWhileScrolled(page: Page, label: string) {
  const clear = page.getByRole('button', { name: MESSAGES.en.viewer.mesh.resetClip });
  await expect(clear, `${label}: nothing is clipped yet`).toBeDisabled();
  const thumb = sliders(page).first();
  const before = Number(await thumb.getAttribute('aria-valuenow'));
  const box = must(await thumb.boundingBox(), `${label}: the thumb`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 24, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  const after = Number(await thumb.getAttribute('aria-valuenow'));
  expect.soft(after, `${label}: dragging moves the thumb`).not.toBe(before);
  await expect
    .soft(
      page.getByTestId('clip-x').locator('.mesh-view__axis-range'),
      `${label}: the range follows`,
    )
    .toContainText(`${after}`);
  await expect(clear, `${label}: Clear clipping is enabled`).toBeEnabled();
  const atZero = await layoutOf(page);
  expect.soft(atZero.clipTag, `${label}: the active clip's tag shows at scroll 0`).toBe(true);
  await page.locator('.mesh-view__clip').evaluate((panel) => panel.scrollTo(0, panel.scrollHeight));
  const atEnd = await layoutOf(page);
  expect
    .soft(must(atEnd.clip, `${label}: the panel`).scrollTop, `${label}: the panel is scrolled`)
    .toBeGreaterThan(0);
  expect.soft(atEnd.scrollY, `${label}: the page did not scroll`).toBe(0);
  await expect(clear, `${label}: Clear clipping is whole in the window`).toBeInViewport({
    ratio: 1,
  });
  await expect(clear, `${label}: Clear clipping stays enabled`).toBeEnabled();
  await expectMeshDrawn(page, `${label}: the cut model`);
  await page.locator('.mesh-view__clip').evaluate((panel) => panel.scrollTo(0, 0));
  await clear.click();
  await expect(clear, `${label}: Clear clipping clears`).toBeDisabled();
  await expect(thumb, `${label}: the thumb is back`).toHaveAttribute('aria-valuenow', `${before}`);
}

test.describe('The 3D tab on stacked windows', () => {
  test.setTimeout(180_000);

  test('the scene keeps half the 3D area on a stacked window, and nothing else moves', async ({
    page,
  }) => {
    await openCt(page, { width: 1024, height: 768 });
    await openMeshTab(page);

    const first = await layoutOf(page);
    record('1024x768', first);
    expect
      .soft(first.rows[1] ?? 0, 'the second track of the 3D area is half of it at 1024x768')
      .toBeCloseTo(must(first.body, 'the 3D area').height / 2, 0);

    for (const size of CAPPED) {
      const label = `capped ${key(size)}`;
      const layout = await sceneAt(page, size, label);
      expectShare(layout, label, { binds: true });
      if (['1024x768', '1100x707'].includes(key(size))) {
        await expectBuffer(page, label);
        await expectMeshDrawn(page, label);
      }
    }
    for (const size of EDGE) {
      const label = `edge ${key(size)}`;
      expectShare(await sceneAt(page, size, label), label);
    }
    const lower = await sceneAt(page, { width: 1100, height: 811 }, 'edge 1100x811');
    await expectBuffer(page, 'edge 1100x811');
    await expectMeshDrawn(page, 'edge 1100x811');
    expectContinuous(
      lower,
      await sceneAt(page, { width: 1100, height: 812 }, 'edge 1100x812'),
      'english, 1100 wide',
    );
    expectContinuous(
      await sceneAt(page, { width: 576, height: 811 }, 'edge 576x811'),
      await sceneAt(page, { width: 576, height: 812 }, 'edge 576x812'),
      'english, 576 wide',
    );

    const short = await sceneAt(page, SHORT, `short ${key(SHORT)}`);
    expectShare(short, `short ${key(SHORT)}`, { binds: true });
    expect
      .soft(must(short.clip, 'the panel').top, '800x313: the panel is under the scene')
      .toBeGreaterThanOrEqual(must(short.scene, 'the scene').bottom - 0.5);

    for (const size of KEPT) {
      const label = `kept ${key(size)}`;
      expectShare(await sceneAt(page, size, label), label, { free: true });
    }

    for (const size of BESIDE) {
      const label = `beside ${key(size)}`;
      expectBeside(await sceneAt(page, size, label), label);
    }
    expectFolded(await sceneAt(page, FOLDED, `folded ${key(FOLDED)}`), `folded ${key(FOLDED)}`);
  });

  test('the clipping panel is used whole while it scrolls in its row', async ({ page }) => {
    await openCt(page, { width: 1024, height: 707 });
    await openMeshTab(page);

    const small = await sceneAt(page, { width: 1024, height: 707 }, 'panel 1024x707');
    expectShare(small, 'panel 1024x707', { binds: true });
    const walked = await walkThumbs(page, 'en', 'panel 1024x707', true);
    expect.soft(walked.pageScroll, 'panel 1024x707: the page did not scroll').toBe(0);
    await expectReachable(page, 'panel 1024x707');
    await expectClipWhileScrolled(page, 'panel 1024x707');

    await resizeTo(page, { width: 1024, height: 768 });
    const roomier = await layoutOf(page);
    expectShare(roomier, 'panel 1024x768', { binds: true });
    const second = await walkThumbs(page, 'en', 'panel 1024x768', false);
    expect.soft(second.pageScroll, 'panel 1024x768: the page did not scroll').toBe(0);
    await expectReachable(page, 'panel 1024x768');

    const tiny = await sceneAt(page, SHORT, 'panel 800x313');
    expectShare(tiny, 'panel 800x313', { binds: true });
    const smallest = await walkThumbs(page, 'en', 'panel 800x313', true, true);
    expect.soft(smallest.panelScroll, 'panel 800x313: Tab scrolled the panel').toBeGreaterThan(0);
    test.info().annotations.push({
      type: 'page-scroll',
      description: `panel 800x313: the page scrolled ${smallest.pageScroll} px to reach the panel`,
    });
    await expectReachable(page, 'panel 800x313');
  });

  test('switching between MPR and 3D moves nothing outside the 3D area', async ({ page }) => {
    await openCt(page, { width: 1024, height: 768 });
    const outside = (layout: Layout) => ({
      banner: layout.banner,
      header: layout.header,
      series: layout.series,
      area: layout.area,
      tabs: layout.tabs,
      bars: layout.bars,
      handle: layout.handle,
      ai: layout.ai,
      scrollY: layout.scrollY,
    });
    for (const size of [
      { width: 1024, height: 768 },
      { width: 1100, height: 707 },
    ]) {
      await resizeTo(page, size);
      const mpr = outside(await layoutOf(page));
      await openMeshTab(page);
      expectSame(outside(await layoutOf(page)), mpr, `${key(size)}: on 3D`);
      await openMprTab(page);
      expectSame(outside(await layoutOf(page)), mpr, `${key(size)}: back on MPR`);
    }
  });

  test('turns a tablet with a clip active', async ({ page }) => {
    const portrait = { width: 768, height: 1024 };
    const landscape = { width: 1024, height: 768 };
    await openCt(page, portrait);
    await openMeshTab(page);
    const thumb = sliders(page).first();
    await tabTo(page, thumb);
    await expect(thumb, 'the first thumb has the focus').toBeFocused();
    const start = Number(await thumb.getAttribute('aria-valuenow'));
    await page.keyboard.press('ArrowRight');
    await expect(thumb, 'the thumb moved').toHaveAttribute('aria-valuenow', `${start + 1}`);
    await page.mouse.click(1, 1);
    const clear = page.getByRole('button', { name: MESSAGES.en.viewer.mesh.resetClip });
    await expect(clear, 'a clip is active').toBeEnabled();
    const first = await layoutOf(page);
    record('portrait', first);
    expectShare(first, 'portrait', { free: true });

    await resizeTo(page, landscape);
    const turned = await layoutOf(page);
    record('turned to 1024x768', turned);
    expectShare(turned, 'turned to 1024x768', { binds: true });
    await expectBuffer(page, 'turned to 1024x768');
    await expectMeshDrawn(page, 'turned to 1024x768');
    await expect(thumb, 'the clip is kept').toHaveAttribute('aria-valuenow', `${start + 1}`);
    await expect(clear, 'Clear clipping is enabled').toBeEnabled();
    const turnedWalk = await walkThumbs(page, 'en', 'turned to 1024x768', false);
    expect.soft(turnedWalk.pageScroll, 'turned to 1024x768: the page did not scroll').toBe(0);
    await expectReachable(page, 'turned to 1024x768');
    await page.mouse.click(1, 1);

    await resizeTo(page, portrait);
    const back = await layoutOf(page);
    await expectBuffer(page, 'back in portrait');
    await expectMeshDrawn(page, 'back in portrait');
    const same = (layout: Layout) => ({
      area: layout.area,
      body: layout.body,
      scene: layout.scene,
      clip: layout.clip && { ...layout.clip, whole: undefined },
      rows: layout.rows,
    });
    expectSame(same(back), same(first), 'back in portrait');
    await expect(clear, 'the clip is still active').toBeEnabled();
  });

  test('the share and the panel hold in every language', async ({ page }) => {
    await openCt(page, { width: 1024, height: 768 }, { lang: 'vi' });
    await openMeshTab(page);
    const toolbars: Record<string, Layout['toolbars'][number] | undefined> = {};
    let from: Lang = 'vi';
    for (const lang of LANGS) {
      await chooseLanguage(page, from, lang);
      from = lang;
      for (const size of [
        { width: 1024, height: 768 },
        { width: 576, height: 707 },
      ]) {
        const label = `${lang} ${key(size)}`;
        const layout = await sceneAt(page, size, label);
        expectShare(layout, label, { binds: true });
        const walked = await walkThumbs(page, lang, label, size.width === 1024);
        expect.soft(walked.pageScroll, `${label}: the page did not scroll`).toBe(0);
        if (size.width === 1024) await expectReachable(page, label);
        if (size.width === 1024) toolbars[lang] = layout.toolbars.at(-1);
      }
      for (const width of [576, 1100]) {
        const label = `${lang} ${width} wide`;
        const probe = await sceneAt(page, { width, height: 707 }, `${label} at 707`);
        const panel = panelHeight(probe, label);
        const height = letGo(panel);
        test.info().annotations.push({
          type: 'let-go',
          description: `${label}: panel ${panel}, the cap lets go at ${height}`,
        });
        expect
          .soft(height + 1, `${label}: the let-go height is a usual window`)
          .toBeLessThanOrEqual(1200);
        if (height + 1 > 1200) continue;
        expectContinuous(
          await sceneAt(page, { width, height }, `${label} at ${height}`),
          await sceneAt(page, { width, height: height + 1 }, `${label} at ${height + 1}`),
          label,
        );
      }
      for (const size of [
        { width: 800, height: 768 },
        { width: 1100, height: 707 },
      ]) {
        const layout = await sceneAt(page, size, `${lang} ${key(size)}`);
        expectShare(layout, `${lang} ${key(size)}`, { binds: true });
      }
    }
    for (const lang of LANGS) {
      const row = must(toolbars[lang], `${lang}: the 3D toolbar`);
      const en = must(toolbars.en, 'en: the 3D toolbar');
      expect
        .soft(row.top, `${lang}: the toolbar row starts where English does`)
        .toBeCloseTo(en.top, 0);
      expect
        .soft(row.height, `${lang}: the toolbar row is as high as English`)
        .toBeCloseTo(en.height, 0);
    }
  });

  test("the scene's states keep their box", async ({ page }) => {
    const size = { width: 1024, height: 768 };

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await openCt(page, size, { holdMeshes: held });
    await page.getByRole('tab').nth(1).click();
    await expect(
      page.getByTestId('mesh-canvas').locator('canvas'),
      'the 3D viewer has loaded',
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.locator('.mesh-view__clip'),
      'the clipping panel waits for the held meshes',
    ).toContainText(MESSAGES.en.viewer.mesh.clipWaiting);
    await expect(page.getByTestId('clip-x'), 'no clipping slider while they are held').toHaveCount(
      0,
    );
    const waiting = await layoutOf(page);
    record('waiting', waiting);
    expectShare(waiting, 'waiting');
    release();
    await expect(page.getByTestId('clip-x')).toBeAttached({ timeout: 30_000 });
    const loaded = await layoutOf(page);
    expectShare(loaded, 'loaded', { binds: true });
    expect
      .soft(must(loaded.body, 'the 3D area').height, 'the 3D area is the same once loaded')
      .toBeCloseTo(must(waiting.body, 'the 3D area').height, 0);

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await openCt(page, size, { noStructures: true });
    await page.getByRole('tab').nth(1).click();
    await expect(page.locator('.volume-tabs__empty'), 'the empty state shows').toBeVisible();
    await expect(page.locator('.mesh-view__clip'), 'no panel to cut').toHaveCount(0);
    await expect(
      page.locator('.volume-tabs__empty'),
      'no structures: the empty state is on screen',
    ).toBeInViewport();
    const center = await page
      .locator('.viewer-page__center')
      .evaluate((el) => el.getBoundingClientRect().height);
    const inner = await page.evaluate(() => window.innerHeight);
    expect(center, 'no structures: the image area keeps its 70 % box').toBeCloseTo(0.7 * inner, 0);

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await openCt(page, size, { failMesh: true });
    await openMeshTab(page);
    const failed = await layoutOf(page);
    record('one mesh fails', failed);
    expectShare(failed, 'one mesh fails');
    await expectMeshDrawn(page, 'one mesh fails: the other meshes');

    await page.getByRole('button', { name: MESSAGES.en.viewer.panel.hide }).click();
    await expect(page.locator('.viewer-page__ai')).toBeHidden();
    await resizeTo(page, size);
    const hidden = await layoutOf(page);
    expectShare(hidden, 'AI panel hidden');
    expectSame(
      { body: hidden.body, scene: hidden.scene, rows: hidden.rows },
      { body: failed.body, scene: failed.scene, rows: failed.rows },
      'AI panel hidden: the 3D area is the one with the panel',
    );
  });
});
