/**
 * Real-browser check of the CT viewer's 3D tab on short windows (production build, mocked API and
 * storage). In a short window, 576 to 1100 px wide and 314 to 706 px high, the clipping
 * panel is the 240 px column beside the scene and the scene is as tall as the 3D area. On a phone,
 * at most 575 px wide, the panel is folded behind a 40 px bar under the scene and opens as a sheet
 * over its lower half, so the scene's box never changes. On a stacked window from 576 to 1100 px
 * wide the panel lies under the scene and takes at most half of the 3D area, scrolling inside its
 * row beyond that; from 1101 px the layout is the desktop one. Everything is read from boxes and
 * from the drawing buffer, because the image of a WebGL canvas is what the scene shows.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectCanvasDrawn } from './fixtures/canvasDrawn';
import {
  contrastRatio,
  DARK_RING,
  expectOnlyRing,
  handleLook,
  tabTo,
  toHex,
} from './fixtures/focusRing';
import { LANGS, MESSAGES, type Lang } from './fixtures/languages';
import { generateSyntheticStudy, LABELS, DIMS, SPACING } from './fixtures/synthetic';

const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';

const CT = {
  study: '77777777-7777-4777-8777-777777777777',
  series: '88888888-8888-4888-8888-888888888888',
  job: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

/** 1x1 grey PNG for the series thumbnail. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
  'base64',
);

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

interface Size {
  width: number;
  height: number;
}

/** Sets the window and scrolls to the top, as a fresh page would be, since the screenshots scroll. */
async function resizeTo(page: Page, size: Size) {
  await page.setViewportSize(size);
  await page.evaluate(() => window.scrollTo(0, 0));
}

const key = (size: Size) => `${size.width}x${size.height}`;

/**
 * Short landscape windows the panel sits beside the scene in, and the windows at the side and
 * lower bounds.
 */
const BESIDE: Size[] = [
  { width: 915, height: 412 },
  { width: 844, height: 390 },
  { width: 740, height: 360 },
  { width: 667, height: 375 },
  { width: 1100, height: 400 },
  { width: 800, height: 500 },
  { width: 800, height: 314 },
  { width: 576, height: 390 },
];

/** Phone windows the panel folds in, and the windows at its bound. */
const FOLDED: Size[] = [
  { width: 375, height: 667 },
  { width: 375, height: 800 },
  { width: 390, height: 844 },
  { width: 575, height: 390 },
  { width: 568, height: 320 },
  { width: 320, height: 800 },
];

/** Windows where the panel sits beside the scene, from 1101 px wide, or under it on a stacked window. */
const KEPT: Size[] = [
  { width: 1101, height: 400 },
  { width: 1101, height: 600 },
  { width: 1101, height: 768 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 768, height: 1024 },
  { width: 800, height: 313 },
];

/** The heights of the 3D area and of the image area that the stacked layout gives, by window. */
const BEFORE: Record<string, { area: number; image: number }> = {
  '915x412': { area: 226, image: 318 },
  '844x390': { area: 204, image: 296 },
  '740x360': { area: 174, image: 266 },
  '667x375': { area: 189, image: 281 },
  '1100x400': { area: 214, image: 306 },
  '800x500': { area: 314, image: 406 },
  '800x314': { area: 128, image: 220 },
  '576x390': { area: 204, image: 296 },
  '375x667': { area: 328.9, image: 466.9 },
  '375x800': { area: 422, image: 560 },
  '390x844': { area: 452.8, image: 590.8 },
  '320x800': { area: 395, image: 560 },
};

/**
 * The floors at two phone windows, where the 3D area and the image area are shorter than the
 * stacked layout gave with the panel in the flow, in exchange for a scene of usable height. The
 * panel and its bar lie inside the 3D area there, so the area is the image area less its chrome;
 * the four other phone windows keep `BEFORE`, because their areas are not shorter.
 */
const TRADED: Record<string, { area: number; image: number; scene: number }> = {
  '575x390': { area: 134.5, image: 272.5, scene: 94.5 },
  '568x320': { area: 85.5, image: 223.5, scene: 45.5 },
};

const BAR = 40;
const PANEL = 240;

