/**
 * Real-browser check of the viewer on a short tablet or laptop window (production build, mocked API
 * and storage). From 576 to 1100 px wide and from 501 to 706 px high, on the X-ray viewer, the MPR
 * tab and the 3D tab, the series sit beside the image and the image area is the window less the
 * banner and the header, so the image and its toolbar are whole on the first view; the AI panel
 * follows below and the page scrolls to it. On the 3D tab the clipping panel is the 240 px column
 * beside the scene. One pixel outside those bounds the stacked layout is kept. Everything is read
 * from boxes (`getBoundingClientRect`), the window's height, the scroll position and the drawing
 * buffer, after fonts have loaded, the page's finite animations have finished and two reads in a
 * row agree.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectCanvasDrawn } from './fixtures/canvasDrawn';
import { DARK_RING, expectOnlyRing, handleLook, ringsOnPage, tabTo } from './fixtures/focusRing';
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

const key = (size: Size) => `${size.width}x${size.height}`;

/** The windows of the band, from the widest, with the corners and the sizes of a small tablet. */
const BAND: Size[] = [
  { width: 1100, height: 706 },
  { width: 1100, height: 501 },
  { width: 1024, height: 600 },
  { width: 1000, height: 700 },
  { width: 800, height: 600 },
  { width: 800, height: 501 },
  { width: 576, height: 706 },
  { width: 576, height: 667 },
  { width: 576, height: 501 },
];

/** One pixel above the band, where the stacked layout is kept. */
const ABOVE: Size[] = [
  { width: 1100, height: 707 },
  { width: 1024, height: 707 },
  { width: 576, height: 707 },
];

const BANNER = 30;
const HEADER = 64;
const SERIES = 96;
const PANEL = 240;
const BAR = 40;

/**
 * The heights the stacked layout gave in the band: the X-ray canvas, the MPR grid and the 3D area.
 * The band's layout is never shorter. The 3D area is 0.7 of the window less 92 px, and the image
 * areas are 0.7 of the window.
 */
const STACKED: Record<'xray' | 'mpr' | 'mesh', Record<string, number>> = {
  xray: {
    '1100x706': 375.9,
    '1100x501': 232.4,
    '1024x600': 301.7,
    '1000x700': 371.7,
    '800x600': 301.7,
    '800x501': 232.4,
    '576x706': 375.9,
    '576x667': 348.6,
    '576x501': 232.4,
  },
  mpr: {
    '1100x706': 375.9,
    '1100x501': 232.4,
    '1024x600': 301.7,
    '1000x700': 371.7,
    '800x600': 301.7,
    '800x501': 232.4,
    '576x706': 375.9,
    '576x667': 348.6,
    '576x501': 232.4,
  },
  mesh: {
    '1100x706': 402.2,
    '1100x501': 258.7,
    '1024x600': 328,
    '1000x700': 398,
    '800x600': 328,
    '800x501': 258.7,
    '576x706': 402.2,
    '576x667': 374.9,
    '576x501': 258.7,
  },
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

interface ServeOptions {
  lang?: Lang;
  /** How many series the X-ray study has. */
  count?: number;
  /** The study is not answered until this promise settles. */
  hold?: Promise<void>;
  /** The study is answered with this status and a problem body. */
  studyStatus?: number;
  /** The first series' image is not found. */
  noImage?: boolean;
}

/** Serves the study of `kind` as the doctor, with the interface in the given language. */
async function serve(page: Page, kind: 'xray' | 'ct', options: ServeOptions = {}) {
  const { lang = 'en', count = XRAY.series.length, hold, studyStatus, noImage } = options;
  const { api, files } = kind === 'xray' ? xrayApi(count) : ctApi();
  api['POST /api/v1/auth/refresh'] = {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresIn: 900,
    user,
  };
  api['GET /api/v1/me'] = user;
  if (noImage) files.delete(`/medimg/studies/${XRAY.study}/series/${XRAY.series[0]}/image.png`);
  const studyKey = `GET /api/v1/studies/${kind === 'xray' ? XRAY.study : CT.study}`;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      const requested = `${request.method()} ${url.pathname}`;
      if (requested === studyKey && hold) await hold;
      if (requested === studyKey && studyStatus) {
        return route.fulfill({
          status: studyStatus,
          json: { title: 'Conflict', status: studyStatus, detail: 'The study could not be read.' },
        });
      }
      const body = api[requested];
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

async function openXray(page: Page, size: Size, options: ServeOptions = {}) {
  const count = options.count ?? XRAY.series.length;
  await page.setViewportSize(size);
  await serve(page, 'xray', options);
  await page.goto(`/studies/${XRAY.study}`);
  await expect(page.locator('.series-thumb')).toHaveCount(count);
  await expect(page.locator('.image-viewer canvas').first()).toBeVisible();
  await expect(page.locator('.viewer-page__ai')).toBeVisible();
  await expect(page.locator('.series-thumb__img').first()).toBeVisible();
}

async function openCt(page: Page, size: Size, lang: Lang = 'en') {
  await page.setViewportSize(size);
  await serve(page, 'ct', { lang });
  await page.goto(`/studies/${CT.study}`);
  await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText(MESSAGES[lang].viewer.mpr.loadingVolume)).toBeHidden({
    timeout: 60_000,
  });
  await expect(page.getByText(MESSAGES[lang].viewer.mpr.overlayLoading)).toBeHidden({
    timeout: 30_000,
  });
}

async function openMeshTab(page: Page) {
  await page.getByRole('tab').nth(1).click();
  await expect(page.getByTestId('mesh-canvas').locator('canvas')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('clip-x')).toBeAttached({ timeout: 30_000 });
}

async function openMprTab(page: Page) {
  await page.getByRole('tab').first().click();
  await expect(page.locator('.mpr-view__grid')).toBeVisible();
}

/** Chooses the language in the header's select, so the page and the loaded study stay. */
async function chooseLanguage(page: Page, from: Lang, to: Lang) {
  if (from === to) return;
  await page.getByRole('combobox', { name: MESSAGES[from].header.language }).click();
  await page.locator(`.lang-select__list [lang="${to}"]`).click();
  await expect(
    page.getByRole('combobox', { name: MESSAGES[to].header.language }),
    `the page is in ${to}`,
  ).toBeVisible();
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
  innerWidth: number;
  innerHeight: number;
  scrollY: number;
  scrollHeight: number;
  header: Box | null;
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
  body: Box | null;
  scene: Box | null;
  clip: (Box & { scrollHeight: number; clientHeight: number; whole: boolean }) | null;
  fold: boolean;
  foldBar: Box | null;
  clipShown: boolean;
  buffer: { width: number; height: number } | null;
  dpr: number;
  headerH: string;
}

/** The page's fonts have loaded, so no later web font moves the header or a toolbar. */
async function fontsReady(page: Page) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/**
 * The animations that will end, under the app shell (the side menu's size transition from 992 px
 * wide), have finished. An endless animation, such as a skeleton's, is not waited on, nor is the
 * click ripple, which lies over the page and moves no box. The wait is bounded, and the test says
 * what was still running if it was not met.
 */
async function animationsDone(page: Page) {
  const finished = await page.evaluate(async () => {
    const ending = document
      .getAnimations()
      .filter((animation) => {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        const end = Number(animation.effect?.getComputedTiming().endTime);
        return (
          Number.isFinite(end) &&
          target instanceof Element &&
          !!target.closest('.app-shell') &&
          !target.closest('.ant-wave')
        );
      })
      .map((animation) => animation.finished.then(() => true).catch(() => true));
    const limit = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000));
    const done = await Promise.race([Promise.all(ending).then(() => true), limit]);
    if (done) return 'finished';
    return document
      .getAnimations()
      .filter(
        (a) =>
          a.playState !== 'finished' &&
          Number.isFinite(Number(a.effect?.getComputedTiming().endTime)),
      )
      .map(
        (a) =>
          `${a.playState} ${a.constructor.name} ${(a as CSSTransition).transitionProperty ?? (a as CSSAnimation).animationName ?? ''} on ${((a.effect as KeyframeEffect | null)?.target as Element | null)?.className}`,
      )
      .join('; ');
  });
  expect(finished, "the page's animations finish within 2 s").toBe('finished');
}

