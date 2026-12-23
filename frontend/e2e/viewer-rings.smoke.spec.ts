/**
 * Real-browser check of the keyboard focus rings on the viewer (production build, mocked API and
 * storage). On the viewer's dark surfaces the ring reached by Tab is the light teal at 2 px and
 * keeps 3:1 against the surface it is drawn on; the filled "Run AI" button and the controls the
 * panel's edge would cut get their own gap; a mouse press or a tap shows no ring. Focus is always
 * reached with the Tab key, so `:focus-visible` applies.
 */
import { expect, test, type Page } from '@playwright/test';
import {
  DARK_RING,
  expectBelowHeader,
  expectNoRing,
  expectOnlyRing,
  note,
  ringsOnPage,
  tabTo,
  tabWithin,
} from './fixtures/focusRing';
import { syntheticChestXray } from './fixtures/png';

const PATIENT_ID = '81818181-8181-4181-8181-818181818181';
const STUDY_ID = '82828282-8282-4282-8282-828282828282';
const SERIES_ID = '83838383-8383-4383-8383-838383838383';
const JOB_ID = '84848484-8484-4484-8484-848484848484';
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const SIZE = 256;

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

const LABELS = ['Pleural_Thickening', 'Cardiomegaly', 'Atelectasis'];

const finding = (id: string, label: string, confidence: number) => ({
  id,
  seriesId: SERIES_ID,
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

async function mockBackend(page: Page) {
  const base = `/medimg/studies/${STUDY_ID}/series/${SERIES_ID}`;
  const heatmapPath = `/medimg/predictions/${JOB_ID}/1/heatmaps/Cardiomegaly.png`;
  const files = new Map<string, Buffer>([
    [`${base}/image.png`, syntheticChestXray(SIZE)],
    [`${base}/thumb.png`, syntheticChestXray(64)],
    [heatmapPath, syntheticChestXray(SIZE)],
  ]);
  const study = {
    id: STUDY_ID,
    patientId: PATIENT_ID,
    inputType: 'DICOM_2D',
    modality: 'DX',
    bodyPart: 'CHEST',
    createdAt: '2026-11-25T08:00:00Z',
    series: [
      {
        id: SERIES_ID,
        modality: 'DX',
        rows: SIZE,
        cols: SIZE,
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
  };
  const findings = LABELS.map((label, n) => finding(`f${n}`, label, 0.9 - n * 0.2));
  const prediction = {
    jobId: JOB_ID,
    studyId: STUDY_ID,
    seriesId: SERIES_ID,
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
    artifacts: {
      heatmaps: { Cardiomegaly: `${heatmapPath}?${SIGNED}` },
      segmentation: null,
      meshes: [],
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
    [`GET /api/v1/studies/${STUDY_ID}`]: study,
    [`GET /api/v1/studies/${STUDY_ID}/predictions`]: [prediction],
    [`GET /api/v1/predictions/${JOB_ID}`]: prediction,
    [`GET /api/v1/studies/${STUDY_ID}/findings`]: findings,
    [`GET /api/v1/studies/${STUDY_ID}/annotations`]: [],
    [`GET /api/v1/studies/${STUDY_ID}/reports`]: [],
    'GET /api/v1/models': [
      {
        id: 'm1',
        code: 'cxr-multilabel',
        version: '0.1.0-xrv',
        name: 'Chest X-ray multilabel',
        task: 'CLASSIFICATION_2D',
        labels: LABELS,
      },
    ],
  };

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

  await page.addInitScript((u) => {
    localStorage.setItem('medimg.lang', 'en');
    localStorage.setItem(
      'medimg.auth',
      JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
    );
  }, user);
}

async function openViewer(page: Page) {
  await mockBackend(page);
  await page.goto(`/studies/${STUDY_ID}`);
  await expect(page.getByRole('button', { name: 'Run AI' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit Pleural thickening' })).toBeVisible();
}

test('a toolbar button keeps a 1 px gap and 3:1 on the viewer header', async ({ page }) => {
  await openViewer(page);
  const reset = page.getByRole('button', { name: 'Reset', exact: true });
  await tabTo(page, reset);
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '1px' });
  test.info().annotations.push({ type: 'ring', description: note('toolbar button', ring) });
  expect(ring.surface).toBe('#0d1620');
  expect(ring.contrast).toBeGreaterThanOrEqual(3);
  expect(ring.clippedBy, 'nothing cuts the ring').toBeNull();
  await expectBelowHeader(page, reset, ring);
});

test('the checked option of the toolbar choice list rings its wrapper at 3:1', async ({ page }) => {
  await openViewer(page);
  const radio = page.locator('.viewer-toolbar .ant-segmented-item-selected input[type="radio"]');
  await tabTo(page, radio);
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '1px', around: true });
  test.info().annotations.push({ type: 'ring', description: note('choice list', ring) });
  expect(ring.surface).toBe('#05080b');
  expect(ring.contrast).toBeGreaterThanOrEqual(3);
  expect(ring.clippedBy, 'nothing cuts the ring').toBeNull();
});

test('the filled "Run AI" button keeps a 2 px gap and 3:1 on the panel', async ({ page }) => {
  await openViewer(page);
  await tabTo(page, page.getByRole('button', { name: 'Run AI' }));
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '2px' });
  test.info().annotations.push({ type: 'ring', description: note('Run AI', ring) });
  expect(ring.surface).toBe('#0d1620');
  expect(ring.contrast).toBeGreaterThanOrEqual(3);
  expect(ring.clippedBy, 'nothing cuts the ring').toBeNull();
});

test('the AI panel draws its ring inside the panel', async ({ page }) => {
  await openViewer(page);
  const panel = page.locator('.viewer-page__ai .ant-tabs-content');
  await tabTo(page, panel);
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '-2px' });
  test.info().annotations.push({ type: 'ring', description: note('AI panel', ring) });
  expect(ring.surface).toBe('#0d1620');
  expect(ring.contrast).toBeGreaterThanOrEqual(3);
  expect(ring.clippedBy, 'nothing cuts the ring').toBeNull();
});

