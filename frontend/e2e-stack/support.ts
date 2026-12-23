/** Steps shared by the end-to-end tests on the real stack: sign-in, cases and uploads. */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, type Locator, type Page } from '@playwright/test';

export const DEMO_PASSWORD = process.env.E2E_DEMO_PASSWORD ?? 'Demo@12345';

/**
 * A new random password on every call, so that none is written in the repository. It meets the
 * password policy: more than 10 characters, letters and a digit.
 */
export function freshPassword(): string {
  return ['E2e', randomBytes(9).toString('base64url'), '7'].join('-');
}

/** Fails the test on any page error or console error, as a user would see a broken page. */
export function watchForErrors(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(m.text());
  });
  return problems;
}

export async function signIn(page: Page, username: string, password = DEMO_PASSWORD) {
  await page.addInitScript(() => localStorage.setItem('medimg.lang', 'en'));
  await page.goto('/login');
  await page.getByLabel('Username', { exact: true }).fill(username);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** Signs in and waits for the dashboard, where every role lands. */
export async function signInToDashboard(page: Page, username: string, password = DEMO_PASSWORD) {
  await signIn(page, username, password);
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
    timeout: 30_000,
  });
}

export async function signOut(page: Page) {
  await page.evaluate(() => localStorage.removeItem('medimg.auth'));
  await page.goto('/login');
  await expect(page.getByLabel('Username', { exact: true })).toBeVisible();
}

