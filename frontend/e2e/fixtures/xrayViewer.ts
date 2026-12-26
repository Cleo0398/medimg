/**
 * The X-ray study of the browser checks of the viewer on a phone held sideways: its mocked routes
 * and files, the sign-in as an account of any name, the language choice, and a cases list to start
 * from.
 */
import { expect, type Page } from '@playwright/test';
import type { Lang } from './languages';
import { syntheticChestXray } from './png';
import type { Size } from './ctViewer';

const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';

export const XRAY = {
  study: '91919191-9191-4191-8191-919191919191',
  series: [
    '93939393-9393-4393-8393-939393939391',
    '93939393-9393-4393-8393-939393939392',
    '93939393-9393-4393-8393-939393939393',
    '93939393-9393-4393-8393-939393939394',
    '93939393-9393-4393-8393-939393939395',
    '93939393-9393-4393-8393-939393939396',
  ],
  job: '94949494-9494-4494-8494-949494949494',
  patient: '95959595-9595-4595-8595-959595959595',
};

const xrayLabels = ['Pleural_Thickening', 'Cardiomegaly', 'Atelectasis'];

const xrayFinding = (id: string, label: string, confidence: number) => ({
  id,
  seriesId: XRAY.series[0],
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

/** The routes and files of an X-ray study with `count` series. */
export function xrayApi(count: number): {
  api: Record<string, unknown>;
  files: Map<string, Buffer>;
} {
  const findings = xrayLabels.map((label, n) => xrayFinding(`f${n}`, label, 0.9 - n * 0.2));
  const prediction = {
    jobId: XRAY.job,
    studyId: XRAY.study,
    seriesId: XRAY.series[0],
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
    artifacts: { heatmaps: {}, segmentation: null, meshes: [] },
    inputCheck: null,
  };
  const base = (id: string) => `/medimg/studies/${XRAY.study}/series/${id}`;
  const api: Record<string, unknown> = {
    [`GET /api/v1/studies/${XRAY.study}`]: {
      id: XRAY.study,
      patientId: XRAY.patient,
      inputType: 'DICOM_2D',
      modality: 'DX',
      bodyPart: 'CHEST',
      createdAt: '2026-11-25T08:00:00Z',
      series: XRAY.series.slice(0, count).map((id) => ({
        id,
        modality: 'DX',
        rows: 256,
        cols: 256,
        numImages: 1,
        imageUrl: `${base(id)}/image.png?${SIGNED}`,
        thumbnailUrl: `${base(id)}/thumb.png?${SIGNED}`,
        volumeUrl: null,
        dims: null,
        spacing: null,
        spacingAssumed: false,
        pixelSpacing: [0.3, 0.3],
      })),
    },
    [`GET /api/v1/studies/${XRAY.study}/predictions`]: [prediction],
    [`GET /api/v1/predictions/${XRAY.job}`]: prediction,
    [`GET /api/v1/studies/${XRAY.study}/findings`]: findings,
    [`GET /api/v1/studies/${XRAY.study}/annotations`]: [],
    [`GET /api/v1/studies/${XRAY.study}/reports`]: [],
    'GET /api/v1/models': [
      {
        id: 'm1',
        code: 'cxr-multilabel',
        version: '0.1.0-xrv',
        name: 'Chest X-ray multilabel',
        task: 'CLASSIFICATION_2D',
        labels: xrayLabels,
      },
    ],
  };
  const files = new Map<string, Buffer>();
  for (const id of XRAY.series.slice(0, count)) {
    files.set(`${base(id)}/image.png`, syntheticChestXray(256));
    files.set(`${base(id)}/thumb.png`, syntheticChestXray(64));
  }
  return { api, files };
}

export interface XrayOptions {
  lang?: Lang;
  /** How many series the study has; six by default. */
  count?: number;
  /** The signed-in account's display name. */
  fullName?: string;
}

/** Serves the X-ray study and an empty cases list as the doctor, with the interface in `lang`. */
export async function serveXray(page: Page, options: XrayOptions = {}) {
  const { lang = 'en', count = XRAY.series.length, fullName = 'Dr. Demo' } = options;
  const user = { id: 'u1', username: 'doctor', fullName, roles: ['DOCTOR'] };
  const { api, files } = xrayApi(count);
  api['POST /api/v1/auth/refresh'] = {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresIn: 900,
    user,
  };
  api['GET /api/v1/me'] = user;
  api['GET /api/v1/patients'] = { content: [], page: 0, size: 20, totalElements: 0, totalPages: 0 };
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
      localStorage.setItem('medimg.lang', language);
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
      );
    },
    [user, lang] as const,
  );
}

/** Opens the X-ray study at the given window, once its image is drawn. */
export async function openXray(page: Page, size: Size, options: XrayOptions = {}) {
  const count = options.count ?? XRAY.series.length;
  await page.setViewportSize(size);
  await serveXray(page, options);
  await page.goto(`/studies/${XRAY.study}`);
  await expect(page.locator('.series-thumb')).toHaveCount(count);
  await expect(page.locator('.image-viewer canvas').first()).toBeVisible();
  await expect(page.locator('.viewer-page__ai')).toBeVisible();
  await expect(page.locator('.series-thumb__img').first()).toBeVisible();
}
