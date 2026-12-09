import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  createCase,
  signInToDashboard,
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
  await page.getByRole('button', { name: 'Run AI' }).click();
  await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
  await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
  for (const view of ['axial', 'coronal', 'sagittal']) {
    await expect(page.getByTestId(`mpr-${view}`)).toBeVisible();
  }
  // The numbers the viewer shows for this sample. The phantom is a NIfTI in Hounsfield units: it has
  // no DICOM window tags, so the window is the viewer's soft-tissue default for a CT (W 400 / L 40,
  // the same values as the preset in the viewer's CT window list) and the other presets are fixed
  // too. The crosshair starts at the middle of the volume, which follows from the file header
  // (syntheticTorsoNifti: 110 x 90 x 70 voxels of 3 mm, origin at minus half the size on each
  // axis): the centre voxel is at RAS (-1.5, -1.5, -1.5) mm, so LPS (1.5, 1.5, -1.5). It is read
  // with half a voxel (1.5 mm) of room, because the centre of an even-sized grid is a rounding
  // choice of the viewer (the exact centre is off by 0, a snap to a voxel by 1.5); a flipped axis
  // is off by 3 mm and a wrong spacing or a shifted origin by more, so they fail.
  await expect(page.getByTestId('mpr-window')).toHaveText('W 400 / L 40');
  await expect
    .poll(async () => {
      const text = (await page.getByTestId('mpr-crosshair').textContent()) ?? '';
      const found = /LPS, mm\): (-?[\d.]+), (-?[\d.]+), (-?[\d.]+)/.exec(text);
      if (!found) return Infinity;
      const expected = [1.5, 1.5, -1.5];
      return Math.max(...found.slice(1).map((v, n) => Math.abs(Number(v) - (expected[n] ?? 0))));
    })
    .toBeLessThanOrEqual(1.5);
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