async function readOnce(page: Page, canvasSelector: string): Promise<Layout> {
  return page.evaluate(async (canvasQuery) => {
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
    const levelOf = (query: string, prefix: string) =>
      Array.from(document.querySelectorAll(query))
        .filter((el) => el.getBoundingClientRect().width > 0)
        .map(
          (el) =>
            Array.from(el.classList)
              .filter((c) => c.startsWith(prefix))
              .join(' ') || 'none',
        );
    const series = document.querySelector('.viewer-page__series');
    const seriesBox = box(series);
    const clipEl = document.querySelector('.mesh-view__clip');
    const clipBox = box(clipEl);
    const inside = (el: Element) => {
      const r = el.getBoundingClientRect();
      const c = (clipEl as Element).getBoundingClientRect();
      return (
        r.top >= c.top - 0.5 &&
        r.bottom <= c.bottom + 0.5 &&
        r.left >= c.left - 0.5 &&
        r.right <= c.right + 0.5
      );
    };
    const parts = clipEl
      ? Array.from(
          clipEl.querySelectorAll(
            'legend, .mesh-view__axis-label, .mesh-view__axis-range, [role="slider"], .mesh-view__hint',
          ),
        )
      : [];
    const canvas = document.querySelector('.mesh-view__canvas canvas');
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
      scrollHeight: document.scrollingElement?.scrollHeight ?? 0,
      header: box(document.querySelector('.app-header')),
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
      body: box(document.querySelector('.mesh-view__body')),
      scene: box(document.querySelector('.mesh-view__canvas')),
      clip:
        clipBox && clipEl
          ? {
              ...clipBox,
              scrollHeight: clipEl.scrollHeight,
              clientHeight: clipEl.clientHeight,
              whole: parts.length >= 14 && parts.every(inside),
            }
          : null,
      fold: !!document.querySelector('.mesh-view__body--fold'),
      foldBar: box(document.querySelector('.mesh-view__fold')),
      clipShown: clipEl ? getComputedStyle(clipEl).display !== 'none' : false,
      buffer:
        canvas instanceof HTMLCanvasElement ? { width: canvas.width, height: canvas.height } : null,
      dpr: Math.min(Math.max(window.devicePixelRatio, 1), 2),
      headerH: document.documentElement.style.getPropertyValue('--header-h'),
    } satisfies Layout;
  }, canvasSelector);
}

/**
 * Reads every box the checks use. The fonts have loaded and the finite animations have finished;
 * the read is repeated until two in a row agree, the header's box and its measured height included,
 * so a read never lands on the frame where the header is taller. If they never agree, it fails with
 * the last two reads.
 */
async function layoutOf(page: Page, canvasSelector: string): Promise<Layout> {
  await fontsReady(page);
  await animationsDone(page);
  let last = JSON.stringify(await readOnce(page, canvasSelector));
  let before = '';
  for (let n = 0; n < 30; n += 1) {
    const next = JSON.stringify(await readOnce(page, canvasSelector));
    if (next === last) return JSON.parse(next) as Layout;
    before = last;
    last = next;
  }
  throw new Error(`the layout never settled:\n${before}\n${last}`);
}

const XRAY_CANVAS = '.viewer-page__canvas';
const MPR_CANVAS = '.mpr-view__grid';
const MESH_BODY = '.mesh-view__body';

/** Sets the window and scrolls to the top, as a fresh page would be. */
async function resizeTo(page: Page, size: Size) {
  await page.setViewportSize(size);
  await page.evaluate(() => window.scrollTo(0, 0));
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is not on the page`);
  return value;
}

function record(label: string, layout: Layout) {
  test.info().annotations.push({
    type: 'fit',
    description:
      `${label}: area ${layout.area?.top} to ${layout.area?.bottom} (${layout.area?.height} high), ` +
      `canvas ${layout.canvas?.height} high ${layout.canvas?.width} wide, ` +
      `body ${layout.body?.height}, scene ${layout.scene?.width} x ${layout.scene?.height}, ` +
      `clip ${layout.clip?.width} x ${layout.clip?.height} scroll ${layout.clip?.scrollHeight}/${layout.clip?.clientHeight}, ` +
      `header ${layout.header?.height} (--header-h ${layout.headerH}), ` +
      `bar ${layout.barLevels.join('/')}, toolbar ${layout.toolbarLevels.join('/')}, ` +
      `thumb ${layout.thumbs[0]?.width} wide, series ${layout.series?.width} wide, ` +
      `series scroll ${layout.series?.scrollHeight}/${layout.series?.clientHeight}, ` +
      `page ${layout.scrollHeight} of ${layout.innerHeight}`,
  });
}

interface FitOptions {
  /** The canvas is not shorter than the stacked layout's. */
  floor?: number;
  /** The handle and the panel span the viewer's width. */
  spans?: boolean;
}

/**
 * The image area is whole on the first view: under the header, ending at the window less the
 * banner and the header's 94 px or above it, not shorter than the stacked layout's 70 percent, and
 * holding its bars, toolbars and canvas. The series column is 96 px wide, beside the area and level
 * with it. The page still scrolls to the AI panel.
 */
function expectFit(layout: Layout, label: string, options: FitOptions = {}) {
  const { floor = 0, spans = true } = options;
  const area = must(layout.area, `${label}: the image area`);
  const header = must(layout.header, `${label}: the header`);
  const series = must(layout.series, `${label}: the series column`);
  const canvas = must(layout.canvas, `${label}: the canvas`);
  const viewer = must(layout.viewer, `${label}: the viewer`);
  const soft = expect.soft;
  soft(layout.headerH, `${label}: the header is 64 px`).toBe(`${HEADER}px`);
  soft(area.top, `${label}: the area starts under the header`).toBeGreaterThanOrEqual(
    header.bottom - 0.5,
  );
  soft(area.bottom, `${label}: the area ends above the window's bottom`).toBeLessThanOrEqual(
    layout.innerHeight + 0.5,
  );
  soft(area.height, `${label}: the area is the window less the banner and the header`).toBeCloseTo(
    layout.innerHeight - BANNER - HEADER,
    0,
  );
  soft(
    area.height,
    `${label}: the area is not under the stacked 70 percent`,
  ).toBeGreaterThanOrEqual(0.7 * layout.innerHeight - 0.5);
  for (const inner of [...layout.bars, ...layout.toolbars, canvas]) {
    soft(inner.top, `${label}: inside the area, top`).toBeGreaterThanOrEqual(area.top - 0.5);
    soft(inner.bottom, `${label}: inside the area, bottom`).toBeLessThanOrEqual(area.bottom + 0.5);
    soft(inner.bottom, `${label}: inside the window`).toBeLessThanOrEqual(layout.innerHeight + 0.5);
  }
  soft(
    canvas.height,
    `${label}: the canvas is not shorter than the stacked layout's`,
  ).toBeGreaterThanOrEqual(floor - 0.5);
  soft(series.right, `${label}: the series are beside the area`).toBeLessThanOrEqual(
    area.left + 0.5,
  );
  soft(series.width, `${label}: the series column is 96 px wide`).toBeCloseTo(SERIES, 0);
  soft(series.top, `${label}: the series start level with the area`).toBeCloseTo(area.top, 0);
  soft(series.bottom, `${label}: the series end level with the area`).toBeCloseTo(area.bottom, 0);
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
    soft(thumb.left, `${label}: a thumbnail is in its column, left`).toBeGreaterThanOrEqual(
      series.left - 0.5,
    );
    soft(thumb.right, `${label}: a thumbnail is in its column, right`).toBeLessThanOrEqual(
      series.right + 0.5,
    );
  }
}

