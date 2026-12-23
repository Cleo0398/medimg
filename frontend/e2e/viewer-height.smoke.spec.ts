/**
 * Real-browser check of the viewer's height from 1101 px (production build, mocked API and
 * storage). The viewer takes the window less the banner and the header as measured, so the page
 * does not scroll and nothing sits below the fold, whatever height the header has. It is read from
 * the viewer's own box and the page's scroll height, never from the lowest descendant, because the
 * AI panel scrolls inside the viewer. Below 1101 px the viewer stacks and the page scrolls by
 * design, so every size here is 1101 px or more.
 */
import { expect, test, type Page } from '@playwright/test';
import { expectOnlyRing, note, tabTo } from './fixtures/focusRing';
import { syntheticChestXray } from './fixtures/png';
import { generateSyntheticStudy, LABELS, DIMS, SPACING } from './fixtures/synthetic';

const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const XRAY = {
  study: '81818181-8181-4181-8181-818181818181',
  series: '83838383-8383-4383-8383-838383838383',
  job: '84848484-8484-4484-8484-848484848484',
  patient: '85858585-8585-4585-8585-858585858585',
};
const CT = {
  study: '77777777-7777-4777-8777-777777777777',
  series: '88888888-8888-4888-8888-888888888888',
  job: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};

const SIZES = [
  { width: 1101, height: 800 },
  { width: 1180, height: 820 },
  { width: 1280, height: 720 },
  { width: 1280, height: 600 },
  { width: 1440, height: 900 },
];
const DESKTOP = { width: 1280, height: 720 };
const SHORT = { width: 1280, height: 600 };

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