test('the focused review button rises over its neighbours and the dialog has a ring', async ({
  page,
}) => {
  await openViewer(page);
  const edit = page.getByRole('button', { name: 'Edit Pleural thickening' });
  await tabTo(page, edit);
  const ring = await expectOnlyRing(page, { colour: DARK_RING, offset: '1px' });
  test.info().annotations.push({ type: 'ring', description: note('review button', ring) });
  expect(ring.surface).toBe('#0d1620');
  expect(ring.contrast).toBeGreaterThanOrEqual(3);
  expect(ring.clippedBy, 'nothing cuts the ring').toBeNull();

  const stacking = await edit.evaluate((el) => {
    const own = getComputedStyle(el);
    const next = getComputedStyle(el.nextElementSibling ?? el);
    return {
      position: own.position,
      zIndex: Number.parseInt(own.zIndex, 10),
      nextZIndex: Number.parseInt(next.zIndex, 10) || 0,
    };
  });
  expect(stacking.position).not.toBe('static');
  expect(stacking.zIndex).toBeGreaterThan(stacking.nextZIndex);

  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // The ring is measured on the dialog's resting layout, after the zoom-in has ended.
  await expect(dialog).not.toHaveClass(/ant-zoom-/);
  await tabWithin(page, dialog.getByRole('button', { name: 'Cancel' }));
  const cancel = await expectOnlyRing(page, { colour: DARK_RING, offset: '1px' });
  test.info().annotations.push({ type: 'ring', description: note('dialog Cancel', cancel) });
  expect(cancel.surface).toBe('#142231');
  expect(cancel.contrast).toBeGreaterThanOrEqual(3);
  expect(cancel.clippedBy, 'nothing cuts the ring').toBeNull();
});

test('a mouse press shows no ring on the viewer or in its dialog', async ({ page }) => {
  await openViewer(page);
  await page.getByRole('button', { name: 'Edit Pleural thickening' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  // The dialog zooms in when it opens. The press waits for that animation to end, so it lands on
  // the button and not on the mask, whose click would close the dialog.
  await expect(dialog).not.toHaveClass(/ant-zoom-/);
  await cancel.hover();
  await page.mouse.down();
  await dialog.locator('.ant-modal-title').hover({ position: { x: 4, y: 12 } });
  await page.mouse.up();
  await expect(cancel).toBeFocused();
  await expect(dialog).toBeVisible();
  await expectNoRing(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await expectNoRing(page);
  await page.locator('.viewer-toolbar label.ant-segmented-item').nth(1).click();
  await expectNoRing(page);
});

test('the two spans that the browser rings by itself keep 3:1 on the panel', async ({ page }) => {
  await openViewer(page);
  const targets = [
    page.getByRole('img', { name: 'About the score' }),
    page.locator('.finding-label', { hasText: 'Pleural thickening' }),
  ];
  for (const target of targets) {
    await tabTo(page, target);
    const rings = await ringsOnPage(page);
    expect(rings, 'one element draws an outline').toHaveLength(1);
    const [ring] = rings as [(typeof rings)[number]];
    test.info().annotations.push({ type: 'ring', description: note(ring.element, ring) });
    expect(ring.focused).toBe(true);
    expect(ring.colour).toBe(DARK_RING);
    expect(ring.style).toBe('auto');
    expect(ring.contrast).toBeGreaterThanOrEqual(3);
  }
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 800 } });

  test('a tap on a choice list item selects it and shows no ring', async ({ page }) => {
    await mockBackend(page);
    await page.goto(`/studies/${STUDY_ID}`);
    const item = page.locator('.viewer-toolbar label.ant-segmented-item').nth(1);
    await expect(item).toBeVisible();
    await item.tap();
    await expect(item).toHaveClass(/ant-segmented-item-selected/);
    await expectNoRing(page);
  });
});
