/**
 * Real-browser check of the CT viewer's 3D tab when a structure's mesh keeps failing to load
 * (production build, mocked API and storage; a mesh file answers 403). Once the automatic link
 * refresh is used up, a notice over the top edge of the scene names the structures, with a Retry
 * that fetches fresh links; when no mesh loaded, the scene shows the error status instead. No box
 * of the page moves. Every box is read after fonts have loaded, the page's finite animations have
 * finished and two reads in a row agree.
 */
import { expect, test, type Page } from '@playwright/test';
import {
  chooseLanguage,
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
  type Layout,
  type Size,
} from './fixtures/ctViewer';
import { handleLook, ringsOnPage, tabTo } from './fixtures/focusRing';
import { LANGS, MESSAGES, type Lang } from './fixtures/languages';

const OPEN = { width: 1024, height: 768 };
const PHONE = { width: 375, height: 667 };
const SHORT = { width: 568, height: 320 };
const WINDOWS: Size[] = [{ width: 1440, height: 900 }, OPEN, { width: 1024, height: 600 }, PHONE];

/** What `Intl.ListFormat` writes in Chromium, for the three and four names of the long list. */
const LISTS: Record<Lang, { three: string; four: string }> = {
  vi: {
    three: 'Thận trái, Thận phải và Tụy',
    four: 'Lách, Thận trái, Thận phải và 1 cấu trúc khác',
  },
  en: {
    three: 'Left kidney, Right kidney, and Pancreas',
    four: 'Spleen, Left kidney, Right kidney, and 1 more',
  },
  ja: { three: '左腎、右腎、膵臓', four: '脾臓、左腎、右腎、ほか1件' },
  ko: {
    three: '좌측 신장, 우측 신장 및 췌장',
    four: '비장, 좌측 신장, 우측 신장 및 그 외 1개',
  },
};

const LONG = ['kidney_left', 'kidney_right', 'pancreas'];

const mesh = (page: Page) => page.locator('.mesh-view__canvas');
const alertOf = (page: Page) => mesh(page).getByRole('alert');
const retryOf = (page: Page) => mesh(page).getByRole('button', { name: /^(loading )?Retry$/ });

/** The text of the notice when `names` failed, as the message files write it. */
const message = (lang: Lang, count: number, names: string) =>
  MESSAGES[lang].viewer.mesh[count === 1 ? 'failedOne' : 'failedMany'].replace('{{names}}', names);

/** Opens the 3D tab and waits for a detail response after the tab opens. */
async function openUsedUp(page: Page, withSliders = true) {
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      /\/api\/v1\/predictions\/[^/]+$/.test(response.url()),
  );
  if (withSliders) {
    await openMeshTab(page);
  } else {
    // With every mesh refused no clipping slider mounts, so the wait is for the scene's canvas.
    await page.getByRole('tab').nth(1).click();
    await expect(mesh(page).locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  }
  await answered;
}

/**
 * Retry is whole: its box lies inside the notice and the window below the header, no ancestor
 * clips it, and the element under the box's centre and 2 px inside its corners is the button.
 * Returns the share of the button the browser reports as visible (an intersection observer, which
 * counts clipping by ancestors).
 */
