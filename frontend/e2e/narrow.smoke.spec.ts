/**
 * Real-browser layout check at 320 x 720 (production build, mocked API and storage): no sideways
 * scroll, a header that fits, findings that stack and cut a very long label, tool switches that
 * keep their names, and a case page whose study card stacks. All four languages: Vietnamese has
 * the longest words, Japanese and Korean the tallest glyphs and their own line breaking.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { syntheticChestXray } from './fixtures/png';
import {
  DATE_PATTERN,
  isCjk,
  LANGS,
  MESSAGES,
  RUN_TIME_PATTERN,
  splitMatches,
  splitWords,
  TIME_PATTERN,
  type Lang,
} from './fixtures/languages';
import { dashboardBody } from './fixtures/dashboard';
import { expectMenuClosed, expectMenuOpen } from './fixtures/phoneMenu';
import { DIMS, generateSyntheticStudy, LABELS, SPACING } from './fixtures/synthetic';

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
  latestStudy: null,
  lastAiRun: null,
};

const copyOf = (lang: 'ja' | 'ko') => ({
  account: MESSAGES[lang].header.account,
  logout: MESSAGES[lang].header.logout,
  help: MESSAGES[lang].ai.scoreHelpLabel,
  cross: new RegExp(`${MESSAGES[lang].viewer.mpr.crosshairs}$`),
});

const COPY = {
  en: { account: 'Account menu', logout: 'Log out', help: 'About the score', cross: /Crosshairs$/ },
  vi: { account: 'Menu tài khoản', logout: 'Đăng xuất', help: 'Về điểm số', cross: /Tâm ngắm$/ },
  ja: copyOf('ja'),
  ko: copyOf('ko'),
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
    inferenceMs: 3_599_000,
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

const CT_JOB_ID = '57575757-5757-4757-8757-575757575757';
/** A finished run on another series: the AI tab lists it with the plain structures table. */
const CT_OTHER_JOB_ID = '58585858-5858-4858-8858-585858585858';
/** One word with no space and no known translation, so the table has to cut it. */
const LONG_STRUCTURE = 'Unnamedstructurewithaverylongsinglename';

async function mockCt(page: Page, lang: Lang) {
  const synthetic = generateSyntheticStudy();
  const base = `/medimg/studies/${CT_STUDY_ID}/series/${CT_SERIES_ID}`;
  const files = new Map<string, Buffer>([
    [`${base}/volume.nii.gz`, synthetic.volume],
    [`/medimg/predictions/${CT_JOB_ID}/1/segmentation.nii.gz`, synthetic.segmentation],
    ...synthetic.structures.map(
      (st) => [`/medimg/predictions/${CT_JOB_ID}/1/meshes/${st.label}.glb`, st.glb] as const,
    ),
  ]);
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
  const run = (jobId: string, seriesId: string, structures: typeof synthetic.structures) => ({
    jobId,
    studyId: CT_STUDY_ID,
    seriesId,
    status: 'DONE',
    progress: 100,
    attempt: 1,
    model: { code: 'ct-totalseg', version: '2.18.0-fast' },
    inferenceMs: 61_000,
    error: null,
    queuedAt: '2026-11-25T08:10:00Z',
    finishedAt: '2026-11-25T08:11:01Z',
    params: {},
    findings: structures.map((st, n) => ({
      ...finding(`c${n}`, st.label, 0),
      confidence: null,
      volumeMl: st.volumeMl,
    })),
    artifacts: {
      heatmaps: {},
      segmentation: `/medimg/predictions/${jobId}/1/segmentation.nii.gz?${SIGNED}`,
      meshes: structures.map((st) => ({
        label: st.label,
        color: st.color,
        url: `/medimg/predictions/${jobId}/1/meshes/${st.label}.glb?${SIGNED}`,
        triangles: 12,
        volumeMl: st.volumeMl,
        centroid: st.centroid,
      })),
    },
    inputCheck: null,
  });
  const drawn = run(CT_JOB_ID, CT_SERIES_ID, synthetic.structures);
  const [first] = synthetic.structures;
  if (!first) throw new Error('fixture without structures');
  const other = run(CT_OTHER_JOB_ID, 'other-series', [{ ...first, label: LONG_STRUCTURE }]);
  await serve(
    page,
    lang,
    {
      ...authApi,
      [`GET /api/v1/studies/${CT_STUDY_ID}`]: study,
      [`GET /api/v1/studies/${CT_STUDY_ID}/predictions`]: [drawn, other],
      [`GET /api/v1/predictions/${CT_JOB_ID}`]: drawn,
      [`GET /api/v1/predictions/${CT_OTHER_JOB_ID}`]: other,
      [`GET /api/v1/studies/${CT_STUDY_ID}/findings`]: [],
      [`GET /api/v1/studies/${CT_STUDY_ID}/annotations`]: [],
      [`GET /api/v1/studies/${CT_STUDY_ID}/reports`]: [],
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
    },
    files,
  );
}

