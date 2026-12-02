import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { syntheticChestXray } from '../e2e/fixtures/png';
import {
  DEMO_PASSWORD,
  createCase,
  signInToDashboard,
  syntheticTorsoNifti,
  uniqueCode,
  upload,
  watchForErrors,
} from './support';

/**
 * An admin pauses a queue on the Resources page; the worker stops taking work, the user is told
 * why it waits, and the work finishes by itself once the admin resumes. The worker re-checks the
 * pause every 2 s and core republishes it every 15 s, so waits below are bounded polls, not sleeps.
 */

const WORKER_APPLIED_MS = 60_000;

type QueueSettings = {
  paused: boolean;
  threads: number | null;
  minFreeMemoryBytes: number | null;
  version: number;
};

/**
 * Resumes both queues through the API, so a failed test never leaves the stack paused. It fails
 * loudly (a queue left paused would make every later spec time out far from the cause); a 409
 * (stale version) re-reads the settings and retries the PUT once.
 */
async function resumeAllQueues(request: APIRequestContext) {
  const login = await request.post('/api/v1/auth/login', {
    data: { username: 'admin', password: DEMO_PASSWORD },
  });
  await expect(login, 'admin login for queue cleanup').toBeOK();
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };

  const readSettings = async () => {
    const read = await request.get('/api/v1/admin/workers/settings', { headers });
    await expect(read, 'read worker settings for queue cleanup').toBeOK();
    return (await read.json()) as Record<'ai' | 'ingest', QueueSettings>;
  };

  let settings = await readSettings();
  for (const queue of ['ai', 'ingest'] as const) {
    for (let attempt = 1; settings[queue].paused; attempt++) {
      const row = settings[queue];
      const put = await request.put(`/api/v1/admin/workers/settings/${queue}`, {
        headers,
        data: {
          paused: false,
          threads: row.threads,
          minFreeMemoryBytes: row.minFreeMemoryBytes,
          version: row.version,
        },
      });
      if (put.status() === 409 && attempt === 1) {
        settings = await readSettings();
        continue;
      }
      await expect(put, `resume the ${queue} queue`).toBeOK();
      break;
    }
  }
}

async function pauseQueue(page: Page, card: RegExp, queueTitle: string, confirmTitle: string) {
  const region = page.getByRole('region', { name: card });
  await region.getByRole('button', { name: `Pause queue: ${queueTitle}` }).click();
  await page
    .getByRole('dialog', { name: confirmTitle })
    .getByRole('button', { name: 'Pause', exact: true })
    .click();
  await expect(region.getByText('Paused', { exact: true })).toBeVisible();
}

async function resumeQueue(page: Page, card: RegExp, queueTitle: string) {
  const region = page.getByRole('region', { name: card });
  await region.getByRole('button', { name: `Resume queue: ${queueTitle}` }).click();
  await expect(region.getByText('Running', { exact: true })).toBeVisible();
}

test.afterEach(async ({ request }) => {
  await resumeAllQueues(request);
});

test('a paused AI queue keeps a doctor’s job waiting, then runs it after the admin resumes', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(600_000);
  const problems = watchForErrors(page);
  const doctorContext = await browser.newContext({
    baseURL,
    locale: 'en-US',
    timezoneId: 'Pacific/Honolulu',
    viewport: { width: 1600, height: 900 },
  });
  try {
    const doctor = await doctorContext.newPage();
    const doctorProblems = watchForErrors(doctor);

    await signInToDashboard(page, 'admin');
    await page.goto('/admin/resources');
    await pauseQueue(page, /^AI jobs$/, 'AI jobs', 'Pause the AI queue?');
    // The worker has applied it once its own card says so (core republishes, the worker re-checks).
    await expect(
      page.getByRole('region', { name: /AI worker \(CPU\)/ }).getByText('Paused', { exact: true }),
    ).toBeVisible({ timeout: WORKER_APPLIED_MS });

    await signInToDashboard(doctor, 'doctor');
    const caseId = await createCase(doctor, uniqueCode('E2E-PAUSE'), 'end-to-end queue pause');
    await upload(
      doctor,
      caseId,
      { name: 'chest.png', mimeType: 'image/png', buffer: syntheticChestXray(512) },
      'Image is ready',
    );
    await doctor.getByRole('button', { name: 'Run AI' }).click();
    await expect(doctor).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);

    const queued = doctor.getByText('Queued', { exact: true }).first();
    await expect(queued).toBeVisible({ timeout: 30_000 });
    await expect(doctor.getByText(/AI processing is paused by an administrator/)).toBeVisible({
      timeout: 30_000,
    });
    // It stays queued while paused: poll the same page for 10 s and fail if it ever leaves.
    const since = Date.now();
    await expect
      .poll(
        async () => {
          await expect(queued).toBeVisible({ timeout: 1_000 });
          return Date.now() - since;
        },
        { intervals: [1_000], timeout: 30_000 },
      )
      .toBeGreaterThan(10_000);

    await resumeQueue(page, /^AI jobs$/, 'AI jobs');
    await expect(doctor.getByText('Done', { exact: true }).first()).toBeVisible({
      timeout: 180_000,
    });
    await expect(doctor.getByText(/AI processing is paused by an administrator/)).toHaveCount(0);
    expect(doctorProblems).toEqual([]);
  } finally {
    await doctorContext.close();
  }
  expect(problems).toEqual([]);
});

test('a paused import queue keeps a CT upload waiting, then processes it after the admin resumes', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(600_000);
  const problems = watchForErrors(page);
  const techContext = await browser.newContext({
    baseURL,
    locale: 'en-US',
    timezoneId: 'Pacific/Honolulu',
    viewport: { width: 1600, height: 900 },
  });
  try {
    const tech = await techContext.newPage();
    const techProblems = watchForErrors(tech);

    await signInToDashboard(page, 'admin');
    await page.goto('/admin/resources');
    await pauseQueue(
      page,
      /^Uploads to process/,
      'Uploads to process (CT, DICOM, ZIP)',
      'Pause the import queue?',
    );
    await expect(
      page.getByRole('region', { name: /Ingest worker/ }).getByText('Paused', { exact: true }),
    ).toBeVisible({ timeout: WORKER_APPLIED_MS });

    await signInToDashboard(tech, 'tech');
    const caseId = await createCase(tech, uniqueCode('E2E-PAUSE-CT'), 'end-to-end import pause');
    await tech.goto(`/upload?caseId=${caseId}`);
    await expect(tech.getByText(/^Selected case: /)).toBeVisible();
    await tech.getByRole('button', { name: 'Next' }).click();
    await tech.locator('input[type=file]').setInputFiles({
      name: 'torso.nii.gz',
      mimeType: 'application/gzip',
      buffer: syntheticTorsoNifti(),
    });
    await tech.getByRole('button', { name: 'Upload' }).click();
    await expect(tech.getByText(/Image import is paused by an administrator/)).toBeVisible({
      timeout: 60_000,
    });
    await expect(tech.getByText('CT volume is ready', { exact: true })).toHaveCount(0);

    await resumeQueue(page, /^Uploads to process/, 'Uploads to process (CT, DICOM, ZIP)');
    await expect(tech.getByText('CT volume is ready', { exact: true })).toBeVisible({
      timeout: 240_000,
    });
    expect(techProblems).toEqual([]);
  } finally {
    await techContext.close();
  }
  expect(problems).toEqual([]);
});
