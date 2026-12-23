/**
 * Real-browser smoke test of the CT viewer: production build (`vite preview`) under the production
 * Content-Security-Policy from `nginx.conf`, REST API and object storage served from synthetic
 * in-memory fixtures. Checks that Cornerstone3D draws the three MPR views with the labelmap, that
 * react-three-fiber draws the meshes, and that clicking a structure in 3D moves the MPR to it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  DARK_HALO,
  DARK_RING,
  expectBelowHeader,
  expectNoRing,
  expectOnlyRing,
  handleLook,
  note,
  tabTo,
} from './fixtures/focusRing';
import { generateSyntheticStudy, LABELS, DIMS, SPACING, voxelToLps } from './fixtures/synthetic';

const SCREENSHOTS = path.resolve(import.meta.dirname, '../test-results/screenshots');

const STUDY_ID = '77777777-7777-4777-8777-777777777777';
const SERIES_ID = '88888888-8888-4888-8888-888888888888';
const JOB_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';

/** 1×1 grey PNG for the series thumbnail. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
  'base64',
);

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

function productionCsp(): string {
  const conf = readFileSync(path.resolve(import.meta.dirname, '../nginx.conf'), 'utf8');
  const match = /add_header Content-Security-Policy "([^"]+)"/.exec(conf);
  if (!match?.[1]) throw new Error('CSP not found in nginx.conf');
  return match[1];
}

const study = generateSyntheticStudy();

/** `expireFirstVolumeUrl`: the first study response carries a volume URL that storage refuses. */
async function mockBackend(page: Page, { expireFirstVolumeUrl = false } = {}) {
  const csp = productionCsp();
  const files = new Map<string, Buffer>([
    [`/medimg/studies/${STUDY_ID}/series/${SERIES_ID}/thumb.png`, TINY_PNG],
    [`/medimg/studies/${STUDY_ID}/series/${SERIES_ID}/volume.nii.gz`, study.volume],
    [`/medimg/predictions/${JOB_ID}/1/segmentation.nii.gz`, study.segmentation],
    ...study.structures.map(
      (s) => [`/medimg/predictions/${JOB_ID}/1/meshes/${s.label}.glb`, s.glb] as const,
    ),
  ]);

  const series = {
    id: SERIES_ID,
    modality: 'CT',
    rows: DIMS[1],
    cols: DIMS[0],
    numImages: DIMS[2],
    imageUrl: null,
    thumbnailUrl: `/medimg/studies/${STUDY_ID}/series/${SERIES_ID}/thumb.png?${SIGNED}`,
    volumeUrl: `/medimg/studies/${STUDY_ID}/series/${SERIES_ID}/volume.nii.gz?${SIGNED}`,
    dims: DIMS,
    spacing: SPACING,
  };
  const prediction = {
    jobId: JOB_ID,
    studyId: STUDY_ID,
    seriesId: SERIES_ID,
    status: 'DONE',
    progress: 100,
    attempt: 1,
    model: { code: 'ct-totalseg', version: '2.18.0-fast' },
    inferenceMs: 61_000,
    error: null,
    queuedAt: '2026-11-25T08:10:00Z',
    finishedAt: '2026-11-25T08:11:01Z',
    params: {},
    findings: study.structures.map((s, n) => ({
      id: `f${n}`,
      label: s.label,
      confidence: null,
      volumeMl: s.volumeMl,
      bbox: null,
      reviewStatus: 'PENDING',
    })),
    artifacts: {
      heatmaps: {},
      segmentation: `/medimg/predictions/${JOB_ID}/1/segmentation.nii.gz?${SIGNED}`,
      meshes: study.structures.map((s) => ({
        label: s.label,
        color: s.color,
        url: `/medimg/predictions/${JOB_ID}/1/meshes/${s.label}.glb?${SIGNED}`,
        triangles: 12,
        volumeMl: s.volumeMl,
        centroid: s.centroid,
      })),
    },
    inputCheck: null,
  };
  const api: Record<string, unknown> = {
    'POST /api/v1/auth/refresh': {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresIn: 900,
      user,
    },
    'GET /api/v1/me': user,
    [`GET /api/v1/studies/${STUDY_ID}`]: {
      id: STUDY_ID,
      patientId: 'p1',
      inputType: 'NIFTI',
      modality: 'CT',
      bodyPart: 'ABDOMEN',
      createdAt: '2026-11-25T08:00:00Z',
      series: [series],
    },
    [`GET /api/v1/studies/${STUDY_ID}/predictions`]: [prediction],
    [`GET /api/v1/predictions/${JOB_ID}`]: prediction,
    // Slice 3: annotations and manual findings of the study (none here).
    [`GET /api/v1/studies/${STUDY_ID}/annotations`]: [],
    [`GET /api/v1/studies/${STUDY_ID}/findings`]: [],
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

  let studyResponses = 0;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === `/api/v1/studies/${STUDY_ID}`) {
      studyResponses += 1;
      const body = api[`GET ${url.pathname}`] as { series: Array<typeof series> };
      if (!expireFirstVolumeUrl || studyResponses > 1) return route.fulfill({ json: body });
      const expired = { ...series, volumeUrl: series.volumeUrl.replace('=e2e', '=expired') };
      return route.fulfill({ json: { ...body, series: [expired] } });
    }
    if (url.pathname.startsWith('/api/')) {
      const body = api[`${request.method()} ${url.pathname}`];
      if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
      return route.fulfill({ json: body });
    }
    if (url.pathname.startsWith('/medimg/')) {
      if (url.searchParams.get('X-Amz-Signature') !== 'e2e') return route.fulfill({ status: 403 });
      const file = files.get(url.pathname);
      if (!file) return route.fulfill({ status: 404 });
      // Like SeaweedFS: the gzip is the object itself, no Content-Encoding.
      const type = url.pathname.endsWith('.png') ? 'image/png' : 'application/octet-stream';
      return route.fulfill({ body: file, contentType: type });
    }
    // The production CSP applies to the production build only: the dev server injects inline
    // scripts (React refresh), which that policy rightly refuses.
    if (request.resourceType() === 'document' && !process.env.E2E_BASE_URL) {
      const response = await route.fetch();
      return route.fulfill({
        response,
        headers: { ...response.headers(), 'content-security-policy': csp },
      });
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

interface PixelStats {
  /** Pixels that are not (near) black. */
  lit: number;
  /** Pixels close to the labelmap fill of each structure. */
  tinted: Record<string, number>;
  /**
   * Pixels that fit the liver fill blended over its grey at some opacity, with the sum of their
   * colours, and the reddish pixels that do not fit (the crosshair lines, for one).
   */
  liverFit: { kept: number; sum: [number, number, number]; leftOut: number };
}

/** Soft-tissue window (W 400 / L 40) as a VOI range, and the default labelmap fill opacity. */
const SOFT_TISSUE = { lower: -160, upper: 239 };
const FILL_ALPHA = 0.5;

function greyOf(hu: number): number {
  const t = (hu - SOFT_TISSUE.lower) / (SOFT_TISSUE.upper - SOFT_TISSUE.lower);
  return Math.min(1, Math.max(0, t)) * 255;
}

function rgbOf(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Expected colour of a structure's fill: its colour blended over its grey level. */
function expectedFill(hex: string, hu: number): [number, number, number] {
  const grey = greyOf(hu);
  return rgbOf(hex).map((c) => FILL_ALPHA * c + (1 - FILL_ALPHA) * grey) as [
    number,
    number,
    number,
  ];
}

/** Decodes an element screenshot in the page (no image library needed in Node). */
async function pixelStats(page: Page, target: Locator): Promise<PixelStats> {
  const data = (await target.screenshot()).toString('base64');
  const fills = study.structures.map((s) => ({ label: s.label, rgb: expectedFill(s.color, s.hu) }));
  const liver = study.structures.find((s) => s.label === 'liver');
  if (!liver) throw new Error('fixture without liver');
  const blend = { colour: rgbOf(liver.color), grey: greyOf(liver.hu) };
  return page.evaluate(
    async ({ data, fills, blend }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.drawImage(image, 0, 0);
      const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const tinted: Record<string, number> = Object.fromEntries(fills.map((f) => [f.label, 0]));
      const liverFit = { kept: 0, sum: [0, 0, 0] as [number, number, number], leftOut: 0 };
      const span = blend.colour[0] - blend.colour[2];
      let lit = 0;
      for (let p = 0; p < px.length; p += 4) {
        const r = px[p] ?? 0;
        const g = px[p + 1] ?? 0;
        const b = px[p + 2] ?? 0;
        if (r + g + b > 45) lit += 1;
        for (const f of fills) {
          const d = Math.hypot(r - f.rgb[0], g - f.rgb[1], b - f.rgb[2]);
          if (d < 24) tinted[f.label] = (tinted[f.label] ?? 0) + 1;
        }
        // The grey cancels in red minus blue, so the opacity of the fill follows from it alone. The
        // tolerance is tight enough to leave out the anti-aliased edges of the sagittal line.
        const a = (r - b) / span;
        const fits =
          a >= 0.15 &&
          a <= 1 &&
          Math.hypot(
            r - (a * blend.colour[0] + (1 - a) * blend.grey),
            g - (a * blend.colour[1] + (1 - a) * blend.grey),
            b - (a * blend.colour[2] + (1 - a) * blend.grey),
          ) <= 12;
        if (fits) {
          liverFit.kept += 1;
          liverFit.sum[0] += r;
          liverFit.sum[1] += g;
          liverFit.sum[2] += b;
        } else if (r - Math.max(g, b) > 30) {
          liverFit.leftOut += 1;
        }
      }
      return { lit, tinted, liverFit };
    },
    { data, fills, blend },
  );
}

/**
 * What a failed tint check saw: the pixels that fit the liver fill, their mean colour against the
 * expected one, the fill opacity that colour implies, and how many reddish pixels did not fit
 * (the crosshair lines are among them). The opacity is read from red minus blue, where the grey
 * cancels, and per channel, which agree when the pixels really are a fill over grey. Two layers of
 * the same fill show as a stronger opacity than one, which is how a doubled fill would read. The
 * outline is drawn 0.3 more opaque than the fill and counts too, so a normal run reads a little
 * over 0.5, and an outline without its fill reads about 0.35 from far fewer pixels.
 */
async function describeLiverTint(page: Page, target: Locator): Promise<string> {
  const liver = study.structures.find((s) => s.label === 'liver');
  if (!liver) throw new Error('fixture without liver');
  const { liverFit } = await pixelStats(page, target);
  const left = `${liverFit.leftOut} reddish pixels left out as not fitting`;
  if (liverFit.kept === 0) return `0 pixels in the coronal view fit the liver fill; ${left}`;
  const mean = liverFit.sum.map((v) => v / liverFit.kept);
  const colour = rgbOf(liver.color);
  const grey = greyOf(liver.hu);
  const opacity = ((mean[0] ?? 0) - (mean[2] ?? 0)) / (colour[0] - colour[2]);
  const channel = mean.map((m, n) => (m - grey) / ((colour[n] ?? 0) - grey));
  const expected = expectedFill(liver.color, liver.hu).map((c) => Math.round(c));
  return (
    `${liverFit.kept} pixels in the coronal view fit the liver fill, mean colour ` +
    `rgb(${mean.map((v) => Math.round(v)).join(', ')}), expected rgb(${expected.join(', ')}); ` +
    `implied fill opacity ${opacity.toFixed(2)} from red minus blue (expected ${FILL_ALPHA}), ` +
    `per channel ${channel.map((c) => c.toFixed(2)).join(' / ')}; ${left}`
  );
}

async function expectRendered(page: Page, target: Locator, name: string) {
  await expect
    .poll(async () => (await pixelStats(page, target)).lit, { timeout: 30_000 })
    .toBeGreaterThan(500);
  await target.screenshot({ path: path.join(SCREENSHOTS, `${name}.png`) });
}

test('CT viewer renders MPR with the labelmap and 3D meshes, and jumps from 3D to MPR', async ({
  page,
}) => {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (msg) => {
    const text = msg.text();
    // React/antd development warnings only exist on the dev server.
    if (text.startsWith('Warning: [antd:')) return;
    if (msg.type() === 'error' || /Content Security Policy|Refused to/i.test(text)) {
      problems.push(`console.${msg.type()}: ${text}`);
    }
  });

  await mockBackend(page);
  await page.goto(`/studies/${STUDY_ID}`);

  // ---- MPR: three views drawn by Cornerstone3D, labelmap overlaid ----
  const views = ['axial', 'coronal', 'sagittal'].map((o) => page.getByTestId(`mpr-${o}`));
  await expect(page.getByRole('tab', { name: 'MPR' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
  for (const [n, view] of views.entries()) {
    await expect(view.locator('canvas').first()).toBeVisible();
    await expectRendered(page, view, `mpr-${['axial', 'coronal', 'sagittal'][n]}`);
  }
  await expect(page.getByText('Loading segmentation…')).toBeHidden({ timeout: 30_000 });
  const [axial, coronal] = views as [Locator, Locator, Locator];
  // Initial crosshair at the volume centre: the coronal slice cuts both structures, the axial
  // slice (z = -320 mm) is above the spleen ball and below the liver box.
  try {
    await expect
      .poll(async () => (await pixelStats(page, coronal)).tinted.liver, { timeout: 20_000 })
      .toBeGreaterThan(200);
  } catch (error) {
    const seen = await describeLiverTint(page, coronal).catch((e: unknown) => String(e));
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${seen}`, {
      cause: error,
    });
  }
  expect((await pixelStats(page, coronal)).tinted.spleen).toBeGreaterThan(20);
  expect((await pixelStats(page, axial)).tinted.spleen).toBe(0);
  await page.screenshot({ path: path.join(SCREENSHOTS, 'mpr-page.png') });

  // Window presets.
  await page.getByText('Lung', { exact: true }).click();
  await expect(page.getByTestId('mpr-window')).toHaveText('W 1500 / L -600');
  await page.getByText('Soft tissue', { exact: true }).click();
  await expect(page.getByTestId('mpr-window')).toHaveText('W 400 / L 40');

  // ---- 3D: meshes drawn by react-three-fiber ----
  await page.getByRole('tab', { name: '3D' }).click();
  const scene = page.getByTestId('mesh-canvas');
  await expect(scene.locator('canvas')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('clip-x')).toBeVisible({ timeout: 30_000 });
  await expectRendered(page, scene, 'mesh-3d');
  await page.screenshot({ path: path.join(SCREENSHOTS, 'mesh-page.png') });

  // ---- Locate the spleen: back to MPR, crosshair at its centroid (LPS mm), spleen visible ----
  const spleen = study.structures.find((s) => s.label === 'spleen');
  if (!spleen) throw new Error('fixture without spleen');
  await page.getByRole('button', { name: 'Show Spleen on MPR' }).click();
  await expect(page.getByRole('tab', { name: 'MPR' })).toHaveAttribute('aria-selected', 'true');
  const expected = spleen.centroid.map((v) => v.toFixed(1)).join(', ');
  await expect(page.getByTestId('mpr-crosshair')).toContainText(expected);
  await expect
    .poll(async () => (await pixelStats(page, axial)).tinted.spleen, { timeout: 20_000 })
    .toBeGreaterThan(100);
  await page.screenshot({ path: path.join(SCREENSHOTS, 'mpr-after-locate.png') });

  expect(problems).toEqual([]);
});

test('an expired volume URL is refreshed from the API and the volume loads on retry', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await mockBackend(page, { expireFirstVolumeUrl: true });
  await page.goto(`/studies/${STUDY_ID}`);

  await expect(page.getByText('Could not load the CT volume')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: /Retry/ }).click();
  await expect(page.getByText('Could not load the CT volume')).toBeHidden();
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
  await expectRendered(page, page.getByTestId('mpr-axial'), 'mpr-axial-after-retry');
  expect(errors).toEqual([]);
});

const READOUT = /LPS, mm\): (-?[\d.]+), (-?[\d.]+), (-?[\d.]+)/;

/** The crosshair position the viewer prints (LPS mm), or null while it prints none. */
async function crosshairAt(page: Page): Promise<[number, number, number] | null> {
  const text = (await page.getByTestId('mpr-crosshair').textContent()) ?? '';
  const found = READOUT.exec(text);
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : null;
}

/** The position once it is printed; fails the test when it is not. */
async function printedCrosshair(page: Page): Promise<[number, number, number]> {
  await expect.poll(() => crosshairAt(page), { timeout: 30_000 }).not.toBeNull();
  const point = await crosshairAt(page);
  if (!point) throw new Error('no crosshair position');
  return point;
}

/** Waits for some animation frames of the page. */
async function nextFrames(page: Page, count: number) {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i += 1) await new Promise((r) => requestAnimationFrame(r));
  }, count);
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('the view has no size');
  return { ...box, midX: box.x + box.width / 2, midY: box.y + box.height / 2 };
}

/** Picks a tool in the MPR toolbar: the measurement tools are icon buttons, the others a choice list. */
async function selectTool(page: Page, name: string) {
  if (name === 'Length') await page.getByRole('button', { name, exact: true }).click();
  else {
    // The choice list shows icons; the name stays on its radio and in a tooltip.
    const choice = page.getByRole('radio', { name: new RegExp(`${name}$`) });
    await page.locator('label.ant-segmented-item', { has: choice }).click();
  }
}

async function openMpr(page: Page) {
  await mockBackend(page);
  await page.goto(`/studies/${STUDY_ID}`);
  await expect(page.getByRole('tab', { name: 'MPR' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
  await expect(page.getByText('Loading segmentation…')).toBeHidden({ timeout: 30_000 });
}

test('the MPR crosshair shows its position on load and follows a click and a drag', async ({
  page,
}) => {
  await openMpr(page);
  const axial = page.getByTestId('mpr-axial');
  const coronal = page.getByTestId('mpr-coronal');

  // On load: the middle of the volume, printed without any click. The grid has an even size, so
  // the middle is between two voxels: read with 2.5 mm of room.
  const centre = voxelToLps([(DIMS[0] - 1) / 2, (DIMS[1] - 1) / 2, (DIMS[2] - 1) / 2]);
  await expect
    .poll(
      async () => {
        const at = await crosshairAt(page);
        return at ? Math.max(...at.map((v, n) => Math.abs(v - (centre[n] ?? 0)))) : Infinity;
      },
      { timeout: 30_000 },
    )
    .toBeLessThanOrEqual(2.5);

  // A click in the axial view, right of and below the middle: screen right is +x and screen down
  // is +y (posterior) in LPS. The slice does not change, so z stays.
  const a = await boxOf(axial);
  await expect(async () => {
    await page.mouse.click(a.midX + a.width / 5, a.midY + a.height / 5);
    const at = await crosshairAt(page);
    expect(at?.[0] ?? -Infinity).toBeGreaterThan(centre[0] + 20);
    expect(at?.[1] ?? -Infinity).toBeGreaterThan(centre[1] + 20);
    expect(Math.abs((at?.[2] ?? Infinity) - centre[2])).toBeLessThanOrEqual(2.5);
  }).toPass({ timeout: 30_000 });
  const afterClick = await printedCrosshair(page);

  // A drag in the coronal view, from its middle to the left and up: screen right is +x and screen
  // up is +z (superior), so x falls and z rises. The axial slice follows z, y is left as it was.
  const c = await boxOf(coronal);
  await page.mouse.move(c.midX, c.midY);
  await page.mouse.down();
  await page.mouse.move(c.midX - c.width / 5, c.midY - c.height / 5, { steps: 5 });
  await page.mouse.up();
  await expect(async () => {
    const at = await crosshairAt(page);
    expect(at?.[0] ?? Infinity).toBeLessThan(centre[0] - 10);
    expect(at?.[2] ?? -Infinity).toBeGreaterThan(centre[2] + 10);
    expect(Math.abs((at?.[1] ?? Infinity) - afterClick[1])).toBeLessThanOrEqual(2.5);
  }).toPass({ timeout: 30_000 });

  // With Window/Level selected a drag changes the window and leaves the crosshair alone.
  const before = await printedCrosshair(page);
  const window = await page.getByTestId('mpr-window').textContent();
  await selectTool(page, 'Window/Level');
  await page.mouse.move(a.midX, a.midY);
  await page.mouse.down();
  await page.mouse.move(a.midX + 60, a.midY - 40, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId('mpr-window')).not.toHaveText(window ?? '');
  expect(await printedCrosshair(page)).toEqual(before);
});

test('a press on a measurement handle edits it and does not move the crosshair', async ({
  page,
}) => {
  // Annotations the viewer creates and updates, kept by the test like a server would.
  const saved: Record<string, unknown>[] = [];
  const posted: Array<{ geometry: unknown }> = [];
  const puts: Array<{ geometry: unknown }> = [];
  await openMpr(page);
  await page.route(
    /\/api\/v1\/(studies\/[^/]+\/annotations|annotations\/[^/]+)$/,
    async (route) => {
      const request = route.request();
      const body = request.postDataJSON() as Record<string, unknown> | null;
      if (request.method() === 'POST' && body) {
        posted.push({ geometry: body.geometry });
        const now = '2026-12-10T08:00:00Z';
        const dto = {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          studyId: STUDY_ID,
          seriesId: SERIES_ID,
          author: { id: user.id, fullName: user.fullName },
          label: null,
          note: null,
          createdAt: now,
          updatedAt: now,
          version: 0,
          ...body,
        };
        saved.splice(0, saved.length, dto);
        return route.fulfill({ status: 201, json: dto });
      }
      if (request.method() === 'PUT' && body) {
        puts.push({ geometry: body.geometry });
        const dto = { ...saved[0], ...body, version: 1 };
        saved.splice(0, saved.length, dto);
        return route.fulfill({ json: dto });
      }
      return route.fulfill({ json: request.method() === 'GET' ? saved : {} });
    },
  );
  const axial = page.getByTestId('mpr-axial');
  const a = await boxOf(axial);
  const start = { x: a.midX - a.width / 6, y: a.midY + a.height / 4 };
  const end = { x: a.midX + a.width / 6, y: a.midY + a.height / 4 };

  // Draw a Length measurement with the Length tool.
  await selectTool(page, 'Length');
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => posted.length, { timeout: 30_000 }).toBe(1);

  // Back to the Crosshairs tool, then drag the measurement's end handle.
  await selectTool(page, 'Crosshairs');
  const before = await printedCrosshair(page);
  await page.mouse.move(end.x, end.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y + 40, { steps: 5 });
  await page.mouse.up();

  // The measurement was edited (it was saved with a new geometry) and the crosshair stayed.
  await expect.poll(() => puts.length, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(puts.at(-1)?.geometry).not.toEqual(posted[0]?.geometry);
  expect(await printedCrosshair(page)).toEqual(before);

  // A quick click on the other handle: Cornerstone has not taken the press by the next frame, but
  // the crosshair must not move either. Read it three times, three frames apart, after the click:
  // every read must equal the position from before.
  await page.mouse.click(start.x, start.y);
  await expect
    .poll(async () => {
      const reads: Array<[number, number, number] | null> = [];
      for (let n = 0; n < 3; n += 1) {
        await nextFrames(page, 3);
        reads.push(await crosshairAt(page));
      }
      return reads.every((at) => at?.every((v, k) => v === before[k]) ?? false);
    })
    .toBe(true);
});

test("the viewer's toolbar button and the side menu's fold button show their own rings", async ({
  page,
}) => {
  await openMpr(page);

  // The viewer draws the light teal at 2 px with a 1 px gap, not antd's own ring colour.
  const length = page.getByRole('button', { name: 'Length', exact: true });
  await tabTo(page, length);
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '1px' });
  test.info().annotations.push({ type: 'ring', description: note('toolbar button', ring) });
  expect(ring.surface).toBe('#0d1620');
  expect(ring.contrast).toBeGreaterThanOrEqual(3);
  expect(ring.clippedBy, 'nothing cuts the ring').toBeNull();
  await expectBelowHeader(page, length, ring);

  const fold = page.locator('.app-sider__trigger');
  await tabTo(page, fold);
  await expectOnlyRing(page, { colour: DARK_RING, offset: '-2px' });
});

test('each handle of a clipping range and a structure opacity handle show the light teal ring by keyboard', async ({
  page,
}) => {
  await openMpr(page);
  await page.getByRole('tab', { name: '3D' }).click();
  await expect(page.getByTestId('clip-x')).toBeVisible({ timeout: 30_000 });
  const [from, to] = await page.getByTestId('clip-x').getByRole('slider').all();
  if (!from || !to) throw new Error('the clipping range has no two handles');

  const shows = (handle: typeof from, ring: string, halo: string) =>
    expect
      .poll(async () => {
        const look = await handleLook(handle);
        return [look.ring, look.halo];
      })
      .toEqual([ring, halo]);
  // At rest the ring is the track's colour and there is no halo.
  const resting = async (handle: typeof from) => {
    const look = await handleLook(handle);
    expect([look.ringWidth, look.haloWidth]).toEqual([2, 0]);
  };

  await tabTo(page, to);
  await page.keyboard.press('End');
  await expect(to).toHaveAttribute('aria-valuenow', (await to.getAttribute('aria-valuemax')) ?? '');
  await shows(to, DARK_RING, DARK_HALO);
  const last = await handleLook(to);
  expect(last.surface).toBe('#0d1620');
  expect(last.contrastSurface).toBeGreaterThanOrEqual(3);
  expect(last.clippedBy, 'nothing cuts the ring at the end of the range').toBeNull();
  await resting(from);

  await page.keyboard.press('Shift+Tab');
  await expect(from).toBeFocused();
  await shows(from, DARK_RING, DARK_HALO);
  await resting(to);

  const structure = page.getByRole('slider', { name: /opacity of/i }).first();
  await tabTo(page, structure);
  await page.keyboard.press('End');
  await shows(structure, DARK_RING, DARK_HALO);
  const look = await handleLook(structure);
  expect(look.clippedBy, 'nothing cuts the ring in the structures list').toBeNull();
  await expectNoRing(page);
});
