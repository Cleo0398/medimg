/**
 * Real-browser layout check of the AI input warning on an X-ray at 1440 x 900 (production build,
 * mocked API and storage). The longest copy (Vietnamese) with NOT_CHEST_XRAY + LOW_RESOLUTION must
 * still leave the box and the first findings row in view, the box must have no way to close it,
 * and a heatmap toggle must not move it.
 */
import { expect, test, type Page } from '@playwright/test';
import { syntheticChestXray } from './fixtures/png';

test.use({ viewport: { width: 1440, height: 900 } });

const PATIENT_ID = '41414141-4141-4141-8141-414141414141';
const STUDY_ID = '42424242-4242-4242-8242-424242424242';
const SERIES_ID = '43434343-4343-4343-8343-434343434343';
const JOB_ID = '44444444-4444-4444-8444-444444444444';
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const SIZE = 512;

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

type Json = Record<string, unknown>;

const finding = (id: string, label: string, confidence: number): Json => ({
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

async function mockBackend(page: Page, lang: 'en' | 'vi') {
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
  const findings = [
    finding('f1', 'Cardiomegaly', 0.87),
    finding('f2', 'Effusion', 0.62),
    finding('f3', 'Atelectasis', 0.31),
  ];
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
    inputCheck: {
      status: 'WARNING',
      reasons: [
        // Out of order on purpose: the box lists NOT_CHEST_XRAY first.
        { code: 'LOW_RESOLUTION', width: 200, height: 180 },
        { code: 'NOT_CHEST_XRAY', width: null, height: null },
      ],
      version: '1',
    },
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
    [`GET /api/v1/patients/${PATIENT_ID}`]: {
      id: PATIENT_ID,
      code: 'CASE-E2E',
      birthYear: 1970,
      sex: 'M',
      note: null,
      studyCount: 1,
      createdAt: '2026-11-25T08:00:00Z',
      sample: null,
      latestStudy: null,
      lastAiRun: null,
    },
    'GET /api/v1/models': [
      {
        id: 'm1',
        code: 'cxr-multilabel',
        version: '0.1.0-xrv',
        name: 'Chest X-ray multilabel',
        task: 'CLASSIFICATION_2D',
        labels: ['Cardiomegaly', 'Effusion', 'Atelectasis'],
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

  await page.addInitScript(
    ([u, language]) => {
      localStorage.setItem('medimg.lang', String(language));
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
      );
    },
    [user, lang] as const,
  );
}

const COPY = {
  en: {
    title: 'This image may not be a chest X-ray',
    notChest: 'It does not look like a chest X-ray.',
    small: 'It is small (200 × 180 px); chest X-rays are usually at least 256 px on each side.',
    tag: 'Image warning',
  },
  vi: {
    title: 'Ảnh này có thể không phải X-quang ngực',
    notChest: 'Ảnh trông không giống phim X-quang ngực.',
    small: 'Ảnh nhỏ (200 × 180 px); ảnh X-quang ngực thường có mỗi cạnh từ 256 px trở lên.',
    tag: 'Cảnh báo ảnh',
  },
} as const;

for (const lang of ['vi', 'en'] as const) {
  test(`the input warning stays in view above the findings at 1440x900 (${lang})`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await mockBackend(page, lang);
    await page.goto(`/studies/${STUDY_ID}`);

    const copy = COPY[lang];
    const notice = page.getByTestId('input-check-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(copy.title);
    await expect(notice).toContainText(copy.notChest);
    await expect(notice).toContainText(copy.small);
    // The "not a chest X-ray" reason comes before the resolution reason, whatever the API order.
    const bullets = notice.locator('li');
    await expect(bullets).toHaveCount(2);
    await expect(bullets.nth(0)).toContainText(copy.notChest);
    await expect(bullets.nth(1)).toContainText(copy.small);

    // Visible without scrolling: in the viewport, box bottom above y 700, first row in view.
    await expect(notice).toBeInViewport({ ratio: 1 });
    const box = await notice.boundingBox();
    if (!box) throw new Error('warning box not laid out');
    expect(box.y + box.height).toBeLessThan(700);
    const firstRow = page.locator('.finding-toggle').first();
    await expect(firstRow).toBeInViewport({ ratio: 1 });
    const rowBox = await firstRow.boundingBox();
    if (!rowBox) throw new Error('first findings row not laid out');
    expect(rowBox.y).toBeGreaterThanOrEqual(box.y + box.height);

    // It cannot be closed: no close icon and no control inside it.
    await expect(notice.locator('.ant-alert-close-icon')).toHaveCount(0);
    await expect(notice.getByRole('button')).toHaveCount(0);

    // The run history carries the tag next to the status.
    await expect(page.locator('.run-history__warn-tag')).toHaveText(copy.tag);

    // A heatmap toggle redraws the image only: the box stays put and in view.
    await expect(firstRow).toHaveAttribute('aria-pressed', 'false');
    await firstRow.click();
    await expect(firstRow).toHaveAttribute('aria-pressed', 'true');
    await expect(notice).toBeInViewport({ ratio: 1 });
    expect(await notice.boundingBox()).toEqual(box);
    await expect(firstRow).toBeInViewport({ ratio: 1 });

    expect(errors).toEqual([]);
  });
}
