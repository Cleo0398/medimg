/**
 * Real-browser check of the MPR tab's Retry on a CT study whose links have expired (production
 * build, mocked API and storage), by keyboard. Storage refuses a link signed as expired. The volume
 * Retry keeps its button and its focus through a failed press and hands the focus to the view once
 * the volume loads. The segmentation mask, whose link expired too, fails until Retry asks for the
 * prediction again and loads the fresh link from that answer.
 */
import { expect, test } from '@playwright/test';
import { CT, openCt } from './fixtures/ctViewer';

test('the MPR volume and mask Retry recover from expired links and keep the focus', async ({
  page,
}) => {
  // The ceiling covers opening the study (up to 60 s for the volume) and the presses; the
  // case itself takes a few seconds.
  test.setTimeout(90_000);
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  const requests = { study: 0, prediction: 0, volume: 0, mask: 0 };
  page.on('request', (request) => {
    if (request.method() !== 'GET') return;
    const path = new URL(request.url()).pathname;
    if (path === `/api/v1/studies/${CT.study}`) requests.study += 1;
    if (path === `/api/v1/predictions/${CT.job}`) requests.prediction += 1;
    if (path.endsWith('/volume.nii.gz')) requests.volume += 1;
  });
  page.on('response', (response) => {
    if (response.url().includes('/segmentation.nii.gz') && response.status() === 200)
      requests.mask += 1;
  });
  const study = { expired: true };
  const mask = { expired: true };

  await openCt(
    page,
    { width: 1024, height: 768 },
    { expiredStudyLinks: study, expiredMaskLinks: mask },
  );
  const volumeBlock = page.locator('.mpr-view__status[role="alert"]');
  const volumeError = page.locator('.mpr-view__status--error[role="alert"]');
  const volumeRetry = volumeBlock.getByRole('button', { name: /Retry/ });
  await expect(volumeError, 'the volume could not load from the expired link').toBeVisible();
  await expect
    .poll(() => requests.study, {
      message: 'the automatic refreshes are used up',
      timeout: 20_000,
    })
    .toBe(4);

  await volumeRetry.focus();
  await page.keyboard.press('Enter');
  await expect(
    volumeRetry,
    'the button keeps the focus while the volume is asked for',
  ).toBeFocused();
  await expect
    .poll(() => requests.study, { message: 'the failed press asked for the study once' })
    .toBe(5);
  await expect(volumeError, 'the error is back after the failed press').toBeVisible();
  await expect(volumeRetry, 'the button has the focus after the failed press').toBeFocused();

  study.expired = false;
  await page.keyboard.press('Enter');
  await expect(
    page.getByTestId('mpr-crosshair'),
    'the views are ready: the crosshair shows its position',
  ).toContainText(/LPS, mm/, { timeout: 30_000 });
  await expect(volumeBlock, 'the volume block is gone once the volume has loaded').toBeHidden();
  await expect(page.getByTestId('mpr-axial'), 'the focus moved to the active view').toBeFocused();
  const volumeLoads = requests.volume;

  const maskNotice = page.locator('.mpr-view__notice-wrap');
  const maskRetry = maskNotice.getByRole('button', { name: /Retry/ });
  await expect(maskNotice, 'the mask could not load from its expired link').toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId('mpr-axial'), 'the error did not take the focus').toBeFocused();
  await maskRetry.focus();
  const before = requests.prediction;
  await page.keyboard.press('Enter');
  await expect
    .poll(() => requests.prediction, { message: 'the failed press asked for the prediction once' })
    .toBe(before + 1);
  await expect(maskRetry, 'the failed press has ended').not.toHaveClass(/ant-btn-loading/);
  await expect(maskNotice, 'the error is back after the failed press').toBeVisible();
  await expect(maskRetry, 'the button has the focus after the failed press').toBeFocused();

  mask.expired = false;
  await page.keyboard.press('Enter');
  await expect
    .poll(() => requests.prediction, { message: 'the press asked for the prediction once more' })
    .toBe(before + 2);
  await expect(maskNotice, 'the mask error is gone once the fresh link has loaded').toBeHidden();
  await expect(page.getByText('Loading segmentation'), 'the loading badge is gone').toBeHidden();
  await expect
    .poll(() => requests.mask, { message: 'storage served the segmentation' })
    .toBeGreaterThan(0);
  await expect(page.getByTestId('mpr-axial'), 'the focus moved to the active view').toBeFocused();
  expect(requests.volume, 'the volume was not loaded again').toBe(volumeLoads);
  expect(problems).toEqual([]);
});
