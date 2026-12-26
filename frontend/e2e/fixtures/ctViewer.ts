/**
 * The CT study of the browser checks of the viewer: its mocked routes and files, the sign-in, the
 * language choice, and the reads of the 3D tab's boxes and drawing buffer. The reads wait for the
 * page to settle: fonts loaded, the finite animations under the app shell finished, and two reads
 * in a row equal, the header included.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { expectCanvasDrawn } from './canvasDrawn';
import { MESSAGES, type Lang } from './languages';
import { DIMS, generateSyntheticStudy, LABELS, SPACING } from './synthetic';

const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';

export const CT = {
  study: '77777777-7777-4777-8777-777777777777',
  series: '88888888-8888-4888-8888-888888888888',
  job: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};

export interface Size {
  width: number;
  height: number;
}

export const key = (size: Size) => `${size.width}x${size.height}`;

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

/** 1x1 grey PNG for the series thumbnail. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
  'base64',
);

const ct = generateSyntheticStudy();

export interface CtOptions {
  lang?: Lang;
  /** The study has no segmentation run: no structures and no meshes. */
  noStructures?: boolean;
  /** The mesh files are not answered until this promise settles. */
  holdMeshes?: Promise<void>;
  /** The first structure's mesh file is not found. */
  failMesh?: boolean;
  /** Mesh files of these labels answer 403. The set may change while the page is open. */
  refusedMeshes?: Set<string>;
  /** More of the model's labels, listed as meshes of the run with no file behind them. */
  moreMeshes?: readonly string[];
  /**
   * While `expired` is true the study answers with links that storage refuses, as after their 15
   * minutes, new ones for each answer. The object may change while the page is open.
   */
  expiredStudyLinks?: { expired: boolean };
  /**
   * While `expired` is true the answers about the run carry a segmentation link that storage
   * refuses, a new one for each answer. The object may change while the page is open.
   */
  expiredMaskLinks?: { expired: boolean };
}

