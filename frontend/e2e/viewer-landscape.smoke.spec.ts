/**
 * Real-browser check of the viewer on a short landscape window (production build, mocked API and
 * storage). From 576 to 1100 px wide and from 314 to 706 px high the series sit beside the image
 * and the image area fills the window under the header, so the image and its toolbar are whole on
 * the first view; the AI panel follows below and the page scrolls to it. Outside those bounds the
 * layout is the stacked one under 1101 px and the three columns from it. Everything is read from
 * boxes (`getBoundingClientRect`), the window's height, the scroll position and the scroll height,
 * never from the lowest descendant, because the AI panel is meant to sit below the fold.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { DARK_RING, expectOnlyRing, note, ringsOnPage, tabTo } from './fixtures/focusRing';
import { LANGS, MESSAGES, type Lang } from './fixtures/languages';
import { syntheticChestXray } from './fixtures/png';
import { generateSyntheticStudy, LABELS, DIMS, SPACING } from './fixtures/synthetic';

const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const XRAY = {
  study: '91919191-9191-4191-8191-919191919191',
  series: [
    '93939393-9393-4393-8393-939393939391',
    '93939393-9393-4393-8393-939393939392',
    '93939393-9393-4393-8393-939393939393',
    '93939393-9393-4393-8393-939393939394',
    '93939393-9393-4393-8393-939393939395',
    '93939393-9393-4393-8393-939393939396',
  ],
  job: '94949494-9494-4494-8494-949494949494',
  patient: '95959595-9595-4595-8595-959595959595',
};
const CT = {
  study: '77777777-7777-4777-8777-777777777777',
  series: '88888888-8888-4888-8888-888888888888',
  job: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};

interface Size {
  width: number;
  height: number;
}

/** The phones on their side the rule is meant for, from the widest to the narrowest. */
const LANDSCAPE: Size[] = [
  { width: 915, height: 412 },
  { width: 844, height: 390 },
  { width: 740, height: 360 },
  { width: 667, height: 375 },
];

/** Windows at and inside the side and lower bounds, and the 640 x 360 phone, from the widest. */
const INSIDE: Size[] = [
  { width: 1100, height: 400 },
  { width: 1000, height: 450 },
  { width: 800, height: 500 },
  { width: 800, height: 314 },
  { width: 640, height: 360 },
  { width: 576, height: 390 },
];

/** Windows that keep the layout they had, from the widest. */
const OUTSIDE: Size[] = [
  { width: 1440, height: 900 },
  { width: 1280, height: 720 },
  { width: 1101, height: 600 },
  { width: 1101, height: 400 },
  { width: 1024, height: 768 },
  { width: 1024, height: 707 },
  { width: 800, height: 313 },
  { width: 768, height: 1024 },
  { width: 576, height: 707 },
  { width: 575, height: 600 },
  { width: 575, height: 390 },
  { width: 375, height: 800 },
  { width: 320, height: 800 },
];

const CT_OUTSIDE: Size[] = [
  { width: 1101, height: 600 },
  { width: 1101, height: 400 },
  { width: 1024, height: 707 },
  { width: 800, height: 313 },
  { width: 576, height: 707 },
  { width: 575, height: 600 },
  { width: 575, height: 390 },
];

/** The canvas heights the stacked layout gives at 640 x 360 and 576 x 390. */
const INSIDE_CANVAS: Record<string, number> = { '640x360': 133, '576x390': 154 };

const key = (size: Size) => `${size.width}x${size.height}`;

const XRAY_CANVAS = '.viewer-page__canvas';
const MPR_CANVAS = '.mpr-view__grid';
/** The CT panel's structure toggles, the last of which is the end of the panel's list. */
const STRUCTURE_TOGGLES = '.viewer-page__ai [aria-pressed]';
/** The 3D area: the scene and the clipping panel, which together fill the image area. */
const MESH_BODY = '.mesh-view__body';

/**
 * The canvas heights the stacked layout gives at the four phone sizes; the landscape layout must
 * not give less. The panel being shown or hidden does not change the X-ray figure, because the
 * panel is below the image.
 */
const STACKED_CANVAS: Record<'xray' | 'mpr' | 'mesh', Record<string, number>> = {
  xray: { '915x412': 170, '844x390': 154, '740x360': 133, '667x375': 144 },
  mpr: { '915x412': 170, '844x390': 154, '740x360': 133, '667x375': 144 },
  mesh: { '915x412': 196, '844x390': 181, '740x360': 160, '667x375': 170 },
};

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

/** 1x1 grey PNG for the series thumbnail. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
  'base64',
);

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

/** The routes and files of an X-ray study with `count` series. */
function xrayApi(count: number): { api: Record<string, unknown>; files: Map<string, Buffer> } {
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
      series: XRAY.series.slice(0, count).map((id) => ({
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
  for (const id of XRAY.series.slice(0, count)) {
    files.set(`${base(id)}/image.png`, syntheticChestXray(256));
    files.set(`${base(id)}/thumb.png`, syntheticChestXray(64));
  }
  return { api, files };
}

const ct = generateSyntheticStudy();

/** The routes and files of the CT study. */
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

/** Serves the study of `kind` as the doctor, with the interface in `lang`. */
async function serve(
  page: Page,
  kind: 'xray' | 'ct',
  lang: Lang = 'en',
  count = XRAY.series.length,
) {
  const { api, files } = kind === 'xray' ? xrayApi(count) : ctApi();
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
      const type = url.pathname.endsWith('.png') ? 'image/png' : 'application/octet-stream';
      return route.fulfill({ body: file, contentType: type });
    }
    return route.fallback();
  });
  await page.addInitScript(
    ([u, language]) => {
      localStorage.setItem('medimg.lang', language);
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
      );
    },
    [user, lang] as const,
  );
}

