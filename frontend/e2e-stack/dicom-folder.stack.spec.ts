import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  createCase,
  signInToDashboard,
  syntheticDicomSeriesFolder,
  uniqueCode,
  watchForErrors,
} from './support';

test('a technician uploads a DICOM series as a folder and gets a CT volume', async ({ page }) => {
  test.setTimeout(300_000);
  const problems = watchForErrors(page);
  const folder = syntheticDicomSeriesFolder({ slices: 24 });
  try {
    await signInToDashboard(page, 'tech');
    const caseId = await createCase(page, uniqueCode('E2E-FOLDER'), 'end-to-end DICOM folder');

    await page.goto(`/upload?caseId=${caseId}`);
    await expect(page.getByText(/^Selected case: /)).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('Folder', { exact: true }).click();
    await page.locator('input[type=file]').setInputFiles(folder);
    await expect(page.getByTestId('picked-folder')).toContainText('24 DICOM files');
    await page.getByRole('button', { name: 'Upload' }).click();

    // The browser packs the folder into one ZIP; the ingest worker reads it as a series.
    await expect(page.getByText('CT volume is ready', { exact: true })).toBeVisible({
      timeout: 240_000,
    });
    await page.getByRole('button', { name: 'Open viewer' }).click();
    await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}/);
    await expect(page.getByText('Loading CT volume…')).toBeHidden({ timeout: 60_000 });
    for (const view of ['axial', 'coronal', 'sagittal']) {
      await expect(page.getByTestId(`mpr-${view}`)).toBeVisible();
    }
    expect(problems).toEqual([]);
  } finally {
    rmSync(dirname(folder), { recursive: true, force: true });
  }
});
