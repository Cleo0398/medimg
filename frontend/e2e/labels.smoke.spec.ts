/**
 * Real-browser check that a finding label is never broken inside a word at desktop and tablet
 * widths, in all four languages (production build, mocked API and storage). A label wraps between
 * words only, and none of the 18 chest X-ray names is cut by the ellipsis.
 */
import { expect, test, type Page } from '@playwright/test';
import { isCjk, LANGS, type Lang } from './fixtures/languages';
import { syntheticChestXray } from './fixtures/png';

const PATIENT_ID = '61616161-6161-4161-8161-616161616161';
const STUDY_ID = '62626262-6262-4262-8262-626262626262';
const SERIES_ID = '63636363-6363-4363-8363-636363636363';
const JOB_ID = '64646464-6464-4464-8464-646464646464';
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
const SIZE = 512;

const user = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };

/** The 18 chest X-ray labels as the model stores them. */
const LABELS = [
  'Atelectasis',
  'Consolidation',
  'Infiltration',
  'Pneumothorax',
  'Edema',
  'Emphysema',
  'Fibrosis',
  'Effusion',
  'Pneumonia',
  'Pleural_Thickening',
  'Cardiomegaly',
  'Nodule',
  'Mass',
  'Hernia',
  'Lung Lesion',
  'Fracture',
  'Lung Opacity',
  'Enlarged Cardiomediastinum',
];

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
];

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

async function mockBackend(page: Page, lang: Lang) {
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
  // Scores fall from 0.95 down, so the order follows LABELS and Atelectasis is the top finding.
  const findings = LABELS.map((label, n) => finding(`f${n}`, label, 0.95 - n * 0.04));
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
    [`GET /api/v1/patients/${PATIENT_ID}/studies`]: [study],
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

/**
 * Words of the matched elements that a browser lays out over more than one line box: a `Range`
 * over one word has one client rect, unless the word is broken in the middle.
 */
function brokenWords(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((css) => {
    const broken: string[] = [];
    for (const el of document.querySelectorAll(css)) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        for (const match of text.matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          if (range.getClientRects().length !== 1) broken.push(match[0]);
        }
      }
    }
    return broken;
  }, selector);
}

/** The distinct computed `overflow-wrap` and `word-break` pairs of the matched elements. */
function wrapValues(page: Page, selector: string): Promise<string[]> {
  return page.evaluate(
    (css) => [
      ...new Set(
        [...document.querySelectorAll(css)].map(
          (el) => `${getComputedStyle(el).overflowWrap} ${getComputedStyle(el).wordBreak}`,
        ),
      ),
    ],
    selector,
  );
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const lang of LANGS) {
  /** Korean keeps its words whole by `keep-all`; every other language breaks words by `normal`. */
  const wrap = lang === 'ko' ? 'normal keep-all' : 'normal normal';
  for (const viewport of isCjk(lang)
    ? VIEWPORTS.filter(({ width }) => width === 1280 || width === 768)
    : VIEWPORTS) {
    const where = `${viewport.width}x${viewport.height}, ${lang}`;

    test(`no finding label is broken inside a word or cut (${where})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await mockBackend(page, lang);
      await page.goto(`/studies/${STUDY_ID}`);

      const labels = page.locator('.findings__label-col .finding-label');
      await expect(labels).toHaveCount(LABELS.length);
      expect(await brokenWords(page, '.findings__label-col .finding-label')).toEqual([]);

      // None of the 18 names is cut by the ellipsis, so none needs a tooltip to be read in full.
      const cut = await labels.evaluateAll((els) =>
        els.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
      );
      expect(cut).toEqual([]);
      // The score bar stays readable next to the names: at least 32 px wide on every row.
      const bars = await page
        .locator('.findings__score-col .confidence__track')
        .evaluateAll((els) => els.map((el) => el.clientWidth));
      expect(bars).toHaveLength(LABELS.length);
      expect(Math.min(...bars)).toBeGreaterThanOrEqual(32);
      // Neither the cell nor the label (AntD Typography sets its own) may allow a break inside a word.
      expect(await wrapValues(page, '.findings__label-col .finding-label')).toEqual([wrap]);
      expect(await noSidewaysScroll(page)).toBe(true);
    });

    test(`the top finding on the case page is not broken inside a word (${where})`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await mockBackend(page, lang);
      await page.goto(`/cases/${PATIENT_ID}`);

      await expect(page.locator('.jobs__top-col').nth(1)).toBeVisible();
      // The Japanese heading is written without spaces and may wrap between any two characters.
      const cells = lang === 'ja' ? 'td.jobs__top-col' : '.jobs__top-col';
      expect(await brokenWords(page, cells)).toEqual([]);
      expect(await wrapValues(page, 'td.jobs__top-col')).toEqual([wrap]);
      expect(await noSidewaysScroll(page)).toBe(true);
    });
  }
}
