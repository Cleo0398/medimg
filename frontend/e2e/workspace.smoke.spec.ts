/**
 * Real-browser check of the dark viewer workspace (production build, mocked API and storage): a
 * dark header on the viewer, none left on the way out, dark popups, and the navigation folded to
 * icons on the viewer but open everywhere else. The dark theme in Vietnamese and English; the
 * layout of the viewer in all four languages.
 */
import { expect, test, type Page } from '@playwright/test';
import {
  anyOf,
  endingWithAny,
  escapeRegExp,
  isCjk,
  LANGS,
  MESSAGES,
  type Lang,
} from './fixtures/languages';
import { syntheticChestXray } from './fixtures/png';
import { DIMS, generateSyntheticStudy, LABELS, SPACING } from './fixtures/synthetic';

const PATIENT_ID = '51515151-5151-4151-8151-515151515151';
const STUDY_ID = '52525252-5252-4252-8252-525252525252';
const SERIES_ID = '53535353-5353-4353-8353-535353535353';
const JOB_ID = '54545454-5454-4454-8454-545454545454';
const CT_STUDY_ID = '55555555-5555-4555-8555-555555555555';
const CT_SERIES_ID = '56565656-5656-4656-8656-565656565656';
const CT_JOB_ID = '57575757-5757-4757-8757-575757575757';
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
  await serve(
    page,
    lang,
    {
      ...authApi,
      [`GET /api/v1/studies/${CT_STUDY_ID}`]: study,
      [`GET /api/v1/studies/${CT_STUDY_ID}/predictions`]: [drawn],
      [`GET /api/v1/predictions/${CT_JOB_ID}`]: drawn,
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

const COPY = {
  en: { back: 'Back to case', cases: 'Cases', hide: 'Hide AI panel', show: 'Show AI panel' },
  vi: { back: 'Về ca bệnh', cases: 'Ca bệnh', hide: 'Ẩn bảng AI', show: 'Hiện bảng AI' },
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

/** Where the image area must be at least: share of the window width and height. */
const IMAGE_SHARE = [
  { width: 1280, height: 800, minW: 0.5, minH: 0.7 },
  { width: 1440, height: 900, minW: 0.55, minH: 0.7 },
] as const;

const OPEN_VIEWER = {
  xray: async (page: Page, lang: Lang) => {
    await mockXray(page, lang);
    await page.goto(`/studies/${STUDY_ID}`);
    await expect(page.locator('.viewer-page__canvas')).toBeVisible();
    await expect(page.locator('.ai-panel__section').first()).toBeVisible();
  },
  ct: async (page: Page, lang: Lang) => {
    await mockCt(page, lang);
    await page.goto(`/studies/${CT_STUDY_ID}`);
    await expect(page.getByTestId('mpr-crosshair')).toContainText(/LPS/, { timeout: 60_000 });
    await expect(page.locator('.ai-panel__section').first()).toBeVisible();
  },
} as const;

type Kind = keyof typeof OPEN_VIEWER;

async function boxOf(page: Page, selector: string) {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`${selector} has no box`);
  return box;
}

test.describe('CT report buttons with the panel open', () => {
  for (const lang of LANGS) {
    test(`stay on one row at 1280 x 800, ${lang === 'en' ? 'labelled' : 'labelled or as named icons'} (${lang})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await OPEN_VIEWER.ct(page, lang);

      const bar = page.locator('.viewer-bar').first();
      const add = bar.getByRole('button', {
        name: endingWithAny((m) => m.reports.addImage.button),
      });
      const open = bar.getByRole('button', { name: endingWithAny((m) => m.reports.open) });
      await expect(add).toBeVisible();
      await expect(open).toBeVisible();

      const addText = MESSAGES[lang].reports.addImage.button;
      const openText = MESSAGES[lang].reports.short;
      if (lang === 'en') {
        await expect(add).toContainText(addText);
        await expect(open).toContainText(openText);
      } else {
        // The labels, or the same two buttons as named icons: the bar measures itself.
        const labelled = ((await add.textContent()) ?? '').includes(addText);
        if (labelled) {
          await expect(add).toContainText(addText);
          await expect(open).toContainText(openText);
        } else {
          await expect(add).toHaveAccessibleName(new RegExp(`${escapeRegExp(addText)}$`));
          await expect(open).toHaveAccessibleName(
            new RegExp(`${escapeRegExp(MESSAGES[lang].reports.open)}$`),
          );
          await expect(add.locator('.anticon-file-add')).toHaveCount(1);
          await expect(open.locator('.anticon-file-text')).toHaveCount(1);
        }
      }

      // One row, nothing wrapped or cut off: two rows would not fit in 48 px.
      expect((await bar.boundingBox())?.height ?? 99).toBeLessThanOrEqual(48);
      expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      for (const button of [add, open]) {
        expect(await button.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
    });
  }
});

for (const kind of ['xray', 'ct'] as const satisfies readonly Kind[]) {
  const area = kind === 'xray' ? '.viewer-page__canvas' : '.mpr-view__grid';

  test.describe(`viewer layout, ${kind}`, () => {
    for (const size of IMAGE_SHARE) {
      test(`the image takes its share of the window at ${size.width} x ${size.height}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: size.width, height: size.height });
        await OPEN_VIEWER[kind](page, 'en');

        const box = await boxOf(page, area);
        const share = { w: box.width / size.width, h: box.height / size.height };
        expect(share.w).toBeGreaterThanOrEqual(size.minW);
        expect(share.h).toBeGreaterThanOrEqual(size.minH);
      });
    }

    for (const lang of ['en', 'vi'] as const) {
      for (const size of IMAGE_SHARE) {
        test(`one toolbar row and a one-line hint at ${size.width} (${lang})`, async ({ page }) => {
          await page.setViewportSize({ width: size.width, height: size.height });
          await OPEN_VIEWER[kind](page, lang);

          const toolbar = page.getByRole('toolbar');
          await expect(toolbar).toBeVisible();
          const box = await toolbar.boundingBox();
          expect(box?.height ?? 99).toBeLessThanOrEqual(48);
          const children = await toolbar.locator(':scope > *').all();
          expect(children.length).toBeGreaterThan(1);
          const centres: number[] = [];
          for (const child of children) {
            const b = await child.boundingBox();
            if (b && b.width > 0) centres.push(b.y + b.height / 2);
          }
          expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(2);

          const hint = await boxOf(page, '.viewer-page__hint');
          expect(hint.height).toBeLessThanOrEqual(32);
        });
      }
    }
  });
}

