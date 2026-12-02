import { expect, test, type Page } from '@playwright/test';
import { syntheticChestXray } from '../e2e/fixtures/png';
import {
  createCase,
  signInToDashboard,
  syntheticTorsoNifti,
  uniqueCode,
  upload,
  watchForErrors,
} from './support';

type Kind = 'xray' | 'ct';

const FILES: Record<Kind, { name: string; mimeType: string; ready: string; limitMs: number }> = {
  xray: { name: 'chest.png', mimeType: 'image/png', ready: 'Image is ready', limitMs: 180_000 },
  ct: {
    name: 'torso.nii.gz',
    mimeType: 'application/gzip',
    ready: 'CT volume is ready',
    limitMs: 120_000,
  },
};

/** Uploads a new study to a new case, runs the AI on it and waits until the run is Done. */
async function analyse(page: Page, kind: Kind, step: number) {
  const file = FILES[kind];
  const buffer = kind === 'ct' ? syntheticTorsoNifti() : syntheticChestXray(512);
  const caseId = await createCase(page, uniqueCode(`E2E-SEQ${step}`), `sequence step ${step}`);
  await upload(page, caseId, { ...file, buffer }, file.ready);
  await page.getByRole('button', { name: 'Run AI' }).click();
  await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
  await expect(page.getByText('Done', { exact: true }).first()).toBeVisible({
    timeout: file.limitMs,
  });
}

// One AI worker serves every job, so a CT after an X-ray (and an X-ray after a CT) runs in the
// same worker process: each run must still finish, one after another.
test('@ct-sequence one doctor runs X-ray, CT, X-ray and CT analyses one after another', async ({
  page,
}) => {
  test.setTimeout(900_000);
  const problems = watchForErrors(page);
  await signInToDashboard(page, 'doctor');

  const order: Kind[] = ['xray', 'ct', 'xray', 'ct'];
  for (const [index, kind] of order.entries()) {
    await test.step(`${index + 1}. ${kind} analysis reaches Done`, async () => {
      await analyse(page, kind, index + 1);
    });
  }
  expect(problems).toEqual([]);
});