/** Every date and every time under `scope` stands on one line; a break may fall between them. */
async function expectDatesWhole(page: Page, scope = 'body') {
  for (const pattern of [DATE_PATTERN, TIME_PATTERN]) {
    await expect
      .poll(() => page.locator(scope).first().evaluate(splitMatches, pattern), {
        message: `${pattern[0]} in ${scope}`,
      })
      .toEqual([]);
  }
}

async function expectNoSidewaysScroll(page: Page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(fits).toBe(true);
}

/** No Korean word on the page is cut across two lines. */
async function expectNoSplitWords(page: Page, scope = 'body') {
  expect(await page.locator(scope).evaluate(splitWords)).toEqual([]);
}

for (const lang of LANGS) {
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
    if (lang === 'ko') await expectNoSplitWords(page);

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

    // The heatmap toggle keeps a touch target of at least 24 px.
    const toggle = await page.locator('.finding-toggle').first().boundingBox();
    expect(toggle?.height ?? 0).toBeGreaterThanOrEqual(24);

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
    const account = await page.getByRole('button', { name: copy.account }).boundingBox();
    expect(account?.width ?? 0).toBeGreaterThanOrEqual(120);
    await expect(page.getByRole('button', { name: copy.logout })).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.app-header .lang-select')).toBeInViewport({ ratio: 1 });
    const tagline = await page.locator('.app-header__tagline').boundingBox();
    if (!tagline) throw new Error('tagline not laid out');
    expect(tagline.height).toBeLessThanOrEqual(24);
    await expectNoSidewaysScroll(page);
  });

  test(`the CT viewer and its structure list fit at 320 px (${lang})`, async ({ page }) => {
    await mockCt(page, lang);
    await page.goto(`/studies/${CT_STUDY_ID}`);

    // The radio input is always hidden; the visible part is its segmented item.
    await expect(
      page.locator('label.ant-segmented-item', {
        has: page.getByRole('radio', { name: copy.cross }),
      }),
    ).toBeVisible();
    // Loaded: the crosshair readout prints its LPS position.
    await expect(page.getByTestId('mpr-crosshair')).toContainText(/LPS/, { timeout: 60_000 });
    await expectNoSidewaysScroll(page);

    // Both tabs stay in the bar, none is folded into the overflow menu.
    const tablist = page.locator('.volume-tabs > .ant-tabs-nav');
    await expect(tablist.getByRole('tab', { name: 'MPR' })).toBeVisible();
    await expect(tablist.getByRole('tab', { name: '3D' })).toBeVisible();
    await expect(tablist.locator('.ant-tabs-nav-operations')).toHaveClass(
      /ant-tabs-nav-operations-hidden/,
    );

    // The views keep a usable height.
    const viewports = page.locator('.mpr-view__viewport');
    await expect(viewports).toHaveCount(3);
    for (const view of await viewports.all()) {
      const box = await view.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThan(100);
    }

    // The structure list: names fit their rows and take at most two lines.
    const labels = page.locator('.structure-row__label');
    await expect(labels.first()).toBeVisible();
    for (const label of await labels.all()) {
      const fit = await label.evaluate((el) => {
        const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 20;
        return {
          fits: el.scrollWidth <= el.clientWidth,
          lines: el.getBoundingClientRect().height / line,
        };
      });
      expect(fit.fits).toBe(true);
      expect(fit.lines).toBeLessThanOrEqual(2.2);
    }
  });

  // The name is Latin text, cut the same way in every language.
  if (!isCjk(lang)) {
    test(`the structures table cuts a long name at 320 px (${lang})`, async ({ page }) => {
      await mockCt(page, lang);
      await page.goto(`/studies/${CT_STUDY_ID}?job=${CT_OTHER_JOB_ID}`);

      const cell = page.locator('td.structures__name-col').first();
      await expect(cell).toContainText(LONG_STRUCTURE);
      for (const name of await page.locator('td.structures__name-col').all()) {
        expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
      await expectNoSidewaysScroll(page);

      // The long name is cut on one line, and the tooltip carries all of it.
      const text = page.locator('.stack-table .structure-name').first();
      expect(await text.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await text.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(30);
      await text.hover();
      await expect(page.getByRole('tooltip')).toContainText(LONG_STRUCTURE);
    });
  }
}

/** A region that scrolls sideways is a keyboard stop, and one that fits is not. */
async function expectStopExactlyWhenScrolling(region: Locator, message: string) {
  await expect
    .poll(
      () =>
        region.evaluate(
          (el) => el.scrollWidth > el.clientWidth + 1 === (el.getAttribute('tabindex') === '0'),
        ),
      { message },
    )
    .toBe(true);
}

/** The study card, with its dates and the longest usual run time. */
for (const lang of LANGS) {
  test(`the case page stacks the study card (${lang})`, async ({ page }) => {
    await mockXray(page, lang);
    await page.goto(`/cases/${PATIENT_ID}`);

    await expect(page.locator('.study-card__body')).toBeVisible();
    await expectNoSidewaysScroll(page);
    const media = await page.locator('.study-card__media').boundingBox();
    const meta = await page.locator('.study-card__meta').boundingBox();
    if (!media || !meta) throw new Error('study card not laid out');
    expect(meta.y).toBeGreaterThanOrEqual(media.y + media.height - 1);
    // The five-column history scrolls inside its own region.
    const region = page.locator('.study-jobs');
    await expect(region).toBeVisible();
    await expect(region).toHaveAttribute('tabindex', '0');
    expect(await region.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expectDatesWhole(page);
    await expect.poll(() => region.evaluate(splitMatches, RUN_TIME_PATTERN)).toEqual([]);

    // Whatever the font, a tablet keeps the page itself from scrolling sideways, the history
    // scrolls at most inside its own box, and no run time is cut.
    await page.setViewportSize({ width: 768, height: 800 });
    await expectNoSidewaysScroll(page);
    await expect.poll(() => region.evaluate(splitMatches, RUN_TIME_PATTERN)).toEqual([]);
    // The box is a keyboard stop exactly when it scrolls, and the arrow key then moves it.
    await expectStopExactlyWhenScrolling(region, 'at 768 px');
    if (await region.evaluate((el) => el.scrollWidth > el.clientWidth + 1)) {
      await region.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    }

    // Rounding can make the table a pixel taller than its box: no scrollbar may appear for that.
    await expect(region).toHaveCSS('overflow-y', 'hidden');

    // On a wide screen the history does not scroll, so it is no keyboard stop.
    await page.setViewportSize({ width: 1280, height: 800 });
    // The side menu opens over 0.2 s: until it has its final width the history is wider than
    // it will be.
    await expect
      .poll(() => page.locator('.app-sider').evaluate((el) => el.getBoundingClientRect().width), {
        message: 'the side menu at 1280 px',
      })
      .toBe(208);
    await expect
      .poll(() => region.evaluate((el) => el.scrollWidth > el.clientWidth), {
        message: 'at 1280 px',
      })
      .toBe(false);
    await expectStopExactlyWhenScrolling(region, 'at 1280 px');
    await expectNoSidewaysScroll(page);
  });
}

for (const lang of ['en', 'vi', 'ko'] as const) {
  test(`the case page fits at 320 px without any AI history (${lang})`, async ({ page }) => {
    await mockXray(page, lang);
    // Registered last, so it wins over the mocked run list.
    await page.route(`**/api/v1/studies/${STUDY_ID}/predictions`, (route) =>
      route.fulfill({ json: [] }),
    );
    await page.goto(`/cases/${PATIENT_ID}`);

    await expect(page.locator('.study-card__body')).toBeVisible();
    await expectNoSidewaysScroll(page);
    if (lang === 'ko') await expectNoSplitWords(page);
  });
}

const OTHER_PATIENT_ID = '59595959-5959-4959-8959-595959595959';
const EMPTY_PATIENT_ID = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a';
const SEEDED_CODE = 'SAMPLE-CXR-00000045_000';
const SEEDED_PATIENT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const LONG_NOTE =
  'Dry cough for two weeks, no fever, no weight loss, follow-up chest film requested by the family doctor. ' +
  'Seen again after ten days with the same complaint; the family doctor asks for a second opinion on the ' +
  'left lower zone before any treatment is started.';

/** A page of cases: one with a picture, a CT without one, and one with no study. */
async function mockCases(page: Page, lang: Lang) {
  const thumb = `/medimg/studies/${STUDY_ID}/series/${SERIES_ID}/thumb.png`;
  const files = new Map<string, Buffer>([[thumb, syntheticChestXray(64)]]);
  const base = {
    birthYear: 1970,
    sex: 'M',
    studyCount: 1,
    createdAt: '2026-11-25T08:00:00Z',
    sample: null,
  };
  const content = [
    {
      ...base,
      id: PATIENT_ID,
      code: 'CASE-E2E',
      note: LONG_NOTE,
      latestStudy: { modality: 'DX', bodyPart: 'CHEST', thumbnailUrl: `${thumb}?${SIGNED}` },
      lastAiRun: { status: 'DONE', at: '2026-11-25T08:10:00Z' },
    },
    {
      ...base,
      id: OTHER_PATIENT_ID,
      code: 'CASE-CT',
      note: null,
      latestStudy: { modality: 'CT', bodyPart: 'ABDOMEN', thumbnailUrl: null },
      lastAiRun: { status: 'RUNNING', at: '2026-11-25T08:20:00Z' },
    },
    {
      ...base,
      id: EMPTY_PATIENT_ID,
      code: 'CASE-NONE',
      note: null,
      studyCount: 0,
      latestStudy: null,
      lastAiRun: null,
    },
    {
      ...base,
      id: SEEDED_PATIENT_ID,
      code: SEEDED_CODE,
      note: 'Chest film, frontal view',
      latestStudy: { modality: 'DX', bodyPart: 'CHEST', thumbnailUrl: null },
      lastAiRun: null,
    },
  ];
  await serve(
    page,
    lang,
    {
      ...authApi,
      'GET /api/v1/patients': {
        content,
        page: 0,
        size: 10,
        totalElements: content.length,
        totalPages: 1,
      },
    },
    files,
  );
}

const LABEL = {
  en: { birthYear: 'Birth year', lastAi: 'Last AI run' },
  vi: { birthYear: 'Năm sinh', lastAi: 'Lần chạy AI gần nhất' },
  ja: MESSAGES.ja.cases.columns,
  ko: MESSAGES.ko.cases.columns,
} as const;

/** The text on the tile of a case with no study, and the title of the note column. */
const NO_STUDIES = {
  en: 'No studies yet',
  vi: 'Chưa có ca chụp',
  ja: MESSAGES.ja.cases.noStudies,
  ko: MESSAGES.ko.cases.noStudies,
} as const;
const NOTE_HEADER = {
  en: 'Note',
  vi: 'Ghi chú',
  ja: MESSAGES.ja.cases.columns.note,
  ko: MESSAGES.ko.cases.columns.note,
} as const;

for (const lang of LANGS) {
  for (const width of [768, 320]) {
    test(`the cases list stacks one block per case at ${width} px (${lang})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await mockCases(page, lang);
      await page.goto('/cases');

      await expect(page.getByRole('link', { name: 'CASE-E2E' })).toBeVisible();
      await expectNoSidewaysScroll(page);

      const row = page.locator('.cases-table tbody tr').first();
      expect(await row.evaluate((el) => getComputedStyle(el).display)).toBe('grid');
      // The picture is 64 px and stays beside the values.
      const picture = row.locator('img');
      await expect(picture).toBeVisible();
      const box = await picture.boundingBox();
      expect(Math.round(box?.width ?? 0)).toBe(64);
      expect(Math.round(box?.height ?? 0)).toBe(64);
      // Each value starts with its column title, and the heading row is still in the table.
      const prefix = await row
        .locator('td[data-label]')
        .first()
        .evaluate((el) => getComputedStyle(el, '::before').content);
      expect(prefix).toContain(LABEL[lang].birthYear);
      expect(await page.getByRole('columnheader').count()).toBeGreaterThanOrEqual(8);
      // The note keeps at most two lines; the rest is cut.
      const clamp = row.locator('.cases-table__clamp');
      const clampStyle = await clamp.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          whiteSpace: style.whiteSpace,
          lines: style.getPropertyValue('-webkit-line-clamp'),
          lineHeight: parseFloat(style.lineHeight),
          height: el.clientHeight,
          cut: el.scrollHeight > el.clientHeight,
        };
      });
      expect(clampStyle.whiteSpace).toBe('normal');
      expect(clampStyle.lines).toBe('2');
      expect(clampStyle.height).toBeLessThanOrEqual(clampStyle.lineHeight * 2 + 1);
      expect(clampStyle.cut).toBe(true);
      // The tile of a CT and the text of a case with no study are in their own rows.
      await expect(page.getByRole('img', { name: 'CT ABDOMEN' })).toBeVisible();
      await expect(page.getByRole('img', { name: NO_STUDIES[lang] })).toBeVisible();
      await expectDatesWhole(page, '.cases-table');
      if (lang === 'ko' && width === 320) await expectNoSplitWords(page);
    });
  }

  test(`the cases list keeps its columns, and the note beside them, at 1280 px (${lang})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockCases(page, lang);
    await page.goto('/cases');

    await expect(page.getByRole('link', { name: 'CASE-E2E' })).toBeVisible();
    await expectNoSidewaysScroll(page);
    const row = page.locator('.cases-table tbody tr').first();
    expect(await row.evaluate((el) => getComputedStyle(el).display)).toBe('table-row');
    await expect(page.getByRole('columnheader', { name: NOTE_HEADER[lang] })).toBeVisible();
    const note = row.locator('.cases-table__clamp');
    expect(await note.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('ellipsis');
    expect(await note.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(note).toHaveAttribute('title', LONG_NOTE);
  });

  // The code is Latin text, drawn the same way in every language.
  if (!isCjk(lang)) {
    test(`the cases list shows a long seeded code in full at 1280 px (${lang})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await mockCases(page, lang);
      await page.goto('/cases');

      const link = page.getByRole('link', { name: SEEDED_CODE });
      await expect(link).toBeVisible();
      const shown = await link.evaluate((el) => {
        const cell = el.closest('td')!;
        return {
          text: (el as HTMLElement).innerText.replace(/\s+/g, ''),
          overflowX: el.scrollWidth - el.clientWidth,
          textOverflow: getComputedStyle(el).textOverflow,
          cellHeight: cell.clientHeight,
          linkHeight: el.getBoundingClientRect().height,
        };
      });
      expect(shown.text).toBe(SEEDED_CODE);
      expect(shown.overflowX).toBeLessThanOrEqual(0);
      expect(shown.textOverflow).not.toBe('ellipsis');
      expect(shown.cellHeight).toBeGreaterThanOrEqual(shown.linkHeight);
    });
  }
}

for (const lang of LANGS) {
  for (const width of [1100, 900]) {
    test(`the cases list fits at ${width} px with the note under the code (${lang})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await mockCases(page, lang);
      await page.goto('/cases');

      await expect(page.getByRole('link', { name: 'CASE-E2E' })).toBeVisible();
      await expectNoSidewaysScroll(page);
      await expectDatesWhole(page, '.cases-table');
      const row = page.locator('.cases-table tbody tr').first();
      expect(await row.evaluate((el) => getComputedStyle(el).display)).toBe('table-row');
      // The note stays on one line under the code.
      const note = row.locator('.cases-table__note');
      await expect(note).toBeVisible();
      expect((await note.boundingBox())?.height ?? 99).toBeLessThanOrEqual(24);
      const noteStyle = await note.evaluate((el) => ({
        textOverflow: getComputedStyle(el).textOverflow,
        cut: el.scrollWidth > el.clientWidth,
      }));
      expect(noteStyle.textOverflow).toBe('ellipsis');
      expect(noteStyle.cut).toBe(true);
      const table = await page.locator('.cases-table table').boundingBox();
      const last = await row.locator('td').last().boundingBox();
      expect((last?.x ?? 0) + (last?.width ?? 0)).toBeLessThanOrEqual(
        (table?.x ?? 0) + (table?.width ?? 0) + 1,
      );
    });
  }
}

/**
 * Japanese and Korean at 1280 px, with no allowance for the machine's fonts: a CJK glyph is one em
 * wide in every font, so a title or a tile that does not fit here is a copy that is too long.
 */
for (const lang of ['ja', 'ko'] as const) {
  test(`the cases list is not cut at 1280 px (${lang})`, async ({ page }) => {
    const columns = MESSAGES[lang].cases.columns;
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockCases(page, lang);
    await page.goto('/cases');
    await expect(page.getByRole('link', { name: 'CASE-E2E' })).toBeVisible();

    // Every column title is shown whole, the birth year and the last AI run among them.
    const headers = page.locator('.cases-table thead th');
    await expect(headers.first()).toBeVisible();
    const cut: string[] = [];
    for (const header of await headers.all()) {
      const whole = await header.evaluate(
        (el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight,
      );
      if (!whole) cut.push(await header.innerText());
    }
    expect(cut).toEqual([]);
    for (const title of [columns.birthYear, columns.lastAi]) {
      await expect(page.getByRole('columnheader', { name: title })).toBeVisible();
    }

    // Lines break by the rules of the language.
    const style = await page.evaluate(() => {
      const header = document.querySelector('.cases-table thead th');
      const cell = document.querySelector('.cases-table tbody td');
      const banner = document.querySelector('.demo-banner');
      if (!header || !cell || !banner) throw new Error('the page is not drawn');
      return {
        lineBreak: getComputedStyle(document.documentElement).lineBreak,
        headerWordBreak: getComputedStyle(header).wordBreak,
        cellWordBreak: getComputedStyle(cell).wordBreak,
        tracking: getComputedStyle(banner).letterSpacing,
        bannerLine: getComputedStyle(banner).lineHeight,
      };
    });
    if (lang === 'ja') expect(style.lineBreak).toBe('strict');
    if (lang === 'ko') {
      expect(style.headerWordBreak).toBe('keep-all');
      expect(style.cellWordBreak).toBe('keep-all');
      await expectNoSplitWords(page, '.cases-table thead');
    }
    expect(['0px', 'normal']).toContain(style.tracking);
    expect(Number.parseFloat(style.bannerLine) / 13).toBeGreaterThanOrEqual(1.34);

    // The tile of a case with no study shows its text, not its icon, on lines of 18 px.
    const tile = page.locator('.case-thumb--no-study');
    await expect(tile).toBeVisible();
    const shown = await tile.evaluate((el) => {
      const text = el.querySelector('span:not(.anticon)');
      if (!text) throw new Error('the tile has no text');
      return {
        text: text.textContent,
        lineHeight: getComputedStyle(el).lineHeight,
        textHeight: text.getBoundingClientRect().height,
        cutAcross: el.scrollWidth - el.clientWidth,
        cutDown: el.scrollHeight - el.clientHeight,
      };
    });
    expect(shown.text).toBe(MESSAGES[lang].cases.noStudies);
    expect(shown.lineHeight).toBe('18px');
    expect(shown.textHeight).toBeGreaterThan(0);
    expect(shown.textHeight).toBeLessThanOrEqual(2 * 18 + 1);
    expect(shown.cutAcross).toBeLessThanOrEqual(0);
    expect(shown.cutDown).toBeLessThanOrEqual(0);
  });
}

for (const lang of LANGS) {
  test(`the dashboard has no sideways scroll and its cards reflow from columns to one (${lang})`, async ({
    page,
  }) => {
    await serve(
      page,
      lang,
      { ...authApi, 'GET /api/v1/dashboard': dashboardBody(JOB_ID, STUDY_ID) },
      new Map(),
    );
    const columns: Record<number, number> = {};
    for (const width of [768, 576, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/dashboard');
      await expect(page.locator('.stat-card')).toHaveCount(5);
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        )
        .toBe(0);
      columns[width] = await page
        .locator('.stat-card')
        .evaluateAll(
          (cards) => new Set(cards.map((c) => Math.round(c.getBoundingClientRect().x))).size,
        );
      const right = await page
        .locator('.stat-card')
        .evaluateAll((cards) => Math.max(...cards.map((c) => c.getBoundingClientRect().right)));
      expect(right).toBeLessThanOrEqual(width);
      if (lang === 'ko' && width === 320) await expectNoSplitWords(page);
      if (width === 320) {
        // The times of the processing table keep each number with its unit.
        const processing = page.locator('.ant-card .ant-table-content').first();
        await expect.poll(() => processing.evaluate(splitMatches, RUN_TIME_PATTERN)).toEqual([]);
      }
      if (width === 576) {
        // Wide enough to wrap the cells, so the tables do not need their own scroll.
        const tables = page.locator('.ant-card .ant-table-content');
        await expect(tables).toHaveCount(2);
        for (const table of await tables.all()) {
          await expect.poll(() => table.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
        }
      }
    }
    expect(columns[768]).toBeGreaterThanOrEqual(2);
    expect(columns[576]).toBe(2);
    expect(columns[320]).toBe(1);
  });
}

const MONTH_HEADING = {
  ja: /\d{4}年\s*\d{1,2}月/,
  ko: /\d{4}년\s*\d{1,2}월/,
} as const;

for (const lang of ['ja', 'ko'] as const) {
  test(`the date picker of the dashboard names the month in the language (${lang})`, async ({
    page,
  }) => {
    await serve(
      page,
      lang,
      { ...authApi, 'GET /api/v1/dashboard': dashboardBody(JOB_ID, STUDY_ID) },
      new Map(),
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/dashboard');
    await expect(page.locator('.stat-card')).toHaveCount(5);
    await page.getByText(MESSAGES[lang].dashboard.range.custom, { exact: true }).click();
    await page.getByRole('textbox').first().click();
    await expect(
      page.locator('.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)'),
    ).toBeVisible();
    await expect(page.locator('.ant-picker-header-view').first()).toHaveText(MONTH_HEADING[lang]);
  });
}

test('the sign-in page keeps Korean words whole at 320 px', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('medimg.lang', 'ko'));
  await page.goto('/login');

  await expect(page.getByRole('button', { name: MESSAGES.ko.auth.submit })).toBeVisible();
  await expectNoSidewaysScroll(page);
  await expectNoSplitWords(page);
});

test('the new report page keeps Korean words whole at 320 px', async ({ page }) => {
  await mockXray(page, 'ko');
  await page.goto(`/studies/${STUDY_ID}/report`);

  await expect(page.getByText(MESSAGES.ko.reports.languageNote)).toBeVisible();
  await expectNoSidewaysScroll(page);
  await expectNoSplitWords(page);
});

const PHONE_WIDTHS = [320, 375, 768] as const;

/** Each page the phone menu replaces the side column on, opened and drawn. */
const PHONE_PAGES = {
  dashboard: async (page: Page, lang: Lang) => {
    await serve(
      page,
      lang,
      { ...authApi, 'GET /api/v1/dashboard': dashboardBody(JOB_ID, STUDY_ID) },
      new Map(),
    );
    await page.goto('/dashboard');
    await expect(page.locator('.stat-card')).toHaveCount(5);
  },
  'the cases list': async (page: Page, lang: Lang) => {
    await mockCases(page, lang);
    await page.goto('/cases');
    await expect(page.getByRole('link', { name: 'CASE-E2E' })).toBeVisible();
  },
  'a case page': async (page: Page, lang: Lang) => {
    await mockXray(page, lang);
    await page.goto(`/cases/${PATIENT_ID}`);
    await expect(page.locator('.study-card__body')).toBeVisible();
  },
  'the X-ray viewer': async (page: Page, lang: Lang) => {
    await mockXray(page, lang);
    await page.goto(`/studies/${STUDY_ID}`);
    await expect(page.locator('.stack-table .finding-label').first()).toBeVisible();
  },
  'the CT viewer': async (page: Page, lang: Lang) => {
    await mockCt(page, lang);
    await page.goto(`/studies/${CT_STUDY_ID}`);
    await expect(page.getByTestId('mpr-crosshair')).toContainText(/LPS/, { timeout: 60_000 });
  },
} as const;

for (const lang of LANGS) {
  for (const [name, open] of Object.entries(PHONE_PAGES)) {
    test(`${name} starts at the left edge with no side menu at 320, 375 and 768 px (${lang})`, async ({
      page,
    }) => {
      // Load at the widest and narrow step by step: the layout that is left behind is wider than
      // the one asked for, so a reading that passes cannot be the old one.
      await page.setViewportSize({ width: 768, height: 720 });
      await open(page, lang);
      for (const width of [...PHONE_WIDTHS].reverse()) {
        await page.setViewportSize({ width, height: 720 });
        await expect(page.locator('.app-sider'), `no side menu at ${width} px`).toHaveCount(0);
        await expect
          .poll(
            () => page.locator('.app-content').evaluate((el) => el.getBoundingClientRect().left),
            {
              message: `the page starts at the left edge at ${width} px`,
            },
          )
          .toBe(0);
        await expect
          .poll(
            () =>
              page.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
              ),
            { message: `the page scrolls sideways at ${width} px` },
          )
          .toBeLessThanOrEqual(0);
      }
    });
  }
}

test('the phone menu opens over the X-ray viewer and leaves it as it was (en)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 720 });
  await mockXray(page, 'en');
  await page.goto(`/studies/${STUDY_ID}`);
  await expect(page.locator('.stack-table .finding-label').first()).toBeVisible();
  const canvas = await page.locator('canvas').first().elementHandle();
  if (!canvas) throw new Error('the viewer has no canvas');
  const panel = page.locator('.viewer-page__ai');
  const panelShown = await panel.isVisible();

  await page.getByRole('button', { name: 'Open menu' }).click();
  await expectMenuOpen(page);
  const dialog = page.getByRole('dialog', { name: 'Main menu' });
  // The menu is the app's dark navigation, outside the viewer's own theme.
  await expect(dialog).toHaveCSS('background-color', 'rgb(11, 35, 51)');
  await expect(page.locator('.app-main--viewer .app-nav-drawer')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expectMenuClosed(page);
  expect(await canvas.evaluate((el) => el.isConnected)).toBe(true);
  expect(await panel.isVisible()).toBe(panelShown);
  await expect(page.locator('canvas').first()).toBeVisible();
});
