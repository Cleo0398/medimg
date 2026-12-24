import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Vitest runs with CSS off, so the rules are read from the stylesheet itself.
const source = readFileSync(path.resolve(import.meta.dirname, 'global.css'), 'utf8');

/** The stylesheet on one line per whitespace run, so a selector the formatter wrapped reads whole. */
const css = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ')
  .replace(/\( /g, '(')
  .replace(/ \)/g, ')');

interface Found {
  selector: string;
  declarations: string[];
  depth: number;
}

/** Every rule of the stylesheet with the number of blocks open around it. */
function rules(): Found[] {
  let depth = 0;
  let seen = 0;
  return Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => {
    for (const ch of css.slice(seen, m.index)) {
      if (ch === '{') depth += 1;
      if (ch === '}') depth -= 1;
    }
    seen = m.index + m[0].length;
    return {
      selector: (m[1] ?? '').trim(),
      declarations: (m[2] ?? '')
        .split(';')
        .map((d) => d.trim())
        .filter(Boolean),
      depth,
    };
  });
}

const all = rules();

/** The rules of the fold: these are the only ones this file looks at. */
const FOLD: Record<string, string[]> = {
  '.mesh-view__body.mesh-view__body--fold': ['position: relative'],
  '.mesh-view__fold': [
    'display: flex',
    'align-items: center',
    'gap: 8px',
    'width: 100%',
    'height: 40px',
    'padding: 0 12px',
    'border: 0',
    'border-top: 1px solid var(--viewer-border)',
    'background: #142231',
    'color: #c5d4df',
    'font: inherit',
    'font-size: 12px',
    'text-align: start',
    'cursor: pointer',
  ],
  '.mesh-view__fold:hover': ['background: #1b3042'],
  '.mesh-view__fold:focus-visible': ['outline: 2px solid #5cc8cf', 'outline-offset: -2px'],
  '.mesh-view__fold-label': [
    'flex: 1',
    'min-width: 0',
    'overflow: hidden',
    'text-overflow: ellipsis',
    'white-space: nowrap',
    'font-size: 13px',
  ],
  '.mesh-view__clip-tag': [
    'display: inline-flex',
    'align-items: center',
    'gap: 4px',
    'white-space: nowrap',
    'color: #f2c078',
  ],
  '.mesh-view__clip legend .mesh-view__clip-tag': [
    'float: right',
    'font-size: 12px',
    'letter-spacing: normal',
    'text-transform: none',
  ],
  '.mesh-view__body--fold .mesh-view__clip': [
    'position: absolute',
    'left: 0',
    'right: 0',
    'bottom: 40px',
    'max-height: calc((100% - 40px) / 2)',
    'z-index: 2',
    'border-left: 0',
    'border-top: 1px solid var(--viewer-border)',
  ],
};

/** The thumbs of the clipping panel keep their focus ring off the panel's scroll edge. */
const MARGIN: Record<string, string[]> = {
  '.mesh-view__clip .ant-slider-handle': ['scroll-margin-block: 8px'],
};

describe('the clipping panel folded on a phone', () => {
  it('has each of its rules once, with its exact declarations, at the top level', () => {
    for (const [selector, declarations] of Object.entries(FOLD)) {
      const own = all.filter((r) => r.selector === selector && r.depth === 0);
      expect(own, selector).toHaveLength(1);
      expect(own[0]?.declarations, selector).toEqual(declarations);
      expect(own[0]?.depth, selector).toBe(0);
    }
  });

  it('keeps the focused thumb 8 px off the edge of the panel it scrolls in', () => {
    for (const [selector, declarations] of Object.entries(MARGIN)) {
      const own = all.filter((r) => r.selector === selector);
      expect(own, selector).toHaveLength(1);
      expect(own[0]?.declarations, selector).toEqual(declarations);
      expect(own[0]?.depth, selector).toBe(0);
    }
  });

  it("keeps the panel's padding and border, which set the open sheet's smallest height", () => {
    const own = all.filter((r) => r.selector === '.mesh-view__clip' && r.depth === 0);
    expect(own).toHaveLength(1);
    const declarations = own[0]?.declarations ?? [];
    const sides = declarations.filter((d) =>
      /^(padding[\w-]*|border|border-(?:top|bottom|block)[\w-]*)\s*:/.test(d),
    );
    expect(sides).toEqual(['padding: 12px', 'border: 0']);
  });

  it('draws the bar with its top and bottom edges in the text colour under forced colours', () => {
    const own = all.filter((r) => r.selector === '.mesh-view__fold' && r.depth === 1);
    expect(own).toHaveLength(1);
    expect(own[0]?.declarations).toEqual([
      'border-top: 1px solid CanvasText',
      'border-bottom: 1px solid CanvasText',
    ]);
    const query = /@media \(forced-colors: active\) \{ \.mesh-view__fold \{/;
    expect(query.test(css)).toBe(true);
  });

  it('moves nothing and imposes nothing: no transition, animation, viewport unit or !important', () => {
    let checked = 0;
    for (const selector of Object.keys(FOLD)) {
      for (const rule of all.filter((r) => r.selector === selector)) {
        checked += 1;
        const text = rule.declarations.join(';');
        expect(text, selector).not.toMatch(/transition|animation|\d(vh|dvh)\b|!important/);
      }
    }
    // The bar's forced-colours rule is one more.
    expect(checked).toBe(Object.keys(FOLD).length + 1);
  });
});