/** The stacked layout a window just outside the band keeps: the series above, an area of 70 percent. */
function expectStacked(layout: Layout, label: string) {
  const area = must(layout.area, `${label}: the image area`);
  const series = must(layout.series, `${label}: the series`);
  const header = must(layout.header, `${label}: the header`);
  expect.soft(layout.headerH, `${label}: the header is 64 px`).toBe(`${HEADER}px`);
  expect.soft(layout.scrollY, `${label}: at the top`).toBe(0);
  expect
    .soft(series.bottom, `${label}: stacked, the series above the image`)
    .toBeLessThanOrEqual(area.top + 0.5);
  expect
    .soft(area.top, `${label}: the area starts under the header`)
    .toBeGreaterThanOrEqual(header.bottom - 0.5);
  expect
    .soft(area.height, `${label}: stacked, the image area is 70 percent`)
    .toBeCloseTo(0.7 * layout.innerHeight, 0);
}

/** A window one pixel above the band ends its stacked image area above the window's bottom. */
function expectAboveFits(layout: Layout, label: string) {
  expectStacked(layout, label);
  expect
    .soft(
      must(layout.area, `${label}: the image area`).bottom,
      `${label}: the area ends in the window`,
    )
    .toBeLessThanOrEqual(layout.innerHeight + 0.5);
}

type Level = 'inline' | 'compact' | 'more';

/** The toolbar level the X-ray toolbar and the CT viewer bar take at each width of the band. */
const XRAY_LEVEL = (size: Size): Level[] => (size.width <= 576 ? ['more'] : ['inline']);
const CT_LEVEL = (size: Size): Level[] =>
  size.width <= 576 ? ['more'] : size.width <= 800 ? ['inline', 'compact'] : ['inline'];

function expectLevel(read: string[], allowed: Level[], label: string) {
  const level = read.join('/').replace(/viewer-(bar|toolbar)--/g, '');
  expect.soft(allowed, `${label}: the toolbar is at an allowed level (${level})`).toContain(level);
}

/** Records what a read gave and a later read must match. */
function noteBox(label: string, box: Box | null) {
  test.info().annotations.push({
    type: 'box',
    description: `${label}: ${box?.left},${box?.top} ${box?.width} x ${box?.height}`,
  });
}

/** The X-ray canvas has the size of its container, a backing store to match, and shows an image. */
async function expectXrayDrawn(page: Page, label: string) {
  await expect
    .poll(
      async () =>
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
      { message: `${label}: the X-ray canvas follows its box` },
    )
    .toBe('drawn');
  await expectCanvasDrawn(
    page,
    page.locator('.image-viewer'),
    '.image-viewer > :not(canvas)',
    `${label}: the X-ray image`,
  );
}

const MPR_OVERLAYS =
  '.mpr-view__label, .mpr-view__hud, .mpr-view__viewport svg, .mpr-view__viewport .fi-root';

async function expectMprDrawn(page: Page, label: string) {
  for (const view of ['axial', 'coronal', 'sagittal']) {
    const cell = page.getByTestId(`mpr-${view}`);
    await expect
      .poll(
        async () =>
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
        { message: `${label}: the ${view} canvas follows its box` },
      )
      .toBe('drawn');
    await expectCanvasDrawn(page, cell, MPR_OVERLAYS, `${label}: the ${view} view`);
  }
}

/** The drawing buffer is the scene's box times the pixel ratio, within 1 px, after it settles. */
async function expectBuffer(page: Page, label: string) {
  await expect
    .configure({ soft: true })
    .poll(
      async () => {
        const r = await layoutOf(page, MESH_BODY);
        const scene = must(r.scene, 'the scene');
        if (!r.buffer) return 'no canvas';
        const wide = Math.abs(r.buffer.width - Math.floor(scene.width * r.dpr));
        const high = Math.abs(r.buffer.height - Math.floor(scene.height * r.dpr));
        return wide <= 1 && high <= 1
          ? 'follows'
          : `${r.buffer.width} x ${r.buffer.height} in ${scene.width} x ${scene.height}`;
      },
      { message: `${label}: the drawing follows the scene's box`, timeout: 8_000 },
    )
    .toBe('follows');
}

const SCENE_OVERLAYS = '.mesh-view__canvas > :not(.mesh-scene), .mesh-view__clip';

/** The scene shows the model. A failure is recorded and the case goes on to the next window. */
async function expectMeshDrawn(page: Page, label: string) {
  try {
    await expectCanvasDrawn(page, page.locator('.mesh-view__canvas'), SCENE_OVERLAYS, label);
  } catch (error) {
    expect.soft(String(error).split('\n')[0], `${label}: the model is drawn`).toBe('');
  }
}

/**
 * The 3D tab at a window of the band: the 3D area is the image area less the viewer bar, the tabs
 * and the toolbar, and not shorter than the stacked layout's; the scene fills it in height, takes
 * at least half the area's width, and the 240 px panel is beside it and whole.
 */
