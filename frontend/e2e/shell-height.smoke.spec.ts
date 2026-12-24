/**
 * Real-browser check of the page height on a tablet (production build, mocked API and storage).
 * Chromium gives `vh` and `dvh` the same value, so the toolbar of a tablet's browser is simulated:
 * every `vh` length of the shipped stylesheet is read as the large viewport, the window plus the
 * height of a toolbar, while `dvh` stays the window. The page must then fit the window. A second
 * pair of cases compares every box with and without the `dvh` lines at seven window sizes.
 */
import { expect, test, type Page } from '@playwright/test';
import { syntheticChestXray } from './fixtures/png';
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const SERIES_COUNT = 3;
const XRAY = {
  study: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
  series: Array.from(
    { length: SERIES_COUNT },
    (_, n) => `b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2${String(n + 1).padStart(2, '0')}`,
  ),
  job: 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3',
  patient: 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4',
};

interface Size {
  width: number;
  height: number;
}

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

const casesPage = {
  content: ['CASE-SHELL-1', 'CASE-SHELL-2'].map((code, n) => ({
    id: `b5b5b5b5-b5b5-4b5b-8b5b-b5b5b5b5b5b${n + 1}`,
    code,
    birthYear: 1970,
    sex: 'M',
    note: null,
    studyCount: 0,
    createdAt: '2026-11-25T08:00:00Z',
    sample: null,
    latestStudy: null,
    lastAiRun: null,
  })),
  page: 0,
  size: 10,
  totalElements: 2,
  totalPages: 1,
};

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

/** Serves the study and the cases list as the doctor, or leaves the sign-in page. */
async function serve(page: Page, signedIn = true) {
  const { api, files } = xrayApi();
  api['POST /api/v1/auth/refresh'] = {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresIn: 900,
    user,
  };
  api['GET /api/v1/me'] = user;
  api['GET /api/v1/patients'] = casesPage;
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
    ([u, signed]) => {
      localStorage.setItem('medimg.lang', 'en');
      if (signed)
        localStorage.setItem(
          'medimg.auth',
          JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
        );
    },
    [user, signedIn] as const,
  );
}

interface Size {
  width: number;
  height: number;
}

const TOOLBAR = 74;

/**
 * Reads every `vh` length of the page's stylesheets as the large viewport, `toolbar` px taller than
 * the window, and leaves `dvh` as it is. Throws unless real lines were rewritten and a probe of
 * each unit measures what the model says.
 */
async function asTablet(page: Page, toolbar = TOOLBAR) {
  const result = await page.evaluate(async (extra) => {
    const probes = '.zz-probe-vh{height:100vh}.zz-probe-dvh{height:100dvh}';
    const links = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
    let text = '';
    for (const link of links) {
      const response = await fetch(link.href);
      text += await response.text();
    }
    const sheetHundreds = (text.match(/\b100vh\b/g) ?? []).length;
    text += probes;
    const before = (text.match(/(?<![\d.])\d*\.?\d+vh\b/g) ?? []).length;
    const rewritten = text.replace(/(?<![\d.])(\d*\.?\d+)vh\b/g, (_, n: string) => {
      return `calc(${n}vh + ${(Number(n) * extra) / 100}px)`;
    });
    const after = (rewritten.match(/calc\(\d*\.?\d+vh \+ [\d.]+px\)/g) ?? []).length;
    const style = document.createElement('style');
    style.textContent = rewritten;
    document.head.append(style);
    for (const link of links) link.disabled = true;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
    );
    const measure = (cls: string) => {
      const el = document.createElement('div');
      el.className = cls;
      document.body.append(el);
      const height = el.getBoundingClientRect().height;
      el.remove();
      return height;
    };
    return {
      links: links.length,
      before,
      after,
      sheetHundreds,
      vh: measure('zz-probe-vh'),
      dvh: measure('zz-probe-dvh'),
      inner: window.innerHeight,
    };
  }, toolbar);
  expect(result.links, 'a stylesheet link was replaced').toBeGreaterThanOrEqual(1);
  expect(result.after, 'every vh value was rewritten').toBe(result.before);
  expect(result.sheetHundreds, 'the 100vh values of the stylesheet').toBeGreaterThanOrEqual(4);
  expect(result.vh, 'a 100vh probe reads the large viewport').toBeCloseTo(
    result.inner + toolbar,
    0,
  );
  expect(result.dvh, 'a 100dvh probe reads the window').toBeCloseTo(result.inner, 0);
  test.info().annotations.push({
    type: 'tablet',
    description: `${result.links} sheet(s), ${result.before} vh values before and ${result.after} after, ${result.sheetHundreds} of them 100vh in the sheet, 100vh probe ${result.vh}, 100dvh probe ${result.dvh}, window ${result.inner}`,
  });
}

