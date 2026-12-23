/**
 * Real-browser check of the keyboard focus rings on the viewer (production build, mocked API and
 * storage). On the viewer's dark surfaces the ring reached by Tab is the light teal at 2 px and
 * keeps 3:1 against the surface it is drawn on; the filled "Run AI" button and the controls the
 * panel's edge would cut get their own gap; a mouse press or a tap shows no ring. A slider handle
 * focused from the keyboard and a focused field show the same light teal, and a press, a drag or a
 * tap on a handle keeps antd's colour. Focus is always reached with the Tab key, so
 * `:focus-visible` applies.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  DARK_HALO,
  DARK_RING,
  ERROR_BORDER,
  LIGHT_RING,
  PRESS_HALO,
  PRESS_RING,
  REST_BORDER,
  contrastRatio,
  expectBelowHeader,
  expectNoRing,
  expectOnlyRing,
  fieldLook,
  handleLook,
  note,
  ringsOnPage,
  tabTo,
  tabWithin,
  toHex,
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

  test("a tap on the opacity handle keeps antd's ring", async ({ page }) => {
    await mockBackend(page);
    await page.goto(`/studies/${STUDY_ID}`);
    const handle = page.getByRole('slider', { name: OPACITY });
    await expect(handle).toBeVisible();
    await handle.tap();
    await expectHandle(handle, { ring: PRESS_RING, halo: PRESS_HALO });
    await expectNoRing(page);
  });
});

const OPACITY = 'Heatmap opacity';

/** The slider handle's ring and halo, polled because antd eases them in over 0.2 s. */
async function expectHandle(
  handle: Locator,
  { ring, halo, size }: { ring: string; halo: string; size?: number },
) {
  await expect
    .poll(async () => {
      const look = await handleLook(handle);
      return { ring: look.ring, halo: look.halo, haloWidth: look.haloWidth, size: look.size };
    })
    .toEqual({ ring, halo, haloWidth: 6, size: size ?? 12 });
  return handleLook(handle);
}

const model = (page: Page) => page.getByRole('combobox', { name: 'Model', exact: true });
const wrapperOf = (page: Page, field: Locator) =>
  page.locator('.ant-select, .ant-input-number, .ant-input-affix-wrapper', { has: field }).first();

test('the layer opacity handle shows the light teal ring by keyboard', async ({ page }) => {
  await openViewer(page);
  const handle = page.getByRole('slider', { name: OPACITY });
  await tabTo(page, handle);
  const look = await expectHandle(handle, { ring: DARK_RING, halo: DARK_HALO });
  expect(look.ringWidth).toBe(2.5);
  expect(look.surface).toBe('#0d1620');
  expect(look.contrastSurface).toBeGreaterThanOrEqual(3);
  expect(look.contrastFill).toBeGreaterThanOrEqual(3);
  expect(look.clippedBy, 'nothing cuts the ring').toBeNull();
  await expect(page.locator('.ant-tooltip:not(.ant-tooltip-hidden)')).toContainText('%');
  test.info().annotations.push({
    type: 'ring',
    description: `handle: ${look.ringWidth}px ${look.ring}, halo ${look.haloWidth}px ${look.halo}, ${look.contrastSurface.toFixed(2)}:1 on ${look.surface}, ${look.contrastFill.toFixed(2)}:1 on the fill`,
  });

  const before = Number(await handle.getAttribute('aria-valuenow'));
  await page.keyboard.press('ArrowRight');
  await expect(handle).toHaveAttribute('aria-valuenow', String(Number((before + 0.05).toFixed(2))));
  await expect(handle).toBeFocused();
  await expectHandle(handle, { ring: DARK_RING, halo: DARK_HALO });
  await page.keyboard.press('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', String(before));
  await expectHandle(handle, { ring: DARK_RING, halo: DARK_HALO });
  await expectNoRing(page);
});

test("hover, press and drag on a handle keep antd's ring", async ({ page }) => {
  await openViewer(page);
  const handle = page.getByRole('slider', { name: OPACITY });
  await handle.hover();
  await expectHandle(handle, { ring: PRESS_RING, halo: PRESS_HALO });
  const before = await handle.getAttribute('aria-valuenow');
  await page.mouse.down();
  await expectHandle(handle, { ring: PRESS_RING, halo: PRESS_HALO });
  const box = await handle.boundingBox();
  if (!box) throw new Error('the handle has no size');
  await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2, { steps: 5 });
  await expect(handle).not.toHaveAttribute('aria-valuenow', before ?? '');
  await expectHandle(handle, { ring: PRESS_RING, halo: PRESS_HALO });
  await page.mouse.up();
  await expectHandle(handle, { ring: PRESS_RING, halo: PRESS_HALO });
  await expectNoRing(page);
});