for (const lang of LANGS) {
  test.describe(`CT pane names (${lang})`, () => {
    for (const width of isCjk(lang) ? [1280] : [1440, 1280]) {
      test(`the full names fit at ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 1440 ? 900 : 800 });
        await OPEN_VIEWER.ct(page, lang);

        const labels = page.locator('.mpr-view__label');
        await expect(labels).toHaveCount(3);
        for (const label of await labels.all()) {
          await expect(label.locator('.mpr-view__label-long')).toBeVisible();
          await expect(label.locator('.mpr-view__label-short')).toBeHidden();
          const fits = await label.evaluate((el) => el.scrollWidth <= el.clientWidth);
          expect(fits).toBe(true);
        }
      });
    }

    test('a pane under 240 px shows the short name at 1150', async ({ page }) => {
      await page.setViewportSize({ width: 1150, height: 800 });
      await OPEN_VIEWER.ct(page, lang);

      const cells = page.locator('.mpr-view__cell');
      await expect(cells).toHaveCount(3);
      for (const cell of await cells.all()) {
        const narrow = await cell.evaluate((el) => el.getBoundingClientRect().width < 240);
        const short = cell.locator('.mpr-view__label-short');
        if (narrow) await expect(short).toBeVisible();
        else await expect(short).toBeHidden();
      }
    });
  });
}

test.describe('More tools', () => {
  test('is shown at 1150 on an X-ray, on one row, with its actions inside', async ({ page }) => {
    await page.setViewportSize({ width: 1150, height: 800 });
    await OPEN_VIEWER.xray(page, 'en');

    const toolbar = page.getByRole('toolbar');
    const more = toolbar.getByRole('button', { name: 'More tools' });
    await expect(more).toBeVisible();
    const box = await toolbar.boundingBox();
    expect(box?.height ?? 99).toBeLessThanOrEqual(48);

    await more.click();
    // The app navigation is a menu too: scope to the open dropdown. Item names carry the icon's.
    const menu = page.locator('.ant-dropdown:not(.ant-dropdown-hidden)');
    await expect(menu.getByRole('menuitem', { name: /Reset$/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Screenshot$/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
  });

  test('is not shown at 1440, where the row fits', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await OPEN_VIEWER.xray(page, 'en');
    await expect(page.getByRole('button', { name: 'More tools' })).toHaveCount(0);
  });
});

test.describe('AI panel handle', () => {
  for (const lang of ['en', 'vi'] as const) {
    test(`hides the panel, gives the image its width and shows it again (${lang})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await OPEN_VIEWER.xray(page, lang);
      const copy = COPY[lang];

      const before = await boxOf(page, '.viewer-page__canvas');
      await page.getByRole('button', { name: copy.hide }).click();
      await expect(page.locator('.viewer-page__ai')).toBeHidden();
      await expect
        .poll(async () => (await boxOf(page, '.viewer-page__canvas')).width)
        .toBeGreaterThan(before.width + 300);

      await page.getByRole('button', { name: copy.show }).click();
      await expect(page.locator('.viewer-page__ai')).toBeVisible();
      await expect
        .poll(async () => (await boxOf(page, '.viewer-page__canvas')).width)
        .toBeCloseTo(before.width, -1);
    });
  }

  test('is shown again after leaving the viewer and coming back', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await OPEN_VIEWER.xray(page, 'en');
    await page.getByRole('button', { name: COPY.en.hide }).click();
    await expect(page.locator('.viewer-page__ai')).toBeHidden();

    await page.getByRole('link', { name: COPY.en.back }).click();
    // The address changes before the next page is drawn: wait until the viewer is gone.
    await expect(page).toHaveURL(/\/cases\//);
    await expect(page.locator('.viewer-page')).toHaveCount(0);
    await expect(page.locator('.app-sider__trigger')).toHaveCount(0);
    await page.goBack();

    await expect(page.locator('.viewer-page__ai')).toBeVisible();
  });
});