function expectScene(layout: Layout, label: string) {
  const area = must(layout.area, `${label}: the image area`);
  const body = must(layout.body, `${label}: the 3D area`);
  const scene = must(layout.scene, `${label}: the scene`);
  const clip = must(layout.clip, `${label}: the clipping panel`);
  const toolbar = layout.toolbars.at(-1);
  const stacked = Math.max(
    STACKED.mesh[label.split(' ').at(-1) ?? ''] ?? 0,
    0.7 * layout.innerHeight - 92,
  );
  expect.soft(layout.fold, `${label}: not folded`).toBe(false);
  expect.soft(layout.foldBar, `${label}: no bar`).toBeNull();
  expect
    .soft(body.bottom, `${label}: the 3D area ends at the image area's bottom`)
    .toBeCloseTo(area.bottom, 0);
  if (toolbar) {
    expect
      .soft(body.top, `${label}: the 3D area starts at the 3D toolbar's bottom`)
      .toBeCloseTo(toolbar.bottom, 0);
  }
  expect
    .soft(body.height, `${label}: the 3D area is not shorter than the stacked one`)
    .toBeGreaterThanOrEqual(stacked - 0.5);
  expect
    .soft(scene.height, `${label}: the scene is the 3D area's height`)
    .toBeCloseTo(body.height, 0);
  expect
    .soft(scene.height, `${label}: the scene is at least half the 3D area`)
    .toBeGreaterThanOrEqual(body.height / 2 - 0.5);
  expect
    .soft(scene.width, `${label}: the scene is at least half the image area wide`)
    .toBeGreaterThanOrEqual(area.width / 2 - 0.5);
  expect.soft(clip.width, `${label}: the panel is 240 px`).toBeCloseTo(PANEL, 0);
  expect.soft(clip.left, `${label}: the panel is beside the scene`).toBeCloseTo(scene.right, 0);
  expect
    .soft(clip.top, `${label}: the panel starts at the top of the area`)
    .toBeCloseTo(body.top, 0);
  expect.soft(clip.height, `${label}: the panel spans the area`).toBeCloseTo(body.height, 0);
  expect
    .soft(clip.scrollHeight, `${label}: the panel does not scroll`)
    .toBeLessThanOrEqual(clip.clientHeight);
  expect
    .soft(clip.whole, `${label}: the panel's legend, axes, thumbs and hint are whole`)
    .toBe(true);
}

function sliders(page: Page): Locator {
  return page.locator('.mesh-view__clip').getByRole('slider');
}

const SLIDER_NAMES = (lang: Lang) =>
  (['x', 'y', 'z'] as const).flatMap((axis) => {
    const m = MESSAGES[lang].viewer.mesh;
    const label = m.axis[axis];
    return [m.clipFrom.replace('{{axis}}', label), m.clipTo.replace('{{axis}}', label)];
  });

/**
 * Reaches the thumb by Tab and checks that its ring is whole at the panel's edge. With `move`, the
 * arrow key moves the thumb one step inward and back: a "from" thumb up and a "to" thumb down.
 */
async function expectThumb(
  page: Page,
  thumb: Locator,
  kind: 'from' | 'to',
  label: string,
  move: boolean,
) {
  await tabTo(page, thumb);
  const look = await handleLook(thumb);
  expect.soft(look.clippedBy, `${label}: nothing cuts the ring`).toBeNull();
  if (!move) return;
  const start = Number(await thumb.getAttribute('aria-valuenow'));
  const keys = kind === 'from' ? ['ArrowRight', 'ArrowLeft'] : ['ArrowLeft', 'ArrowRight'];
  await page.keyboard.press(keys[0] as string);
  expect
    .soft(Number(await thumb.getAttribute('aria-valuenow')), `${label}: the arrow key moves it`)
    .toBe(kind === 'from' ? start + 1 : start - 1);
  await page.keyboard.press(keys[1] as string);
  expect.soft(Number(await thumb.getAttribute('aria-valuenow')), `${label}: and back`).toBe(start);
}

/** The panel's six thumbs, by Tab, with their names, and the ones the window asks to move. */
async function expectPanelUse(page: Page, label: string, move: boolean) {
  const names = await sliders(page).evaluateAll((all) =>
    all.map((el) => el.getAttribute('aria-label')),
  );
  expect(names, `${label}: the six thumbs in the page's order`).toEqual(SLIDER_NAMES('en'));
  for (const [n, thumb] of (await sliders(page).all()).entries()) {
    await expectThumb(page, thumb, n % 2 === 0 ? 'from' : 'to', `${label} thumb ${n + 1}`, move);
  }
}

/** Drags the first thumb by the pointer; the range follows, the active-clip tag shows, Clear works. */
async function expectDragAndClear(page: Page, label: string) {
  const clear = page.getByRole('button', { name: MESSAGES.en.viewer.mesh.resetClip });
  await expect(clear, `${label}: nothing is clipped yet`).toBeDisabled();
  const thumb = sliders(page).first();
  await thumb.scrollIntoViewIfNeeded();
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
  await expect(
    page.locator('.mesh-view__clip-tag'),
    `${label}: the active clip is shown`,
  ).toBeVisible();
  await expect(clear, `${label}: Clear clipping is enabled`).toBeEnabled();
  await clear.click();
  await expect(clear, `${label}: Clear clipping clears`).toBeDisabled();
  await expect(thumb, `${label}: the thumb is back`).toHaveAttribute('aria-valuenow', `${before}`);
}

