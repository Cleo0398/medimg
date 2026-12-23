/**
 * Real-browser smoke test of the DICOM folder upload, on the production build: a folder with
 * subfolders is picked, packed into one ZIP in the browser and sent through the upload steps. The
 * REST API and object storage are answered from in-memory fixtures, as in `inputs.smoke.spec.ts`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { LIGHT_RING, expectNoRing, expectOnlyRing, note, tabTo } from './fixtures/focusRing';

const PATIENT_ID = '21212121-2121-4212-8212-212121212121';
const UPLOAD_ID = '66666666-6666-4666-8666-666666666666';
const STUDY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';
/** A neutral folder name, so that a leak of the name into the upload is easy to see. */
const FOLDER = 'leak-check-folder-7f3a';
const SLICES = 25;

const doctor = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };
const patient = {
  id: PATIENT_ID,
  code: 'CASE-FOLDER',
  birthYear: 1970,
  sex: 'M',
  note: null,
  studyCount: 0,
  createdAt: '2026-11-25T08:00:00Z',
  sample: null,
  latestStudy: null,
  lastAiRun: null,
};

/** A synthetic slice: a 128-byte preamble, the DICM marker and filler. */
function slice(): Buffer {
  const bytes = Buffer.alloc(600, 7);
  bytes.fill(0, 0, 128);
  bytes.write('DICM', 128, 'latin1');
  return bytes;
}

/** A folder of 25 slices, five of them in a subfolder, with the clutter an OS leaves behind. */
function writeFolder(): { root: string; folder: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'folder-upload-'));
  const folder = path.join(root, FOLDER);
  mkdirSync(path.join(folder, 'sub'), { recursive: true });
  for (let i = 1; i <= SLICES; i += 1) {
    const dir = i <= SLICES - 5 ? folder : path.join(folder, 'sub');
    writeFileSync(path.join(dir, `img${i}`), slice());
  }
  writeFileSync(path.join(folder, '.DS_Store'), Buffer.alloc(40));
  writeFileSync(path.join(folder, 'readme.txt'), 'not a DICOM file');
  return { root, folder };
}

interface Seen {
  init: { files: Array<{ name: string; size: number; contentType: string }> } | null;
  put: Buffer | null;
}

function productionCsp(): string {
  const conf = readFileSync(path.resolve(import.meta.dirname, '../nginx.conf'), 'utf8');
  const match = /add_header Content-Security-Policy "([^"]+)"/.exec(conf);
  if (!match?.[1]) throw new Error('CSP not found in nginx.conf');
  return match[1];
}

async function mockBackend(page: Page): Promise<Seen> {
  const csp = productionCsp();
  const seen: Seen = { init: null, put: null };
  const done = {
    uploadId: UPLOAD_ID,
    status: 'DONE',
    error: null,
    studyId: STUDY_ID,
    progress: 100,
    inputType: 'DICOM_SERIES',
  };
  const api: Record<string, unknown> = {
    'POST /api/v1/auth/refresh': {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresIn: 900,
      user: doctor,
    },
    'GET /api/v1/me': doctor,
    [`GET /api/v1/patients/${PATIENT_ID}`]: patient,
    'GET /api/v1/patients': {
      content: [patient],
      page: 0,
      size: 20,
      totalElements: 1,
      totalPages: 1,
    },
    'GET /api/v1/models': [],
    [`POST /api/v1/uploads/${UPLOAD_ID}/complete`]: done,
    [`GET /api/v1/uploads/${UPLOAD_ID}`]: done,
  };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/v1/uploads/init') {
      seen.init = request.postDataJSON() as Seen['init'];
      return route.fulfill({
        status: 201,
        json: {
          uploadId: UPLOAD_ID,
          files: [
            {
              fileId: 'f1',
              name: 'dicom-series.zip',
              putUrl: `/medimg/uploads/${UPLOAD_ID}/f1/dicom-series.zip?${SIGNED}`,
              expiresAt: '2030-01-01T00:00:00Z',
            },
          ],
        },
      });
    }
    if (url.pathname.startsWith('/api/')) {
      const body = api[`${request.method()} ${url.pathname}`];
      if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
      return route.fulfill({ status: request.method() === 'POST' ? 201 : 200, json: body });
    }
    if (url.pathname.startsWith('/medimg/')) {
      seen.put = request.postDataBuffer();
      return route.fulfill({ status: 200, body: '' });
    }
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
  }, doctor);
  return seen;
}

