/**
 * Real-browser layout check at 320 x 720 (production build, mocked API and storage): no sideways
 * scroll, a header that fits, findings that stack and cut a very long label, tool switches that
 * keep their names, and a case page whose study card stacks. Both languages, because the
 * Vietnamese copy is the longest.
 */
import { expect, test, type Page } from '@playwright/test';
import { syntheticChestXray } from './fixtures/png';
import { DIMS, generateSyntheticStudy, SPACING } from './fixtures/synthetic';

test.use({ viewport: { width: 320, height: 720 } });

const PATIENT_ID = '51515151-5151-4151-8151-515151515151';
const STUDY_ID = '52525252-5252-4252-8252-525252525252';
const SERIES_ID = '53535353-5353-4353-8353-535353535353';
const JOB_ID = '54545454-5454-4454-8454-545454545454';
const CT_STUDY_ID = '55555555-5555-4555-8555-555555555555';
const CT_SERIES_ID = '56565656-5656-4656-8656-565656565656';
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const SIZE = 512;
/** One word of 40 characters, no space: the layout has to cut it. */
const LONG_WORD = 'Cardiomegaly'.repeat(4).slice(0, 40);

const user = {
  id: 'u1',
  username: 'doctor',
  fullName: 'Dr. Demo Nguyen Van An',
  roles: ['DOCTOR'],
};

type Json = Record<string, unknown>;
type Lang = 'en' | 'vi';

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

const patient = {
  id: PATIENT_ID,
  code: 'CASE-E2E',
  birthYear: 1970,
  sex: 'M',
  note: null,
  studyCount: 1,
  createdAt: '2026-11-25T08:00:00Z',
  sample: null,
};

const COPY = {
  en: { account: 'Account menu', logout: 'Log out', help: 'About the score', cross: /Crosshairs$/ },
  vi: { account: 'Menu tài khoản', logout: 'Đăng xuất', help: 'Về điểm số', cross: /Thước ngắm$/ },
} as const;

/** Serves `api` for /api/ paths and `files` for signed /medimg/ paths; the rest is not mocked. */
async function serve(
  page: Page,
  lang: Lang,
  api: Record<string, unknown>,
  files: Map<string, Buffer>,
) {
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
      localStorage.setItem('medimg.lang', String(language));
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
      );
    },
    [user, lang] as const,
  );
}

const authApi = {
  'POST /api/v1/auth/refresh': {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresIn: 900,
    user,
  },
  'GET /api/v1/me': user,
};

async function mockXray(page: Page, lang: Lang) {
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
    finding('f2', 'Enlarged Cardiomediastinum', 0.31),
    finding('f3', LONG_WORD, 0.2),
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
    inputCheck: null,
  };
  await serve(
    page,
    lang,
    {
      ...authApi,
      [`GET /api/v1/studies/${STUDY_ID}`]: study,
      [`GET /api/v1/studies/${STUDY_ID}/predictions`]: [prediction],
      [`GET /api/v1/predictions/${JOB_ID}`]: prediction,
      [`GET /api/v1/studies/${STUDY_ID}/findings`]: findings,
      [`GET /api/v1/studies/${STUDY_ID}/annotations`]: [],
      [`GET /api/v1/studies/${STUDY_ID}/reports`]: [],
      [`GET /api/v1/patients/${PATIENT_ID}`]: patient,
      [`GET /api/v1/patients/${PATIENT_ID}/studies`]: [study],
      'GET /api/v1/models': [
        {
          id: 'm1',
          code: 'cxr-multilabel',
          version: '0.1.0-xrv',
          name: 'Chest X-ray multilabel',
          task: 'CLASSIFICATION_2D',
          labels: ['Cardiomegaly', 'Enlarged Cardiomediastinum', LONG_WORD],
        },
      ],
    },
    files,
  );
}