/** 1x1 grey PNG for the series thumbnail. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
  'base64',
);

const xrayLabels = ['Pleural_Thickening', 'Cardiomegaly', 'Atelectasis'];

const xrayFinding = (id: string, label: string, confidence: number) => ({
  id,
  seriesId: XRAY.series,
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

/** The routes and files the X-ray viewer needs. */
function xrayApi(): { api: Record<string, unknown>; files: Map<string, Buffer> } {
  const base = `/medimg/studies/${XRAY.study}/series/${XRAY.series}`;
  const findings = xrayLabels.map((label, n) => xrayFinding(`f${n}`, label, 0.9 - n * 0.2));
  const prediction = {
    jobId: XRAY.job,
    studyId: XRAY.study,
    seriesId: XRAY.series,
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
  const api: Record<string, unknown> = {
    [`GET /api/v1/studies/${XRAY.study}`]: {
      id: XRAY.study,
      patientId: XRAY.patient,
      inputType: 'DICOM_2D',
      modality: 'DX',
      bodyPart: 'CHEST',
      createdAt: '2026-11-25T08:00:00Z',
      series: [
        {
          id: XRAY.series,
          modality: 'DX',
          rows: 256,
          cols: 256,
          numImages: 1,
          imageUrl: `${base}/image.png?${SIGNED}`,
          thumbnailUrl: `${base}/thumb.png?${SIGNED}`,
          volumeUrl: null,
          dims: null,
          spacing: null,
          spacingAssumed: false,
          pixelSpacing: [0.3, 0.3],
        },
      ],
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
  const files = new Map<string, Buffer>([
    [`${base}/image.png`, syntheticChestXray(256)],
    [`${base}/thumb.png`, syntheticChestXray(64)],
  ]);
  return { api, files };
}

const ct = generateSyntheticStudy();

/** The routes and files the CT viewer needs. */
function ctApi(): { api: Record<string, unknown>; files: Map<string, Buffer> } {
  const base = `/medimg/studies/${CT.study}/series/${CT.series}`;
  const prediction = {
    jobId: CT.job,
    studyId: CT.study,
    seriesId: CT.series,
    status: 'DONE',
    progress: 100,
    attempt: 1,
    model: { code: 'ct-totalseg', version: '2.18.0-fast' },
    inferenceMs: 61_000,
    error: null,
    queuedAt: '2026-11-25T08:10:00Z',
    finishedAt: '2026-11-25T08:11:01Z',
    params: {},
    findings: ct.structures.map((s, n) => ({
      id: `f${n}`,
      label: s.label,
      confidence: null,
      volumeMl: s.volumeMl,
      bbox: null,
      reviewStatus: 'PENDING',
    })),
    artifacts: {
      heatmaps: {},
      segmentation: `/medimg/predictions/${CT.job}/1/segmentation.nii.gz?${SIGNED}`,
      meshes: ct.structures.map((s) => ({
        label: s.label,
        color: s.color,
        url: `/medimg/predictions/${CT.job}/1/meshes/${s.label}.glb?${SIGNED}`,
        triangles: 12,
        volumeMl: s.volumeMl,
        centroid: s.centroid,
      })),
    },
    inputCheck: null,
  };
  const api: Record<string, unknown> = {
    [`GET /api/v1/studies/${CT.study}`]: {
      id: CT.study,
      patientId: 'p1',
      inputType: 'NIFTI',
      modality: 'CT',
      bodyPart: 'ABDOMEN',
      createdAt: '2026-11-25T08:00:00Z',
      series: [
        {
          id: CT.series,
          modality: 'CT',
          rows: DIMS[1],
          cols: DIMS[0],
          numImages: DIMS[2],
          imageUrl: null,
          thumbnailUrl: `${base}/thumb.png?${SIGNED}`,
          volumeUrl: `${base}/volume.nii.gz?${SIGNED}`,
          dims: DIMS,
          spacing: SPACING,
        },
      ],
    },
    [`GET /api/v1/studies/${CT.study}/predictions`]: [prediction],
    [`GET /api/v1/predictions/${CT.job}`]: prediction,
    [`GET /api/v1/studies/${CT.study}/annotations`]: [],
    [`GET /api/v1/studies/${CT.study}/findings`]: [],
    'GET /api/v1/models': [
      {
        id: 'm1',
        code: 'ct-totalseg',
        version: '2.18.0-fast',
        name: 'CT organ segmentation',
        task: 'SEGMENTATION_3D',
        labels: LABELS,
      },
    ],
  };
  const files = new Map<string, Buffer>([
    [`${base}/thumb.png`, TINY_PNG],
    [`${base}/volume.nii.gz`, ct.volume],
    [`/medimg/predictions/${CT.job}/1/segmentation.nii.gz`, ct.segmentation],
    ...ct.structures.map(
      (s) => [`/medimg/predictions/${CT.job}/1/meshes/${s.label}.glb`, s.glb] as const,
    ),
  ]);
  return { api, files };
}

/**
 * Serves the study of `kind` as the doctor. `held`, when given, keeps the study response until it
 * settles, so the loading state stays on the page.
 */
async function serve(page: Page, kind: 'xray' | 'ct', held?: Promise<void>) {
  const { api, files } = kind === 'xray' ? xrayApi() : ctApi();
  const studyPath = `/api/v1/studies/${kind === 'xray' ? XRAY.study : CT.study}`;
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
      if (held && url.pathname === studyPath) await held;
      return route.fulfill({ json: body });
    }
    if (url.pathname.startsWith('/medimg/')) {
      if (url.searchParams.get('X-Amz-Signature') !== 'e2e') return route.fulfill({ status: 403 });
      const file = files.get(url.pathname);
      if (!file) return route.fulfill({ status: 404 });
      const type = url.pathname.endsWith('.png') ? 'image/png' : 'application/octet-stream';
      return route.fulfill({ body: file, contentType: type });
    }
    return route.fallback();
  });
  await page.addInitScript((u) => {
    localStorage.setItem('medimg.lang', 'en');
    localStorage.setItem(
      'medimg.auth',
      JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
    );
  }, user);
}