/** Opens More tools with the keyboard, reads its items, and closes it with Escape. */
async function moreItems(page: Page, lang: Lang): Promise<string[] | null> {
  const more = page.getByRole('button', { name: MESSAGES[lang].viewer.moreTools });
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
 * What the toolbar at a window of the band leaves in the More tools menu, by name in English and by
 * count in every language: the X-ray toolbar moves its View group, the CT viewer bar its presets
 * and Reset, at the `more` level only.
 */
const XRAY_MENU = ['Hide annotations', 'Reset', 'Screenshot'];
const CT_MENU = ['Bone', 'Lung', 'Reset', 'Soft tissue'];

async function expectMenu(page: Page, lang: Lang, level: string, menu: string[], label: string) {
  const items = await moreItems(page, lang);
  test.info().annotations.push({
    type: 'toolbar',
    description: `${label}: ${level}, More tools [${(items ?? []).join(', ')}]`,
  });
  if (level === 'more') {
    expect.soft(items?.length, `${label}: the menu holds what left the row`).toBe(menu.length);
    if (lang === 'en') expect.soft(items, `${label}: the menu's items`).toEqual(menu);
  } else {
    expect.soft(items, `${label}: no More tools menu on the row`).toBeNull();
  }
  await page.evaluate(() => window.scrollTo(0, 0));
}

/** The row stays one row: its height is its one-row height and every control sits at its middle. */
async function expectOneRow(page: Page, selector: string, height: number, label: string) {
  const row = await page.evaluate((query) => {
    const bars = Array.from(document.querySelectorAll(query)).filter(
      (el) => el.getBoundingClientRect().height > 0,
    );
    const bar = bars.at(-1);
    if (!bar) return null;
    const r = bar.getBoundingClientRect();
    const controls = Array.from(
      bar.querySelectorAll('button, .ant-segmented, [role="combobox"], [role="slider"]'),
    )
      .map((el) => el.getBoundingClientRect())
      .filter((c) => c.width > 0 && c.height > 0);
    return {
      height: r.height,
      right: r.right,
      width: r.width,
      scrollWidth: bar.scrollWidth,
      clientWidth: bar.clientWidth,
      outside: controls.filter((c) => c.top < r.top - 1 || c.bottom > r.bottom + 1).length,
      last: controls.reduce((end, c) => Math.max(end, c.right), 0),
      first: controls.reduce((start, c) => Math.min(start, c.left), Infinity),
      count: controls.length,
    };
  }, selector);
  const read = must(row, `${label}: the row`);
  test.info().annotations.push({
    type: 'slack',
    description: `${label}: row ${read.width} wide, controls ${read.count} from ${read.first} to ${read.last}, slack ${Math.round(read.right - read.last)}, scroll ${read.scrollWidth}/${read.clientWidth}`,
  });
  expect.soft(read.height, `${label}: one row high`).toBeCloseTo(height, 0);
  expect
    .soft(read.scrollWidth, `${label}: nothing runs past the row`)
    .toBeLessThanOrEqual(read.clientWidth + 1);
  expect.soft(read.outside, `${label}: every control is inside the row`).toBe(0);
}

/**
 * The viewer bar above the image. At 1024 px wide it is one row, 44 high. At 576 px wide it is one
 * row at the `compact` or `inline` level or, at its own `wrap` level, at most two rows and 80 high;
 * the level is recorded, not pinned. Nothing in it is cut: the bar does not scroll sideways, and the
 * back link, every tab and every action are inside the bar and the image column, whole in the
 * window and named. The room left on a one-row bar is recorded and must stay at least 24 px.
 */
async function expectBar(page: Page, label: string, narrow: boolean, lang: Lang, tabs: boolean) {
  const bar = page.locator('.viewer-page__center .viewer-bar:visible').last();
  const read = await bar.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const column = el.closest('.viewer-page__center')?.getBoundingClientRect();
    const wanted = Array.from(el.querySelectorAll('a, button, [role="tab"]')).filter(
      (c) =>
        c.getBoundingClientRect().width > 0 &&
        getComputedStyle(c).visibility !== 'hidden' &&
        !c.closest('[aria-hidden="true"]'),
    );
    const outside = wanted.filter((c) => {
      const b = c.getBoundingClientRect();
      return (
        b.left < r.left - 0.5 ||
        b.right > r.right + 0.5 ||
        b.top < r.top - 0.5 ||
        b.bottom > r.bottom + 0.5 ||
        (column ? b.left < column.left - 0.5 || b.right > column.right + 0.5 : false)
      );
    }).length;
    const unnamed = wanted
      .filter(
        (c) => !(c.getAttribute('aria-label') || c.textContent?.trim() || c.getAttribute('title')),
      )
      .map((c) => c.outerHTML.slice(0, 160));
    const kids = Array.from(el.children).filter((c) => c.getBoundingClientRect().width > 0);
    const gap = Number.parseFloat(style.columnGap) || 0;
    const content =
      el.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
    const used =
      kids.reduce((sum, c) => sum + c.getBoundingClientRect().width, 0) +
      gap * Math.max(0, kids.length - 1);
    return {
      level: Array.from(el.classList)
        .filter((c) => c.startsWith('viewer-bar--') && c !== 'viewer-bar--tabs')
        .join(' '),
      height: r.height,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      outside,
      unnamed,
      controls: wanted.length,
      free: Math.round((content - used) * 10) / 10,
    };
  });
  test.info().annotations.push({
    type: 'bar',
    description: `${label}: ${read.level}, ${read.height} high, ${read.controls} controls, free room ${read.free}`,
  });
  if (narrow) {
    expect
      .soft(
        ['viewer-bar--inline', 'viewer-bar--compact', 'viewer-bar--wrap'],
        `${label}: the bar's level`,
      )
      .toContain(read.level);
    if (read.level === 'viewer-bar--wrap') {
      expect.soft(read.height, `${label}: at most two rows`).toBeLessThanOrEqual(80);
    } else {
      expect.soft(read.height, `${label}: one row high`).toBeCloseTo(44, 0);
    }
  } else {
    expect.soft(read.height, `${label}: one row high`).toBeCloseTo(44, 0);
    expect.soft(read.free, `${label}: the room left on the row`).toBeGreaterThanOrEqual(24);
  }
  expect
    .soft(read.scrollWidth, `${label}: the bar is not cut`)
    .toBeLessThanOrEqual(read.clientWidth);
  expect.soft(read.outside, `${label}: every control is inside the bar and the column`).toBe(0);
  expect.soft(read.unnamed, `${label}: every control is named`).toEqual([]);
  for (const control of await bar.locator('a, button, [role="tab"]').all()) {
    if (!(await control.isVisible())) continue;
    await expect
      .soft(control, `${label}: a control is whole in the window`)
      .toBeInViewport({ ratio: 1 });
  }
  const back = bar.getByRole('link', { name: MESSAGES[lang].viewer.backToCase });
  await expect.soft(back, `${label}: the back link is visible`).toBeVisible();
  await expect.soft(back, `${label}: the back link is whole`).toBeInViewport({ ratio: 1 });
  if (!tabs) return;
  const tabList = bar.getByRole('tab');
  await expect.soft(tabList, `${label}: the bar has both tabs`).toHaveCount(2);
  for (const tab of await tabList.all()) {
    await expect.soft(tab, `${label}: a tab is visible`).toBeVisible();
    await expect.soft(tab, `${label}: a tab is whole in the window`).toBeInViewport({ ratio: 1 });
  }
  await expect
    .soft(bar.locator('.ant-tabs-nav-more'), `${label}: no tab is folded into the overflow`)
    .toBeHidden();
}

const REGIONS = ['header', 'series', 'image', 'handle', 'ai'] as const;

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

/**
 * Tabs from the top of the page into the AI panel. The regions come in order with no return, every
 * thumbnail stop is inside the series column and shows a whole ring, and nothing under the header
 * is covered by it. Returns how many thumbnails the Tab reached.
 */
