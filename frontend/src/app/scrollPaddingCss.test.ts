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

describe('scroll padding of the document', () => {
  it('has one scroll padding, on the root, built from the banner and header heights', () => {
    const padded = rules.filter((r) => r.declarations.some((d) => d.startsWith('scroll-padding')));
    expect(padded.map((r) => r.selector)).toEqual(['html']);
    expect(padded[0]?.declarations).toEqual([
      'scroll-padding-top: calc(var(--banner-h) + var(--header-h) + 8px)',
    ]);
  });

  it('starts the header height at zero, for the pages that have no header', () => {
    const root = rules.filter((r) => r.selector === ':root');
    expect(root.flatMap((r) => r.declarations)).toContain('--header-h: 0px');
  });

  it('leaves the About headings 8 px of margin and no banner term of their own', () => {
    const margins = rules.filter((r) => r.declarations.some((d) => d.startsWith('scroll-margin')));
    expect(margins.flatMap((r) => r.declarations).join(' ')).not.toContain('--banner-h');
    for (const selector of ['.about-page__body h2', '.about-page__body h3']) {
      const rule = rules.find(
        (r) =>
          r.selector === selector && r.declarations.some((d) => d.startsWith('scroll-margin-top')),
      );
      expect(rule?.declarations).toContain('scroll-margin-top: 8px');
    }
  });
});