/**
 * The side menu animates its size for a moment after a style change, so a read taken at once
 * catches it part way. This waits for the menu's own finite animations, and gives up after two
 * seconds and fails if the menu has not come to rest by then; an endless animation elsewhere on
 * the page is not waited on.
 */
async function menuAtRest(page: Page) {
  const rested = await page.evaluate(async () => {
    const running = (document.querySelector('.app-sider')?.getAnimations({ subtree: true }) ?? [])
      .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => undefined));
    const settled = Promise.all(running).then(() => true);
    const limit = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000));
    return Promise.race([settled, limit]);
  });
  expect(rested, 'the side menu comes to rest within 2 s').toBe(true);
}

/** The page's scroll height and the bottoms of the side menu, its fold button and the viewer. */
async function fitOf(page: Page) {
  await menuAtRest(page);
  return page.evaluate(() => {
    const bottom = (query: string) => {
      const el = document.querySelector(query);
      return el ? Math.round(el.getBoundingClientRect().bottom * 10) / 10 : null;
    };
    return {
      inner: window.innerHeight,
      scroll: document.documentElement.scrollHeight,
      sider: bottom('.app-sider'),
      trigger: bottom('.app-sider__trigger'),
      viewer: bottom('.viewer-page'),
    };
  });
}

function recordFit(label: string, fit: Awaited<ReturnType<typeof fitOf>>) {
  test.info().annotations.push({
    type: 'fit',
    description: `${label}: window ${fit.inner}, scroll height ${fit.scroll}, side menu bottom ${fit.sider}, fold button bottom ${fit.trigger}, viewer bottom ${fit.viewer}`,
  });
}

/** Sets the window and puts the page back at rest. */
async function resizeTo(page: Page, size: Size) {
  await page.setViewportSize(size);
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
  });
}

const BOXES = [
  '.demo-banner',
  '.app-header',
  '.app-sider',
  '.app-shell__main',
  '.app-content',
  '.viewer-page',
  '.login-page',
  '.login-page__body',
  '.about-page',
];

/** The four shell lines and the two page lines of the stylesheet, in plain `vh`. */
const PLAIN_VH =
  '.app-shell{min-height:100vh}.app-shell__main{min-height:100vh}' +
  '.app-sider{height:calc(100vh - var(--banner-h))}.about-page{min-height:100vh}' +
  '.login-page{min-height:100vh}.login-page__body{min-height:calc(100vh - var(--banner-h))}';

/** Waits for the fonts, whose arrival can wrap the header and move every box under it. */
async function fontsReady(page: Page) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** Reads the boxes and the scroll height until three reads 150 ms apart in a row agree. */
async function settled(page: Page): Promise<string> {
  await fontsReady(page);
  const read = () =>
    page.evaluate((queries) => {
      const round = (v: number) => Math.round(v * 100) / 100;
      const boxes = queries.map((q) => {
        const el = document.querySelector(q);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map(round);
      });
      return JSON.stringify({ boxes, scroll: document.documentElement.scrollHeight });
    }, BOXES);
  let last = await read();
  let agreeing = 0;
  let rounds = 0;
  for (; rounds < 40 && agreeing < 3; rounds += 1) {
    await page.waitForTimeout(150);
    const next = await read();
    agreeing = next === last ? agreeing + 1 : 0;
    last = next;
  }
  expect(agreeing, 'the layout settles').toBe(3);
  return last;
}

