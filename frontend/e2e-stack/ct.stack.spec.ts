import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  createCase,
  signInToDashboard,
  startUpload,
  syntheticTorsoNifti,
  uniqueCode,
  upload,
  watchForErrors,
} from './support';

/**
 * How many different colours an element shows, from a screenshot decoded in the page (no image
 * library needed in Node). A canvas that did not draw is one flat colour; a drawn scene has
 * dozens. CI renders with software GL, so this works there too.
 */
async function distinctColours(page: Page, target: Locator): Promise<number> {
  const data = (await target.screenshot()).toString('base64');
  return page.evaluate(async (png) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.drawImage(image, 0, 0);
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const seen = new Set<number>();
    for (let p = 0; p < px.length; p += 4) {
      seen.add(((px[p] ?? 0) << 16) | ((px[p + 1] ?? 0) << 8) | (px[p + 2] ?? 0));
    }
    return seen.size;
  }, data);
}

/** More than a flat or near-flat picture: a few colours can come from borders and labels alone. */
const DRAWN = 8;

test('a technician uploads a CT, views it in MPR and runs the organ segmentation', async ({
  page,
}) => {
  test.setTimeout(600_000);
  const problems = watchForErrors(page);
  await signInToDashboard(page, 'tech');

  const caseId = await createCase(page, uniqueCode('E2E-CT'), 'end-to-end CT');
  // The ingest worker unpacks the NIfTI, normalises orientation and HU, and makes a thumbnail.
  await upload(
    page,
    caseId,
    { name: 'torso.nii.gz', mimeType: 'application/gzip', buffer: syntheticTorsoNifti() },
    'CT volume is ready',
  );

  // TotalSegmentator (--fast, CPU) in the AI worker; the viewer shows MPR meanwhile.
  // The job runs for tens of seconds, so the page always opens the live progress stream here (it
  // skips the stream only for a job that is already finished). This shows that the page reads the
  // stream through Nginx; the X-ray test reads a finished stream directly.
  const progressStream = page.waitForResponse((r) =>
    /\/api\/v1\/predictions\/[^/]+\/events$/.test(r.url()),
  );
  await page.getByRole('button', { name: 'Run AI' }).click();
  const stream = await progressStream;
  expect(stream.status()).toBe(200);
  expect(stream.headers()['content-type']).toContain('text/event-stream');
  await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
  for (const view of ['axial', 'coronal', 'sagittal']) {
    await expect(page.getByTestId(`mpr-${view}`)).toBeVisible();
  }
  // The numbers the viewer shows for this sample. The phantom is a NIfTI in Hounsfield units: it has
  // no DICOM window tags, so the window is the viewer's soft-tissue default for a CT (W 400 / L 40,
  // the same values as the preset in the viewer's CT window list) and the other presets are fixed
  // too.
  await expect(page.getByTestId('mpr-window')).toHaveText('W 400 / L 40');

  // The crosshair position follows from the file header (syntheticTorsoNifti: 110 x 90 x 70 voxels
  // of 3 mm, origin at minus half the size on each axis): the middle of the volume is RAS
  // (-1.5, -1.5, -1.5) mm, so LPS (1.5, 1.5, -1.5). The viewer prints it as soon as the volume is
  // shown, with no click. The middle of an even-sized grid is a rounding choice of the viewer, so it
  // is read with 2.5 mm of room: a flipped axis is off by 3 mm and a wrong spacing or a shifted
  // origin by more. Then one click in the axial view, right of and below the middle: screen right is
  // +x and screen down is +y (posterior) in LPS, so a flipped or swapped axis fails. The slice does
  // not change, so z stays. The AI worker keeps the CPU busy under software GL, so the click is
  // retried until the readout follows.
  const readout = async (): Promise<number[] | null> => {
    const text = (await page.getByTestId('mpr-crosshair').textContent()) ?? '';
    const found = /LPS, mm\): (-?[\d.]+), (-?[\d.]+), (-?[\d.]+)/.exec(text);
    return found ? found.slice(1).map(Number) : null;
  };
  const middle = [1.5, 1.5, -1.5];
  const offBy = (point: number[] | null) =>
    point ? Math.max(...point.map((v, n) => Math.abs(v - (middle[n] ?? 0)))) : Infinity;
  await expect
    .poll(async () => offBy(await readout()), { timeout: 30_000 })
    .toBeLessThanOrEqual(2.5);
  const axial = await page.getByTestId('mpr-axial').boundingBox();
  if (!axial) throw new Error('the axial view has no size');
  await expect(async () => {
    await page.mouse.click(
      axial.x + axial.width / 2 + axial.width / 5,
      axial.y + axial.height / 2 + axial.height / 5,
    );
    const [x = 0, y = 0, z = Infinity] = (await readout()) ?? [];
    expect(x).toBeGreaterThan(1.5 + 20);
    expect(y).toBeGreaterThan(1.5 + 20);
    expect(Math.abs(z - -1.5)).toBeLessThanOrEqual(2.5);
  }).toPass({ timeout: 30_000 });

  const presets = page.getByRole('radiogroup', { name: 'CT window presets' });
  await presets.getByText('Lung', { exact: true }).click();
  await expect(page.getByTestId('mpr-window')).toHaveText('W 1500 / L -600');
  await presets.getByText('Bone', { exact: true }).click();
  await expect(page.getByTestId('mpr-window')).toHaveText('W 1800 / L 400');
  await presets.getByText('Soft tissue', { exact: true }).click();
  await expect(page.getByTestId('mpr-window')).toHaveText('W 400 / L 40');
  // The axial view drew the phantom, not a blank canvas.
  await expect
    .poll(() => distinctColours(page, page.getByTestId('mpr-axial').locator('canvas').first()), {
      timeout: 30_000,
    })
    .toBeGreaterThan(DRAWN);

  await expect(page.getByText('Done', { exact: true }).first()).toBeVisible({ timeout: 480_000 });

  // A phantom has no real anatomy: the model may find a few structures or none, but it must finish
  // and the viewer must show its result either way.
  await expect(page.getByText(/^Structures: \d+$|^No structures found$/).first()).toBeVisible();
  if (await page.getByText(/^Structures: [1-9]\d*$/).count()) {
    await page.getByRole('tab', { name: '3D' }).click();
    await expect(page.getByTestId('mesh-canvas')).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => distinctColours(page, page.getByTestId('mesh-canvas').locator('canvas')), {
        timeout: 30_000,
      })
      .toBeGreaterThan(DRAWN);
  }
  expect(problems).toEqual([]);
});