async function retryWhole(page: Page, label: string): Promise<number> {
  const read = await page.evaluate(async () => {
    const button = document.querySelector<HTMLElement>('.mesh-view__notice-retry');
    const strip = document.querySelector('.mesh-view__notice')?.getBoundingClientRect();
    const header = document.querySelector('.app-header')?.getBoundingClientRect();
    if (!button || !strip) return null;
    const box = button.getBoundingClientRect();
    const points = [
      [box.left + box.width / 2, box.top + box.height / 2],
      [box.left + 2, box.top + 2],
      [box.right - 2, box.top + 2],
      [box.left + 2, box.bottom - 2],
      [box.right - 2, box.bottom - 2],
    ];
    const ratio = await new Promise<number>((resolve) => {
      const watcher = new IntersectionObserver((entries) => {
        watcher.disconnect();
        resolve(entries[0]?.intersectionRatio ?? -1);
      });
      watcher.observe(button);
    });
    return {
      inside:
        box.left >= Math.max(0, strip.left) - 0.5 &&
        box.right <= Math.min(innerWidth, strip.right) + 0.5 &&
        box.top >= Math.max(0, strip.top) - 0.5 &&
        box.bottom <= Math.min(innerHeight, strip.bottom) + 0.5,
      belowHeader: box.top >= (header?.bottom ?? 0) - 0.5,
      hits: points.map(([x, y]) => {
        const hit = document.elementFromPoint(x ?? 0, y ?? 0);
        return !!hit && button.contains(hit);
      }),
      ratio,
    };
  });
  const found = must(read, `${label}: Retry is there`);
  expect.soft(found.inside, `${label}: Retry is inside the notice and the window`).toBe(true);
  expect.soft(found.belowHeader, `${label}: Retry is below the header`).toBe(true);
  expect.soft(found.hits, `${label}: nothing covers Retry`).toEqual([true, true, true, true, true]);
  const look = await handleLook(page.locator('.mesh-view__notice-retry'));
  expect.soft(look.clippedBy, `${label}: no ancestor clips Retry`).toBeNull();
  expect.soft(found.ratio, `${label}: the browser sees all of Retry`).toBe(1);
  return found.ratio;
}

/** Counts the alerts added to the scene from now on, as a screen reader would announce them. */
async function watchAlerts(page: Page) {
  await page.evaluate(() => {
    const host = window as typeof window & { meshAlerts?: number };
    host.meshAlerts = 0;
    const scene = document.querySelector('.mesh-view__canvas');
    if (!scene) throw new Error('no scene');
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches('[role="alert"]') || node.querySelector('[role="alert"]')) {
            host.meshAlerts = (host.meshAlerts ?? 0) + 1;
          }
        }
      }
    }).observe(scene, { childList: true, subtree: true });
  });
}

const alertsAdded = (page: Page) =>
  page.evaluate(() => (window as typeof window & { meshAlerts?: number }).meshAlerts ?? 0);

/** The 3D area's boxes that must not move: everything but the notice. */
function boxesOf(layout: Layout) {
  return {
    banner: layout.banner,
    header: layout.header,
    series: layout.series,
    area: layout.area,
    tabs: layout.tabs,
    toolbars: layout.toolbars,
    body: layout.body,
    scene: layout.scene,
    clip: layout.clip && { ...layout.clip, whole: undefined, scrollTop: undefined },
    foldBar: layout.foldBar,
  };
}

/** The notice's box and what lies under and around it, read in the page. */
async function noticeBox(page: Page) {
  return page.evaluate(() => {
    const box = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height };
    };
    const notice = document.querySelector('.mesh-view__notice, .mesh-view__status');
    const scene = document.querySelector('.mesh-view__canvas');
    const rect = notice?.getBoundingClientRect();
    const below = rect
      ? document.elementFromPoint((rect.left + rect.right) / 2, rect.bottom + 2)
      : null;
    return {
      notice: box(notice),
      scene: box(scene),
      toolbar: box(document.querySelector('.mesh-view .viewer-toolbar')),
      panel: box(document.querySelector('.mesh-view__clip')),
      foldBar: box(document.querySelector('.mesh-view__fold')),
      belowIsScene: below?.tagName === 'CANVAS',
    };
  });
}