async function serve(page: Page, lang: Lang = 'en') {
  const { api, files } = ctApi();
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

/** Opens the study on its 3D tab, with the meshes loaded and the clipping ranges known. */
async function openMesh(page: Page, size: Size, lang: Lang = 'en') {
  await page.setViewportSize(size);
  await serve(page, lang);
  await page.goto(`/studies/${CT.study}`);
  await expect(page.getByText(MESSAGES[lang].viewer.mpr.loadingVolume)).toBeHidden({
    timeout: 60_000,
  });
  await page.getByRole('tab', { name: '3D' }).click();
  await expect(page.getByTestId('mesh-canvas').locator('canvas')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('clip-x')).toBeAttached({ timeout: 30_000 });
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface Read {
  innerHeight: number;
  scrollY: number;
  header: Box | null;
  image: Box | null;
  toolbar: Box | null;
  viewerBar: Box | null;
  body: Box | null;
  scene: Box | null;
  clip: Box | null;
  clipShown: boolean;
  bar: Box | null;
  fold: boolean;
  buffer: { width: number; height: number } | null;
  dpr: number;
}

/** Reads every box the checks use, once the layout and the drawing buffer have stopped moving. */
async function readOnce(page: Page): Promise<Read> {
  return page.evaluate(async () => {
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
    );
    const round = (v: number) => Math.round(v * 10) / 10;
    const box = (query: string): Box | null => {
      const el = document.querySelector(query);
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
    const clip = document.querySelector('.mesh-view__clip');
    const canvas = document.querySelector('.mesh-view__canvas canvas');
    return {
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
      header: box('.app-header'),
      image: box('.viewer-page__center'),
      toolbar: box('.mesh-view .viewer-toolbar'),
      viewerBar: box('.viewer-page__center .viewer-bar'),
      body: box('.mesh-view__body'),
      scene: box('.mesh-view__canvas'),
      clip: box('.mesh-view__clip'),
      clipShown: clip ? getComputedStyle(clip).display !== 'none' : false,
      bar: box('.mesh-view__fold'),
      fold: !!document.querySelector('.mesh-view__body--fold'),
      buffer:
        canvas instanceof HTMLCanvasElement ? { width: canvas.width, height: canvas.height } : null,
      dpr: Math.min(Math.max(window.devicePixelRatio, 1), 2),
    } satisfies Read;
  });
}

async function read(page: Page): Promise<Read> {
  let last = JSON.stringify(await readOnce(page));
  for (let n = 0; n < 30; n += 1) {
    const next = JSON.stringify(await readOnce(page));
    if (next === last) break;
    last = next;
  }
  return JSON.parse(last) as Read;
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is not on the page`);
  return value;
}

const round = (v: number) => Math.round(v * 10) / 10;

function record(label: string, r: Read) {
  test.info().annotations.push({
    type: 'read',
    description:
      `${label}: image ${r.image?.top}-${r.image?.bottom} (${r.image?.height}), ` +
      `body ${r.body?.height} high ${r.body?.width} wide, scene ${r.scene?.width} x ${r.scene?.height}, ` +
      `clip ${r.clip?.width} x ${r.clip?.height} shown ${r.clipShown}, bar ${r.bar?.height}, ` +
      `buffer ${r.buffer?.width} x ${r.buffer?.height}, page ${r.scrollY}`,
  });
}

/** What every fix window shares: the image and the 3D areas are whole and not shorter than before. */
function expectAreas(r: Read, size: Size, label: string, single: boolean) {
  const header = must(r.header, `${label}: the header`);
  const image = must(r.image, `${label}: the image area`);
  const body = must(r.body, `${label}: the 3D area`);
  const before = BEFORE[key(size)];
  expect
    .soft(image.top, `${label}: the image area is under the header`)
    .toBeGreaterThanOrEqual(header.bottom - 0.5);
  expect.soft(r.scrollY, `${label}: at the top`).toBe(0);
  if (!single) {
    expect
      .soft(image.height, `${label}: the image area keeps its share of the window`)
      .toBeGreaterThanOrEqual(r.innerHeight * 0.7 - 1);
  } else {
    expect
      .soft(image.bottom, `${label}: the image area ends in the window`)
      .toBeLessThanOrEqual(r.innerHeight + 0.5);
  }
  const traded = TRADED[key(size)];
  // The rows above the 3D area (the viewer bar, the tab bar on a phone and the 3D toolbar) do not
  // depend on where the clipping panel sits, and a font that wraps one of them takes the same
  // height whatever the layout below: the floors give way by exactly the height those rows gained,
  // and the area is held to the toolbar's bottom and the image area's bottom, so nothing else
  // hides in that allowance.
  const chrome = body.top - image.top;
  const beforeChrome = before
    ? before.image - before.area
    : traded
      ? traded.image - traded.area
      : chrome;
  const viewerBar = must(r.viewerBar, `${label}: the viewer bar`);
  const toolbar = must(r.toolbar, `${label}: the 3D toolbar`);
  const growth = Math.max(0, chrome - beforeChrome);
  test.info().annotations.push({
    type: 'read',
    description:
      `${label}: chrome ${round(chrome)} growth ${round(growth)}, ` +
      `viewer bar ${viewerBar.height}, 3D toolbar ${toolbar.height}`,
  });
  expect
    .soft(body.top, `${label}: the 3D area starts at the 3D toolbar's bottom`)
    .toBeCloseTo(toolbar.bottom, 0);
  expect
    .soft(body.bottom, `${label}: the 3D area ends at the image area's bottom`)
    .toBeCloseTo(image.bottom, 0);
  if (traded) {
    expect
      .soft(body.height, `${label}: the 3D area keeps its floor`)
      .toBeGreaterThanOrEqual(traded.area - growth);
    expect
      .soft(image.height, `${label}: the image area keeps its floor`)
      .toBeGreaterThanOrEqual(traded.image);
    expect
      .soft(r.scene?.height ?? 0, `${label}: the scene keeps its floor`)
      .toBeGreaterThanOrEqual(traded.scene - growth);
  }
  if (before) {
    expect
      .soft(body.height, `${label}: the 3D area is not shorter`)
      .toBeGreaterThanOrEqual(before.area - growth - 0.5);
    expect
      .soft(image.height, `${label}: the image area is not shorter`)
      .toBeGreaterThanOrEqual(before.image - 0.5);
  }
}

/** The drawing buffer is the scene's box times the pixel ratio, within 1 px, after it settles. */
async function expectBuffer(page: Page, label: string) {
  await expect
    .configure({ soft: true })
    .poll(
      async () => {
        const r = await read(page);
        const scene = must(r.scene, 'the scene');
        const buffer = r.buffer;
        if (!buffer) return 'no canvas';
        const wide = Math.abs(buffer.width - Math.floor(scene.width * r.dpr));
        const high = Math.abs(buffer.height - Math.floor(scene.height * r.dpr));
        return wide <= 1 && high <= 1
          ? 'follows'
          : `${buffer.width} x ${buffer.height} in ${scene.width} x ${scene.height}`;
      },
      { message: `${label}: the drawing follows the scene's box`, timeout: 8_000 },
    )
    .toBe('follows');
}

const SCENE_OVERLAYS = '.mesh-view__canvas > :not(.mesh-scene), .mesh-view__clip';

/** The scene shows the model. A failure is recorded and the case goes on to the next window. */
async function expectDrawn(page: Page, label: string) {
  try {
    await expectCanvasDrawn(page, page.locator('.mesh-view__canvas'), SCENE_OVERLAYS, label);
  } catch (error) {
    expect.soft(String(error).split('\n')[0], `${label}: the model is drawn`).toBe('');
  }
}

/** The panel beside the scene at a window of the first set. */
async function expectBeside(page: Page, size: Size, label: string) {
  const r = await read(page);
  record(label, r);
  const image = must(r.image, `${label}: the image area`);
  const body = must(r.body, `${label}: the 3D area`);
  const scene = must(r.scene, `${label}: the scene`);
  const clip = must(r.clip, `${label}: the clipping panel`);
  expectAreas(r, size, label, true);
  expect.soft(r.bar, `${label}: no bar`).toBeNull();
  expect.soft(r.fold, `${label}: not folded`).toBe(false);
  expect.soft(scene.height, `${label}: the scene fills the 3D area`).toBeCloseTo(body.height, 0);
  expect
    .soft(scene.width, `${label}: the scene is at least half the image area wide`)
    .toBeGreaterThanOrEqual(image.width / 2 - 0.5);
  expect.soft(clip.width, `${label}: the panel is 240 px`).toBeCloseTo(PANEL, 0);
  expect.soft(clip.left, `${label}: the panel is beside the scene`).toBeCloseTo(scene.right, 0);
  expect.soft(clip.top, `${label}: the panel starts at the top`).toBeCloseTo(body.top, 0);
  expect.soft(clip.height, `${label}: the panel spans the area`).toBeCloseTo(body.height, 0);
}

/** The folded panel at a phone window: the scene is the area less the bar. */
async function expectFolded(page: Page, size: Size, label: string) {
  const r = await read(page);
  record(label, r);
  const image = must(r.image, `${label}: the image area`);
  const body = must(r.body, `${label}: the 3D area`);
  const scene = must(r.scene, `${label}: the scene`);
  const bar = r.bar;
  expectAreas(r, size, label, false);
  expect.soft(bar, `${label}: the bar is on the page`).not.toBeNull();
  expect.soft(r.fold, `${label}: folded`).toBe(true);
  expect
    .soft(scene.height, `${label}: the scene is the area less the bar`)
    .toBeCloseTo(body.height - BAR, 0);
  expect
    .soft(scene.height, `${label}: at least half the area`)
    .toBeGreaterThanOrEqual(body.height / 2 - 0.5);
  expect.soft(scene.width, `${label}: full width`).toBeGreaterThanOrEqual(image.width - 0.5);
  if (bar) {
    expect.soft(bar.height, `${label}: the bar is 40 high`).toBeCloseTo(BAR, 0);
    expect.soft(bar.width, `${label}: the bar is full width`).toBeCloseTo(body.width, 0);
    expect.soft(bar.top, `${label}: the bar is under the scene`).toBeCloseTo(scene.bottom, 0);
    expect.soft(bar.bottom, `${label}: the bar ends the area`).toBeCloseTo(body.bottom, 0);
  }
  expect.soft(r.clipShown, `${label}: the panel is folded`).toBe(false);
  const button = page.getByRole('button', { name: MESSAGES.en.viewer.mesh.clipping });
  if ((await button.count()) === 0) return;
  await expect(button, `${label}: the bar is named`).toHaveAttribute('aria-expanded', 'false');
  const controls = await button.getAttribute('aria-controls');
  expect.soft(controls, `${label}: the bar controls the panel`).toBeTruthy();
  expect
    .soft(await page.locator('.mesh-view__clip').getAttribute('id'), `${label}: the panel's id`)
    .toBe(controls);
}

/** Opens the panel's sliders in the page's order: from and to for each axis. */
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
 * Moves the thumb by one step toward the inside of its range and back, and checks that its ring is
 * whole at the panel's scroll edge. A "from" thumb moves up and a "to" thumb moves down, because a
 * "to" thumb at its maximum cannot move up.
 */
async function expectThumb(page: Page, thumb: Locator, kind: 'from' | 'to', label: string) {
  await tabTo(page, thumb);
  const look = await handleLook(thumb);
  expect.soft(look.clippedBy, `${label}: nothing cuts the ring`).toBeNull();
  const start = Number(await thumb.getAttribute('aria-valuenow'));
  const keys = kind === 'from' ? ['ArrowRight', 'ArrowLeft'] : ['ArrowLeft', 'ArrowRight'];
  await page.keyboard.press(keys[0] as string);
  const moved = Number(await thumb.getAttribute('aria-valuenow'));
  expect
    .soft(moved, `${label}: the arrow key moves the thumb one step inward`)
    .toBe(kind === 'from' ? start + 1 : start - 1);
  await page.keyboard.press(keys[1] as string);
  expect.soft(Number(await thumb.getAttribute('aria-valuenow')), `${label}: and back`).toBe(start);
}

/** Drags the first thumb of x by the pointer and reads the range text follow it. */
async function expectDrag(page: Page, label: string) {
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
}

test.describe('3D tab on short windows', () => {
  test.setTimeout(240_000);

  test('the scene fills the 3D area beside the panel in a short landscape window', async ({
    page,
  }) => {
    await openMesh(page, { width: 1100, height: 400 });
    for (const size of BESIDE) {
      await resizeTo(page, size);
      const label = `beside ${key(size)}`;
      await expectBeside(page, size, label);
      await expectBuffer(page, label);
      await expectDrawn(page, label);
    }
  });

  test('every slider is reached by Tab and moved, and its ring is whole, beside the scene', async ({
    page,
  }) => {
    await openMesh(page, { width: 800, height: 314 });
    for (const size of [
      { width: 800, height: 314 },
      { width: 740, height: 360 },
      { width: 667, height: 375 },
    ]) {
      await resizeTo(page, size);
      const label = `sliders ${key(size)}`;
      const names = await sliders(page).evaluateAll((all) =>
        all.map((el) => el.getAttribute('aria-label')),
      );
      expect(names, `${label}: the six thumbs in the page's order`).toEqual(SLIDER_NAMES('en'));
      await page.mouse.click(1, 1);
      const stops: string[] = [];
      let prior = 'nothing';
      let next = 'nothing';
      for (let n = 0; n < 40; n += 1) {
        await page.keyboard.press('Tab');
        const stop = await page.evaluate(() => {
          const el = document.activeElement;
          if (!el) return { inside: false, kind: 'nothing', name: '' };
          if (el.closest('.mesh-view__clip')) {
            return { inside: true, kind: 'thumb', name: el.getAttribute('aria-label') ?? '' };
          }
          const kind = el.closest('.viewer-toolbar')
            ? 'toolbar'
            : el.classList.contains('panel-handle')
              ? 'panel handle'
              : 'other';
          return { inside: false, kind, name: '' };
        });
        if (stop.inside) stops.push(stop.name);
        else if (stops.length === 0) prior = stop.kind;
        else {
          next = stop.kind;
          break;
        }
      }
      expect(prior, `${label}: the stop before the thumbs is the toolbar's`).toBe('toolbar');
      expect(next, `${label}: the stop after the thumbs is the panel handle`).toBe('panel handle');
      expect(stops, `${label}: Tab reaches the panel's thumbs after the toolbar`).toEqual(
        SLIDER_NAMES('en'),
      );
      const all = await sliders(page).all();
      for (const [n, thumb] of all.entries()) {
        await expectThumb(page, thumb, n % 2 === 0 ? 'from' : 'to', `${label} thumb ${n + 1}`);
      }
      await expectDrag(page, label);
    }
    await resizeTo(page, { width: 800, height: 314 });
    await sliders(page).nth(4).focus();
    await page.keyboard.press('ArrowRight');
    const legendTag = page.locator('.mesh-view__clip legend .mesh-view__clip-tag');
    await expect(legendTag).toBeVisible();
    await page.locator('.mesh-view__clip').evaluate((el) => {
      el.scrollTop = 0;
    });
    const [tagBox, panelBox] = await Promise.all([
      legendTag.boundingBox(),
      page.locator('.mesh-view__clip').boundingBox(),
    ]);
    const inside = must(tagBox, 'the legend tag');
    const panelView = must(panelBox, 'the panel');
    expect(inside.y, 'the legend tag is inside the panel at its top').toBeGreaterThanOrEqual(
      panelView.y - 0.5,
    );
    expect(inside.y + inside.height, 'the legend tag ends inside the panel').toBeLessThanOrEqual(
      panelView.y + panelView.height + 0.5,
    );
    expect(inside.x, "the legend tag starts inside the panel's left edge").toBeGreaterThanOrEqual(
      panelView.x - 0.5,
    );
    expect(
      inside.x + inside.width,
      'the legend tag ends inside the panel width',
    ).toBeLessThanOrEqual(panelView.x + panelView.width + 0.5);
    await expect(
      page.getByRole('group', { name: MESSAGES.en.viewer.mesh.clipping }),
    ).toHaveAccessibleDescription(new RegExp(`^${MESSAGES.en.viewer.mesh.clipActive} `));
  });

  test('the scene takes the area less the bar on a phone, with the panel folded', async ({
    page,
  }) => {
    await openMesh(page, { width: 375, height: 667 });
    for (const size of FOLDED) {
      await resizeTo(page, size);
      const label = `folded ${key(size)}`;
      await expectFolded(page, size, label);
      await expectBuffer(page, label);
      await expectDrawn(page, label);
    }
  });

  test('the bar opens the panel as a sheet over the scene, by keyboard and by pointer', async ({
    page,
  }) => {
    for (const size of [
      { width: 375, height: 667 },
      { width: 568, height: 320 },
    ]) {
      await openMesh(page, size);
      const name = MESSAGES.en.viewer.mesh.clipping;
      const bar = page.getByRole('button', { name });
      await expect(sliders(page)).toHaveCount(0);
      await tabTo(page, bar);
      const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '-2px' });
      expect(ring.clippedBy, "nothing cuts the bar's ring").toBeNull();
      const before = await read(page);
      // The scene's box on the page, whatever the scroll position.
      const onPage = (r: Read) => {
        const s = must(r.scene, 'the scene');
        return { x: s.left, y: round(s.top + r.scrollY), width: s.width, height: s.height };
      };
      await page.keyboard.press('Enter');
      await expect(bar).toHaveAttribute('aria-expanded', 'true');
      const order: string[] = [];
      for (let n = 0; n < 7; n += 1) {
        await page.keyboard.press('Tab');
        order.push(
          await page.evaluate(() => {
            const el = document.activeElement;
            if (!el) return 'nothing';
            return el.closest('.mesh-view__clip')
              ? (el.getAttribute('aria-label') ?? '')
              : el.classList.contains('panel-handle')
                ? 'panel handle'
                : 'other';
          }),
        );
      }
      test
        .info()
        .annotations.push({ type: 'read', description: `Tab order: bar, ${order.join(', ')}` });
      expect(order, 'Tab goes from the bar to the six thumbs, then to the panel handle').toEqual([
        ...SLIDER_NAMES('en'),
        'panel handle',
      ]);
      await bar.focus();
      const open = await read(page);
      const scene = must(open.scene, 'the scene');
      const clip = must(open.clip, 'the sheet');
      const barBox = must(open.bar, 'the bar');
      expect(open.clipShown, 'the sheet shows').toBe(true);
      expect(clip.bottom, 'the sheet sits on the bar').toBeCloseTo(barBox.top, 0);
      // A box is never shorter than its own padding and border, so where half the scene is less than
      // that, the sheet is held at that minimum.
      const minSheet = await page.locator('.mesh-view__clip').evaluate((el) => {
        const cs = getComputedStyle(el);
        return (
          Number.parseFloat(cs.paddingTop) +
          Number.parseFloat(cs.paddingBottom) +
          Number.parseFloat(cs.borderTopWidth) +
          Number.parseFloat(cs.borderBottomWidth)
        );
      });
      const half = scene.height / 2;
      const bound = Math.max(half, minSheet);
      test.info().annotations.push({
        type: 'read',
        description:
          `sheet ${key(size)}: height ${clip.height}, minimum ${minSheet}, bound ${round(bound)} ` +
          `set by ${half >= minSheet ? 'half' : 'min'}`,
      });
      expect(
        clip.height,
        'the sheet is at most the larger of half the scene and its own minimum',
      ).toBeLessThanOrEqual(bound + 0.5);
      expect(clip.height, 'the sheet is at least its own minimum').toBeGreaterThanOrEqual(
        minSheet - 0.5,
      );
      expect(clip.bottom, "the sheet's bottom is the scene's bottom").toBeCloseTo(scene.bottom, 0);
      expect(clip.top, "the sheet's top is inside the scene").toBeGreaterThanOrEqual(
        scene.top - 0.5,
      );
      expect(clip.left).toBeGreaterThanOrEqual(scene.left - 0.5);
      expect(clip.right).toBeLessThanOrEqual(scene.right + 0.5);
      const inBody = (r: Read) => ({
        width: r.scene?.width,
        height: r.scene?.height,
        below: (r.scene?.top ?? 0) - (r.body?.top ?? 0),
      });
      expect(inBody(open), 'the scene does not move in its area').toEqual(inBody(before));
      expect(onPage(open), 'the scene keeps its box while the sheet is open').toEqual(
        onPage(before),
      );
      expect(open.buffer, 'the drawing does not resize').toEqual(before.buffer);
      const panel = page.locator('.mesh-view__clip');
      await expect(panel.locator('legend')).toBeVisible();
      await expect(sliders(page)).toHaveCount(6);
      await expect(panel.locator('.mesh-view__axis')).toHaveCount(3);
      await expect(panel.locator('.mesh-view__hint')).toBeAttached();
      const all = await sliders(page).all();
      const topAt = (x: number, y: number, selector: string) =>
        page.evaluate(
          ([px, py, sel]) =>
            document.elementFromPoint(Number(px), Number(py))?.closest(String(sel)) != null,
          [x, y, selector] as const,
        );
      expect(
        await topAt(clip.left + clip.width / 2, clip.top + clip.height / 2, '.mesh-view__clip'),
        'the sheet is on top at its centre',
      ).toBe(true);
      for (const [n, thumb] of all.entries()) {
        await thumb.scrollIntoViewIfNeeded();
        const at = must(await thumb.boundingBox(), `thumb ${n + 1}`);
        expect(
          await topAt(at.x + at.width / 2, at.y + at.height / 2, '.mesh-view__clip'),
          `thumb ${n + 1} takes the pointer`,
        ).toBe(true);
      }
      expect(
        await topAt(
          scene.left + scene.width / 2,
          scene.top + (clip.top - scene.top) / 2,
          '.mesh-view__canvas',
        ),
        'the clear half of the scene keeps the pointer',
      ).toBe(true);
      for (const [n, thumb] of all.entries()) {
        await expectThumb(page, thumb, n % 2 === 0 ? 'from' : 'to', `sheet thumb ${n + 1}`);
      }
      await tabTo(page, all[0] as Locator);
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      await expect(bar).toHaveAttribute('aria-expanded', 'false');
      await expect(bar).toBeFocused();
      const tag = bar.locator('.mesh-view__clip-tag');
      await expect(tag).toHaveText(MESSAGES.en.viewer.mesh.clipActive);
      await expect(bar).toHaveAccessibleDescription(MESSAGES.en.viewer.mesh.clipActive);
      const colours = await bar.evaluate((el) => ({
        tag: getComputedStyle(el.querySelector('.mesh-view__clip-tag') as Element).color,
        background: getComputedStyle(el).backgroundColor,
      }));
      expect(
        contrastRatio(toHex(colours.tag), toHex(colours.background)),
        'the tag reads against the bar',
      ).toBeGreaterThanOrEqual(4.5);
      await page.emulateMedia({ forcedColors: 'active' });
      const forced = await bar.evaluate((el) => {
        const probe = (colour: string) => {
          const node = document.createElement('div');
          node.style.color = colour;
          document.body.append(node);
          const value = getComputedStyle(node).color;
          node.remove();
          return value;
        };
        const barStyle = getComputedStyle(el);
        const tagStyle = getComputedStyle(el.querySelector('.mesh-view__clip-tag') as Element);
        return {
          top: Number.parseFloat(barStyle.borderTopWidth),
          bottom: Number.parseFloat(barStyle.borderBottomWidth),
          topColour: barStyle.borderTopColor,
          bottomColour: barStyle.borderBottomColor,
          tagColour: tagStyle.color,
          outlineStyle: barStyle.outlineStyle,
          outlineWidth: Number.parseFloat(barStyle.outlineWidth),
          outlineColour: barStyle.outlineColor,
          text: probe('CanvasText'),
          highlight: probe('Highlight'),
        };
      });
      expect
        .soft(forced.top, 'forced colours: the bar keeps a top border')
        .toBeGreaterThanOrEqual(1);
      expect.soft(forced.bottom, 'forced colours: and a bottom border').toBeGreaterThanOrEqual(1);
      expect
        .soft(forced.topColour, 'forced colours: the border is the text colour')
        .toBe(forced.text);
      expect.soft(forced.bottomColour).toBe(forced.text);
      expect.soft(forced.tagColour, 'forced colours: the tag is the text colour').toBe(forced.text);
      expect.soft(forced.outlineStyle, 'forced colours: the focus ring is drawn').toBe('solid');
      expect.soft(forced.outlineWidth).toBe(2);
      expect.soft([forced.text, forced.highlight]).toContain(forced.outlineColour);
      await page.emulateMedia({ forcedColors: 'none' });
      const clear = page.getByRole('button', { name: MESSAGES.en.viewer.mesh.resetClip });
      await expect(clear).toBeEnabled();
      await clear.click();
      await expect(tag).toHaveCount(0);
      await expect(bar).toHaveAccessibleDescription('');
      await expect(clear).toBeDisabled();
      await bar.click();
      await expect(bar).toHaveAttribute('aria-expanded', 'true');
      await expectDrag(page, 'sheet');
      await bar.click();
      await expect(bar).toHaveAttribute('aria-expanded', 'false');
      expect(onPage(await read(page)), 'the scene keeps its box after the sheet closes').toEqual(
        onPage(before),
      );
    }
  });

  test('the bar and its tag fit in every language, at 375 x 667 and 320 x 800', async ({
    page,
  }) => {
    for (const lang of LANGS) {
      await openMesh(page, { width: 375, height: 667 }, lang);
      const m = MESSAGES[lang].viewer.mesh;
      const bar = page.getByRole('button', { name: m.clipping });
      await expect(bar).toBeVisible({ timeout: 10_000 });
      await bar.click();
      await tabTo(page, sliders(page).first());
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      await expect(bar.locator('.mesh-view__clip-tag')).toHaveText(m.clipActive);
      for (const size of [
        { width: 375, height: 667 },
        { width: 320, height: 800 },
      ]) {
        await resizeTo(page, size);
        const label = `${lang} ${key(size)}`;
        const fit = await bar.evaluate((el) => {
          const frame = el.getBoundingClientRect();
          const inside = (q: string) => {
            const r = el.querySelector(q)?.getBoundingClientRect();
            return !!r && r.left >= frame.left - 0.5 && r.right <= frame.right + 0.5;
          };
          const label = el.querySelector('.mesh-view__fold-label')?.getBoundingClientRect();
          const tag = el.querySelector('.mesh-view__clip-tag')?.getBoundingClientRect();
          return {
            whole: el.scrollWidth <= el.clientWidth,
            labelWhole: (() => {
              const node = el.querySelector('.mesh-view__fold-label');
              return !!node && node.scrollWidth <= node.clientWidth;
            })(),
            tagWhole: (() => {
              const node = el.querySelector('.mesh-view__clip-tag');
              return !!node && node.scrollWidth <= node.clientWidth;
            })(),
            label: inside('.mesh-view__fold-label'),
            tag: inside('.mesh-view__clip-tag'),
            apart: !!label && !!tag && label.right <= tag.left + 0.5,
            high: frame.height,
          };
        });
        expect.soft(fit.whole, `${label}: the bar does not overflow`).toBe(true);
        expect
          .soft(fit.label && fit.tag, `${label}: the text and the tag are in the bar`)
          .toBe(true);
        expect.soft(fit.labelWhole && fit.tagWhole, `${label}: neither is cut`).toBe(true);
        expect.soft(fit.apart, `${label}: the tag does not cover the text`).toBe(true);
        expect.soft(fit.high, `${label}: the bar is 40 high`).toBeCloseTo(BAR, 0);
      }
    }
  });

  test('turns from portrait to landscape and back on the 3D tab', async ({ page }) => {
    await openMesh(page, { width: 390, height: 844 });
    const portrait = { width: 390, height: 844 };
    await expectFolded(page, portrait, 'portrait');
    await expectBuffer(page, 'portrait');
    await expectDrawn(page, 'portrait');
    await page.evaluate(() => window.scrollTo(0, 0));
    const first = await read(page);
    const landscape = { width: 844, height: 390 };
    await resizeTo(page, landscape);
    await expect.poll(async () => (await read(page)).fold).toBe(false);
    await expectBeside(page, landscape, 'turned to 844x390');
    await expectBuffer(page, 'turned to 844x390');
    await expectDrawn(page, 'turned to 844x390');
    await tabTo(page, sliders(page).first());
    await resizeTo(page, portrait);
    await expect.poll(async () => (await read(page)).fold).toBe(true);
    const bar = page.getByRole('button', { name: MESSAGES.en.viewer.mesh.clipping });
    await expect(bar).toBeFocused();
    await expect(bar, 'back in portrait: the focused bar is in the window').toBeInViewport({
      ratio: 1,
    });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectFolded(page, portrait, 'back in portrait');
    await expectBuffer(page, 'back in portrait');
    await expectDrawn(page, 'back in portrait');
    await page.evaluate(() => window.scrollTo(0, 0));
    const back = await read(page);
    for (const part of ['image', 'body', 'scene', 'bar'] as const) {
      expect.soft(back[part], `back in portrait: the ${part} is where it was`).toEqual(first[part]);
    }
    await resizeTo(page, landscape);
    await expect.poll(async () => (await read(page)).fold).toBe(false);
    await expect(page.getByRole('button', { name: MESSAGES.en.viewer.mesh.clipping })).toHaveCount(
      0,
    );
    await expect(sliders(page).first()).toBeFocused();
  });

  test('the 3D tab keeps its layout outside the bounds', async ({ page }) => {
    await openMesh(page, { width: 1101, height: 400 });
    for (const size of KEPT) {
      await resizeTo(page, size);
      const r = await read(page);
      const label = `kept ${key(size)}`;
      record(label, r);
      const body = must(r.body, `${label}: the 3D area`);
      const scene = must(r.scene, `${label}: the scene`);
      const clip = must(r.clip, `${label}: the panel`);
      expect.soft(r.bar, `${label}: no bar`).toBeNull();
      expect.soft(r.fold, `${label}: not folded`).toBe(false);
      if (size.width >= 1101) {
        expect.soft(clip.width, `${label}: the panel is 240 px`).toBeCloseTo(PANEL, 0);
        expect.soft(clip.left, `${label}: beside the scene`).toBeCloseTo(scene.right, 0);
        expect
          .soft(scene.height, `${label}: the scene is the area's height`)
          .toBeCloseTo(body.height, 0);
      } else {
        expect.soft(clip.width, `${label}: the panel spans the area`).toBeCloseTo(body.width, 0);
        expect
          .soft(clip.top, `${label}: the panel is under the scene`)
          .toBeGreaterThanOrEqual(scene.bottom - 0.5);
        expect
          .soft(scene.height, `${label}: the scene is inside the area`)
          .toBeLessThanOrEqual(body.height + 0.5);
      }
    }
  });
});