test('the crosshair still follows a click on the axial pane with the readouts in its corner', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await OPEN_VIEWER.ct(page, 'en');

  const crosshair = page.getByTestId('mpr-crosshair');
  const before = (await crosshair.textContent()) ?? '';
  const axial = await boxOf(page, '[data-testid="mpr-axial"]');
  await page.mouse.click(axial.x + axial.width * 0.7, axial.y + axial.height * 0.3);

  await expect.poll(async () => (await crosshair.textContent()) ?? '').not.toBe(before);
});

/** The CT bar keeps both tabs, and its report actions, inside the centre column. */
async function expectCtBarInsideColumn(page: Page) {
  const tabs = page.locator('.volume-tabs [role="tab"]');
  await expect(tabs).toHaveCount(2);
  for (const tab of await tabs.all()) await expect(tab).toBeVisible();
  await expect(
    page.locator('.ant-tabs-nav-operations:not(.ant-tabs-nav-operations-hidden)'),
  ).toHaveCount(0);

  const column = await boxOf(page, '.viewer-page__center');
  const right = column.x + column.width + 1;
  const bar = page.locator('.viewer-bar').first();
  await expect(bar).toBeVisible();
  const reach = await bar.evaluate((el) =>
    Array.from(el.querySelectorAll('*'))
      .filter((child) => {
        const box = child.getBoundingClientRect();
        const style = getComputedStyle(child);
        return box.width > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      })
      .map((child) => child.getBoundingClientRect().right),
  );
  expect(Math.max(...reach)).toBeLessThanOrEqual(right);
  const add = page.getByRole('button', { name: anyOf((m) => m.reports.addImage.button) });
  await expect(add).toBeVisible();
  const addBox = await add.boundingBox();
  expect((addBox?.x ?? 0) + (addBox?.width ?? 0)).toBeLessThanOrEqual(right);
}