async function expectTabOrder(page: Page): Promise<number> {
  await page.mouse.click(1, 1);
  let thumbs = 0;
  const regions: string[] = [];
  let last = '';
  for (let n = 0; n < 140 && last !== 'ai'; n += 1) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const column = document.querySelector('.viewer-page__series')?.getBoundingClientRect();
      const header = document.querySelector('.app-header')?.getBoundingClientRect();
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
      return {
        region,
        thumb: el.classList.contains('series-thumb'),
        inColumn: !!column && r.top >= column.top - 1 && r.bottom <= column.bottom + 1,
        underHeader: !!header && r.top >= header.bottom - 1,
      };
    });
    if (!stop) continue;
    last = stop.region;
    regions.push(stop.region);
    if (stop.region !== 'header') {
      expect.soft(stop.underHeader, `the ${stop.region} stop is not under the header`).toBe(true);
    }
    if (stop.thumb) {
      thumbs += 1;
      expect.soft(stop.inColumn, `thumbnail ${thumbs} is inside the column`).toBe(true);
      await settleScroll(page);
      await expect.poll(async () => (await ringsOnPage(page)).length).toBe(1);
      const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '2px' });
      expect.soft(ring.clippedBy, `thumbnail ${thumbs}: nothing cuts the ring`).toBeNull();
    }
  }
  expect(last, 'the focus reaches the AI panel').toBe('ai');
  const order = regions
    .filter((r) => (REGIONS as readonly string[]).includes(r))
    .map((r) => REGIONS.indexOf(r as (typeof REGIONS)[number]));
  expect(order, 'the regions come in order, with no return').toEqual(
    [...order].sort((a, b) => a - b),
  );
  return thumbs;
}

/** Numbers of two reads of the same boxes agree within 0.5 px. */
function expectSame(now: unknown, then: unknown, label: string) {
  const flat = (value: unknown, path: string, out: Map<string, number | string>) => {
    if (typeof value === 'number') out.set(path, value);
    else if (typeof value === 'string') out.set(path, value);
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) flat(v, `${path}.${k}`, out);
    }
    return out;
  };
  const a = flat(now, '', new Map());
  const b = flat(then, '', new Map());
  expect.soft([...a.keys()], `${label}: the same boxes`).toEqual([...b.keys()]);
  for (const [path, value] of a) {
    const other = b.get(path);
    if (typeof value === 'number' && typeof other === 'number') {
      expect
        .soft(Math.abs(value - other), `${label}: ${path} is the same within 0.5 px`)
        .toBeLessThanOrEqual(0.5);
    } else {
      expect.soft(value, `${label}: ${path}`).toBe(other);
    }
  }
}

/** The boxes that must come back when the window turns back to portrait. */
function portraitOf(layout: Layout) {
  return {
    series: layout.series,
    area: layout.area,
    canvas: layout.canvas,
    toolbars: layout.toolbars,
    handle: layout.handle,
    body: layout.body,
    scene: layout.scene,
    clip: layout.clip,
    scrollHeight: layout.scrollHeight,
    barLevels: layout.barLevels,
    toolbarLevels: layout.toolbarLevels,
  };
}

test.describe('X-ray viewer on short windows', () => {
  test.setTimeout(180_000);

  test('is whole from 501 to 706 px high, with the AI panel shown and hidden', async ({ page }) => {
    await openXray(page, BAND[0] as Size);
    const shown = new Map<string, Box | null>();
    for (const size of BAND) {
      await resizeTo(page, size);
      const layout = await layoutOf(page, XRAY_CANVAS);
      const label = `X-ray ${key(size)}`;
      record(label, layout);
      shown.set(key(size), layout.area);
      expectFit(layout, label, { floor: STACKED.xray[key(size)] ?? 0 });
      expectLevel(layout.toolbarLevels, XRAY_LEVEL(size), label);
      const handle = page.locator('.panel-handle');
      await handle.scrollIntoViewIfNeeded();
      await expect(handle, `${label}: the panel handle is whole once scrolled to`).toBeInViewport({
        ratio: 1,
      });
      await page.evaluate(() => window.scrollTo(0, 0));
      if (key(size) === '1024x600' || key(size) === '576x501') {
        await expectXrayDrawn(page, label);
      }
    }
    await page.getByRole('button', { name: MESSAGES.en.viewer.panel.hide }).click();
    await expect(page.locator('.viewer-page__ai')).toBeHidden();
    for (const size of [BAND[2], BAND[4], BAND[8]] as Size[]) {
      await resizeTo(page, size);
      const layout = await layoutOf(page, XRAY_CANVAS);
      const label = `X-ray, panel hidden, ${key(size)}`;
      record(label, layout);
      expectFit(layout, label, { floor: STACKED.xray[key(size)] ?? 0, spans: false });
      expectSame(layout.area, shown.get(key(size)), `${label}: the area is the one with the panel`);
      const handle = must(layout.handle, `${label}: the handle`);
      expect
        .soft(
          Math.abs(layout.scrollHeight - layout.innerHeight - handle.height),
          `${label}: the page is the window and the handle, within 1 px`,
        )
        .toBeLessThanOrEqual(1);
    }
    await page.getByRole('button', { name: MESSAGES.en.viewer.panel.show }).click();
    await expect(page.locator('.viewer-page__ai')).toBeVisible();
    const floor = { width: 1024, height: 313 };
    await resizeTo(page, floor);
    const stacked = await layoutOf(page, XRAY_CANVAS);
    record(`X-ray ${key(floor)}`, stacked);
    expectStacked(stacked, `X-ray ${key(floor)}`);
  });
});