async function openXray(page: Page, size: Size, lang: Lang = 'en', count = XRAY.series.length) {
  await page.setViewportSize(size);
  await serve(page, 'xray', lang, count);
  await page.goto(`/studies/${XRAY.study}`);
  await expect(page.locator('.series-thumb')).toHaveCount(count);
  await expect(page.locator('.image-viewer canvas').first()).toBeVisible();
  await expect(page.locator('.viewer-page__ai')).toBeVisible();
  await expect(page.locator('.series-thumb__img').first()).toBeVisible();
}

async function openCt(page: Page, size: Size) {
  await page.setViewportSize(size);
  await serve(page, 'ct');
  await page.goto(`/studies/${CT.study}`);
  await expect(page.getByRole('tab', { name: 'MPR' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
  await expect(page.getByText('Loading segmentation…')).toBeHidden({ timeout: 30_000 });
}

async function openMesh(page: Page) {
  await page.getByRole('tab', { name: '3D' }).click();
  await expect(page.getByTestId('mesh-canvas').locator('canvas')).toBeVisible({ timeout: 30_000 });
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface Layout {
  innerHeight: number;
  scrollY: number;
  scrollHeight: number;
  header: Box | null;
  banner: (Box & { position: string }) | null;
  viewer: Box | null;
  series: (Box & { scrollHeight: number; clientHeight: number }) | null;
  thumbs: Box[];
  area: Box | null;
  bars: Box[];
  toolbars: Box[];
  canvas: Box | null;
  handle: Box | null;
  ai: Box | null;
  barLevels: string[];
  toolbarLevels: string[];
  hint: number | null;
  scene: number | null;
  headerH: string;
  bannerH: string;
}

/** Reads every box the checks use, once the layout has stopped moving. */
async function layoutOf(page: Page, canvasSelector: string): Promise<Layout> {
  const read = () =>
    page.evaluate(async (canvasQuery) => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
      );
      const round = (v: number) => Math.round(v * 10) / 10;
      const box = (el: Element | null): Box | null => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: round(r.left),
          top: round(r.top),
          right: round(r.right),
          bottom: round(r.bottom),
          width: round(r.width),
          height: round(r.height),
        };
      };
      const all = (query: string) =>
        Array.from(document.querySelectorAll(query))
          .map((el) => box(el) as Box)
          .filter((b) => b.width > 0 && b.height > 0);
      const series = document.querySelector('.viewer-page__series');
      const banner = document.querySelector('.demo-banner');
      const seriesBox = box(series);
      const bannerBox = box(banner);
      const levelOf = (query: string, prefix: string) =>
        Array.from(document.querySelectorAll(query)).map(
          (el) =>
            Array.from(el.classList)
              .filter((c) => c.startsWith(prefix))
              .join(' ') || 'none',
        );
      return {
        innerHeight: window.innerHeight,
        scrollY: window.scrollY,
        scrollHeight: document.scrollingElement?.scrollHeight ?? 0,
        header: box(document.querySelector('.app-header')),
        banner:
          bannerBox && banner
            ? { ...bannerBox, position: getComputedStyle(banner).position }
            : null,
        viewer: box(document.querySelector('.viewer-page')),
        series:
          seriesBox && series
            ? { ...seriesBox, scrollHeight: series.scrollHeight, clientHeight: series.clientHeight }
            : null,
        thumbs: all('.series-thumb'),
        area: box(document.querySelector('.viewer-page__center')),
        bars: all('.viewer-page__center .viewer-bar'),
        toolbars: all('.viewer-page__center .viewer-toolbar'),
        canvas: box(document.querySelector(canvasQuery)),
        handle: box(document.querySelector('.panel-handle')),
        ai: box(document.querySelector('.viewer-page__ai')),
        barLevels: levelOf('.viewer-page__center .viewer-bar', 'viewer-bar--'),
        toolbarLevels: levelOf('.viewer-page__center .viewer-toolbar', 'viewer-toolbar--'),
        hint: box(document.querySelector('.viewer-page__hint'))?.height ?? null,
        scene: box(document.querySelector('.mesh-view__canvas'))?.height ?? null,
        headerH: document.documentElement.style.getPropertyValue('--header-h'),
        bannerH: getComputedStyle(document.documentElement).getPropertyValue('--banner-h').trim(),
      } satisfies Layout;
    }, canvasSelector);
  let last = JSON.stringify(await read());
  for (let n = 0; n < 30; n += 1) {
    const next = JSON.stringify(await read());
    if (next === last) break;
    last = next;
  }
  return JSON.parse(last) as Layout;
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is not on the page`);
  return value;
}

function record(label: string, layout: Layout) {
  const area = layout.area;
  const series = layout.series;
  test.info().annotations.push({
    type: 'fit',
    description:
      `${label}: area ${area?.top} to ${area?.bottom} (${area?.height} high, ${area?.width} wide), ` +
      `canvas ${layout.canvas?.height} high ${layout.canvas?.width} wide, ` +
      `header ${layout.header?.height} (--header-h ${layout.headerH}), banner ${layout.banner?.height}, ` +
      `bar ${layout.barLevels.join('/')}, toolbar ${layout.toolbarLevels.join('/')}, ` +
      `hint ${layout.hint}, the 3D scene ${layout.scene}, thumb ${layout.thumbs[0]?.width} wide, series ${series?.width} wide, ` +
      `series scroll ${series?.scrollHeight}/${series?.clientHeight}, page ${layout.scrollHeight} of ${layout.innerHeight}`,
  });
}

interface FitOptions {
  /** The canvas is not shorter than this. */
  floor?: number;
  /** The series column holds more than it shows, so it scrolls. */
  scrolls?: boolean;
  /** The handle and the panel span the viewer's width. */
  spans?: boolean;
}

/**
 * The image area is whole on the first view: under the header, above the window's bottom, at least
 * 70 percent of the window, and holds its bar, toolbar and canvas, which are not shorter than the
 * floor. The series column is beside it, level with it, and holds its thumbnails, which it scrolls.
 */
function expectFit(layout: Layout, label: string, options: FitOptions = {}) {
  const { floor = 0, scrolls = false, spans = true } = options;
  const area = must(layout.area, `${label}: the image area`);
  const header = must(layout.header, `${label}: the header`);
  const series = must(layout.series, `${label}: the series column`);
  const canvas = must(layout.canvas, `${label}: the canvas`);
  const viewer = must(layout.viewer, `${label}: the viewer`);
  const soft = expect.soft;
  soft(area.top, `${label}: the area starts under the header`).toBeGreaterThanOrEqual(
    header.bottom - 0.5,
  );
  soft(area.bottom, `${label}: the area ends above the window's bottom`).toBeLessThanOrEqual(
    layout.innerHeight + 0.5,
  );
  soft(
    area.height,
    `${label}: the area is at least 70 percent of the window`,
  ).toBeGreaterThanOrEqual(0.7 * layout.innerHeight - 0.5);
  for (const inner of [...layout.bars, ...layout.toolbars, canvas]) {
    soft(inner.top, `${label}: inside the area, top`).toBeGreaterThanOrEqual(area.top - 0.5);
    soft(inner.bottom, `${label}: inside the area, bottom`).toBeLessThanOrEqual(area.bottom + 0.5);
    soft(inner.bottom, `${label}: inside the window`).toBeLessThanOrEqual(layout.innerHeight + 0.5);
  }
  soft(
    canvas.height,
    `${label}: the canvas is not shorter than the stacked layout's`,
  ).toBeGreaterThanOrEqual(floor);
  soft(series.right, `${label}: the series are beside the area`).toBeLessThanOrEqual(
    area.left + 0.5,
  );
  soft(series.width, `${label}: the series column is 96 px wide`).toBeCloseTo(96, 0);
  soft(series.top, `${label}: the series start level with the area`).toBeCloseTo(area.top, 0);
  if (scrolls)
    soft(series.scrollHeight, `${label}: the series column scrolls`).toBeGreaterThan(
      series.clientHeight,
    );
  soft(layout.scrollY, `${label}: opens at the top`).toBe(0);
  soft(layout.scrollHeight, `${label}: the page still scrolls`).toBeGreaterThan(layout.innerHeight);
  for (const spanning of spans ? [layout.handle, layout.ai] : []) {
    if (!spanning) continue;
    soft(spanning.left, `${label}: the panel spans the viewer, left`).toBeCloseTo(viewer.left, 0);
    soft(spanning.width, `${label}: the panel spans the viewer, width`).toBeCloseTo(
      viewer.width,
      0,
    );
  }
  for (const thumb of layout.thumbs) {
    soft(thumb.width, `${label}: a thumbnail is a target`).toBeGreaterThanOrEqual(24);
    soft(thumb.width, `${label}: a thumbnail is no wider than its column`).toBeLessThanOrEqual(
      series.width,
    );
    soft(thumb.left, `${label}: a thumbnail is in its column, left`).toBeGreaterThanOrEqual(
      series.left - 0.5,
    );
    soft(thumb.right, `${label}: a thumbnail is in its column, right`).toBeLessThanOrEqual(
      series.right + 0.5,
    );
  }
}

