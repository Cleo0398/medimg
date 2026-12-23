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

const rules: Rule[] = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({
  selector: (m[1] ?? '').trim(),
  declarations: (m[2] ?? '')
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean),
}));

/** The at-rules around the first rule whose selector is `selector`, outermost first. */
function enclosing(selector: string): string[] {
  const found = new RegExp(`(^|[{};]) ${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{`).exec(
    css,
  );
  const at = found ? found.index + 1 : -1;
  const open: string[] = [];
  let start = 0;
  for (let i = 0; i < at; i += 1) {
    if (css[i] === '{') open.push(css.slice(start, i).trim());
    if (css[i] === '{' || css[i] === '}' || css[i] === ';') start = i + 1;
    if (css[i] === '}') open.pop();
  }
  return open.filter((prelude) => prelude.startsWith('@'));
}

describe('height of the viewer', () => {
  const STACKED = '.viewer-page, .viewer-page--panel-hidden';

  it('is the window less the banner and the measured header, on two lines', () => {
    const found = rules.filter((r) => r.selector === '.viewer-page');
    expect(found).toHaveLength(1);
    expect(found[0]?.declarations).toEqual([
      'display: grid',
      'grid-template-columns: 96px minmax(0, 1fr) 412px',
      'height: calc(100vh - var(--banner-h) - var(--header-h))',
      'height: calc(100dvh - var(--banner-h) - var(--header-h))',
      'background: var(--viewer-bg)',
      'color: #d5e1ea',
      'position: relative',
    ]);
  });

  it('sits at the top level, and the stacked layout replaces it below 1101 px', () => {
    expect(enclosing('.viewer-page')).toEqual([]);
    const stacked = rules.filter((r) => r.selector === STACKED);
    expect(stacked).toHaveLength(1);
    expect(stacked[0]?.declarations).toEqual([
      'grid-template-columns: minmax(0, 1fr)',
      'height: auto',
    ]);
    expect(enclosing(STACKED)).toEqual(['@media (max-width: 1100px)']);
  });

  it('keeps no fixed header height and no floor in any height', () => {
    const heights = rules.flatMap((r) => r.declarations).filter((d) => /^(min-)?height\b/.test(d));
    expect(heights.length).toBeGreaterThan(0);
    for (const height of heights) {
      expect(height, height).not.toContain('var(--banner-h) - 64px');
      expect(height, height).not.toContain('max(var(--header-h)');
    }
  });

  it('starts the header height at zero for the pages that have no header', () => {
    const root = rules.filter((r) => r.selector === ':root');
    const starts = root.flatMap((r) => r.declarations).filter((d) => d.startsWith('--header-h'));
    expect(starts).toEqual(['--header-h: 0px']);
  });
});
