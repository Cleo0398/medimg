import { expect, type Page } from '@playwright/test';

/**
 * Waits until the phone menu has stopped sliding in. The slide is a translation, so the left edge
 * of the panel's wrapper goes from minus its width to 0; the menu has settled once two readings in
 * a row are 0, which a first frame cannot give.
 */
export async function expectMenuOpen(page: Page, message = 'the menu opens') {
  const wrapper = page.locator('.app-nav-drawer .ant-drawer-content-wrapper');
  let before = Number.NaN;
  await expect
    .poll(
      async () => {
        const left = await wrapper.evaluate((el) => el.getBoundingClientRect().left);
        const rested = Math.abs(left) <= 0.5 && Math.abs(before) <= 0.5;
        before = left;
        return rested;
      },
      { message },
    )
    .toBe(true);
}

/** The menu is removed from the page once it has slid out. */
export async function expectMenuClosed(page: Page) {
  await expect(page.locator('.app-nav-drawer')).toHaveCount(0);
}
