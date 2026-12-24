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

const STACKED_3D = '@media (min-width: 576px) and (max-width: 1100px)';
const STACKED = '@media (max-width: 1100px)';
const LANDSCAPE =
  '@media (min-width: 576px) and (max-width: 1100px) and (min-height: 314px) and (max-height: 706px)';

describe('the 3D panel on a stacked window', () => {
  it('is capped at half the 3D area in one width-only query', () => {
    const preludes = Array.from(css.matchAll(/@media[^{]*/g), (m) => m[0].trim());
    expect(preludes.filter((p) => p === STACKED_3D)).toHaveLength(1);
    expect(STACKED_3D).not.toMatch(/height|orientation/);
  });

  it('holds one rule with one declaration', () => {
    const block = blockOf(STACKED_3D);
    expect(block).not.toBeNull();
    expect(rulesIn(block?.inner ?? '')).toEqual([
      {
        selector: '.mesh-view__body',
        declarations: ['grid-template-rows: minmax(0, 1fr) fit-content(50%)'],
      },
    ]);
  });

  it('sits at the top level, after the stacked layout and before the short-window block', () => {
    const block = blockOf(STACKED_3D);
    const stacked = blockOf(STACKED);
    const landscape = blockOf(LANDSCAPE);
    expect(block).not.toBeNull();
    expect(stacked).not.toBeNull();
    expect(landscape).not.toBeNull();
    expect(depthAt(block?.start ?? 0)).toBe(0);
    expect(block?.start ?? 0).toBeGreaterThan(stacked?.end ?? Infinity);
    expect(block?.end ?? Infinity).toBeLessThan(landscape?.start ?? 0);
  });
});