test('a CT with too few slices is refused with the number found and the number needed', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const problems = watchForErrors(page);
  await signInToDashboard(page, 'tech');

  const caseId = await createCase(page, uniqueCode('E2E-FEW'), 'end-to-end refused CT');
  // The worker counts 8 slices and refuses the volume; core stores the reason with both numbers
  // and the page words it from the code. The worker's English sentence carries the same numbers
  // but is not shown for this code, so a text that came from anywhere else fails here.
  await startUpload(page, caseId, {
    name: 'short.nii.gz',
    mimeType: 'application/gzip',
    buffer: syntheticTorsoNifti({ slices: 8 }),
  });

  const alert = page.locator('.ant-alert-error');
  await expect(alert).toContainText('Slices found: 8. At least 20 are needed.', {
    timeout: 240_000,
  });
  await expect(alert.locator('[lang="en"]')).toHaveCount(0);
  await expect(alert).not.toContainText('the volume has');
  await expect(page.getByText('Upload failed', { exact: true }).first()).toBeVisible();

  await page.getByRole('button', { name: 'Choose another file' }).click();
  // The file step is open again with nothing picked, and the refusal is gone.
  await expect(page.locator('input[type=file]')).toHaveCount(1);
  await expect(page.getByTestId('picked-file')).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  expect(problems).toEqual([]);
});
