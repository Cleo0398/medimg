/** Helpers of the README screenshot tour: the settings it reads, and steady, checked shots. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';

/** The demo users' password, from the job that seeded the stack; never written in a file. */
export function tourPassword(): string {
  const password = process.env.E2E_DEMO_PASSWORD;
  if (!password) {
    throw new Error('E2E_DEMO_PASSWORD is not set: the tour needs the demo users password');
  }
  return password;
}

/** The folder for the pictures and the clip (`TOUR_OUT`, absolute); created when missing. */
export function outDir(): string {
  const dir = process.env.TOUR_OUT;
  if (!dir) throw new Error('TOUR_OUT is not set: give the absolute folder for the pictures');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The folder for review pictures that are not README pictures (`TOUR_REVIEW_OUT`, absolute);
 * created when missing. They go to their own artifact, so the README set stays exactly as listed.
 */
export function reviewDir(): string {
  const dir = process.env.TOUR_REVIEW_OUT;
  if (!dir)
    throw new Error('TOUR_REVIEW_OUT is not set: give the absolute folder for the review pictures');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Waits until the page stops changing: network quiet, fonts loaded, no spinner, no toast, and the
 * research-demo banner visible. A live stream may keep the network busy, so that wait is allowed
 * to time out; the other checks are not.
 */
export async function settle(page: Page): Promise<void> {
  // The pointer and focus would leave a hover tooltip or a focus ring on whatever they last touched.
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300);
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('.ant-spin-spinning')).toHaveCount(0);
  await expect(page.locator('.ant-message-notice, .ant-notification-notice')).toHaveCount(0);
  await expect(
    page.getByRole('note').filter({ hasText: /Research demo only|Bản demo phục vụ nghiên cứu/ }),
  ).toBeVisible();
}

/**
 * Saves `<TOUR_OUT>/<name>.png` (or `<folder>/<name>.png`) of the viewport once the page has settled. `area` limits it to the whole page or a clip. `problems` (from
 * `watchForErrors`) must be empty: a page with a console error is not worth a picture.
 */
export async function shot(
  page: Page,
  name: string,
  problems: string[] = [],
  area: { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number } } = {},
  folder: () => string = outDir,
): Promise<void> {
  await settle(page);
  expect(problems, `console or page errors before ${name}`).toEqual([]);
  await page.screenshot({
    path: join(folder(), `${name}.png`),
    animations: 'disabled',
    caret: 'hide',
    ...area,
  });
}

/**
 * True when the canvas under `testId` shows more than one colour, that is when the scene has drawn
 * something besides its background. The pixels come from a screenshot of the element, because a
 * WebGL canvas cannot be read back reliably from the page.
 */
export async function canvasHasContent(page: Page, testId: string): Promise<boolean> {
  const png = await page.getByTestId(testId).screenshot({ animations: 'disabled' });
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  return page.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) return false;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 4; i < data.length; i += 4) {
      if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2]) return true;
    }
    return false;
  }, dataUrl);
}