/** Entries of the end record of a ZIP, and whether the archive starts with a local header. */
function archiveShape(bytes: Buffer): { starts: boolean; entries: number } {
  return {
    starts: bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4])),
    entries: bytes.readUInt16LE(bytes.length - 22 + 10),
  };
}

test('a DICOM folder is packed into one ZIP in the browser and uploaded', async ({ page }) => {
  const { root, folder } = writeFolder();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (msg) => {
    const text = msg.text();
    if (text.startsWith('Warning: [antd:')) return;
    if (msg.type() === 'error' || /Content Security Policy|Refused to/i.test(text)) {
      problems.push(`console.${msg.type()}: ${text}`);
    }
  });
  try {
    const seen = await mockBackend(page);
    await page.goto(`/upload?caseId=${PATIENT_ID}`);
    await page.getByRole('button', { name: 'Next' }).click();

    await page.getByText('Folder', { exact: true }).click();
    await page.locator('input[type=file]').setInputFiles(folder);

    const row = page.getByTestId('picked-folder');
    await expect(row).toContainText(FOLDER);
    await expect(row).toContainText(`${SLICES} DICOM files`);
    await expect(page.getByText('Left out (not DICOM): 1')).toBeVisible();

    // The switch and the row fit a phone without a sideways scroll, once the side menu has folded.
    await page.setViewportSize({ width: 320, height: 800 });
    await expect(page.locator('.upload-mode')).toHaveClass(/ant-segmented-block/);
    // The side menu folds with a transition and the header settles after it.
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(320);
    const edges = await page.evaluate(() => {
      const right = (selector: string) =>
        document.querySelector(selector)?.getBoundingClientRect().right ?? Infinity;
      return {
        switchRight: right('.upload-mode'),
        rowRight: right('[data-testid=picked-folder]'),
      };
    });
    expect(edges.switchRight).toBeLessThanOrEqual(320);
    expect(edges.rowRight).toBeLessThanOrEqual(320);
    // antd's own rule for the large size must not win over the narrower padding.
    const label = page.locator('.upload-mode .ant-segmented-item-label').first();
    await expect(label).toHaveCSS('padding-left', '6px');
    await expect(label).toHaveCSS('padding-right', '6px');
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.getByRole('button', { name: /Upload$/ }).click();
    await expect(page.getByText('CT volume is ready')).toBeVisible({ timeout: 30_000 });

    const file = seen.init?.files[0];
    expect(seen.init?.files).toHaveLength(1);
    expect(file?.name).toBe('dicom-series.zip');
    expect(file?.contentType).toBe('application/zip');
    expect(JSON.stringify(seen.init)).not.toContain(FOLDER);
    expect(JSON.stringify(seen.init)).not.toContain('leak-check');
    expect(seen.put).not.toBeNull();
    const shape = archiveShape(seen.put ?? Buffer.alloc(22));
    expect(shape.starts).toBe(true);
    expect(shape.entries).toBe(SLICES);
    expect(seen.put?.length).toBe(file?.size);
    expect(problems).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the folder switch and the drop zone have the teal ring by Tab, and a click shows none', async ({
  page,
}) => {
  await mockBackend(page);
  await page.goto(`/upload?caseId=${PATIENT_ID}`);
  await page.getByRole('button', { name: 'Next' }).click();

  // The switch: antd draws the ring on the item around the focused radio.
  await tabTo(page, page.getByRole('radio', { name: 'File' }));
  const item = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px', around: true });
  expect(item.contrast, 'the switch').toBeGreaterThanOrEqual(3);
  expect(item.clippedBy, 'the ring of the switch is not cut off').toBeNull();

  // The drop zone: the ring is on the focused zone, and its dashed box does not cut it off.
  await tabTo(page, page.locator('.ant-upload-btn'));
  // antd draws this ring with no gap.
  const zone = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '0px' });
  expect(zone.contrast, 'the drop zone').toBeGreaterThanOrEqual(3);
  expect(zone.clippedBy, 'the ring of the drop zone is not cut off').toBeNull();
  test.info().annotations.push({ type: 'ring', description: note('drop zone', zone) });

  await page.getByText('Folder', { exact: true }).click();
  await expectNoRing(page);
});