/** The routes and files of the CT study. */
function ctApi(options: CtOptions): { api: Record<string, unknown>; files: Map<string, Buffer> } {
  const base = `/medimg/studies/${CT.study}/series/${CT.series}`;
  const structures = options.noStructures ? [] : ct.structures;
  const more = options.noStructures ? [] : (options.moreMeshes ?? []);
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
    findings: structures.map((s, n) => ({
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
      meshes: [
        ...structures.map((s) => ({
          label: s.label,
          color: s.color,
          url: `/medimg/predictions/${CT.job}/1/meshes/${s.label}.glb?${SIGNED}`,
          triangles: 12,
          volumeMl: s.volumeMl,
          centroid: s.centroid,
        })),
        ...more.map((label, n) => ({
          label,
          color: '#4c9f70',
          url: `/medimg/predictions/${CT.job}/1/meshes/${label}.glb?${SIGNED}`,
          triangles: 12,
          volumeMl: 0.5 - n / 100,
          centroid: [0, 0, 0],
        })),
      ],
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
    ...structures.map(
      (s) => [`/medimg/predictions/${CT.job}/1/meshes/${s.label}.glb`, s.glb] as const,
    ),
  ]);
  if (options.failMesh && structures[0]) {
    files.delete(`/medimg/predictions/${CT.job}/1/meshes/${structures[0].label}.glb`);
  }
  return { api, files };
}

/** Serves the CT study as the doctor, with the interface in the given language. */
export async function serve(page: Page, options: CtOptions = {}) {
  const { lang = 'en', holdMeshes } = options;
  const { api, files } = ctApi(options);
  api['POST /api/v1/auth/refresh'] = {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresIn: 900,
    user,
  };
  api['GET /api/v1/me'] = user;
  let expiredAnswers = 0;
  let expiredMaskAnswers = 0;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      const body = api[`${request.method()} ${url.pathname}`];
      if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
      if (options.expiredStudyLinks?.expired && url.pathname === `/api/v1/studies/${CT.study}`) {
        expiredAnswers += 1;
        const expired = JSON.stringify(body).replaceAll(
          'X-Amz-Signature=e2e',
          `X-Amz-Signature=expired${expiredAnswers}`,
        );
        return route.fulfill({ body: expired, contentType: 'application/json' });
      }
      const aboutRun =
        url.pathname === `/api/v1/predictions/${CT.job}` ||
        url.pathname === `/api/v1/studies/${CT.study}/predictions`;
      if (options.expiredMaskLinks?.expired && aboutRun) {
        expiredMaskAnswers += 1;
        const expired = JSON.stringify(body).replaceAll(
          `segmentation.nii.gz?${SIGNED}`,
          `segmentation.nii.gz?${SIGNED.replace('=e2e', `=expired${expiredMaskAnswers}`)}`,
        );
        return route.fulfill({ body: expired, contentType: 'application/json' });
      }
      return route.fulfill({ json: body });
    }
    if (url.pathname.startsWith('/medimg/')) {
      if (url.searchParams.get('X-Amz-Signature') !== 'e2e') return route.fulfill({ status: 403 });
      if (url.pathname.endsWith('.glb') && holdMeshes) await holdMeshes;
      const mesh = /\/meshes\/([^/]+)\.glb$/.exec(url.pathname)?.[1];
      if (mesh && options.refusedMeshes?.has(mesh)) return route.fulfill({ status: 403 });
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

/** Opens the CT study at the given window, on its MPR tab, once the volume has loaded. */
export async function openCt(page: Page, size: Size, options: CtOptions = {}) {
  const lang = options.lang ?? 'en';
  await page.setViewportSize(size);
  await serve(page, options);
  await page.goto(`/studies/${CT.study}`);
  await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText(MESSAGES[lang].viewer.mpr.loadingVolume)).toBeHidden({
    timeout: 60_000,
  });
  await expect(page.getByText(MESSAGES[lang].viewer.mpr.overlayLoading)).toBeHidden({
    timeout: 30_000,
  });
}

export async function openMeshTab(page: Page) {
  await page.getByRole('tab').nth(1).click();
  await expect(page.getByTestId('mesh-canvas').locator('canvas')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('clip-x')).toBeAttached({ timeout: 30_000 });
}

export async function openMprTab(page: Page) {
  await page.getByRole('tab').first().click();
  await expect(page.locator('.mpr-view__grid')).toBeVisible();
}

/** Chooses the language in the header's select, so the page and the loaded study stay. */
export async function chooseLanguage(page: Page, from: Lang, to: Lang) {
  if (from === to) return;
  await page.getByRole('combobox', { name: MESSAGES[from].header.language }).click();
  await page.locator(`.lang-select__list [lang="${to}"]`).click();
  await expect(
    page.getByRole('combobox', { name: MESSAGES[to].header.language }),
    `the page is in ${to}`,
  ).toBeVisible();
}

/** Sets the window and scrolls to the top, as a fresh page would be. */
export async function resizeTo(page: Page, size: Size) {
  await page.setViewportSize(size);
  await page.evaluate(() => window.scrollTo(0, 0));
}

export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is not on the page`);
  return value;
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** What one read of the viewer page holds. Every box is in window coordinates, in pixels. */
export interface Layout {
  innerWidth: number;
  innerHeight: number;
  scrollY: number;
  header: Box | null;
  banner: Box | null;
  series: Box | null;
  area: Box | null;
  tabs: Box | null;
  bars: Box[];
  toolbars: Box[];
  handle: Box | null;
  ai: Box | null;
  body: Box | null;
  scene: Box | null;
  clip:
    | (Box & { scrollHeight: number; clientHeight: number; scrollTop: number; whole: boolean })
    | null;
  rows: number[];
  fold: boolean;
  foldBar: Box | null;
  clipTag: boolean;
  buffer: { width: number; height: number } | null;
  dpr: number;
  headerH: string;
}

/** The page's fonts have loaded, so no later web font moves the header or a toolbar. */
export async function fontsReady(page: Page) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/**
 * The animations that will end, under the app shell (the side menu's size transition from 992 px
 * wide), have finished. An endless animation, such as a skeleton's, is not waited on, nor is the
 * click ripple, which lies over the page and moves no box. The wait is bounded, and the test says
 * what was still running if it was not met.
 */
export async function animationsDone(page: Page) {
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
          Number.isFinite(Number(a.effect?.getComputedTiming().endTime)) &&
          !!((a.effect as KeyframeEffect | null)?.target as Element | null)?.closest(
            '.app-shell',
          ) &&
          !((a.effect as KeyframeEffect | null)?.target as Element | null)?.closest('.ant-wave'),
      )
      .map(
        (a) =>
          `${a.playState} ${a.constructor.name} ${(a as CSSTransition).transitionProperty ?? (a as CSSAnimation).animationName ?? ''} on ${((a.effect as KeyframeEffect | null)?.target as Element | null)?.className}`,
      )
      .join('; ');
  });
  expect(finished, "the page's animations finish within 2 s").toBe('finished');
}

async function readOnce(page: Page): Promise<Layout> {
  return page.evaluate(async () => {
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
    const clipEl = document.querySelector('.mesh-view__clip');
    const clipBox = box(clipEl);
    const inside = (el: Element) => {
      const r = el.getBoundingClientRect();
      const c = (clipEl as Element).getBoundingClientRect();
      return r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5;
    };
    const parts = clipEl
      ? Array.from(
          clipEl.querySelectorAll(
            'legend, .mesh-view__axis-label, .mesh-view__axis-range, [role="slider"], .mesh-view__hint',
          ),
        )
      : [];
    const bodyEl = document.querySelector('.mesh-view__body');
    const canvas = document.querySelector('.mesh-view__canvas canvas');
    const tag = document.querySelector('.mesh-view__clip .mesh-view__clip-tag');
    const tagBox = tag?.getBoundingClientRect();
    const clipRect = clipEl?.getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
      header: box(document.querySelector('.app-header')),
      banner: box(document.querySelector('.demo-banner')),
      series: box(document.querySelector('.viewer-page__series')),
      area: box(document.querySelector('.viewer-page__center')),
      tabs: box(document.querySelector('.volume-tabs .ant-tabs-nav')),
      bars: all('.viewer-page__center .viewer-bar'),
      toolbars: all('.viewer-page__center .viewer-toolbar'),
      handle: box(document.querySelector('.panel-handle')),
      ai: box(document.querySelector('.viewer-page__ai')),
      body: box(bodyEl),
      scene: box(document.querySelector('.mesh-view__canvas')),
      clip:
        clipBox && clipEl
          ? {
              ...clipBox,
              scrollHeight: clipEl.scrollHeight,
              clientHeight: clipEl.clientHeight,
              scrollTop: round(clipEl.scrollTop),
              whole: parts.length >= 14 && parts.every(inside),
            }
          : null,
      rows: bodyEl
        ? getComputedStyle(bodyEl)
            .gridTemplateRows.split(' ')
            .map((v) => round(Number.parseFloat(v)))
        : [],
      fold: !!document.querySelector('.mesh-view__body--fold'),
      foldBar: box(document.querySelector('.mesh-view__fold')),
      clipTag:
        !!tagBox &&
        !!clipRect &&
        tagBox.width > 0 &&
        tagBox.top >= clipRect.top - 0.5 &&
        tagBox.bottom <= clipRect.bottom + 0.5,
      buffer:
        canvas instanceof HTMLCanvasElement ? { width: canvas.width, height: canvas.height } : null,
      dpr: Math.min(Math.max(window.devicePixelRatio, 1), 2),
      headerH: document.documentElement.style.getPropertyValue('--header-h'),
    } satisfies Layout;
  });
}

/**
 * Reads every box the checks use. The fonts have loaded and the finite animations have finished;
 * the read is repeated until two in a row agree, so a read never lands on the frame where the
 * header is taller. If they never agree, it fails with the last two reads.
 */
export async function layoutOf(page: Page): Promise<Layout> {
  await fontsReady(page);
  await animationsDone(page);
  let last = JSON.stringify(await readOnce(page));
  let before = '';
  for (let n = 0; n < 30; n += 1) {
    const next = JSON.stringify(await readOnce(page));
    if (next === last) return JSON.parse(next) as Layout;
    before = last;
    last = next;
  }
  throw new Error(`the layout never settled:\n${before}\n${last}`);
}

/** The drawing buffer is the scene's box times the pixel ratio, within 1 px, after it settles. */
export async function expectBuffer(page: Page, label: string) {
  await expect
    .configure({ soft: true })
    .poll(
      async () => {
        const r = await layoutOf(page);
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
export async function expectMeshDrawn(page: Page, label: string) {
  try {
    await expectCanvasDrawn(page, page.locator('.mesh-view__canvas'), SCENE_OVERLAYS, label);
  } catch (error) {
    expect.soft(String(error).split('\n')[0], `${label}: the model is drawn`).toBe('');
  }
}

export function sliders(page: Page): Locator {
  return page.locator('.mesh-view__clip').getByRole('slider');
}

export const SLIDER_NAMES = (lang: Lang) =>
  (['x', 'y', 'z'] as const).flatMap((axis) => {
    const m = MESSAGES[lang].viewer.mesh;
    const label = m.axis[axis];
    return [m.clipFrom.replace('{{axis}}', label), m.clipTo.replace('{{axis}}', label)];
  });

/** Numbers of two reads of the same boxes agree within 0.5 px. */
export function expectSame(now: unknown, then: unknown, label: string) {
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