/** What the unchanged windows keep: the stacked layout under 1101 px, the three columns from it. */
function expectKept(layout: Layout, size: Size, label: string) {
  const area = must(layout.area, `${label}: the image area`);
  const series = must(layout.series, `${label}: the series`);
  const viewer = must(layout.viewer, `${label}: the viewer`);
  const soft = expect.soft;
  soft(layout.scrollY, `${label}: at the top`).toBe(0);
  if (size.width >= 1101) {
    soft(series.right, `${label}: columns, series left of the image`).toBeLessThanOrEqual(
      area.left + 0.5,
    );
    if (layout.ai) {
      soft(area.right, `${label}: columns, image left of the panel`).toBeLessThanOrEqual(
        layout.ai.left + 0.5,
      );
    }
    soft(viewer.bottom, `${label}: the viewer fills the window`).toBeCloseTo(layout.innerHeight, 0);
    soft(layout.scrollHeight, `${label}: the page does not scroll`).toBeCloseTo(
      layout.innerHeight,
      0,
    );
    return;
  }
  soft(series.bottom, `${label}: stacked, the series above the image`).toBeLessThanOrEqual(
    area.top + 0.5,
  );
  soft(series.width, `${label}: stacked, the series strip spans the page`).toBeGreaterThan(
    size.width / 2,
  );
  if (size.width >= 576) {
    soft(area.height, `${label}: stacked, the image area is 70 percent`).toBeCloseTo(
      0.7 * layout.innerHeight,
      0,
    );
  } else {
    soft(
      area.height,
      `${label}: stacked, the image area is at least 70 percent`,
    ).toBeGreaterThanOrEqual(0.7 * layout.innerHeight - 0.5);
  }
}

