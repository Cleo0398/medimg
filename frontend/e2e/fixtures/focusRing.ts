import { expect, type Locator, type Page } from '@playwright/test';
import { contrastRatio } from '../../src/test/contrast';

/** The ring on a light surface: the app's teal. */
export const LIGHT_RING = 'rgb(14, 124, 134)';
/** The ring on every dark surface: the side menu, the phone menu and the viewer. */
export const DARK_RING = 'rgb(92, 200, 207)';

/** `rgb(r, g, b)` or `rgba(r, g, b, a)` as `#rrggbb`. */
export function toHex(colour: string): string {
  const parts = colour.match(/[\d.]+/g)?.map(Number);
  if (!parts || parts.length < 3) throw new Error(`not a colour: ${colour}`);
  return `#${parts
    .slice(0, 3)
    .map((v) => Math.round(v).toString(16).padStart(2, '0'))
    .join('')}`;
}

export { contrastRatio };

/**
 * Moves the focus to `target` with the Tab key, so that `:focus-visible` applies. A click on the
 * page's top left corner first, which is the banner and never a control, puts the browser in
 * keyboard mode for the next press and starts the sequence at the top. The focus is never set from
 * script: after the mouse, Chromium does not show a ring on a button focused that way.
 */
export async function tabTo(page: Page, target: Locator) {
  const limit = 60;
  await page.mouse.click(1, 1);
  const handle = await target.elementHandle();
  if (!handle) throw new Error(`${String(target)} is not in the page`);
  try {
    for (let n = 0; n < limit; n += 1) {
      await page.keyboard.press('Tab');
      if (await handle.evaluate((el) => el === document.activeElement)) return;
    }
  } finally {
    await handle.dispose();
  }
  throw new Error(`Tab did not reach ${String(target)} in ${limit} presses`);
}

/** Tab inside an open dialog: a click elsewhere on the page would close it, so none is made. */
export async function tabWithin(page: Page, target: Locator) {
  for (let n = 0; n < 12; n += 1) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error(`Tab did not reach ${String(target)}`);
}

/** The ring of `control`, grown by its gap and width, starts at or below the bottom of the header. */
export async function expectBelowHeader(page: Page, control: Locator, ring: Ring) {
  const header = await page.locator('.app-header').boundingBox();
  const box = await control.boundingBox();
  if (!header || !box) throw new Error('the header or the control has no size');
  const reach = Number.parseFloat(ring.offset) + Number.parseFloat(ring.width);
  expect(box.y - reach, 'the ring starts below the header').toBeGreaterThanOrEqual(
    header.y + header.height - 0.5,
  );
}

/** One element of the page that draws an outline. */
export interface Ring {
  element: string;
  /** The element has the focus. */
  focused: boolean;
  /** The element holds the focused one, or is inside it: a ring antd draws on a part around it. */
  aroundFocus: boolean;
  colour: string;
  width: string;
  style: string;
  offset: string;
  /** The first opaque background outside the element: what the ring is drawn on. */
  surface: string;
  contrast: number;
  /** The ring's box, grown by its offset and width, and the box of each clipping ancestor. */
  clippedBy: string | null;
}

/** Every element of the page that draws an outline, with the surface behind it. */
export async function ringsOnPage(page: Page): Promise<Ring[]> {
  const found = await page.evaluate(() => {
    const out: Array<Omit<Ring, 'contrast'> & { surfaceRgb: string }> = [];
    const describe = (el: Element) => {
      const name = el.tagName.toLowerCase();
      const classes = String(el.getAttribute('class') ?? '')
        .split(' ')
        .filter((c) => c.startsWith('ant-') || c.startsWith('app-'))
        .slice(0, 2);
      return [name, ...classes].join('.');
    };
    const active = document.activeElement;
    for (const el of document.querySelectorAll('body *')) {
      const style = getComputedStyle(el);
      if (style.outlineStyle === 'none' || Number.parseFloat(style.outlineWidth) === 0) continue;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      let surfaceRgb = 'rgb(255, 255, 255)';
      for (let node = el.parentElement; node; node = node.parentElement) {
        const colour = getComputedStyle(node).backgroundColor;
        const parts = colour.match(/[\d.]+/g);
        if (parts && (parts.length < 4 || Number(parts[3]) >= 0.99)) {
          surfaceRgb = colour;
          break;
        }
      }
      const reach = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth);
      let clippedBy: string | null = null;
      for (let node = el.parentElement; node && !clippedBy; node = node.parentElement) {
        const parent = getComputedStyle(node);
        if (parent.overflowX === 'visible' && parent.overflowY === 'visible') continue;
        const outer = node.getBoundingClientRect();
        if (
          box.left - reach < outer.left - 0.5 ||
          box.right + reach > outer.right + 0.5 ||
          box.top - reach < outer.top - 0.5 ||
          box.bottom + reach > outer.bottom + 0.5
        )
          clippedBy = describe(node);
      }
      out.push({
        element: describe(el),
        focused: el === active,
        aroundFocus: !!active && (el.contains(active) || active.contains(el)),
        colour: style.outlineColor,
        width: style.outlineWidth,
        style: style.outlineStyle,
        offset: style.outlineOffset,
        surface: '',
        surfaceRgb,
        clippedBy,
      });
    }
    return out;
  });
  return found.map(({ surfaceRgb, ...ring }) => ({
    ...ring,
    surface: toHex(surfaceRgb),
    contrast: contrastRatio(toHex(ring.colour), toHex(surfaceRgb)),
  }));
}

