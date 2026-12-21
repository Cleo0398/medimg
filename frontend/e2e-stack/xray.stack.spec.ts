import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { syntheticChestXray } from '../e2e/fixtures/png';
import {
  createCase,
  DEMO_PASSWORD,
  settled,
  signIn,
  signInToDashboard,
  uniqueCode,
  upload,
  watchForErrors,
} from './support';

/** Where the signed report PDF is kept, so the CI job can upload this file and nothing else from the run. */
const REPORT_PDF_PATH = path.resolve(import.meta.dirname, '../test-results/report-pdf/report.pdf');

const REPORT_MESSAGES_EN = path.resolve(
  import.meta.dirname,
  '../../backend/core-service/src/main/resources/report/messages_en.properties',
);

/** One line of the report messages the server uses, read from the file so that the copy cannot drift. */
function reportMessage(key: string): string {
  const line = readFileSync(REPORT_MESSAGES_EN, 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${key}=`));
  if (!line) throw new Error(`report message ${key} not found`);
  return line.slice(key.length + 1);
}

test('a doctor takes a chest X-ray from upload to a signed PDF report', async ({
  page,
}, testInfo) => {
  const problems = watchForErrors(page);
  await signInToDashboard(page, 'doctor');

  const code = uniqueCode('E2E-CXR');
  const caseId = await createCase(page, code, 'end-to-end chest X-ray');
  await upload(
    page,
    caseId,
    { name: 'chest.png', mimeType: 'image/png', buffer: syntheticChestXray(512) },
    'Image is ready',
  );

  // The real model (TorchXRayVision) runs in the AI worker; the viewer follows the job live.
  await page.getByRole('button', { name: 'Run AI' }).click();
  await expect(page).toHaveURL(/\/studies\/[0-9a-f-]{36}\?job=/);
  await expect(page.getByText('Done', { exact: true }).first()).toBeVisible({ timeout: 180_000 });
  // The findings show a score from 0 to 1 with two decimals, not a percentage.
  await expect(page.getByRole('columnheader', { name: /Score/ })).toBeVisible();
  await expect(page.locator('.confidence__value').first()).toHaveText(/^[01]\.\d\d$/);

  // The input check: the synthetic X-ray is a drawn shape, not a chest X-ray. The real check scores
  // it far above the threshold (about 4.5 against 2.5), so the API says WARNING with this one reason.
  const jobId = new URL(page.url()).searchParams.get('job') ?? '';
  expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
  const studyId = /\/studies\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
  type Check = { status: string; reasons: Array<{ code: string }>; version: string };
  // The page reloads so the notice is shown from a fresh load. The API results are read with direct
  // calls: the browser's own responses can lose their body (the page repeats or cancels requests
  // around a reload), which made `response.json()` fail with "No resource with given identifier".
  await page.reload();
  const login = await page.request.post('/api/v1/auth/login', {
    data: { username: 'doctor', password: DEMO_PASSWORD },
  });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const auth = { Authorization: `Bearer ${accessToken}` };
  // The progress stream works through Nginx. The page opens it only while the job is not finished,
  // and a warm worker can finish before the page's first read, so the page's own request is not
  // certain to happen. For a finished job the server sends the `done` event and closes the stream,
  // so a direct request returns at once with the headers and the event.
  const stream = await page.request.get(`/api/v1/predictions/${jobId}/events`, {
    headers: { ...auth, Accept: 'text/event-stream' },
  });
  expect(stream.status()).toBe(200);
  expect(stream.headers()['content-type']).toContain('text/event-stream');
  expect(await stream.text()).toContain('event:done');
  const runResponse = await page.request.get(`/api/v1/predictions/${jobId}`, { headers: auth });
  expect(runResponse.status()).toBe(200);
  const run = (await runResponse.json()) as { status: string; inputCheck: Check | null };
  const runsResponse = await page.request.get(`/api/v1/studies/${studyId}/predictions`, {
    headers: auth,
  });
  expect(runsResponse.status()).toBe(200);
  const runs = (await runsResponse.json()) as Array<{ jobId: string; inputCheck: Check | null }>;
  const expectWarned = (check: Check | null | undefined) => {
    expect(check?.status).toBe('WARNING');
    expect(check?.reasons.map((r) => r.code)).toEqual(['NOT_CHEST_XRAY']);
    expect(check?.version).toBe('1');
  };
  expect(run.status).toBe('DONE');
  expectWarned(run.inputCheck);
  expectWarned(runs.find((r) => r.jobId === jobId)?.inputCheck);

  // The panel says so above the findings, which are still there; the history carries the tag.
  const notice = page.getByTestId('input-check-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('This image may not be a chest X-ray');
  await expect(notice.locator('li')).toHaveText(['It does not look like a chest X-ray.']);
  const noticeBox = await notice.boundingBox();
  const firstAccept = await page
    .getByRole('button', { name: /^Accept / })
    .first()
    .boundingBox();
  expect((noticeBox?.y ?? 0) + (noticeBox?.height ?? 0)).toBeLessThanOrEqual(firstAccept?.y ?? 0);
  await expect(page.locator('.ant-tag.run-history__warn-tag')).toHaveText('Image warning');
  const accept = page.getByRole('button', { name: /^Accept / }).first();
  await expect(accept).toBeEnabled();
  const label = (await accept.getAttribute('aria-label'))?.replace(/^Accept /, '') ?? '';
  expect(label).not.toBe('');
  await accept.click();
  await expect(page.getByText('Accepted', { exact: true }).first()).toBeVisible();

  // The draft is filled from the accepted finding; signing makes the PDF.
  await page.getByRole('button', { name: 'Open report' }).click();
  await expect(page).toHaveURL(/\/report$/);
  await page.getByRole('button', { name: 'Create report' }).click();
  await expect(page.getByText('Draft, version 1')).toBeVisible();
  // The draft names the finding in words; the button may still carry the raw model label.
  const named = label.replace(/_/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(page.getByLabel('Findings')).toHaveValue(new RegExp(named, 'i'));
  // The warning travels with the report: one note line under the technique's model line.
  const technique = page.getByRole('textbox', { name: 'Technique' });
  await expect
    .poll(() => technique.inputValue())
    .toContain(reportMessage('technique.inputCheck.NOT_CHEST_XRAY'));
  await page.getByLabel('Impression').fill('End-to-end test impression.');
  await expect(page.getByTestId('save-state')).toHaveText('All changes saved', { timeout: 15_000 });

  // Words typed right before a log-out are saved first: they are there at the next sign-in.
  const reportUrl = page.url();
  await page.getByLabel('Impression').fill('Impression typed right before the log-out.');
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  // The sign-in may land on the dashboard or back on the report, so wait for the header only.
  await signIn(page, 'doctor');
  await expect(page.getByRole('button', { name: 'Log out', exact: true })).toBeVisible();
  await page.goto(reportUrl);
  await expect(page.getByLabel('Impression')).toHaveValue(
    'Impression typed right before the log-out.',
  );
  await page.getByRole('button', { name: /Sign and finalize/ }).click();
  const confirm = await settled(
    page.getByRole('dialog', { name: 'Sign and finalize this report?' }),
  );
  await confirm.getByRole('button', { name: 'Sign' }).click();
  await expect(page.getByText('Signed report, version 1')).toBeVisible({ timeout: 60_000 });

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Download PDF/ }).click(),
  ]);
  const pdf = readFileSync(await download.path());
  expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(pdf.length).toBeGreaterThan(5_000);
  // Kept for the CI artifact, so the layout can be looked at once after a library change.
  mkdirSync(path.dirname(REPORT_PDF_PATH), { recursive: true });
  writeFileSync(REPORT_PDF_PATH, pdf);
  await testInfo.attach('report.pdf', { body: pdf, contentType: 'application/pdf' });

  // The case page lists the study and its AI run.
  await page.goto(`/cases/${caseId}`);
  await expect(page.getByText(code).first()).toBeVisible();
  await expect(page.getByText('cxr-multilabel').first()).toBeVisible();
  expect(problems).toEqual([]);
});