test.describe('CT viewer on short windows', () => {
  test.setTimeout(240_000);

  test('MPR and the 3D tab are whole from 501 to 706 px high, and the clipping panel is at hand', async ({
    page,
  }) => {
    await openCt(page, BAND[0] as Size);
    for (const size of BAND) {
      await resizeTo(page, size);
      const layout = await layoutOf(page, MPR_CANVAS);
      const label = `MPR ${key(size)}`;
      record(label, layout);
      expectFit(layout, label, { floor: STACKED.mpr[key(size)] ?? 0 });
      expectLevel(layout.toolbarLevels, CT_LEVEL(size), label);
      if (key(size) === '1024x600' || key(size) === '576x501') await expectMprDrawn(page, label);
    }
    for (const size of [
      { width: 1024, height: 768 },
      { width: 1024, height: 313 },
    ]) {
      await resizeTo(page, size);
      const layout = await layoutOf(page, MPR_CANVAS);
      record(`MPR ${key(size)}`, layout);
      expectStacked(layout, `MPR ${key(size)}`);
    }

    await openMeshTab(page);
    for (const size of BAND) {
      await resizeTo(page, size);
      const layout = await layoutOf(page, MESH_BODY);
      const label = `3D ${key(size)}`;
      record(label, layout);
      expectFit(layout, label, { floor: STACKED.mesh[key(size)] ?? 0 });
      expectScene(layout, label);
      if (['1100x706', '1024x600', '800x501', '576x501'].includes(key(size))) {
        await expectBuffer(page, label);
        await expectMeshDrawn(page, label);
      }
    }

    await resizeTo(page, { width: 576, height: 501 });
    await expectPanelUse(page, 'panel 576x501', true);
    await expectDragAndClear(page, 'panel 576x501');
    await resizeTo(page, { width: 1024, height: 600 });
    await layoutOf(page, MESH_BODY);
    await expectPanelUse(page, 'panel 1024x600', false);

    await page.mouse.click(1, 1);
    const folded = { width: 575, height: 600 };
    await resizeTo(page, folded);
    const phone = await layoutOf(page, MESH_BODY);
    record(`3D ${key(folded)}`, phone);
    const phoneBody = must(phone.body, '575 x 600: the 3D area');
    const phoneScene = must(phone.scene, '575 x 600: the scene');
    expect.soft(phone.fold, '575 x 600: folded').toBe(true);
    expect.soft(phone.foldBar, '575 x 600: the bar is on the page').not.toBeNull();
    expect.soft(phone.clipShown, '575 x 600: the panel is folded').toBe(false);
    expect
      .soft(phoneScene.height, '575 x 600: the scene is the area less the bar')
      .toBeCloseTo(phoneBody.height - BAR, 0);
    const tall = { width: 1024, height: 313 };
    await resizeTo(page, tall);
    const kept = await layoutOf(page, MESH_BODY);
    record(`3D ${key(tall)}`, kept);
    const keptScene = must(kept.scene, '1024 x 313: the scene');
    const keptClip = must(kept.clip, '1024 x 313: the panel');
    expect.soft(kept.fold, '1024 x 313: not folded').toBe(false);
    expect
      .soft(keptClip.top, '1024 x 313: the panel is under the scene')
      .toBeGreaterThanOrEqual(keptScene.bottom - 0.5);
  });

  test('turns between 600 x 1024 and 1024 x 600 on the X-ray viewer and on the 3D tab', async ({
    page,
  }) => {
    const portrait = { width: 600, height: 1024 };
    const landscape = { width: 1024, height: 600 };
    await openXray(page, portrait);
    const first = await layoutOf(page, XRAY_CANVAS);
    record('X-ray portrait', first);
    await resizeTo(page, landscape);
    const turned = await layoutOf(page, XRAY_CANVAS);
    record('X-ray turned to 1024x600', turned);
    expectFit(turned, 'X-ray turned to 1024x600', { floor: STACKED.xray['1024x600'] ?? 0 });
    await expectXrayDrawn(page, 'X-ray turned to 1024x600');
    await resizeTo(page, portrait);
    await expectXrayDrawn(page, 'X-ray back in portrait');
    expectSame(
      portraitOf(await layoutOf(page, XRAY_CANVAS)),
      portraitOf(first),
      'X-ray back in portrait',
    );

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await openCt(page, portrait);
    await openMeshTab(page);
    const meshFirst = await layoutOf(page, MESH_BODY);
    record('3D portrait', meshFirst);
    await resizeTo(page, landscape);
    const meshTurned = await layoutOf(page, MESH_BODY);
    record('3D turned to 1024x600', meshTurned);
    expectFit(meshTurned, '3D turned to 1024x600', { floor: STACKED.mesh['1024x600'] ?? 0 });
    expectScene(meshTurned, '3D turned to 1024x600');
    await expectBuffer(page, '3D turned to 1024x600');
    await expectMeshDrawn(page, '3D turned to 1024x600');
    await resizeTo(page, portrait);
    await expectBuffer(page, '3D back in portrait');
    await expectMeshDrawn(page, '3D back in portrait');
    expectSame(
      portraitOf(await layoutOf(page, MESH_BODY)),
      portraitOf(meshFirst),
      '3D back in portrait',
    );
  });
});

test.describe('Languages on short windows', () => {
  test.setTimeout(240_000);

  test('keeps the X-ray toolbar on one row, and the image whole just above the band, in every language', async ({
    page,
  }) => {
    await openXray(page, { width: 576, height: 600 }, { lang: LANGS[0] });
    let current: Lang = LANGS[0];
    for (const lang of LANGS) {
      await chooseLanguage(page, current, lang);
      current = lang;
      for (const size of [
        { width: 576, height: 600 },
        { width: 1024, height: 600 },
      ]) {
        await resizeTo(page, size);
        const layout = await layoutOf(page, XRAY_CANVAS);
        const label = `X-ray ${lang} ${key(size)}`;
        record(label, layout);
        expectFit(layout, label, { floor: STACKED.xray[key(size)] ?? 0 });
        await expectOneRow(page, '.viewer-page__center .viewer-toolbar', 48, label);
        await expectBar(page, label, size.width <= 576, lang, false);
        const level = size.width <= 576 ? 'more' : 'inline';
        expectLevel(layout.toolbarLevels, [level], label);
        await expectMenu(page, lang, level, XRAY_MENU, label);
      }
      for (const size of ABOVE) {
        await resizeTo(page, size);
        const layout = await layoutOf(page, XRAY_CANVAS);
        const label = `X-ray ${lang} ${key(size)}`;
        record(label, layout);
        expectAboveFits(layout, label);
      }
      if (lang === 'ko') {
        for (const size of [
          { width: 1100, height: 706 },
          { width: 1100, height: 707 },
        ]) {
          await resizeTo(page, size);
          const layout = await layoutOf(page, XRAY_CANVAS);
          const label = `X-ray ko ${key(size)}`;
          record(label, layout);
          expect.soft(layout.headerH, `${label}: --header-h`).toBe(`${HEADER}px`);
          expect
            .soft(layout.header?.height, `${label}: the header is 64 px`)
            .toBeCloseTo(HEADER, 0);
          if (size.height === 706) expectFit(layout, label, { floor: 0 });
          else expectAboveFits(layout, label);
        }
      }
    }
  });

  test('keeps the CT viewer bar whole, the toolbars on one row and the panel whole in every language', async ({
    page,
  }) => {
    await openCt(page, { width: 576, height: 600 }, LANGS[0]);
    let current: Lang = LANGS[0];
    for (const lang of LANGS) {
      await chooseLanguage(page, current, lang);
      current = lang;
      await openMprTab(page);
      for (const size of [
        { width: 576, height: 600 },
        { width: 1024, height: 600 },
      ]) {
        await resizeTo(page, size);
        const layout = await layoutOf(page, MPR_CANVAS);
        const label = `MPR ${lang} ${key(size)}`;
        record(label, layout);
        expectFit(layout, label, { floor: STACKED.mpr[key(size)] ?? 0 });
        await expectBar(page, label, size.width <= 576, lang, true);
        const level = size.width <= 576 ? 'more' : 'inline';
        expectLevel(layout.toolbarLevels, [level], label);
        await expectMenu(page, lang, level, CT_MENU, label);
      }
      for (const size of ABOVE) {
        await resizeTo(page, size);
        const layout = await layoutOf(page, MPR_CANVAS);
        const label = `MPR ${lang} ${key(size)}`;
        record(label, layout);
        expectAboveFits(layout, label);
      }
      await openMeshTab(page);
      for (const size of [
        { width: 1024, height: 600 },
        { width: 576, height: 600 },
      ]) {
        await resizeTo(page, size);
        const layout = await layoutOf(page, MESH_BODY);
        const label = `3D ${lang} ${key(size)}`;
        record(label, layout);
        expectFit(layout, label, { floor: STACKED.mesh[key(size)] ?? 0 });
        expectScene(layout, label);
        await expectOneRow(page, '.mesh-view .viewer-toolbar', 48, label);
        await expectBar(page, label, size.width <= 576, lang, true);
        const clip = must(layout.clip, `${label}: the panel`);
        expect
          .soft(clip.scrollHeight, `${label}: the panel is whole`)
          .toBeLessThanOrEqual(clip.clientHeight);
      }
    }
  });
});