/** The names of the controls on the toolbar row, with how many carry each. */
async function toolbarNames(page: Page): Promise<Map<string, number>> {
  const names = await page.evaluate(() => {
    const out: string[] = [];
    const textOf = (ids: string) =>
      ids
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
        .join(' ')
        .trim();
    for (const bar of document.querySelectorAll('.viewer-page__center [role="toolbar"]')) {
      const row = bar.getBoundingClientRect();
      const controls = 'button, .ant-segmented-item, [role="slider"], [role="combobox"]';
      for (const el of bar.querySelectorAll(controls)) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const outside =
          r.left < row.left - 1 ||
          r.right > row.right + 1 ||
          r.top < row.top - 1 ||
          r.bottom > row.bottom + 1;
        if (outside) continue;
        const labelled = el.getAttribute('aria-labelledby');
        const name =
          (labelled ? textOf(labelled) : '') ||
          el.getAttribute('aria-label') ||
          el.querySelector('[aria-label]')?.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          el.textContent?.trim() ||
          '';
        out.push(name || 'unnamed');
      }
    }
    return out;
  });
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

const PRESETS_SELECT = 'CT window presets';
const CT_PRESETS = ['Soft tissue', 'Lung', 'Bone'];

/** A toolbar level and, at that level, the controls that are not on the row. */
interface Allowed {
  /**
   * `inline/none` on the 3D tab: the read sees two toolbars, the hidden MPR one at `inline` and
   * the 3D one with no level class.
   */
  level: 'inline' | 'compact' | 'more' | 'inline/none';
  moved: string[];
}

const XRAY_VIEW_GROUP = ['Reset', 'Screenshot', 'Show annotations'];
const CT_MORE = ['Bone', 'Lung', 'Reset', 'Soft tissue'];
const INLINE: Allowed = { level: 'inline', moved: [] };
const COMPACT: Allowed = { level: 'compact', moved: [] };

/**
 * The levels the toolbar may take at each of the four sizes, each with the controls that sit in
 * the More tools menu at that level. The X-ray viewer moves its View group there at the `more`
 * level; the CT viewer turns its presets into a Select at `compact` and moves the presets and Reset
 * there at `more`. Nothing else leaves the row. Where the text decides between two levels (X-ray
 * at 740 px, CT at 844 and 740 px), both are allowed, each with its own fixed list; any other
 * level or list fails.
 */
const MORE: Record<'xray' | 'ct' | 'mesh', Record<string, Allowed[]>> = {
  xray: {
    '915x412': [INLINE],
    '844x390': [INLINE],
    '740x360': [INLINE, { level: 'more', moved: XRAY_VIEW_GROUP }],
    '667x375': [{ level: 'more', moved: XRAY_VIEW_GROUP }],
  },
  ct: {
    '915x412': [INLINE],
    '844x390': [INLINE, COMPACT],
    '740x360': [COMPACT, { level: 'more', moved: CT_MORE }],
    '667x375': [{ level: 'more', moved: CT_MORE }],
  },
  mesh: {
    '915x412': [{ level: 'inline/none', moved: [] }],
    '844x390': [{ level: 'inline/none', moved: [] }],
    '740x360': [{ level: 'inline/none', moved: [] }],
    '667x375': [{ level: 'inline/none', moved: [] }],
  },
};

/**
 * The menu names the annotation toggle by what it does now, where the row names it by the state
 * it shows.
 */
const MENU_NAME: Record<string, string> = { 'Show annotations': 'Hide annotations' };

/** Opens More tools with the keyboard, reads its items, and closes it with Escape. */
async function moreItems(page: Page): Promise<string[] | null> {
  const more = page.getByRole('button', { name: 'More tools' });
  if ((await more.count()) === 0) return null;
  await tabTo(page, more);
  await page.keyboard.press('Enter');
  const items = page.getByRole('menuitem');
  await expect(items.first()).toBeVisible();
  const names = (await items.allTextContents()).map((n) => n.trim()).sort();
  await page.keyboard.press('Escape');
  await expect(items.first()).toBeHidden();
  await expect(more).toBeFocused();
  return names;
}

/**
 * The toolbar is at one of the `allowed` levels and exactly that level's controls leave the row;
 * each is a named item of the More tools menu opened by keyboard, and where the presets become a
 * Select, it is on the row. The level taken is recorded.
 */
