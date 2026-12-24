import { expect, type Locator, type Page } from '@playwright/test';

/**
 * How many distinct colours the first PNG holds in the pixels where it differs from the second.
 * The two must be the same size.
 */
async function coloursWhereDifferent(page: Page, first: Buffer, second: Buffer): Promise<number> {
  const url = (png: Buffer) => `data:image/png;base64,${png.toString('base64')}`;
  return page.evaluate(
    async ([a, b]) => {
      const read = async (src: string) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('no 2d context');
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, canvas.width, canvas.height).data;
      };
      const [one, two] = [await read(a as string), await read(b as string)];
      if (one.length !== two.length) throw new Error('the two shots differ in size');
      const seen = new Set<number>();
      for (let i = 0; i < one.length; i += 4) {
        const same = one[i] === two[i] && one[i + 1] === two[i + 1] && one[i + 2] === two[i + 2];
        if (!same) seen.add(((one[i] ?? 0) << 16) | ((one[i + 1] ?? 0) << 8) | (one[i + 2] ?? 0));
      }
      return seen.size;
    },
    [url(first), url(second)],
  );
}

/**
 * The canvas in `target` shows an image. With the `overlays` (a selector list) hidden, a shot of
 * the element and a shot of it with every canvas hidden differ in pixels of at least two colours.
 * A canvas that a resize cleared and nothing drew again gives no difference, and one filled with a
 * single colour gives one colour, so neither passes. The colours counted are the canvas's own.
 */
export async function expectCanvasDrawn(
  page: Page,
  target: Locator,
  overlays: string,
  what: string,
) {
  const hide = `${overlays} { visibility: hidden !important; }`;
  const shown = await target.screenshot({ animations: 'disabled', style: hide, timeout: 10_000 });
  const cleared = await target.screenshot({
    animations: 'disabled',
    style: `${hide} canvas { visibility: hidden !important; }`,
    timeout: 10_000,
  });
  const colours = await coloursWhereDifferent(page, shown, cleared);
  expect(colours, `${what}: the canvas adds an image of more than one colour`).toBeGreaterThan(1);
}