for (const kind of ['xray', 'ct'] as const satisfies readonly Kind[]) {
  test.describe(`nothing sticks out of the toolbar, ${kind}`, () => {
    for (const lang of LANGS) {
      for (const width of isCjk(lang)
        ? [1440, 1280, 1150, 1024, 768, 320]
        : [1440, 1280, 1150, 1101, 1024, 768, 320]) {
        test(`at ${width} px (${lang})`, async ({ page }) => {
          await page.setViewportSize({ width, height: 900 });
          await OPEN_VIEWER[kind](page, lang);

          const toolbar = page.getByRole('toolbar');
          await expect(toolbar).toBeVisible();
          const fits = await toolbar.evaluate((el) => ({
            content: el.scrollWidth - el.clientWidth,
            page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          }));
          expect(fits.content).toBeLessThanOrEqual(0);
          expect(fits.page).toBeLessThanOrEqual(0);
          // Japanese and Korean tool names are drawn whole or not at all, never clipped.
          if (isCjk(lang)) {
            const clipped = await toolbar
              .getByRole('button')
              .evaluateAll((buttons) =>
                buttons
                  .filter((button) => button.scrollWidth > button.clientWidth)
                  .map((button) => button.textContent),
              );
            expect(clipped).toEqual([]);
          }
          // On one row wherever the row is wide enough for the More layout.
          if (width >= 768) {
            expect((await toolbar.boundingBox())?.height ?? 99).toBeLessThanOrEqual(48);
          }
          // The header holds its language switch and account menu without a scroll of its own.
          if (width === 1440 || width === 1280 || width === 768) {
            const header = page.locator('.app-header');
            expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
          }
          // At the two widths of the plan the buttons share one centre line and the hint is one line.
          if (width === 1440 || width === 1280) {
            const centres: number[] = [];
            for (const child of await toolbar.locator(':scope > *').all()) {
              const b = await child.boundingBox();
              if (b && b.width > 0) centres.push(b.y + b.height / 2);
            }
            expect(centres.length).toBeGreaterThan(1);
            expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(2);
            expect((await boxOf(page, '.viewer-page__hint')).height).toBeLessThanOrEqual(32);
          }
          if (kind === 'ct') await expectCtBarInsideColumn(page);
        });
      }
    }
  });
}

for (const kind of ['xray', 'ct'] as const satisfies readonly Kind[]) {
  for (const lang of ['en', 'vi'] as const) {
    test(`the AI panel keeps every control inside itself at 320 px, ${kind} (${lang})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 720 });
      await OPEN_VIEWER[kind](page, lang);

      const aside = page.locator('.viewer-page__ai');
      await expect(aside.getByRole('button').first()).toBeVisible();
      const outside = await aside.evaluate((el) => {
        const edge = el.getBoundingClientRect().right;
        return Array.from(el.querySelectorAll('*'))
          .filter((child) => {
            const box = child.getBoundingClientRect();
            if (box.width <= 0 || box.right <= edge + 1) return false;
            // What a scrolling or clipping ancestor holds is cut by that ancestor, not loose.
            for (let up = child.parentElement; up && up !== el; up = up.parentElement) {
              if (getComputedStyle(up).overflowX !== 'visible') return false;
            }
            return true;
          })
          .map((child) => `${child.tagName}.${child.className}`);
      });
      expect(outside).toEqual([]);
    });
  }
}

for (const kind of ['xray', 'ct'] as const satisfies readonly Kind[]) {
  test.describe(`the bar above the image is one row, ${kind}`, () => {
    for (const lang of kind === 'ct' ? (['en', 'vi'] as const) : LANGS) {
      for (const size of IMAGE_SHARE) {
        test(`at ${size.width} x ${size.height} (${lang})`, async ({ page }) => {
          await page.setViewportSize({ width: size.width, height: size.height });
          await OPEN_VIEWER[kind](page, lang);

          const bar = page.locator('.viewer-bar').first();
          await expect(bar).toBeVisible();
          expect((await bar.boundingBox())?.height ?? 99).toBeLessThanOrEqual(48);
          // Named by role whether the button shows its text or only its icon.
          const add = page.getByRole('button', {
            name: endingWithAny((m) => m.reports.addImage.button),
          });
          await expect(add).toBeVisible();
        });
      }
    }
  });
}