/** What a check measured, for the record of the run. */
export function note(label: string, ring: Ring) {
  return `${label}: ${ring.width} ${ring.style} ${ring.colour}, offset ${ring.offset}, ${ring.contrast.toFixed(2)}:1 on ${ring.surface}`;
}

/**
 * After a Tab to the control: exactly one element of the page draws an outline, it is the focused
 * control or the part antd draws around it, and it is `colour` at 2 px, solid, with `offset`.
 */
export async function expectOnlyRing(
  page: Page,
  { colour, offset, around }: { colour: string; offset: string; around?: boolean },
): Promise<Ring> {
  const rings = await ringsOnPage(page);
  expect(
    rings.map((r) => r.element),
    'the elements that draw an outline',
  ).toHaveLength(1);
  const [ring] = rings as [Ring];
  if (around) expect(ring.aroundFocus, `${ring.element} is the ring part of the focus`).toBe(true);
  else expect(ring.focused, `${ring.element} has the focus`).toBe(true);
  expect({
    width: ring.width,
    style: ring.style,
    colour: ring.colour,
    offset: ring.offset,
  }).toEqual({
    width: '2px',
    style: 'solid',
    colour,
    offset,
  });
  return ring;
}

/** No element of the page draws an outline: what a mouse user sees. */
export async function expectNoRing(page: Page) {
  const rings = await ringsOnPage(page);
  expect(rings.map((r) => `${r.element} ${r.width} ${r.style} ${r.colour}`)).toEqual([]);
}

/** antd's slider handle colours on hover, press and drag inside the viewer. */
export const PRESS_RING = 'rgb(15, 108, 117)';
export const PRESS_HALO = 'rgba(15, 108, 117, 0.2)';
/** The handle's halo when the keyboard focuses it. */
export const DARK_HALO = 'rgba(92, 200, 207, 0.2)';
/** The viewer's error border. */
export const ERROR_BORDER = 'rgb(220, 107, 62)';
/** A field's border at rest in the viewer. */
export const REST_BORDER = 'rgb(42, 58, 72)';

/** What a slider handle draws on its `::after` right now. */
export interface HandleLook {
  ring: string;
  ringWidth: number;
  halo: string;
  haloWidth: number;
  haloStyle: string;
  /** The circle's width. */
  size: number;
  fill: string;
  /** The first opaque background behind the slider. */
  surface: string;
  contrastSurface: number;
  contrastFill: number;
  /** The ring and halo, grown from the handle's box, and the box of each clipping ancestor. */
  clippedBy: string | null;
}

/** Reads the ring, the halo and what they sit on, from the handle's `::after`. */
export async function handleLook(handle: Locator): Promise<HandleLook> {
  const read = await handle.evaluate((el) => {
    const after = getComputedStyle(el, '::after');
    const shadow =
      /(rgba?\([^)]*\))\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+(-?[\d.]+)px/.exec(
        after.boxShadow,
      );
    let surface = 'rgb(255, 255, 255)';
    for (let node = el.parentElement; node; node = node.parentElement) {
      const colour = getComputedStyle(node).backgroundColor;
      const parts = colour.match(/[\d.]+/g);
      if (parts && (parts.length < 4 || Number(parts[3]) >= 0.99)) {
        surface = colour;
        break;
      }
    }
    const size = Number.parseFloat(after.width);
    const box = el.getBoundingClientRect();
    const ringWidth = shadow ? Number.parseFloat(shadow[5] ?? '0') : 0;
    const haloWidth = after.outlineStyle === 'none' ? 0 : Number.parseFloat(after.outlineWidth);
    const reach = Math.max(0, (size - box.width) / 2) + ringWidth + haloWidth;
    let clippedBy: string | null = null;
    for (let node = el.parentElement; node && !clippedBy; node = node.parentElement) {
      const parent = getComputedStyle(node);
      if (parent.overflowX === 'visible' && parent.overflowY === 'visible') continue;
      const outer = node.getBoundingClientRect();
      if (
        box.left - reach < outer.left - 0.5 ||
        box.right + reach > outer.right + 0.5 ||
        box.top - reach < outer.top - 0.5 ||
        box.bottom + reach > outer.bottom + 0.5
      )
        clippedBy = `${node.tagName.toLowerCase()}.${String(node.getAttribute('class') ?? '').split(' ')[0] ?? ''}`;
    }
    return {
      ring: shadow?.[1] ?? '',
      ringWidth,
      halo: after.outlineColor,
      haloWidth,
      haloStyle: after.outlineStyle,
      size,
      fill: after.backgroundColor,
      surface,
      clippedBy,
    };
  });
  return {
    ...read,
    surface: toHex(read.surface),
    contrastSurface: read.ring ? contrastRatio(toHex(read.ring), toHex(read.surface)) : 0,
    contrastFill: read.ring ? contrastRatio(toHex(read.ring), toHex(read.fill)) : 0,
  };
}

/** What a field's wrapper draws as its focus border and halo. */
export async function fieldLook(wrapper: Locator) {
  return wrapper.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      colour: style.borderTopColor,
      width: style.borderTopWidth,
      style: style.borderTopStyle,
      shadow: style.boxShadow,
      outline: style.outlineStyle,
    };
  });
}