async function expectMoved(
  page: Page,
  wide: Map<string, number>,
  allowed: Allowed[],
  label: string,
) {
  const narrow = await toolbarNames(page);
  const moved = [...wide]
    .filter(([name, count]) => (narrow.get(name) ?? 0) < count)
    .map(([name]) => name)
    .sort();
  const select = (narrow.get(PRESETS_SELECT) ?? 0) > (wide.get(PRESETS_SELECT) ?? 0);
  const inMenu = select ? moved.filter((name) => !CT_PRESETS.includes(name)) : moved;
  const items = await moreItems(page);
  const level = (await layoutOf(page, XRAY_CANVAS)).toolbarLevels
    .join('/')
    .replace(/viewer-toolbar--/g, '');
  test.info().annotations.push({
    type: 'toolbar',
    description: `${label}: ${level}, left the row [${moved.join(', ')}], presets select ${select}, More tools [${(items ?? []).join(', ')}]`,
  });
  const taken = { level, moved: inMenu, menu: items ?? [] };
  const options = allowed.map((a) => ({
    level: a.level,
    moved: [...a.moved].sort(),
    menu: a.moved.map((name) => MENU_NAME[name] ?? name).sort(),
  }));
  expect
    .soft(options, `${label}: the toolbar is at an allowed level with its list`)
    .toContainEqual(taken);
  await scrollToTop(page);
}

async function walk(
  page: Page,
  sizes: Size[],
  canvasSelector: string,
  label: string,
  floors: Record<string, number> | null,
  viewer: 'xray' | 'ct' | 'mesh',
  options: FitOptions = {},
) {
  await page.setViewportSize({ width: 1100, height: 400 });
  await layoutOf(page, canvasSelector);
  const wide = await toolbarNames(page);
  for (const size of sizes) {
    await page.setViewportSize(size);
    const layout = await layoutOf(page, canvasSelector);
    record(`${label} ${key(size)}`, layout);
    expectFit(layout, `${label} ${key(size)}`, { ...options, floor: floors?.[key(size)] ?? 0 });
    await expectMoved(page, wide, MORE[viewer][key(size)] ?? [], `${label} ${key(size)}`);
  }
}

async function scrollToTop(page: Page) {
  await page.evaluate(() => window.scrollTo(0, 0));
}

/** The boxes that must come back when the phone is turned back to portrait. */
async function portraitRead(page: Page, canvasSelector: string) {
  const layout = await layoutOf(page, canvasSelector);
  return {
    series: layout.series,
    area: layout.area,
    canvas: layout.canvas,
    toolbars: layout.toolbars,
    handle: layout.handle,
    scrollHeight: layout.scrollHeight,
    barLevels: layout.barLevels,
    toolbarLevels: layout.toolbarLevels,
  };
}

/** The text, lines and status layers drawn over a viewer's canvas. */
const OVERLAYS =
  '.image-viewer > :not(canvas), .mpr-view__label, .mpr-view__hud, .mpr-view__viewport svg, ' +
  '.mpr-view__viewport .fi-root ' +
  '{ visibility: hidden !important; }';

/**
 * The canvas shows an image: with the overlays hidden, a shot of the element and a shot of it with
 * the canvas hidden differ in pixels of at least two colours. A canvas cleared by the resize and
 * not drawn again gives no difference, and one filled with a single colour gives one colour, so
 * neither passes. The colours counted are the canvas's own, not those of the element's frame.
 */
async function expectCanvasDrawn(page: Page, target: Locator, what: string) {
  const shown = await target.screenshot({ animations: 'disabled', style: OVERLAYS });
  const cleared = await target.screenshot({
    animations: 'disabled',
    style: `${OVERLAYS} canvas { visibility: hidden !important; }`,
  });
  const colours = await coloursWhereDifferent(page, shown, cleared);
  expect(colours, `${what}: the canvas adds an image of more than one colour`).toBeGreaterThan(1);
}

/** How many distinct colours the first PNG holds in the pixels where it differs from the second. */
async function coloursWhereDifferent(page: Page, first: Buffer, second: Buffer): Promise<number> {
  const url = (png: Buffer) => `data:image/png;base64,${png.toString('base64')}`;
  return page.evaluate(
    async ([a, b]) => {
      const read = async (src: string) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('no 2d context');
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, canvas.width, canvas.height).data;
      };
      const [one, two] = [await read(a as string), await read(b as string)];
      if (one.length !== two.length) throw new Error('the two shots differ in size');
      const seen = new Set<number>();
      for (let i = 0; i < one.length; i += 4) {
        const same = one[i] === two[i] && one[i + 1] === two[i + 1] && one[i + 2] === two[i + 2];
        if (!same) seen.add(((one[i] ?? 0) << 16) | ((one[i + 1] ?? 0) << 8) | (one[i + 2] ?? 0));
      }
      return seen.size;
    },
    [url(first), url(second)],
  );
}

/** The X-ray canvas has the size of its container, a backing store to match, and shows an image. */
async function expectXrayDrawn(page: Page) {
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const host = document.querySelector('.image-viewer');
        const canvas = host?.querySelector('canvas');
        if (!host || !canvas) return 'missing';
        const dpr = window.devicePixelRatio || 1;
        const wide = Math.abs(canvas.width - Math.round(host.clientWidth * dpr)) <= 1;
        const high = Math.abs(canvas.height - Math.round(host.clientHeight * dpr)) <= 1;
        return wide && high
          ? 'drawn'
          : `${canvas.width}x${canvas.height} in ${host.clientWidth}x${host.clientHeight}`;
      }),
    )
    .toBe('drawn');
  await expectCanvasDrawn(page, page.locator('.image-viewer'), 'the X-ray image');
}