test('a key after a press on the handle shows the light teal ring', async ({ page }) => {
  await openViewer(page);
  const handle = page.getByRole('slider', { name: OPACITY });
  await handle.click();
  const before = await handle.getAttribute('aria-valuenow');
  await page.keyboard.press('ArrowLeft');
  await expect(handle).not.toHaveAttribute('aria-valuenow', before ?? '');
  await expectHandle(handle, { ring: DARK_RING, halo: DARK_HALO });
});

test("a press on the rail keeps antd's ring", async ({ page }) => {
  await openViewer(page);
  const handle = page.getByRole('slider', { name: OPACITY });
  const before = await handle.getAttribute('aria-valuenow');
  const rail = page.locator('.viewer-toolbar .ant-slider-rail');
  const box = await rail.boundingBox();
  if (!box) throw new Error('the rail has no size');
  await page.mouse.click(box.x + box.width / 4, box.y + box.height / 2);
  await expect(handle).not.toHaveAttribute('aria-valuenow', before ?? '');
  await expect(handle).toBeFocused();
  await expectHandle(handle, { ring: PRESS_RING, halo: PRESS_HALO });
  await expectNoRing(page);
});

test('the model list shows the light teal border, open and closed', async ({ page }) => {
  await openViewer(page);
  const field = model(page);
  const box = wrapperOf(page, field);
  const border = (colour: string) =>
    expect.poll(async () => (await fieldLook(box)).colour).toBe(colour);

  await tabTo(page, field);
  await border(DARK_RING);
  const look = await fieldLook(box);
  expect(look.width).toBe('1px');
  expect(contrastRatio(toHex(look.colour), '#0d1620')).toBeGreaterThanOrEqual(3);
  await expectNoRing(page);
  await page.keyboard.press('ArrowDown');
  await expect(box).toHaveClass(/ant-select-open/);
  await border(DARK_RING);
  await page.keyboard.press('Escape');
  await expect(box).not.toHaveClass(/ant-select-open/);
  await expect(field).toBeFocused();
  await border(DARK_RING);
  await page.keyboard.press('Shift+Tab');
  await border(REST_BORDER);

  await box.click();
  await border(DARK_RING);
  await page.keyboard.press('Escape');
});

test('the threshold field shows the light teal border by keyboard', async ({ page }) => {
  await openViewer(page);
  const field = page.locator('#ai-threshold');
  const box = wrapperOf(page, field);
  const border = (colour: string) =>
    expect.poll(async () => (await fieldLook(box)).colour).toBe(colour);

  await tabTo(page, field);
  await border(DARK_RING);
  expect((await fieldLook(box)).width).toBe('1px');
  const before = Number(await field.inputValue());
  await page.keyboard.press('ArrowUp');
  await expect(field).toHaveValue((before + 0.05).toFixed(2));
  await border(DARK_RING);
  await expectNoRing(page);
  await page.keyboard.press('Shift+Tab');
  await border(REST_BORDER);
});

test("the header's language list shows the border, and its list is dark", async ({ page }) => {
  await openViewer(page);
  const field = page.getByRole('combobox', { name: 'Language' });
  const box = wrapperOf(page, field);
  await tabTo(page, field);
  await expect.poll(async () => (await fieldLook(box)).colour).toBe(DARK_RING);
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.lang-select__list')).toHaveClass(/viewer-theme/);
  await page.keyboard.press('Escape');
});

