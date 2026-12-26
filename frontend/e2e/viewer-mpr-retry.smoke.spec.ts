/**
 * Real-browser check of the MPR tab's Retry on a CT study whose links have expired (production
 * build, mocked API and storage). Storage refuses a link signed as expired, and the study answers
 * with expired links until the case says otherwise, as after their 15 minutes. The automatic
 * refreshes ask for fresh links, get expired ones again and run out; Retry then asks once more
 * and loads the volume from that answer.
 */
import { expect, test } from '@playwright/test';
import { CT, openCt } from './fixtures/ctViewer';

test('the MPR Retry recovers once the automatic refreshes are used up', async ({ page }) => {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  let studyRequests = 0;
  page.on('request', (request) => {
    if (
      request.method() === 'GET' &&
      new URL(request.url()).pathname === `/api/v1/studies/${CT.study}`
    )
      studyRequests += 1;
  });
  const links = { expired: true };

  await openCt(page, { width: 1024, height: 768 }, { expiredStudyLinks: links });
  const error = page.locator('.mpr-view__status--error[role="alert"]');
  await expect(error, 'the volume could not load from the expired link').toBeVisible();
  await expect
    .poll(() => studyRequests, {
      message: 'the automatic refreshes are used up',
      timeout: 20_000,
    })
    .toBe(4);

  links.expired = false;
  await error.getByRole('button', { name: /Retry/ }).click();
  await expect(
    page.getByTestId('mpr-crosshair'),
    'the views are ready: the crosshair shows its position',
  ).toContainText(/LPS, mm/, { timeout: 30_000 });
  await expect(error, 'the error is gone once Retry has loaded the fresh link').toBeHidden();
  await expect.poll(() => studyRequests, { message: 'Retry asked for the study once' }).toBe(5);
  expect(problems).toEqual([]);
});