const SIZES: Size[] = [
  { width: 1440, height: 900 },
  { width: 1280, height: 720 },
  { width: 1180, height: 820 },
  { width: 1101, height: 400 },
  { width: 1100, height: 400 },
  { width: 768, height: 1024 },
  { width: 375, height: 667 },
];

/** Every size of the list, with and without the shell's `dvh` lines: nothing moves. */
async function expectAtRest(page: Page, route: string, root: string) {
  await page.goto(route);
  await expect(page.locator(root)).toBeVisible();
  await page.waitForLoadState('networkidle');
  for (const size of SIZES) {
    await resizeTo(page, size);
    const on = await settled(page);
    const tag = await page.addStyleTag({ content: PLAIN_VH });
    const off = await settled(page);
    await tag.evaluate((el) => (el as Element).remove());
    expect(on, `${route} at ${size.width}x${size.height}: the boxes and the scroll height`).toBe(
      off,
    );
    test.info().annotations.push({
      type: 'rest',
      description: `${route} at ${size.width}x${size.height}: equal`,
    });
  }
}

test.describe('Page height on a tablet', () => {
  test('the page fits a visible area smaller than the large viewport', async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 820 });
    await serve(page);
    await page.goto(`/studies/${XRAY.study}`);
    await expect(page.locator('.series-thumb')).toHaveCount(SERIES_COUNT);
    await expect(page.locator('.image-viewer canvas').first()).toBeVisible();
    await fontsReady(page);
    await asTablet(page);
    await expect(page.locator('.app-sider__trigger')).toBeVisible();
    const viewer = await fitOf(page);
    recordFit('viewer', viewer);
    expect
      .soft(viewer.scroll, 'viewer: the page does not scroll')
      .toBeLessThanOrEqual(viewer.inner + 0.5);
    expect
      .soft(viewer.sider ?? 0, 'viewer: the side menu ends at the window')
      .toBeCloseTo(viewer.inner, 0);
    expect
      .soft(viewer.trigger ?? 0, 'viewer: the fold button is in the window')
      .toBeLessThanOrEqual(viewer.inner + 0.5);
    expect
      .soft(viewer.viewer ?? 0, 'viewer: the viewer ends in the window')
      .toBeLessThanOrEqual(viewer.inner + 0.5);

    await page.goto('/cases');
    await expect(page.getByRole('link', { name: 'CASE-SHELL-1' })).toBeVisible();
    await fontsReady(page);
    await asTablet(page);
    const list = await fitOf(page);
    recordFit('cases list', list);
    expect
      .soft(list.scroll, 'list: the page does not scroll')
      .toBeLessThanOrEqual(list.inner + 0.5);
    expect
      .soft(list.sider ?? 0, 'list: the side menu ends at the window')
      .toBeCloseTo(list.inner, 0);
    expect.soft(list.trigger, 'list: the fold button belongs to the viewer page only').toBeNull();
  });

  test('the shell moves no box on a desktop or in the suites windows', async ({ page }) => {
    await page.setViewportSize(SIZES[0] as Size);
    await serve(page);
    await expectAtRest(page, '/cases', '.app-content');
    await expectAtRest(page, `/studies/${XRAY.study}`, '.viewer-page');
  });

  test('the sign-in and About pages move no box at rest, and sign-in fits the window', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1180, height: 820 });
    await serve(page, false);
    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await fontsReady(page);
    await asTablet(page);
    const login = await fitOf(page);
    recordFit('login', login);
    expect
      .soft(login.scroll, 'login: the page does not scroll')
      .toBeLessThanOrEqual(login.inner + 0.5);
    await expectAtRest(page, '/login', '.login-page');
    await expectAtRest(page, '/about', '.about-page');
  });
});