async function mockCt(page: Page, lang: Lang) {
  const synthetic = generateSyntheticStudy();
  const base = `/medimg/studies/${CT_STUDY_ID}/series/${CT_SERIES_ID}`;
  const files = new Map<string, Buffer>([[`${base}/volume.nii.gz`, synthetic.volume]]);
  const study = {
    id: CT_STUDY_ID,
    patientId: PATIENT_ID,
    inputType: 'NIFTI',
    modality: 'CT',
    bodyPart: 'ABDOMEN',
    createdAt: '2026-11-25T08:00:00Z',
    series: [
      {
        id: CT_SERIES_ID,
        modality: 'CT',
        rows: DIMS[1],
        cols: DIMS[0],
        numImages: DIMS[2],
        imageUrl: null,
        thumbnailUrl: null,
        volumeUrl: `${base}/volume.nii.gz?${SIGNED}`,
        dims: DIMS,
        spacing: SPACING,
      },
    ],
  };
  await serve(
    page,
    lang,
    {
      ...authApi,
      [`GET /api/v1/studies/${CT_STUDY_ID}`]: study,
      [`GET /api/v1/studies/${CT_STUDY_ID}/predictions`]: [],
      [`GET /api/v1/studies/${CT_STUDY_ID}/findings`]: [],
      [`GET /api/v1/studies/${CT_STUDY_ID}/annotations`]: [],
      [`GET /api/v1/studies/${CT_STUDY_ID}/reports`]: [],
      'GET /api/v1/models': [],
    },
    files,
  );
}

async function expectNoSidewaysScroll(page: Page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(fits).toBe(true);
}

for (const lang of ['en', 'vi'] as const) {
  const copy = COPY[lang];

  test(`the findings stack, cut a long label and keep the score help (${lang})`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await mockXray(page, lang);
    await page.goto(`/studies/${STUDY_ID}`);

    const table = page.locator('.stack-table');
    await expect(table.locator('.finding-label').first()).toBeVisible();
    await expectNoSidewaysScroll(page);

    // No label cell is wider than its box; only the 40-character word is cut.
    const cells = table.locator('tbody tr:not(.ant-table-placeholder) > td:first-child');
    await expect(cells).toHaveCount(3);
    for (const cell of await cells.all()) {
      expect(await cell.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    const long = table.locator('.finding-label', { hasText: LONG_WORD });
    expect(await long.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    // One line: the word is cut with an ellipsis, not broken over several lines.
    expect(await long.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(30);
    const row = await table.locator('tbody tr').first().boundingBox();
    const box = await table.boundingBox();
    if (!row || !box) throw new Error('table not laid out');
    expect(row.width).toBeGreaterThanOrEqual(box.width - 2);
    await long.hover();
    await expect(page.getByRole('tooltip')).toContainText(LONG_WORD);

    // The score help stays on screen and in the tab order.
    const help = page.getByRole('img', { name: copy.help });
    await expect(help).toBeVisible();
    await help.focus();
    await expect(help).toBeFocused();

    expect(errors).toEqual([]);
  });

  test(`the header fits in the viewport (${lang})`, async ({ page }) => {
    await mockXray(page, lang);
    await page.goto(`/studies/${STUDY_ID}`);

    await expect(page.getByRole('button', { name: copy.account })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: copy.logout })).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.app-header .ant-segmented')).toBeInViewport({ ratio: 1 });
    const tagline = await page.locator('.app-header__tagline').boundingBox();
    if (!tagline) throw new Error('tagline not laid out');
    expect(tagline.height).toBeLessThanOrEqual(24);
    await expectNoSidewaysScroll(page);
  });

  test(`the CT viewer keeps its tool switch and no sideways scroll (${lang})`, async ({ page }) => {
    await mockCt(page, lang);
    await page.goto(`/studies/${CT_STUDY_ID}`);

    await expect(page.getByRole('radio', { name: copy.cross })).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test(`the case page stacks the study card (${lang})`, async ({ page }) => {
    await mockXray(page, lang);
    await page.goto(`/cases/${PATIENT_ID}`);

    await expect(page.locator('.study-card__body')).toBeVisible();
    await expectNoSidewaysScroll(page);
    const media = await page.locator('.study-card__media').boundingBox();
    const meta = await page.locator('.study-card__meta').boundingBox();
    if (!media || !meta) throw new Error('study card not laid out');
    expect(meta.y).toBeGreaterThanOrEqual(media.y + media.height - 1);
  });
}