test.describe('The 3D tab when a mesh does not load', () => {
  test.setTimeout(120_000);

  let errors: string[] = [];
  test.beforeEach(({ page }) => {
    errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
  });
  test.afterEach(() => {
    expect(errors, 'no page error').toEqual([]);
  });

  test('names a mesh that keeps failing, and Retry draws it', async ({ page }) => {
    const refused = new Set(['spleen']);
    await openCt(page, OPEN, { refusedMeshes: refused });
    await openUsedUp(page);

    const alert = alertOf(page);
    await expect(alert, 'the automatic retries are used up: the notice names the mesh').toBeVisible(
      {
        timeout: 1_000,
      },
    );
    await expect(alert).toHaveText(
      new RegExp(
        `${message('en', 1, 'Spleen')}\\s*${MESSAGES.en.viewer.mesh.failedOthers}`.replace(
          /\./g,
          '\\.',
        ),
      ),
    );
    const text = (await alert.textContent()) ?? '';
    for (const leak of ['http', '.glb', 'X-Amz', '/medimg/', '403', 'aaaaaaaa']) {
      expect(text, `the notice shows no ${leak}`).not.toContain(leak);
    }
    await expectMeshDrawn(page, 'the other mesh is drawn');
    await watchAlerts(page);

    const fit = page.getByRole('button', { name: /Fit/ });
    await tabTo(page, fit);
    await page.keyboard.press('Tab');
    const retry = retryOf(page);
    await expect(retry, 'Tab goes from Fit to Retry').toBeFocused();
    await expect(retry).toHaveAccessibleDescription(message('en', 1, 'Spleen'));
    const rings = (await ringsOnPage(page)).filter((ring) => ring.focused);
    expect(
      rings.map((ring) => ring.clippedBy),
      'the ring of Retry is whole',
    ).toEqual([null]);
    await page.keyboard.press('Tab');
    await expect(sliders(page).first(), 'then the first slider').toBeFocused();

    await page.emulateMedia({ forcedColors: 'active' });
    const forced = await layoutOf(page);
    expect(forced.scene, 'the scene is there').not.toBeNull();
    await expect(alert).toBeVisible();
    await expect(retry).toBeVisible();
    const edge = await alert.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.color = 'CanvasText';
      document.body.appendChild(probe);
      const canvasText = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(el);
      return {
        widths: [
          style.borderTopWidth,
          style.borderRightWidth,
          style.borderBottomWidth,
          style.borderLeftWidth,
        ],
        style: style.borderBottomStyle,
        colour: style.borderBottomColor,
        canvasText,
      };
    });
    expect(edge, 'the strip keeps its edge in forced colours').toEqual({
      widths: ['1px', '1px', '1px', '1px'],
      style: 'solid',
      colour: edge.canvasText,
      canvasText: edge.canvasText,
    });
    await tabTo(page, fit);
    await page.keyboard.press('Tab');
    await expect(retry, 'forced colours: Tab reaches Retry').toBeFocused();
    const forcedRings = (await ringsOnPage(page)).filter((ring) => ring.focused);
    expect(
      forcedRings.map((ring) => ring.clippedBy),
      'forced colours: the ring of Retry is whole',
    ).toEqual([null]);
    await page.emulateMedia({ forcedColors: 'none' });

    const before = await alertsAdded(page);
    await openMprTab(page);
    await openMeshTab(page);
    await expect(alert, 'MPR and back: the same names').toHaveText(new RegExp('Spleen'));
    expect(await alertsAdded(page), 'MPR and back: the same alert node').toBe(before);

    for (const size of [{ width: 768, height: 1024 }, OPEN, { width: 768, height: 1024 }]) {
      await resizeTo(page, size);
      await expect(alert, `${key(size)}: the same names`).toContainText('Spleen');
      const at = await noticeBox(page);
      const scene = must(at.scene, 'the scene');
      const notice = must(at.notice, 'the notice');
      expect(notice.top, `${key(size)}: the notice starts at the scene's top`).toBeCloseTo(
        scene.top,
        0,
      );
      expect(notice.bottom, `${key(size)}: the notice lies in the scene`).toBeLessThanOrEqual(
        scene.bottom + 0.5,
      );
    }
    expect(await alertsAdded(page), 'the turns add no alert').toBe(before);
    await resizeTo(page, OPEN);

    refused.clear();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/v1\/predictions\/[^/]+$/, async (route) => {
      await held;
      await route.fallback();
    });
    await tabTo(page, fit);
    await page.keyboard.press('Tab');
    await expect(retry).toBeFocused();
    const served = page.waitForResponse(
      (response) => /spleen\.glb/.test(response.url()) && response.status() === 200,
    );
    await page.keyboard.press('Enter');
    await expect(retry, 'Retry is loading while the links are fetched').toHaveClass(
      /ant-btn-loading/,
    );
    await expect(alert, 'the notice stays in place with its names').toContainText('Spleen');
    await expect(alert).toHaveAttribute('aria-busy', 'true');
    expect(await alertsAdded(page), 'no alert is added while it retries').toBe(before);
    release();
    await served;
    await expect(alert, 'the notice goes once the mesh loads').toHaveCount(0);
    await expect(fit, 'the focus goes to Fit').toBeFocused();
    expect(await alertsAdded(page)).toBe(before);
  });

  test('keeps every box where it was, and lies over the top of the scene', async ({ page }) => {
    const refused = new Set<string>();
    await openCt(page, WINDOWS[0] as Size, { refusedMeshes: refused });
    await openMeshTab(page);
    const clean: Record<string, Layout> = {};
    for (const size of WINDOWS) {
      await resizeTo(page, size);
      clean[key(size)] = await layoutOf(page);
    }

    refused.add('spleen');
    await page.reload();
    await openUsedUp(page);
    await expect(alertOf(page)).toBeVisible({ timeout: 1_000 });
    for (const size of WINDOWS) {
      const label = key(size);
      await resizeTo(page, size);
      await expect(alertOf(page), `${label}: the notice shows`).toBeVisible();
      const layout = await layoutOf(page);
      expectSame(boxesOf(layout), boxesOf(clean[label] as Layout), `${label}: the boxes`);

      const at = await noticeBox(page);
      const scene = must(at.scene, `${label}: the scene`);
      const notice = must(at.notice, `${label}: the notice`);
      expect
        .soft(notice.top, `${label}: the notice starts at the scene's top`)
        .toBeCloseTo(scene.top, 0);
      expect
        .soft(notice.bottom, `${label}: the notice lies inside the scene`)
        .toBeLessThanOrEqual(scene.bottom + 0.5);
      const sceneHeight = scene.bottom - scene.top;
      expect
        .soft(
          notice.height,
          `${label}: the notice is at most a third of the scene (${notice.height} of ${sceneHeight})`,
        )
        .toBeLessThanOrEqual(Math.max(sceneHeight / 3, Math.min(72, sceneHeight)) + 0.5);
      for (const [name, other] of [
        ['toolbar', at.toolbar],
        ['panel', at.panel],
        ['bar', at.foldBar],
      ] as const) {
        if (!other || other.bottom - other.top === 0) continue;
        const apart =
          notice.bottom <= other.top + 0.5 ||
          notice.top >= other.bottom - 0.5 ||
          notice.right <= other.left + 0.5 ||
          notice.left >= other.right - 0.5;
        expect.soft(apart, `${label}: the notice does not meet the ${name}`).toBe(true);
      }
      expect
        .soft(at.belowIsScene, `${label}: the scene can be orbited under the notice`)
        .toBe(true);
      test.info().annotations.push({
        type: 'notice',
        description: `${label}: notice ${notice.height} high of ${sceneHeight}, scene ${scene.right - scene.left} wide`,
      });

      const body = must(layout.body, `${label}: the 3D area`);
      const sceneBox = must(layout.scene, `${label}: the scene box`);
      if (label === '1024x768') {
        expect
          .soft(sceneBox.height, '1024x768: the scene is at least half the 3D area')
          .toBeGreaterThanOrEqual(body.height / 2 - 0.5);
      }
      if (label === '1024x600') {
        expect.soft(must(layout.clip, '1024x600: the panel').left).toBeCloseTo(sceneBox.right, 0);
        expect
          .soft(sceneBox.height, '1024x600: the scene fills the area')
          .toBeCloseTo(body.height, 0);
      }
      if (label === '375x667') {
        expect
          .soft(sceneBox.height, '375x667: the scene is the area less the bar')
          .toBeCloseTo(body.height - 40, 0);
      }
    }
  });

  test('writes a long list in every language, within its cap', async ({ page }) => {
    const refused = new Set(LONG);
    await openCt(page, PHONE, { refusedMeshes: refused, moreMeshes: LONG, lang: 'vi' });
    await openUsedUp(page);
    let from: Lang = 'vi';
    for (const pass of ['three', 'four'] as const) {
      if (pass === 'four') {
        refused.add('spleen');
        await page.reload();
        await openUsedUp(page);
        from = 'vi';
      }
      for (const lang of LANGS) {
        await chooseLanguage(page, from, lang);
        from = lang;
        const expected = message(lang, pass === 'three' ? 3 : 4, LISTS[lang][pass]);
        for (const size of pass === 'three' ? [PHONE, WINDOWS[2] as Size] : [PHONE]) {
          const label = `${lang} ${pass} names ${key(size)}`;
          await resizeTo(page, size);
          await expect(
            page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)'),
            `${label}: the language list has closed`,
          ).toHaveCount(0);
          const alert = alertOf(page);
          await expect(alert, `${label}: the notice shows`).toBeVisible();
          await expect(
            alert.locator('.ant-alert-title'),
            `${label}: the message is Chromium's list, whole`,
          ).toHaveText(expected);
          const at = await noticeBox(page);
          const scene = must(at.scene, `${label}: the scene`);
          const notice = must(at.notice, `${label}: the notice`);
          const sceneHeight = scene.bottom - scene.top;
          expect
            .soft(notice.height, `${label}: within a third of the scene`)
            .toBeLessThanOrEqual(Math.max(sceneHeight / 3, Math.min(72, sceneHeight)) + 0.5);
          const title = await alert
            .locator('.ant-alert-title')
            .evaluate((el) => el.getBoundingClientRect().height);
          // Line breaks follow the system font, so on the narrow phone message a third line is
          // allowed; the wider windows hold two lines with no scrolling.
          const tight = pass === 'three' && size.width !== PHONE.width;
          const lines = tight ? 2 : 3;
          expect
            .soft(title, `${label}: the message is ${lines} lines at most`)
            .toBeLessThanOrEqual(lines * 18.2 + 0.5);
          const fit = await alert.evaluate((el) => ({
            down: el.scrollHeight - el.clientHeight,
            across: el.scrollWidth - el.clientWidth,
          }));
          if (tight) {
            expect.soft(fit.down, `${label}: the notice does not scroll`).toBeLessThanOrEqual(1);
          }
          expect.soft(fit.across, `${label}: no name is cut`).toBeLessThanOrEqual(1);
          const ratio = await retryWhole(page, label);
          const rects = await page.evaluate(() => {
            const read = (selector: string) => {
              const found = document.querySelector(selector)?.getBoundingClientRect();
              return found ? `${found.left},${found.top} ${found.width} x ${found.height}` : 'none';
            };
            const titleEl = document.querySelector('.mesh-view__notice .ant-alert-title');
            return {
              title: read('.mesh-view__notice .ant-alert-title'),
              retry: read('.mesh-view__notice-retry'),
              font: titleEl ? getComputedStyle(titleEl).fontSize : 'none',
            };
          });
          test.info().annotations.push({
            type: 'notice',
            description: `${label}: notice ${notice.height} high at ${notice.top}, message ${rects.title} (${rects.font}), retry ${rects.retry}, visible share ${ratio}`,
          });
        }
      }
    }
  });

  test('shows the scene error status when every mesh failed', async ({ page }) => {
    const gate = new Promise<void>(() => undefined);
    await openCt(page, OPEN, { holdMeshes: gate });
    await page.getByRole('tab').nth(1).click();
    await expect(
      mesh(page).locator('[role="status"]'),
      'the scene waits for its meshes (the read to compare with)',
    ).toBeVisible({ timeout: 30_000 });
    const waiting: Record<string, Layout> = {};
    for (const size of [OPEN, PHONE]) {
      await resizeTo(page, size);
      waiting[key(size)] = await layoutOf(page);
    }

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    const refused = new Set(['liver', 'spleen']);
    await openCt(page, OPEN, { refusedMeshes: refused });
    await openUsedUp(page, false);
    const overlay = page.locator('.mesh-view__status.mpr-view__status--error');
    await expect(overlay, 'the automatic retries are used up: the overlay shows').toBeVisible({
      timeout: 5_000,
    });
    await expect(overlay.getByRole('alert')).toHaveText(message('en', 2, 'Liver and Spleen'));
    expect(await overlay.textContent()).not.toContain(MESSAGES.en.viewer.mesh.failedOthers);
    await expect(page.getByText(MESSAGES.en.viewer.mesh.clipUnavailable)).toBeVisible();
    await expect(page.getByRole('button', { name: /Clear clipping/ })).toBeDisabled();
    await page.getByRole('button', { name: /Fit/ }).click();
    await expect(overlay).toBeVisible();

    for (const size of [OPEN, PHONE]) {
      const label = key(size);
      await resizeTo(page, size);
      const layout = await layoutOf(page);
      const was = waiting[label] as Layout;
      expectSame(
        { body: layout.body, scene: layout.scene, foldBar: layout.foldBar },
        { body: was.body, scene: was.scene, foldBar: was.foldBar },
        `${label}: the boxes equal the waiting state's`,
      );
      if (label === '1024x768') {
        expectSame(
          { clip: layout.clip?.height },
          { clip: was.clip?.height },
          `${label}: the panel row`,
        );
      }
    }

    await resizeTo(page, PHONE);
    const together = await overlay.evaluate((el) => {
      const message = el.querySelector('.mesh-view__status-message')?.getBoundingClientRect();
      const button = el.querySelector('button')?.getBoundingClientRect();
      return message && button ? button.top - message.bottom : null;
    });
    expect
      .soft(
        must(together, '375x667: the message and Retry are there'),
        '375x667: Retry sits right under the message',
      )
      .toBeLessThanOrEqual(8);

    await resizeTo(page, SHORT);
    const reach = await overlay.evaluate((el) => {
      el.scrollTop = 0;
      const message = el.querySelector('.mesh-view__status-message')?.getBoundingClientRect();
      const top = {
        message: message?.top ?? Number.NaN,
        overlay: el.getBoundingClientRect().top,
      };
      el.scrollTop = el.scrollHeight;
      const button = el.querySelector('button');
      const box = button?.getBoundingClientRect();
      const shell = el.getBoundingClientRect();
      button?.scrollIntoView({ block: 'nearest' });
      const seen = button?.getBoundingClientRect();
      const hit = seen
        ? document.elementFromPoint(seen.left + seen.width / 2, seen.top + seen.height / 2)
        : null;
      return {
        top,
        whole:
          !!box &&
          box.top >= shell.top - 0.5 &&
          box.bottom <= shell.bottom + 0.5 &&
          box.left >= shell.left - 0.5 &&
          box.right <= shell.right + 0.5,
        hit: !!hit && !!button && button.contains(hit),
      };
    });
    test.info().annotations.push({
      type: 'status',
      description: `568x320: message top ${reach.top.message}, overlay top ${reach.top.overlay}`,
    });
    expect(
      reach.top.message,
      '568x320: the message is not above the top of the overlay',
    ).toBeGreaterThanOrEqual(reach.top.overlay - 0.5);
    expect(reach.whole, '568x320: scrolled to its end, Retry is inside the overlay').toBe(true);
    expect(reach.hit, '568x320: scrolled to its end, nothing covers Retry').toBe(true);
    await overlay.evaluate((el) => {
      el.scrollTop = 0;
    });
    await resizeTo(page, OPEN);

    await watchAlerts(page);
    refused.clear();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/v1\/predictions\/[^/]+$/, async (route) => {
      await held;
      await route.fallback();
    });
    await retryOf(page).click();
    await expect(retryOf(page), 'Retry is loading').toHaveClass(/ant-btn-loading/);
    await expect(overlay, 'the overlay stays while it retries').toBeVisible();
    await expect(page.getByText(MESSAGES.en.viewer.mesh.clipWaiting)).toBeVisible();
    expect(await alertsAdded(page), 'no alert is added while it retries').toBe(0);
    release();
    await expect(
      sliders(page).first(),
      'the meshes are drawn and the sliders are there',
    ).toBeVisible({
      timeout: 30_000,
    });
    await expect(overlay).toHaveCount(0);
    await expectMeshDrawn(page, 'both meshes after Retry');
  });
});