test('in the review dialog the fields show the border, and an emptied label keeps the error colour', async ({
  page,
}) => {
  await openViewer(page);
  await tabTo(page, page.getByRole('button', { name: 'Edit Pleural thickening' }));
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveClass(/ant-zoom-/);
  const label = page.getByRole('textbox', { name: /Corrected label/ });
  const labelBox = dialog.locator('.ant-input-affix-wrapper', { has: label });
  await expect(label).toBeFocused();
  await expect.poll(async () => (await fieldLook(labelBox)).colour).toBe(DARK_RING);
  const look = await fieldLook(labelBox);
  expect(contrastRatio(toHex(look.colour), '#142231')).toBeGreaterThanOrEqual(3);
  expect(contrastRatio(toHex(look.colour), '#0d1620')).toBeGreaterThanOrEqual(3);

  const note = page.getByRole('textbox', { name: 'Note' });
  const noteBox = dialog.locator('.ant-input-affix-wrapper, .ant-input-textarea-affix-wrapper', {
    has: note,
  });
  await tabWithin(page, note);
  await expect.poll(async () => (await fieldLook(noteBox.first())).colour).toBe(DARK_RING);
  await page.keyboard.type('x');
  await expect.poll(async () => (await fieldLook(noteBox.first())).colour).toBe(DARK_RING);
  await page.keyboard.press('Shift+Tab');
  await expect(label).toBeFocused();

  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await expect(labelBox).toHaveClass(/ant-input-status-error/);
  await expect.poll(async () => (await fieldLook(labelBox)).colour).toBe(ERROR_BORDER);
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Enter a label')).toBeVisible();
  await expect(label).toBeFocused();
  await expect.poll(async () => (await fieldLook(labelBox)).colour).toBe(ERROR_BORDER);
  await expectNoRing(page);
  await page.keyboard.press('Escape');
});

test('a field on a light page keeps its focus border', async ({ page }) => {
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/')) return route.fallback();
    return route.fulfill({ status: 404, json: { status: 404 } });
  });
  await page.addInitScript(() => localStorage.setItem('medimg.lang', 'en'));
  await page.goto('/login');
  const field = page.getByRole('textbox', { name: 'Username' });
  await expect(field).toBeVisible();
  await tabTo(page, field);
  const box = page.locator('.ant-input-affix-wrapper', { has: field });
  await expect.poll(async () => (await fieldLook(box)).colour).toBe(LIGHT_RING);
  const look = await fieldLook(box);
  expect({ colour: look.colour, width: look.width, outline: look.outline }).toEqual({
    colour: LIGHT_RING,
    width: '1px',
    outline: 'none',
  });
  await expect
    .poll(async () => (await fieldLook(box)).shadow)
    .toBe('rgba(2, 68, 62, 0.3) 0px 0px 0px 2px');
  await expectNoRing(page);
});

test.describe('forced colours', () => {
  test('a focused slider handle and focused fields still show their focus', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await openViewer(page);
    const highlight = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.cssText = 'border: 1px solid Highlight; outline: 1px solid Highlight;';
      document.body.append(probe);
      const style = getComputedStyle(probe);
      const colour = style.borderTopColor;
      const outline = style.outlineColor;
      probe.remove();
      return { colour, outline };
    });
    expect(highlight.colour).toBe(highlight.outline);
    for (const target of [model(page), page.locator('#ai-threshold')]) {
      const box = wrapperOf(page, target);
      const rest = (await fieldLook(box)).colour;
      await tabTo(page, target);
      await expect.poll(async () => (await fieldLook(box)).colour).not.toBe(rest);
      await expect.poll(async () => (await fieldLook(box)).colour).toBe(highlight.colour);
    }
    const handle = page.getByRole('slider', { name: OPACITY });
    await tabTo(page, handle);
    await expect
      .poll(async () =>
        handle.evaluate((el) => {
          const after = getComputedStyle(el, '::after');
          return `${after.outlineStyle} ${after.outlineWidth} ${after.outlineColor}`;
        }),
      )
      .toBe(`solid 2px ${highlight.outline}`);
  });

  test("the viewer's fields show the outline beside their border", async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await openViewer(page);
    const highlight = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.cssText = 'border: 1px solid Highlight; outline: 1px solid Highlight;';
      document.body.append(probe);
      const colour = getComputedStyle(probe).outlineColor;
      probe.remove();
      return colour;
    });
    for (const target of [model(page), page.locator('#ai-threshold')]) {
      const box = wrapperOf(page, target);
      await tabTo(page, target);
      await expect
        .poll(async () => (await ringsOnPage(page)).map((r) => `${r.width} ${r.colour}`))
        .toEqual([`2px ${highlight}`]);
      const ring = await expectOnlyRing(page, { colour: highlight, offset: '1px', around: true });
      expect(ring.clippedBy, 'the ring is not cut off').toBeNull();
      expect((await fieldLook(box)).colour).toBe(highlight);
    }
  });
});