async function expectMprDrawn(page: Page) {
  for (const view of ['axial', 'coronal', 'sagittal']) {
    const cell = page.getByTestId(`mpr-${view}`);
    await expect
      .poll(async () =>
        cell.evaluate((host) => {
          const canvas = host.querySelector('canvas');
          if (!canvas) return 'missing';
          const dpr = window.devicePixelRatio || 1;
          const fits =
            Math.abs(canvas.clientWidth - host.clientWidth) <= 1 &&
            Math.abs(canvas.clientHeight - host.clientHeight) <= 1 &&
            Math.abs(canvas.width - Math.round(canvas.clientWidth * dpr)) <= 2;
          return fits
            ? 'drawn'
            : `${canvas.width}x${canvas.height} in ${host.clientWidth}x${host.clientHeight}`;
        }),
      )
      .toBe('drawn');
    await expectCanvasDrawn(page, cell, `the ${view} view`);
  }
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

const REGIONS = ['header', 'series', 'image', 'handle', 'ai'] as const;

interface Stop {
  region: string;
  thumb: boolean;
  box: Box;
  seriesTop: number;
  /** The box's top and bottom on the page, which do not move when the focus scrolls it. */
  pageTop: number;
  pageBottom: number;
  column: { top: number; bottom: number } | null;
  name: string;
}

/**
 * Tabs from the top of the page into the AI panel and checks that the focus follows the columns:
 * the header, then the series column top to bottom, then the image column row by row, then the
 * panel's handle and the panel. Every stop under the header is in the window, and in the series
 * column it is inside the column. With `ringThumbnails`, the first and the last thumbnail show
 * their ring whole.
 */
async function expectTabOrder(
  page: Page,
  { ringThumbnails }: { ringThumbnails: boolean },
): Promise<number> {
  await page.mouse.click(1, 1);
  const stops: Stop[] = [];
  let thumbs = 0;
  for (let n = 0; n < 140; n += 1) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const region = el.closest('.app-header')
        ? 'header'
        : el.closest('.viewer-page__series')
          ? 'series'
          : el.closest('.viewer-page__center')
            ? 'image'
            : el.closest('.panel-handle')
              ? 'handle'
              : el.closest('.viewer-page__ai')
                ? 'ai'
                : 'other';
      const column = document.querySelector('.viewer-page__series');
      return {
        region,
        thumb: el.classList.contains('series-thumb'),
        box: {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        },
        pageTop: r.top + window.scrollY,
        pageBottom: r.bottom + window.scrollY,
        seriesTop: column ? r.top + column.scrollTop : 0,
        column: column
          ? {
              top: column.getBoundingClientRect().top,
              bottom: column.getBoundingClientRect().bottom,
            }
          : null,
        name: el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 24) ?? el.tagName,
      } satisfies Stop;
    });
    if (!stop) continue;
    stops.push(stop);
    if (stop.thumb) {
      thumbs += 1;
      if (ringThumbnails) {
        await settleScroll(page);
        await expect.poll(async () => (await ringsOnPage(page)).length).toBe(1);
        const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '2px' });
        expect.soft(ring.clippedBy, `thumbnail ${thumbs}: nothing cuts the ring`).toBeNull();
        test
          .info()
          .annotations.push({ type: 'ring', description: note(`thumbnail ${thumbs}`, ring) });
      }
    }
    if (stop.region === 'ai') break;
  }
  test.info().annotations.push({
    type: 'tab',
    description: stops
      .map((s) => `${s.region}:${s.name}@${Math.round(s.box.left)},${Math.round(s.box.top)}`)
      .join(' | '),
  });
  expect(stops.at(-1)?.region, 'the focus reaches the AI panel').toBe('ai');
  const layout = await layoutOf(page, XRAY_CANVAS);
  const header = must(layout.header, 'the header');
  const known = stops.filter((s) => (REGIONS as readonly string[]).includes(s.region));
  const order = known.map((s) => REGIONS.indexOf(s.region as (typeof REGIONS)[number]));
  expect(order, 'the regions come in order, with no return').toEqual(
    [...order].sort((a, b) => a - b),
  );
  let previous: Stop | null = null;
  for (const stop of known.filter((s) => s.region === 'series')) {
    expect
      .soft(stop.box.top, 'a series stop is inside the column, top')
      .toBeGreaterThanOrEqual((stop.column?.top ?? 0) - 1);
    expect
      .soft(stop.box.bottom, 'a series stop is inside the column, bottom')
      .toBeLessThanOrEqual((stop.column?.bottom ?? 0) + 1);
    if (previous) {
      expect
        .soft(stop.seriesTop, 'the thumbnails come top to bottom')
        .toBeGreaterThan(previous.seriesTop - 0.5);
    }
    previous = stop;
  }
  let before: Stop | null = null;
  for (const stop of known.filter((s) => s.region === 'image')) {
    if (before) {
      const lower = stop.pageTop >= before.pageBottom - 1;
      const sameRow =
        stop.pageTop < before.pageBottom &&
        stop.pageBottom > before.pageTop &&
        stop.box.left >= before.box.left - 0.5;
      expect
        .soft(
          lower || sameRow,
          `the image column reads row by row: ${before.name} then ${stop.name}`,
        )
        .toBe(true);
    }
    before = stop;
  }
  for (const stop of known.filter((s) => s.region !== 'header')) {
    expect
      .soft(stop.box.top, `${stop.name} is not under the header`)
      .toBeGreaterThanOrEqual(header.bottom - 1);
  }
  for (const stop of known.filter((s) => s.region === 'series' || s.region === 'image')) {
    expect
      .soft(stop.box.bottom, `${stop.name} is in the window`)
      .toBeLessThanOrEqual(layout.innerHeight + 1);
  }
  return thumbs;
}

