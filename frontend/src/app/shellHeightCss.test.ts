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

/** The full-height rules of the shell and of the pages outside it: a `vh` line, then its `dvh` twin. */
const PAIRS: Record<string, string[]> = {
  '.app-shell': ['min-height: 100vh', 'min-height: 100dvh'],
  '.app-shell__main': ['min-height: 100vh', 'min-height: 100dvh'],
  '.app-sider': ['height: calc(100vh - var(--banner-h))', 'height: calc(100dvh - var(--banner-h))'],
  '.about-page': ['min-height: 100vh', 'min-height: 100dvh'],
  '.login-page': ['min-height: 100vh', 'min-height: 100dvh'],
  '.login-page__body': [
    'min-height: calc(100vh - var(--banner-h))',
    'min-height: calc(100dvh - var(--banner-h))',
  ],
};

describe('the shell and the full-height pages on a tablet', () => {
  it('take their height from the window as a vh line, then the same line in dvh', () => {
    for (const [selector, lines] of Object.entries(PAIRS)) {
      const own = all.filter((r) => r.selector === selector && r.depth === 0);
      expect(own, selector).toHaveLength(1);
      const heights = (own[0]?.declarations ?? []).filter((d) => /^(min-|max-)?height\s*:/.test(d));
      expect(heights, selector).toEqual(lines);
    }
  });

  it('leaves no full-window vh line without its dvh twin right after it', () => {
    for (const rule of all) {
      rule.declarations.forEach((d, i) => {
        if (!/\b100vh\b/.test(d)) return;
        expect(rule.declarations[i + 1], `${rule.selector}: ${d}`).toBe(
          d.replace('100vh', '100dvh'),
        );
      });
    }
  });
});
