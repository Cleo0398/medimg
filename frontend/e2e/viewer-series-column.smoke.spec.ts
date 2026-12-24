/**
 * Real-browser check of the series column on a desktop (production build, mocked API and storage).
 * From 1101 px wide the column scrolls on its own, and a thumbnail that the keyboard reaches is
 * scrolled to with room for its whole focus ring. Under 1101 px the stylesheet keeps the layout it
 * had, which the second case reads by comparing every box with and without the rule.
 */
import { expect, test, type Page } from '@playwright/test';
import { DARK_RING, expectOnlyRing, note, ringsOnPage, tabTo } from './fixtures/focusRing';
import { syntheticChestXray } from './fixtures/png';

const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const SERIES_COUNT = 10;
const XRAY = {
  study: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
  series: Array.from(
    { length: SERIES_COUNT },
    (_, n) => `a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2${String(n + 1).padStart(2, '0')}`,
  ),
  job: 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3',
  patient: 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4',
};

interface Size {
  width: number;
  height: number;
}

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

const xrayLabels = ['Pleural_Thickening', 'Cardiomegaly', 'Atelectasis'];

const xrayFinding = (id: string, label: string, confidence: number) => ({
  id,
  seriesId: XRAY.series[0],
  source: 'AI',
  label,
  confidence,
  volumeMl: null,
  bbox: null,
  reviewStatus: 'PENDING',
  review: null,
  annotationId: null,
  version: 0,
});

/** The routes and files of an X-ray study with ten series. */
function xrayApi(): { api: Record<string, unknown>; files: Map<string, Buffer> } {
  const findings = xrayLabels.map((label, n) => xrayFinding(`f${n}`, label, 0.9 - n * 0.2));
  const prediction = {
    jobId: XRAY.job,
    studyId: XRAY.study,
    seriesId: XRAY.series[0],
    status: 'DONE',
    progress: 100,
    attempt: 1,
    model: { code: 'cxr-multilabel', version: '0.1.0-xrv' },
    inferenceMs: 812,
    error: null,
    queuedAt: '2026-11-25T08:10:00Z',
    finishedAt: '2026-11-25T08:10:01Z',
    params: { threshold: 0.5 },
    findings,
    artifacts: { heatmaps: {}, segmentation: null, meshes: [] },
    inputCheck: null,
  };
  const base = (id: string) => `/medimg/studies/${XRAY.study}/series/${id}`;
  const api: Record<string, unknown> = {
    [`GET /api/v1/studies/${XRAY.study}`]: {
      id: XRAY.study,
      patientId: XRAY.patient,
      inputType: 'DICOM_2D',
      modality: 'DX',
      bodyPart: 'CHEST',
      createdAt: '2026-11-25T08:00:00Z',
      series: XRAY.series.map((id) => ({
        id,
        modality: 'DX',
        rows: 256,
        cols: 256,
        numImages: 1,
        imageUrl: `${base(id)}/image.png?${SIGNED}`,
        thumbnailUrl: `${base(id)}/thumb.png?${SIGNED}`,
        volumeUrl: null,
        dims: null,
        spacing: null,
        spacingAssumed: false,
        pixelSpacing: [0.3, 0.3],
      })),
    },
    [`GET /api/v1/studies/${XRAY.study}/predictions`]: [prediction],
    [`GET /api/v1/predictions/${XRAY.job}`]: prediction,
    [`GET /api/v1/studies/${XRAY.study}/findings`]: findings,
    [`GET /api/v1/studies/${XRAY.study}/annotations`]: [],
    [`GET /api/v1/studies/${XRAY.study}/reports`]: [],
    'GET /api/v1/models': [
      {
        id: 'm1',
        code: 'cxr-multilabel',
        version: '0.1.0-xrv',
        name: 'Chest X-ray multilabel',
        task: 'CLASSIFICATION_2D',
        labels: xrayLabels,
      },
    ],
  };
  const files = new Map<string, Buffer>();
  for (const id of XRAY.series) {
    files.set(`${base(id)}/image.png`, syntheticChestXray(256));
    files.set(`${base(id)}/thumb.png`, syntheticChestXray(64));
  }
  return { api, files };
}

/** Serves the study as the doctor, with the interface in English. */
async function serve(page: Page) {
  const { api, files } = xrayApi();
  api['POST /api/v1/auth/refresh'] = {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresIn: 900,
    user,
  };
  api['GET /api/v1/me'] = user;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      const body = api[`${request.method()} ${url.pathname}`];
      if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
      return route.fulfill({ json: body });
    }
    if (url.pathname.startsWith('/medimg/')) {
      if (url.searchParams.get('X-Amz-Signature') !== 'e2e') return route.fulfill({ status: 403 });
      const file = files.get(url.pathname);
      if (!file) return route.fulfill({ status: 404 });
      return route.fulfill({ body: file, contentType: 'image/png' });
    }
    return route.fallback();
  });
  await page.addInitScript(
    ([u]) => {
      localStorage.setItem('medimg.lang', 'en');
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
      );
    },
    [user] as const,
  );
}

