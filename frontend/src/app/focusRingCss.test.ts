import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio } from '@/test/contrast';

// Vitest runs with CSS off, so the rules are read from the stylesheet itself.
const source = readFileSync(path.resolve(import.meta.dirname, 'global.css'), 'utf8');

/** The stylesheet on one line per whitespace run, so a selector the formatter wrapped reads whole. */
const css = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ')
  .replace(/\( /g, '(')
  .replace(/ \)/g, ')');

interface Rule {
  selector: string;
  declarations: string[];
}

const rules: Rule[] = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({
  selector: (m[1] ?? '').trim(),
  declarations: (m[2] ?? '')
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean),
}));

/** The rules whose selector starts with `start`. */
const startingWith = (start: string) => rules.filter((r) => r.selector.startsWith(start));

/** What the two light rules leave out: the viewer, the side menu and the phone menu, whole. */
const LIGHT_ONLY =
  ':not(.viewer-theme, .viewer-theme *, .app-sider, .app-sider *, .app-nav-drawer, .app-nav-drawer *)';

const LIGHT_RING = ['outline-color: var(--teal-500) !important', 'outline-width: 2px !important'];

describe('focus rings on light surfaces', () => {
  const everything = ':is(:focus-visible, :focus-visible *)';
  const wrappers =
    ':is(.ant-checkbox, .ant-radio, .ant-radio-button-wrapper, .ant-tabs-tab, .ant-segmented-item, ' +
    '.ant-pagination-jump-prev, .ant-pagination-jump-next):has(:focus-visible)';

  it.each([
    ['the focused control and what is inside it', everything],
    ['the parts that draw a ring around the focused control', wrappers],
  ])('recolours %s with exactly the colour and width, both important', (_name, start) => {
    const found = startingWith(start);
    expect(found).toHaveLength(1);
    const [rule] = found;
    expect(rule?.declarations).toEqual(LIGHT_RING);
    // Only a ring the keyboard shows: no bare `:focus`, which a click would also match.
    expect(rule?.selector).toContain(':focus-visible');
    expect(rule?.selector).not.toMatch(/:focus(?!-visible)/);
    // The dark areas are left out whole, the area itself and everything under it.
    expect(rule?.selector).toBe(start + LIGHT_ONLY);
  });

  it('gives a filled button a 2 px gap, with nothing important', () => {
    const found = startingWith('.ant-btn.ant-btn-variant-solid:not(:disabled):focus-visible');
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual(['outline-offset: 2px']);
    expect(found[0]?.selector).toBe(
      '.ant-btn.ant-btn-variant-solid:not(:disabled):focus-visible' +
        ':not(.viewer-theme, .viewer-theme *, .app-sider *, .app-nav-drawer *)',
    );
  });

  it('makes no other rule important about an outline', () => {
    const important = rules.filter((r) =>
      r.declarations.some((d) => /^outline[a-z-]*:.*!important/.test(d)),
    );
    expect(important).toHaveLength(2);
    expect(important[0]?.selector.startsWith(everything)).toBe(true);
    expect(important[1]?.selector.startsWith(wrappers)).toBe(true);
  });

  it('keeps at least 4.3:1 (4.39 at the lowest) on every light surface and tint', () => {
    const teal = /--teal-500:\s*(#[0-9a-f]{6})/i.exec(css)?.[1];
    expect(teal).toBe('#0e7c86');
    const surfaces = [
      '#ffffff', // cards, header, modals, dropdowns
      '#f3f6f8', // page
      '#eef2f5', // table head, tags
      '#f5fafb', // row hover
      '#f0fafa', // demo account tile
      '#f5f5f5', // segmented track
      '#e6f4f5', // info alert
      '#fff1f0', // error alert
      '#fffbe6', // warning alert
      '#f6ffed', // success alert
    ];
    for (const surface of surfaces) {
      expect(contrastRatio(teal ?? '', surface), surface).toBeGreaterThanOrEqual(4.3);
    }
  });

  it('leaves the rings on the dark areas as they are', () => {
    for (const selector of [
      '.app-sider__brand:focus-visible',
      '.app-sider__trigger:focus-visible',
      '.app-nav-drawer__close:focus-visible',
      '.app-nav-drawer .ant-menu-dark .ant-menu-item:not(.ant-menu-item-disabled):focus-visible',
    ]) {
      const found = startingWith(selector);
      expect(found, selector).toHaveLength(1);
      expect(found[0]?.declarations.join(';'), selector).toMatch(
        /outline: 2px solid (var\(--teal-300\)|#5cc8cf)/,
      );
    }
  });
});