test.describe('States on short windows', () => {
  test.setTimeout(180_000);

  test('keeps the loading view in place at 1024 x 600 and 576 x 501', async ({ page }) => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.setViewportSize({ width: 1024, height: 600 });
    await serve(page, 'xray', { hold });
    await page.goto(`/studies/${XRAY.study}`);
    const loading = page.getByTestId('viewer-loading');
    await expect(loading).toBeVisible();
    for (const size of [
      { width: 1024, height: 600 },
      { width: 576, height: 501 },
    ]) {
      await resizeTo(page, size);
      const read = await loading.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const header = document.querySelector('.app-header')?.getBoundingClientRect();
        return {
          columns: getComputedStyle(el).gridTemplateColumns,
          width: r.width,
          parent: el.parentElement?.clientWidth ?? 0,
          top: r.top,
          headerBottom: header?.bottom ?? 0,
        };
      });
      const label = `loading ${key(size)}`;
      expect
        .soft(
          read.columns
            .replace(/\([^)]*\)/g, '')
            .trim()
            .split(/\s+/),
          `${label}: one grid track (${read.columns})`,
        )
        .toHaveLength(1);
      expect.soft(read.width, `${label}: spans the page's width`).toBeCloseTo(read.parent, 0);
      expect
        .soft(read.top, `${label}: starts under the header`)
        .toBeGreaterThanOrEqual(read.headerBottom - 0.5);
    }
    release();
    await expect(page.locator('.series-thumb')).toHaveCount(XRAY.series.length);
  });

  test('keeps the study error and the series error whole at 576 x 501 in every language', async ({
    page,
  }) => {
    const size = { width: 576, height: 501 };
    await page.setViewportSize(size);
    await serve(page, 'xray', { studyStatus: 409, lang: LANGS[0] });
    await page.goto(`/studies/${XRAY.study}`);
    let current: Lang = LANGS[0];
    for (const lang of LANGS) {
      await expect(page.locator('.problem-alert')).toBeVisible();
      await chooseLanguage(page, current, lang);
      current = lang;
      await fontsReady(page);
      const read = await page.evaluate(() => {
        const alert = document.querySelector('.problem-alert');
        const retry = alert?.querySelector('button');
        const header = document.querySelector('.app-header')?.getBoundingClientRect();
        const a = alert?.getBoundingClientRect();
        const b = retry?.getBoundingClientRect();
        return {
          alertTop: a?.top ?? 0,
          alertBottom: a?.bottom ?? 0,
          retryBottom: b?.bottom ?? 0,
          retryText: retry?.textContent?.trim() ?? '',
          whole: alert ? alert.scrollWidth <= alert.clientWidth : false,
          headerBottom: header?.bottom ?? 0,
          innerHeight: window.innerHeight,
        };
      });
      const label = `study error ${lang}`;
      expect
        .soft(read.alertTop, `${label}: under the header`)
        .toBeGreaterThanOrEqual(read.headerBottom - 0.5);
      expect
        .soft(read.alertBottom, `${label}: in the window`)
        .toBeLessThanOrEqual(read.innerHeight);
      expect
        .soft(read.retryBottom, `${label}: Retry is in the window`)
        .toBeLessThanOrEqual(read.innerHeight);
      expect.soft(read.retryText, `${label}: Retry is named`).toBe(MESSAGES[lang].common.retry);
      expect.soft(read.whole, `${label}: the text is not cut`).toBe(true);
    }

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await serve(page, 'xray', { lang: LANGS[0], noImage: true });
    await page.goto(`/studies/${XRAY.study}`);
    await expect(page.locator('.series-thumb')).toHaveCount(XRAY.series.length);
    await expect(page.locator('.image-viewer__status--error')).toBeVisible();
    current = LANGS[0];
    for (const lang of LANGS) {
      await chooseLanguage(page, current, lang);
      current = lang;
      await fontsReady(page);
      const layout = await layoutOf(page, XRAY_CANVAS);
      const area = must(layout.area, `series error ${lang}: the image area`);
      const message = must(
        await page.locator('.image-viewer__status--error').evaluate((el) => {
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            text: el.textContent ?? '',
          };
        }),
        `series error ${lang}: the message`,
      );
      const label = `series error ${lang}`;
      expect
        .soft(message.text, `${label}: the existing message`)
        .toContain(MESSAGES[lang].viewer.imageError);
      expect
        .soft(message.top, `${label}: inside the area, top`)
        .toBeGreaterThanOrEqual(area.top - 0.5);
      expect
        .soft(message.bottom, `${label}: inside the area, bottom`)
        .toBeLessThanOrEqual(area.bottom + 0.5);
      expect
        .soft(message.bottom, `${label}: inside the window`)
        .toBeLessThanOrEqual(layout.innerHeight);
    }
  });

  test('keeps one series at the column top and many series scrolling in their column', async ({
    page,
  }) => {
    const size = { width: 1024, height: 600 };
    await openXray(page, size);
    const six = await layoutOf(page, XRAY_CANVAS);
    noteBox('six series, area', six.area);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await openXray(page, size, { count: 1 });
    const one = await layoutOf(page, XRAY_CANVAS);
    record('one series 1024x600', one);
    const column = must(one.series, 'one series: the column');
    const thumb = must(one.thumbs[0], 'one series: the thumbnail');
    expect.soft(one.thumbs.length, 'one series: one thumbnail').toBe(1);
    expectSame(
      thumb.top - column.top,
      must(six.thumbs[0], 'six series: the first thumbnail').top -
        must(six.series, 'six series: the column').top,
      'one series: the thumbnail is where the first of six is',
    );
    expect
      .soft(column.scrollHeight, 'one series: the column does not scroll')
      .toBeLessThanOrEqual(column.clientHeight);
    expectSame(one.area, six.area, 'one series: the image area is the six-series one');

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await openXray(page, { width: 576, height: 501 });
    const many = await layoutOf(page, XRAY_CANVAS);
    record('six series 576x501', many);
    const scroller = must(many.series, 'six series: the column');
    expect
      .soft(scroller.scrollHeight, 'six series: the column scrolls')
      .toBeGreaterThan(scroller.clientHeight);
    expect(await expectTabOrder(page), 'Tab reaches every thumbnail').toBe(XRAY.series.length);
  });
});