async function openXray(page: Page, size: Size) {
  await page.setViewportSize(size);
  await serve(page);
  await page.goto(`/studies/${XRAY.study}`);
  await expect(page.locator('.series-thumb')).toHaveCount(SERIES_COUNT);
  await expect(page.locator('.image-viewer canvas').first()).toBeVisible();
  await expect(page.locator('.viewer-page__ai')).toBeVisible();
  await expect(page.locator('.series-thumb__img').first()).toBeVisible();
}

/** Sets the window and puts the page, the column and the focus back at rest. */
async function resizeTo(page: Page, size: Size) {
  await page.setViewportSize(size);
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
    const column = document.querySelector('.viewer-page__series');
    if (column) column.scrollTop = 0;
  });
}

/** Waits until neither the page nor the series column has moved for five frames. */
async function settleScroll(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const column = document.querySelector('.viewer-page__series');
        let last = '';
        let still = 0;
        let frames = 0;
        const step = () => {
          const now = `${window.scrollY}/${column?.scrollTop ?? 0}`;
          still = now === last ? still + 1 : 0;
          last = now;
          frames += 1;
          if (still >= 5 || frames > 300) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

interface Stop {
  index: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
  scrollTop: number;
  scrollY: number;
  column: { top: number; bottom: number; left: number; right: number };
}

/** The focused thumbnail's index and box, and the column's client box. */
async function stopOf(page: Page): Promise<Stop> {
  return page.evaluate(() => {
    const thumbs = Array.from(document.querySelectorAll('.series-thumb'));
    const column = document.querySelector('.viewer-page__series') as HTMLElement;
    const r = (document.activeElement as HTMLElement).getBoundingClientRect();
    const c = column.getBoundingClientRect();
    return {
      index: thumbs.indexOf(document.activeElement as Element),
      top: r.top,
      bottom: r.bottom,
      left: r.left,
      right: r.right,
      scrollTop: column.scrollTop,
      scrollY: window.scrollY,
      column: {
        top: c.top + column.clientTop,
        bottom: c.top + column.clientTop + column.clientHeight,
        left: c.left + column.clientLeft,
        right: c.left + column.clientLeft + column.clientWidth,
      },
    };
  });
}

const RING = 4;

/** At one stop: the right thumbnail, one ring that nothing cuts, and the page where it was. */
async function expectStop(page: Page, label: string, index: number, scrollY: number) {
  await settleScroll(page);
  const stop = await stopOf(page);
  expect.soft(stop.index, `${label}: the focus is on thumbnail ${index + 1}`).toBe(index);
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '2px' });
  expect.soft(ring.clippedBy, `${label}: nothing cuts the ring`).toBeNull();
  const above = stop.top - stop.column.top;
  const below = stop.column.bottom - stop.bottom;
  expect
    .soft(stop.top - RING, `${label}: the ring starts inside the column`)
    .toBeGreaterThanOrEqual(stop.column.top - 0.5);
  expect
    .soft(stop.bottom + RING, `${label}: the ring ends inside the column`)
    .toBeLessThanOrEqual(stop.column.bottom + 0.5);
  expect
    .soft(stop.left - RING, `${label}: the ring starts inside the column's left`)
    .toBeGreaterThanOrEqual(stop.column.left - 0.5);
  expect
    .soft(stop.right + RING, `${label}: the ring ends inside the column's right`)
    .toBeLessThanOrEqual(stop.column.right + 0.5);
  expect.soft(stop.scrollY, `${label}: the page has not scrolled`).toBe(scrollY);
  test.info().annotations.push({
    type: 'stop',
    description:
      `${label}: thumbnail ${index + 1}, column scrollTop ${Math.round(stop.scrollTop * 10) / 10}, ` +
      `room above ${Math.round(above * 10) / 10} and below ${Math.round(below * 10) / 10}, ` +
      `cut ${Math.max(0, RING - Math.min(above, below)).toFixed(1)}; ` +
      note('ring', ring),
  });
}