test.describe('X-ray viewer', () => {
  test('is whole on the first view at the four phone sizes, with the AI panel shown and hidden', async ({
    page,
  }) => {
    await openXray(page, { width: 1100, height: 400 });
    await walk(page, LANDSCAPE, XRAY_CANVAS, 'panel shown', STACKED_CANVAS.xray, 'xray', {
      scrolls: true,
    });
    await page.getByRole('button', { name: 'Hide AI panel' }).click();
    await expect(page.locator('.viewer-page__ai')).toBeHidden();
    await scrollToTop(page);
    await walk(page, LANDSCAPE, XRAY_CANVAS, 'panel hidden', STACKED_CANVAS.xray, 'xray', {
      scrolls: true,
      spans: false,
    });
    await page.getByRole('button', { name: 'Show AI panel' }).click();
    await expect(page.locator('.viewer-page__ai')).toBeVisible();
  });

  test('applies from 576 to 1100 px wide and from 314 to 706 px high', async ({ page }) => {
    await openXray(page, INSIDE[0] as Size);
    for (const size of INSIDE) {
      await page.setViewportSize(size);
      const layout = await layoutOf(page, XRAY_CANVAS);
      record(`inside ${key(size)}`, layout);
      expectFit(layout, `inside ${key(size)}`, {
        scrolls: true,
        floor: INSIDE_CANVAS[key(size)] ?? 0,
      });
    }
  });

  test('has every thumbnail reachable by the keyboard and by the pointer', async ({ page }) => {
    await openXray(page, { width: 844, height: 390 });
    const thumbs = page.locator('.series-thumb');
    await tabTo(page, thumbs.nth(2));
    await page.keyboard.press('Enter');
    await expect(thumbs.nth(2)).toHaveAttribute('aria-pressed', 'true');
    await expect(thumbs.nth(0)).toHaveAttribute('aria-pressed', 'false');
    await thumbs.nth(1).click();
    await expect(thumbs.nth(1)).toHaveAttribute('aria-pressed', 'true');
    const layout = await layoutOf(page, XRAY_CANVAS);
    const column = must(layout.series, 'the series column');
    const chosen = must(layout.thumbs[1], 'the chosen thumbnail');
    expect(chosen.left).toBeGreaterThanOrEqual(column.left - 0.5);
    expect(chosen.right).toBeLessThanOrEqual(column.right + 0.5);
    expect(chosen.width).toBeGreaterThanOrEqual(24);
    expect(layout.scrollY).toBe(0);
  });

  test('reaches the AI panel by scrolling the page', async ({ page }) => {
    await openXray(page, { width: 844, height: 390 });
    const handle = page.locator('.panel-handle');
    await handle.scrollIntoViewIfNeeded();
    const header = must((await layoutOf(page, XRAY_CANVAS)).header, 'the header');
    await expect
      .poll(async () => (await handle.boundingBox())?.y ?? 0)
      .toBeGreaterThanOrEqual(header.bottom - 0.5);
    await page.evaluate(() => window.scrollTo(0, document.scrollingElement?.scrollHeight ?? 0));
    const last = page.getByRole('button', { name: /^Edit / }).last();
    await expect.poll(async () => (await last.boundingBox())?.y ?? 0).toBeGreaterThan(0);
    const box = must(await last.boundingBox(), 'the last finding');
    expect(box.y + box.height).toBeLessThanOrEqual((page.viewportSize()?.height ?? 0) + 0.5);
  });

  test('rings every thumbnail whole as Tab scrolls the series column', async ({ page }) => {
    test.info().annotations.push({
      type: 'sizes',
      description: '844 x 390 with three series, 667 x 375 with six',
    });
    await openXray(page, { width: 844, height: 390 }, 'en', 3);
    expect(await expectTabOrder(page, { ringThumbnails: true })).toBe(3);
    await openXray(page, { width: 667, height: 375 }, 'en', 6);
    expect(await expectTabOrder(page, { ringThumbnails: true })).toBe(6);
  });

  test('turns from portrait to landscape and back', async ({ page }) => {
    await openXray(page, { width: 390, height: 844 });
    const portrait = await portraitRead(page, XRAY_CANVAS);
    await page.setViewportSize({ width: 844, height: 390 });
    const landscape = await layoutOf(page, XRAY_CANVAS);
    record('turned to 844x390', landscape);
    expectFit(landscape, 'turned to 844x390', {
      floor: STACKED_CANVAS.xray['844x390'] ?? 0,
      scrolls: true,
    });
    await expectXrayDrawn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expectXrayDrawn(page);
    await scrollToTop(page);
    expect(await portraitRead(page, XRAY_CANVAS)).toEqual(portrait);
  });

  test('keeps the banner and the header whole at the four sizes in every language', async ({
    page,
  }) => {
    for (const lang of LANGS) {
      await openXray(page, LANDSCAPE[0] as Size, lang);
      for (const size of LANDSCAPE) {
        await page.setViewportSize(size);
        const layout = await layoutOf(page, XRAY_CANVAS);
        const label = `${lang} ${key(size)}`;
        record(label, layout);
        const banner = must(layout.banner, `${label}: the banner`);
        expect.soft(banner.position, `${label}: the banner is fixed`).toBe('fixed');
        expect.soft(banner.height, `${label}: the banner keeps its height`).toBe(30);
        expect.soft(layout.bannerH).toBe('30px');
        expect.soft(layout.headerH, `${label}: the header is 64 px`).toBe('64px');
        expect.soft(layout.scrollY).toBe(0);
        const whole = await page.evaluate(() => {
          const el = document.querySelector('.demo-banner');
          return el ? el.scrollWidth <= el.clientWidth : false;
        });
        expect.soft(whole, `${label}: the banner's sentence is whole`).toBe(true);
        const controls = await page.evaluate(() => {
          const head = document.querySelector('.app-header');
          if (!head) return [];
          const frame = head.getBoundingClientRect();
          return Array.from(head.querySelectorAll('button, [role="combobox"]'))
            .map((el) => {
              const r = (el.closest('.ant-select') ?? el).getBoundingClientRect();
              const name =
                el.getAttribute('aria-label') ??
                el.textContent?.trim() ??
                el.querySelector('[aria-label]')?.getAttribute('aria-label') ??
                '';
              return {
                name,
                width: r.width,
                height: r.height,
                inside:
                  r.top >= frame.top - 0.5 &&
                  r.bottom <= frame.bottom + 0.5 &&
                  r.left >= frame.left - 0.5 &&
                  r.right <= frame.right + 0.5,
              };
            })
            .filter((c) => c.width > 0 && c.height > 0);
        });
        const header = MESSAGES[lang].header;
        expect
          .soft(
            controls.map((c) => c.name).sort(),
            `${label}: the menu, language, account and sign-out controls`,
          )
          .toEqual(
            [MESSAGES[lang].nav.openMenu, header.language, header.account, header.logout].sort(),
          );
        for (const control of controls) {
          expect
            .soft(control.name.length, `${label}: a header control has a name`)
            .toBeGreaterThan(0);
          expect
            .soft(Math.min(control.width, control.height), `${label}: ${control.name} is a target`)
            .toBeGreaterThanOrEqual(24);
          expect.soft(control.inside, `${label}: ${control.name} is in the header`).toBe(true);
        }
      }
    }
  });

  test('keeps the layout it had outside the bounds', async ({ page }) => {
    await openXray(page, OUTSIDE[0] as Size);
    for (const size of OUTSIDE) {
      await page.setViewportSize(size);
      const layout = await layoutOf(page, XRAY_CANVAS);
      expectKept(layout, size, `outside ${key(size)}`);
    }
  });
});

