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

interface Rule {
  selector: string;
  declarations: string[];
}

const rulesIn = (text: string): Rule[] =>
  Array.from(text.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({
    selector: (m[1] ?? '').trim(),
    declarations: (m[2] ?? '')
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean),
  }));

/**
 * The text between the braces of the block that opens right after `prelude`, and where it starts
 * and ends.
 */
function blockOf(prelude: string): { inner: string; start: number; end: number } | null {
  const start = css.indexOf(`${prelude} {`);
  if (start < 0) return null;
  const open = start + prelude.length + 1;
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') depth -= 1;
    if (depth === 0) return { inner: css.slice(open + 1, i), start, end: i };
  }
  return null;
}

/** How many blocks are open at `at`. */
function depthAt(at: number): number {
  let depth = 0;
  for (let i = 0; i < at; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') depth -= 1;
  }
  return depth;
}

const PHONE_LANDSCAPE =
  '@media (min-width: 552px) and (max-width: 575px) and (min-height: 314px) and (max-height: 500px)';
const LANDSCAPE =
  '@media (min-width: 576px) and (max-width: 1100px) and (min-height: 314px) and (max-height: 706px)';
const STACKED = '@media (max-width: 1100px)';

describe('the viewer on a short landscape window', () => {
  it('has its bounds in one media query, and no other query reads a height or an orientation', () => {
    const preludes = Array.from(css.matchAll(/@media[^{]*/g), (m) => m[0].trim());
    expect(preludes.filter((p) => p === LANDSCAPE)).toHaveLength(1);
    const others = preludes.filter((p) => p !== LANDSCAPE && p !== PHONE_LANDSCAPE);
    expect(others.filter((p) => /min-height|max-height|orientation/.test(p))).toEqual([]);
  });

  it('puts the series beside the image, the clipping panel beside the 3D scene, and sizes the first row from the banner and the measured header height', () => {
    const block = blockOf(LANDSCAPE);
    expect(block).not.toBeNull();
    expect(rulesIn(block?.inner ?? '')).toEqual([
      {
        selector: '.viewer-page:not(.viewer-page--loading)',
        declarations: [
          'grid-template-columns: 96px minmax(0, 1fr)',
          'grid-template-rows: calc(100vh - var(--banner-h) - var(--header-h))',
          'grid-template-rows: calc(100dvh - var(--banner-h) - var(--header-h))',
        ],
      },
      { selector: '.viewer-page__center', declarations: ['height: auto'] },
      { selector: '.viewer-page__series', declarations: ['display: block'] },
      {
        selector: '.series-thumb',
        declarations: ['width: 100%', 'margin-bottom: 8px', 'scroll-margin-block: 8px'],
      },
      {
        selector: '.panel-handle, .viewer-page__ai',
        declarations: ['grid-column: 1 / -1'],
      },
      {
        selector: '.mesh-view__body',
        declarations: [
          'grid-template-columns: minmax(0, 1fr) 240px',
          'grid-template-rows: minmax(0, 1fr)',
        ],
      },
      {
        selector: '.mesh-view__clip',
        declarations: ['border-top: 0', 'border-left: 1px solid var(--viewer-border)'],
      },
    ]);
  });

  it('comes after the stacked layout, at the top level', () => {
    const landscape = blockOf(LANDSCAPE);
    const stacked = blockOf(STACKED);
    expect(landscape).not.toBeNull();
    expect(stacked).not.toBeNull();
    expect(landscape?.start ?? 0).toBeGreaterThan(stacked?.end ?? Infinity);
    expect(depthAt(landscape?.start ?? 0)).toBe(0);
  });
});

const DESKTOP = '@media (min-width: 1101px)';

describe('the series column on a desktop', () => {
  it('gives a thumbnail the keyboard scrolls to room for its whole ring, from 1101 px only', () => {
    const preludes = Array.from(css.matchAll(/@media[^{]*/g), (m) => m[0].trim());
    expect(preludes.filter((p) => p === DESKTOP)).toHaveLength(1);
    const block = blockOf(DESKTOP);
    expect(depthAt(block?.start ?? 0)).toBe(0);
    expect(rulesIn(block?.inner ?? '')).toEqual([
      { selector: '.series-thumb', declarations: ['scroll-margin-block: 8px'] },
    ]);
    const margins = css.match(/\.series-thumb \{[^{}]*scroll-margin[^{}]*\}/g) ?? [];
    expect(
      margins,
      'the desktop rule and the two short-landscape rules, nothing in the base',
    ).toHaveLength(3);
  });
});