test.describe('Series column on a desktop', () => {
  test('every thumbnail keeps its whole focus ring by keyboard, down the desktop column and back', async ({
    page,
  }) => {
    await openXray(page, { width: 1101, height: 400 });
    for (const size of [
      { width: 1101, height: 400 },
      { width: 1280, height: 720 },
    ]) {
      await resizeTo(page, size);
      const at = `${size.width}x${size.height}`;
      const hidden = await page.evaluate(() => {
        const column = document.querySelector('.viewer-page__series') as HTMLElement;
        const top = column.getBoundingClientRect().top + column.clientTop;
        const bottom = top + column.clientHeight;
        return Array.from(document.querySelectorAll('.series-thumb')).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.top < top - 0.5 || r.bottom > bottom + 0.5;
        }).length;
      });
      test.info().annotations.push({
        type: 'rest',
        description: `${at}: ${hidden} thumbnails not wholly in view`,
      });
      expect(
        hidden,
        `${at}: at least two thumbnails are not wholly in the column's view`,
      ).toBeGreaterThanOrEqual(2);

      const thumbs = page.locator('.series-thumb');
      await tabTo(page, thumbs.first());
      const scrollY = await page.evaluate(() => window.scrollY);
      await expectStop(page, `${at} down 1`, 0, scrollY);
      for (let n = 1; n < SERIES_COUNT; n += 1) {
        await page.keyboard.press('Tab');
        await expectStop(page, `${at} down ${n + 1}`, n, scrollY);
      }
      if (size.width === 1280) {
        await page.emulateMedia({ forcedColors: 'active' });
        await settleScroll(page);
        const rings = await ringsOnPage(page);
        const focused = rings.find((r) => r.focused);
        expect(focused, `${at}: the focused thumbnail draws a ring in forced colours`).toBeTruthy();
        expect(focused?.clippedBy ?? null, `${at}: nothing cuts it in forced colours`).toBeNull();
        await page.emulateMedia({ forcedColors: 'none' });
      }
      for (let n = SERIES_COUNT - 2; n >= 0; n -= 1) {
        await page.keyboard.press('Shift+Tab');
        await expectStop(page, `${at} up ${n + 1}`, n, scrollY);
      }
      const last = await stopOf(page);
      test.info().annotations.push({
        type: 'walk',
        description: `${at}: the walk ended on thumbnail ${last.index + 1}`,
      });
      expect(last.index, `${at}: the walk ends on the first thumbnail`).toBe(0);
    }
  });

  test('the desktop rule moves no box at rest and reaches no window under 1101 px', async ({
    page,
  }) => {
    await openXray(page, { width: 1101, height: 400 });
    const withRule: Array<[Size, string]> = [
      [{ width: 1101, height: 400 }, '8px'],
      [{ width: 1280, height: 720 }, '8px'],
      [{ width: 1440, height: 900 }, '8px'],
      [{ width: 1100, height: 400 }, '8px'],
      [{ width: 768, height: 1024 }, '0px'],
      [{ width: 375, height: 667 }, '0px'],
    ];
    const withoutRule = (size: Size, margin: string) => (size.width >= 1101 ? '0px' : margin);
    const readAll = (): Promise<unknown> =>
      page.evaluate(() => {
        const box = (el: Element | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 100) / 100);
        };
        const column = document.querySelector('.viewer-page__series');
        return {
          column: box(column),
          thumbs: Array.from(document.querySelectorAll('.series-thumb')).map(box),
          image: box(document.querySelector('.viewer-page__center')),
          ai: box(document.querySelector('.viewer-page__ai')),
          pageHeight: document.documentElement.scrollHeight,
          columnHeight: column?.scrollHeight ?? 0,
          margin: getComputedStyle(document.querySelector('.series-thumb') as Element)
            .scrollMarginBlockStart,
        };
      });
    const settled = async () => {
      let last = JSON.stringify(await readAll());
      for (let n = 0; n < 30; n += 1) {
        await page.waitForTimeout(100);
        const next = JSON.stringify(await readAll());
        if (next === last) break;
        last = next;
      }
      return JSON.parse(last) as { margin: string };
    };
    for (const [size, margin] of withRule) {
      await resizeTo(page, size);
      const at = `${size.width}x${size.height}`;
      const on = await settled();
      expect(on.margin, `${at}: the scroll margin with the rule`).toBe(margin);
      const tag = await page.addStyleTag({
        content:
          '@media (min-width: 1101px) { .series-thumb { scroll-margin-block: 0 !important; } }',
      });
      const off = await settled();
      await tag.evaluate((el) => (el as Element).remove());
      expect(off.margin, `${at}: the scroll margin without the rule`).toBe(
        withoutRule(size, margin),
      );
      const { margin: _on, ...onBoxes } = on as Record<string, unknown>;
      const { margin: _off, ...offBoxes } = off as Record<string, unknown>;
      expect(
        onBoxes,
        `${at}: every box and scroll height is the same with and without the rule`,
      ).toEqual(offBoxes);
      test
        .info()
        .annotations.push({ type: 'rest', description: `${at}: margin ${on.margin}, boxes equal` });
    }
  });
});