test.describe('CT viewer', () => {
  test.setTimeout(180_000);

  test('is whole on the first view at the four phone sizes, on MPR and on the 3D area', async ({
    page,
  }) => {
    await openCt(page, { width: 1100, height: 400 });
    await walk(page, LANDSCAPE, MPR_CANVAS, 'MPR', STACKED_CANVAS.mpr, 'ct');
    await page.setViewportSize({ width: 1100, height: 400 });
    await openMesh(page);
    await walk(page, LANDSCAPE, MESH_BODY, 'the 3D area', STACKED_CANVAS.mesh, 'mesh');
  });

  test('turns from portrait to landscape and back', async ({ page }) => {
    await openCt(page, { width: 390, height: 844 });
    const portrait = await portraitRead(page, MPR_CANVAS);
    await page.setViewportSize({ width: 844, height: 390 });
    const landscape = await layoutOf(page, MPR_CANVAS);
    record('turned to 844x390', landscape);
    expectFit(landscape, 'turned to 844x390', { floor: STACKED_CANVAS.mpr['844x390'] ?? 0 });
    await expectMprDrawn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expectMprDrawn(page);
    await scrollToTop(page);
    expect(await portraitRead(page, MPR_CANVAS)).toEqual(portrait);
  });

  test('moves the focus column by column and reaches the last structure', async ({ page }) => {
    await openCt(page, { width: 667, height: 375 });
    await expectTabOrder(page, { ringThumbnails: false });
    await page.evaluate(() => window.scrollTo(0, document.scrollingElement?.scrollHeight ?? 0));
    const last = page.locator(STRUCTURE_TOGGLES).last();
    await expect.poll(async () => (await last.boundingBox())?.y ?? 0).toBeGreaterThan(0);
    const box = must(await last.boundingBox(), 'the last structure');
    expect(box.y + box.height).toBeLessThanOrEqual((page.viewportSize()?.height ?? 0) + 0.5);
  });

  test('keeps the layout it had at the windows just outside the bounds', async ({ page }) => {
    await openCt(page, CT_OUTSIDE[0] as Size);
    for (const size of CT_OUTSIDE) {
      await page.setViewportSize(size);
      expectKept(await layoutOf(page, MPR_CANVAS), size, `MPR outside ${key(size)}`);
    }
    await openMesh(page);
    for (const size of CT_OUTSIDE) {
      await page.setViewportSize(size);
      expectKept(await layoutOf(page, MESH_BODY), size, `the 3D area outside ${key(size)}`);
    }
  });
});