async function openXray(page: Page, size = DESKTOP) {
  await page.setViewportSize(size);
  await serve(page, 'xray');
  await page.goto(`/studies/${XRAY.study}`);
  await expect(page.getByRole('button', { name: 'Run AI' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit Pleural thickening' })).toBeVisible();
}

async function openCt(page: Page, size = DESKTOP) {
  await page.setViewportSize(size);
  await serve(page, 'ct');
  await page.goto(`/studies/${CT.study}`);
  await expect(page.getByRole('tab', { name: 'MPR' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
  await expect(page.getByText('Loading segmentation…')).toBeHidden({ timeout: 30_000 });
}

/** Rounds a distance to a tenth, and a distance within half a pixel to nothing. */
const gap = (value: number) => (Math.abs(value) <= 0.5 ? 0 : Math.round(value * 10) / 10);

/**
 * The viewer fills the window under the header: the page's scroll height is the window's, the
 * viewer's bottom is the window's bottom, and its top is the header's bottom. `overflow` is the
 * page scroll the viewer causes and `below` the gap left under it. A `height` also pins the
 * viewer's own height.
 */
async function expectFits(page: Page, { height }: { height?: number } = {}) {
  const read = () =>
    page.evaluate(() => {
      const viewer = document.querySelector('.viewer-page')?.getBoundingClientRect();
      const header = document.querySelector('.app-header')?.getBoundingClientRect();
      const scroller = document.scrollingElement;
      if (!viewer || !header || !scroller) return null;
      return {
        scrollHeight: scroller.scrollHeight,
        innerHeight: window.innerHeight,
        scrollY: window.scrollY,
        top: viewer.top,
        bottom: viewer.bottom,
        headerBottom: header.bottom,
        height: viewer.height,
      };
    });
  const look = async () => {
    const found = await read();
    if (!found) return null;
    return {
      overflow: gap(found.scrollHeight - found.innerHeight),
      below: gap(found.innerHeight - found.bottom),
      underHeader: gap(found.top - found.headerBottom),
      scrollY: found.scrollY,
      ...(height === undefined ? {} : { heightOff: gap(found.height - height) }),
    };
  };
  await expect.poll(look, { message: 'the viewer fills the window under the header' }).toEqual({
    overflow: 0,
    below: 0,
    underHeader: 0,
    scrollY: 0,
    ...(height === undefined ? {} : { heightOff: 0 }),
  });
  const found = await read();
  test.info().annotations.push({
    type: 'fit',
    description: `${page.viewportSize()?.width} x ${page.viewportSize()?.height}: viewer ${found?.height} px, ${found?.top} to ${found?.bottom}, page ${found?.scrollHeight} of ${found?.innerHeight}`,
  });
}

async function walkSizes(page: Page) {
  for (const size of SIZES) {
    await page.setViewportSize(size);
    await expectFits(page);
  }
}

const headerHeight = (page: Page) =>
  page.evaluate(() => document.documentElement.style.getPropertyValue('--header-h'));

test.describe('X-ray viewer', () => {
  test('fits the window at every size, with the AI panel shown', async ({ page }) => {
    await openXray(page);
    await walkSizes(page);
  });

  test('fits the window at every size, with the AI panel hidden', async ({ page }) => {
    await openXray(page);
    await page.getByRole('button', { name: 'Hide AI panel' }).click();
    await expect(page.locator('.viewer-page__ai')).toBeHidden();
    await walkSizes(page);
  });

  test('follows a taller header', async ({ page }) => {
    await openXray(page);
    await page.addStyleTag({ content: '.app-header { height: 96px !important; }' });
    await expect.poll(() => headerHeight(page)).toBe('96px');
    await expectFits(page, { height: DESKTOP.height - 30 - 96 });
  });

  test('leaves no gap under a shorter header', async ({ page }) => {
    await openXray(page);
    await page.addStyleTag({ content: '.app-header { height: 48px !important; }' });
    await expect.poll(() => headerHeight(page)).toBe('48px');
    await expectFits(page, { height: DESKTOP.height - 30 - 48 });
  });

  test('follows the height of the banner', async ({ page }) => {
    await openXray(page);
    const none = await page.addStyleTag({
      content: ':root { --banner-h: 0px; } .demo-banner { display: none; }',
    });
    await expectFits(page, { height: DESKTOP.height - 64 });
    await none.evaluate((el) => (el as Element).remove());
    await page.addStyleTag({ content: ':root { --banner-h: 44px; }' });
    await expectFits(page, { height: DESKTOP.height - 44 - 64 });
  });

  test('keeps one height from the first frame on', async ({ page }) => {
    await page.addInitScript(() => {
      const frames: Array<{ height: number; header: string }> = [];
      Object.assign(window, { viewerFrames: frames });
      const seen = new WeakSet<Element>();
      const watch = () => {
        for (const element of document.querySelectorAll('.viewer-page')) {
          if (seen.has(element)) continue;
          seen.add(element);
          new ResizeObserver((entries) => {
            for (const entry of entries) {
              // An element that left the page reports an empty box; that is not a height it had.
              if (!entry.target.isConnected) continue;
              frames.push({
                height: entry.borderBoxSize[0]?.blockSize ?? -1,
                header: getComputedStyle(document.documentElement)
                  .getPropertyValue('--header-h')
                  .trim(),
              });
            }
          }).observe(element, { box: 'border-box' });
        }
      };
      new MutationObserver(watch).observe(document, { childList: true, subtree: true });
    });
    await page.setViewportSize(DESKTOP);
    await serve(page, 'xray');
    await page.goto(`/studies/${XRAY.study}`);
    await expect(page.getByRole('button', { name: 'Run AI' })).toBeVisible();
    await expectFits(page);
    const frames = await page.evaluate(
      () =>
        (window as unknown as { viewerFrames: Array<{ height: number; header: string }> })
          .viewerFrames,
    );
    expect(frames.length, 'the viewer was seen').toBeGreaterThan(0);
    expect(
      [...new Set(frames.map((f) => f.height))],
      'every height the viewer had, from loading to loaded',
    ).toEqual([DESKTOP.height - 30 - 64]);
    expect([...new Set(frames.map((f) => f.header))], 'the header height at each').toEqual([
      '64px',
    ]);
  });

  test('scrolls its panel inside the viewer at a short window', async ({ page }) => {
    await openXray(page, SHORT);
    await expectFits(page);
    const geometry = await page.evaluate(() => {
      const viewer = document.querySelector('.viewer-page')?.getBoundingClientRect();
      const panel = document.querySelector('.viewer-page__ai');
      const series = document.querySelector('.viewer-page__series');
      if (!viewer || !panel || !series) return null;
      const lastRow = (root: Element) => {
        let node: Element = root;
        while (node.lastElementChild) node = node.lastElementChild;
        return node;
      };
      panel.scrollTop = panel.scrollHeight;
      const box = panel.getBoundingClientRect();
      const row = lastRow(panel).getBoundingClientRect();
      const list = series.getBoundingClientRect();
      return {
        scrolls: panel.scrollHeight > panel.clientHeight,
        lastRowInside: row.bottom <= box.bottom + 0.5 && row.bottom >= box.top,
        seriesOverflow: getComputedStyle(series).overflowY,
        seriesInside: list.top >= viewer.top - 0.5 && list.bottom <= viewer.bottom + 0.5,
        scrollY: window.scrollY,
      };
    });
    expect(geometry).toEqual({
      scrolls: true,
      lastRowInside: true,
      seriesOverflow: 'auto',
      seriesInside: true,
      scrollY: 0,
    });
    const panel = page.locator('.viewer-page__ai .ant-tabs-content');
    await tabTo(page, panel);
    const ring = await expectOnlyRing(page, { colour: 'rgb(92, 200, 207)', offset: '-2px' });
    expect(ring.surface).toBe('#0d1620');
    test.info().annotations.push({ type: 'ring', description: note('AI panel', ring) });
  });
});

test.describe('CT viewer', () => {
  test.setTimeout(120_000);

  test('fits the window at every size, on MPR and on 3D', async ({ page }) => {
    await openCt(page);
    await walkSizes(page);
    await page.getByRole('tab', { name: '3D' }).click();
    await expect(page.getByTestId('mesh-canvas').locator('canvas')).toBeVisible({
      timeout: 30_000,
    });
    await walkSizes(page);
  });

  test('follows a taller header', async ({ page }) => {
    await openCt(page);
    await page.addStyleTag({ content: '.app-header { height: 96px !important; }' });
    await expect.poll(() => headerHeight(page)).toBe('96px');
    await expectFits(page, { height: DESKTOP.height - 30 - 96 });
  });

  test('scrolls its panel inside the viewer at a short window', async ({ page }) => {
    await openCt(page, SHORT);
    await expectFits(page);
    const geometry = await page.evaluate(() => {
      const panel = document.querySelector('.viewer-page__ai');
      if (!panel) return null;
      panel.scrollTop = panel.scrollHeight;
      const box = panel.getBoundingClientRect();
      let node: Element = panel;
      while (node.lastElementChild) node = node.lastElementChild;
      const row = node.getBoundingClientRect();
      return {
        scrolls: panel.scrollHeight > panel.clientHeight,
        lastRowInside: row.bottom <= box.bottom + 0.5 && row.bottom >= box.top,
        scrollY: window.scrollY,
      };
    });
    expect(geometry).toEqual({ scrolls: true, lastRowInside: true, scrollY: 0 });
  });
});

test('the loading state fits the window at every size', async ({ page }) => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await page.setViewportSize(DESKTOP);
    await serve(page, 'xray', held);
    await page.goto(`/studies/${XRAY.study}`);
    await expect(page.getByTestId('viewer-loading')).toBeVisible();
    await walkSizes(page);
  } finally {
    release();
  }
});
