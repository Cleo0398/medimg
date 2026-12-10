/**
 * Real-browser check of the dark viewer workspace (production build, mocked API and storage): a
 * dark header on the viewer, none left on the way out, dark popups, and the navigation folded to
 * icons on the viewer but open everywhere else. Both languages.
 */
import { expect, test, type Page } from '@playwright/test';
import { syntheticChestXray } from './fixtures/png';

const PATIENT_ID = '51515151-5151-4151-8151-515151515151';
const STUDY_ID = '52525252-5252-4252-8252-525252525252';
const SERIES_ID = '53535353-5353-4353-8353-535353535353';
const JOB_ID = '54545454-5454-4454-8454-545454545454';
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

const COPY = {
  en: { back: 'Back to case', cases: 'Cases' },
  vi: { back: 'Về ca bệnh', cases: 'Ca bệnh' },
} as const;

const luminance = (rgb: string): number => {
  const [r = 0, g = 0, b = 0] = (rgb.match(/\d+(\.\d+)?/g) ?? []).map(Number);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
};

const headerBg = (page: Page) =>
  page.locator('.app-header').evaluate((el) => getComputedStyle(el).backgroundColor);
const siderWidth = (page: Page) =>
  page.locator('.app-sider').evaluate((el) => el.getBoundingClientRect().width);

for (const lang of ['en', 'vi'] as const) {
  const copy = COPY[lang];

  test.describe(`viewer workspace (${lang})`, () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test('dark header and a folded navigation that opens on demand', async ({ page }) => {
      await mockXray(page, lang);
      await page.goto(`/studies/${STUDY_ID}`);
      await expect(page.locator('.app-header')).toBeVisible();

      expect(luminance(await headerBg(page))).toBeLessThan(0.1);
      await expect(page.locator('.ai-panel__section').first()).toBeVisible();
      const separators = await page
        .locator('.ai-panel__section')
        .evaluateAll((els) => els.map((el) => getComputedStyle(el).borderBottomColor));
      expect(separators.length).toBeGreaterThan(0);
      for (const color of separators) expect(luminance(color)).toBeLessThan(0.2);
      await expect.poll(() => siderWidth(page)).toBe(64);

      await page.locator('.app-sider__trigger').click();
      await expect.poll(() => siderWidth(page)).toBe(208);
    });

    test('popups are dark too', async ({ page }) => {
      await mockXray(page, lang);
      await page.goto(`/studies/${STUDY_ID}`);
      await page
        .locator('.app-sider .ant-menu-item')
        .filter({ hasText: new RegExp(`^${copy.cases}$`) })
        .hover();
      const tip = page.getByRole('tooltip');
      await expect(tip).toContainText(copy.cases);
      // The tooltip box carries the role itself; its colour may sit on the box or on a wrapper.
      const bg = await tip.evaluate((el) => {
        for (let e: Element | null = el; e; e = e.parentElement) {
          const color = getComputedStyle(e).backgroundColor;
          if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color;
        }
        return 'rgb(255, 255, 255)';
      });
      expect(luminance(bg)).toBeLessThan(0.2);
    });

    test('the model dropdown is dark', async ({ page }) => {
      await mockXray(page, lang);
      await page.goto(`/studies/${STUDY_ID}`);
      await page.locator('#ai-model').click();
      const dropdown = page.locator('.ant-select-dropdown:visible').first();
      await expect(dropdown).toBeVisible();
      const bg = await dropdown.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(luminance(bg)).toBeLessThan(0.2);
      await page.keyboard.press('Escape');
      await expect(dropdown).toBeHidden();
    });

    test('leaving the viewer shows no dark header on the next page', async ({ page }) => {
      await mockXray(page, lang);
      await page.goto(`/studies/${STUDY_ID}`);
      await expect(page.locator('.app-header')).toBeVisible();
      await page.evaluate(() => {
        const w = window as unknown as { __samples: [string, string][] };
        w.__samples = [];
        // The address changes a moment before the next page is drawn, so frames that still
        // show the viewer are left out: only frames of the next page count.
        const tick = () => {
          const el = document.querySelector('.app-header');
          if (el && !document.querySelector('.viewer-page')) {
            w.__samples.push([location.pathname, getComputedStyle(el).backgroundColor]);
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });

      await page.getByRole('link', { name: copy.back }).click();
      await expect(page).toHaveURL(/\/cases\//);
      await expect.poll(() => siderWidth(page)).toBe(208);
      await page.waitForTimeout(300);

      const samples = await page.evaluate(
        () => (window as unknown as { __samples: [string, string][] }).__samples,
      );
      const onCases = samples.filter(([path]) => path.startsWith('/cases/'));
      expect(onCases.length).toBeGreaterThan(0);
      for (const [, bg] of onCases) expect(luminance(bg)).toBeGreaterThan(0.5);
    });

    test('the navigation stays open outside the viewer', async ({ page }) => {
      await mockXray(page, lang);
      await page.goto(`/cases/${PATIENT_ID}`);
      await expect.poll(() => siderWidth(page)).toBe(208);
      await expect(page.locator('.app-sider__trigger')).toHaveCount(0);
    });
  });
}

test.describe('no sideways scroll on the viewer', () => {
  for (const width of [1440, 1280, 1150, 1024, 768, 320]) {
    test(`at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await mockXray(page, 'en');
      await page.goto(`/studies/${STUDY_ID}`);
      await expect(page.locator('.app-header')).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