/** A unique code, so that the tests can run again on the same database. */
export function uniqueCode(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}`.toUpperCase();
}

/**
 * Waits until a dialog (or drawer) has finished its open animation, and returns it. A click while
 * antd's zoom-in is running can land on a button that is still a few pixels wide, and Playwright's
 * "stable" check can pass if the renderer stalls for two frames. The dialog is ready when its
 * overlay has no running finite animation and no appear or enter motion class left (a first open
 * uses appear, a reopen uses enter). Endless animations such as a spinner are ignored, so they do
 * not hold the wait. This is a wait, not a retry: the click itself still happens once.
 */
export async function settled(dialog: Locator): Promise<Locator> {
  await expect(dialog).toBeVisible();
  await expect
    .poll(() =>
      dialog.evaluate((element) => {
        const root = element.closest('.ant-modal-root, .ant-drawer-root') ?? element;
        const motionClass = (e: Element) =>
          [...e.classList].some((c) => /-(enter|appear)(-|$)/.test(c));
        const moving =
          root
            .getAnimations({ subtree: true })
            .some(
              (a) =>
                a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity,
            ) ||
          motionClass(root) ||
          [...root.querySelectorAll('*')].some(motionClass);
        return !moving;
      }),
    )
    .toBe(true);
  return dialog;
}

/** Creates a case from the case list and returns its id (from the case page address). */
export async function createCase(page: Page, code: string, note: string): Promise<string> {
  await page.goto('/cases');
  await page.getByRole('button', { name: 'New case' }).click();
  const dialog = await settled(page.getByRole('dialog', { name: 'New case' }));
  await dialog.getByLabel('Case code').fill(code);
  await dialog.getByLabel('Note').fill(note);
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/cases\/[0-9a-f-]{36}$/, { timeout: 15_000 });
  return page.url().split('/').at(-1) ?? '';
}

/** Starts an upload of one file to the case through the wizard and returns once it has begun. */
export async function startUpload(
  page: Page,
  caseId: string,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  await page.goto(`/upload?caseId=${caseId}`);
  // Step 1 shows the case chosen from the address; step 2 takes the file.
  await expect(page.getByText(/^Selected case: /)).toBeVisible();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.locator('input[type=file]').setInputFiles(file);
  await expect(page.getByTestId('picked-file')).toContainText(file.name);
  // The accessible name includes the icon's ("cloud-upload Upload").
  await page.getByRole('button', { name: 'Upload' }).click();
}

/** Uploads one file to the case through the wizard and waits until the server has processed it. */
export async function upload(
  page: Page,
  caseId: string,
  file: { name: string; mimeType: string; buffer: Buffer },
  ready: string,
) {
  await startUpload(page, caseId, file);
  await expect(page.getByText(ready, { exact: true })).toBeVisible({ timeout: 240_000 });
}

/**
 * A small synthetic CT (int16 HU, 110 × 90 × 70 voxels of 3 mm): air around an elliptic body
 * with two lungs, a liver and a spine column, as a canonical NIfTI. The same phantom the AI
 * worker's real-model test segments; no patient data. `slices` sets the number of slices (z).
 */
export function syntheticTorsoNifti({ slices = 70 }: { slices?: number } = {}): Buffer {
  const [nx, ny, nz] = [110, 90, slices];
  const spacing = 3;
  const header = Buffer.alloc(352);
  header.writeInt32LE(348, 0);
  header.write('r', 38, 'latin1');
  [3, nx, ny, nz, 1, 1, 1, 1].forEach((d, n) => header.writeInt16LE(d, 40 + n * 2));
  header.writeInt16LE(4, 70); // int16
  header.writeInt16LE(16, 72);
  [1, spacing, spacing, spacing, 0, 0, 0, 0].forEach((p, n) => header.writeFloatLE(p, 76 + n * 4));
  header.writeFloatLE(352, 108);
  header.writeFloatLE(1, 112);
  header.writeUInt8(2, 123); // mm
  header.writeInt16LE(1, 254); // sform: scanner anatomical
  const origin = [nx, ny, nz].map((n) => (-n * spacing) / 2);
  [0, 1, 2].forEach((r) => {
    const row = [0, 0, 0, origin[r] ?? 0];
    row[r] = spacing;
    row.forEach((v, c) => header.writeFloatLE(v, 280 + r * 16 + c * 4));
  });
  header.write('n+1\0', 344, 'latin1');

  const data = Buffer.alloc(nx * ny * nz * 2);
  const [cx, cy] = [nx / 2, ny / 2];
  const inEllipse = (x: number, y: number, ox: number, oy: number, rx: number, ry: number) =>
    ((x - ox) / rx) ** 2 + ((y - oy) / ry) ** 2 < 1;
  let n = 0;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        let hu = -1000;
        if (inEllipse(x, y, cx, cy, 48, 36)) {
          hu = 40;
          const upper = z > 35;
          if (
            upper &&
            (inEllipse(x, y, cx - 22, cy + 3, 15, 22) || inEllipse(x, y, cx + 22, cy + 3, 15, 22))
          )
            hu = -850;
          if (!upper && inEllipse(x, y, cx - 15, cy + 5, 20, 18)) hu = 60;
        }
        if (inEllipse(x, y, cx, cy - 25, 5, 5)) hu = 700;
        data.writeInt16LE(hu, n * 2);
        n += 1;
      }
    }
  }
  return gzipSync(Buffer.concat([header, data]));
}

/** One data element of a DICOM file in explicit VR little endian. */
function dicomElement(group: number, element: number, vr: string, value: Buffer): Buffer {
  const even =
    value.length % 2 === 0
      ? value
      : Buffer.concat([value, Buffer.alloc(1, vr === 'UI' ? 0 : 0x20)]);
  const long = ['OB', 'OW', 'OF', 'SQ', 'UT', 'UN'].includes(vr);
  const head = Buffer.alloc(long ? 12 : 8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(element, 2);
  head.write(vr, 4, 'latin1');
  if (long) head.writeUInt32LE(even.length, 8);
  else head.writeUInt16LE(even.length, 6);
  return Buffer.concat([head, even]);
}

const text = (value: string) => Buffer.from(value, 'latin1');
const us = (value: number) => {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value, 0);
  return out;
};

/**
 * A synthetic CT series as a folder of DICOM files without a `.dcm` suffix (`slices` files of
 * 64 × 64 pixels, 3 mm apart, explicit VR little endian, signed 16-bit Hounsfield units): air
 * around an elliptic body, one subfolder holding the last few slices. It carries no patient data.
 * Returns the folder's path; its name says nothing about a person.
 */
export function syntheticDicomSeriesFolder({ slices = 24 }: { slices?: number } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'dicom-series-'));
  const folder = join(root, 'series-fixture');
  mkdirSync(join(folder, 'part2'), { recursive: true });
  const seriesUid = '1.2.826.0.1.3680043.8.498.1';
  const size = 64;
  for (let k = 0; k < slices; k += 1) {
    const pixels = Buffer.alloc(size * size * 2);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const inside = ((x - 32) / 24) ** 2 + ((y - 32) / 18) ** 2 < 1;
        pixels.writeInt16LE(inside ? 40 : -1000, (y * size + x) * 2);
      }
    }
    const sopUid = `${seriesUid}.${k + 1}`;
    const classUid = '1.2.840.10008.5.1.4.1.1.2';
    const meta = Buffer.concat([
      dicomElement(0x0002, 0x0001, 'OB', Buffer.from([0, 1])),
      dicomElement(0x0002, 0x0002, 'UI', text(classUid)),
      dicomElement(0x0002, 0x0003, 'UI', text(sopUid)),
      dicomElement(0x0002, 0x0010, 'UI', text('1.2.840.10008.1.2.1')),
      dicomElement(0x0002, 0x0012, 'UI', text('1.2.826.0.1.3680043.8.498.0')),
    ]);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(meta.length, 0);
    const body = Buffer.concat([
      dicomElement(0x0008, 0x0016, 'UI', text(classUid)),
      dicomElement(0x0008, 0x0018, 'UI', text(sopUid)),
      dicomElement(0x0008, 0x0060, 'CS', text('CT')),
      dicomElement(0x0020, 0x000e, 'UI', text(seriesUid)),
      dicomElement(0x0020, 0x0013, 'IS', text(String(k + 1))),
      dicomElement(0x0020, 0x0032, 'DS', text(`-96\\-96\\${k * 3}`)),
      dicomElement(0x0020, 0x0037, 'DS', text('1\\0\\0\\0\\1\\0')),
      dicomElement(0x0028, 0x0002, 'US', us(1)),
      dicomElement(0x0028, 0x0004, 'CS', text('MONOCHROME2')),
      dicomElement(0x0028, 0x0010, 'US', us(size)),
      dicomElement(0x0028, 0x0011, 'US', us(size)),
      dicomElement(0x0028, 0x0030, 'DS', text('3\\3')),
      dicomElement(0x0028, 0x0100, 'US', us(16)),
      dicomElement(0x0028, 0x0101, 'US', us(16)),
      dicomElement(0x0028, 0x0102, 'US', us(15)),
      dicomElement(0x0028, 0x0103, 'US', us(1)),
      dicomElement(0x0028, 0x1052, 'DS', text('0')),
      dicomElement(0x0028, 0x1053, 'DS', text('1')),
      dicomElement(0x7fe0, 0x0010, 'OW', pixels),
    ]);
    const file = Buffer.concat([
      Buffer.alloc(128),
      text('DICM'),
      dicomElement(0x0002, 0x0000, 'UL', length),
      meta,
      body,
    ]);
    writeFileSync(join(k < slices - 4 ? folder : join(folder, 'part2'), `IM${k + 1}`), file);
  }
  return folder;
}
