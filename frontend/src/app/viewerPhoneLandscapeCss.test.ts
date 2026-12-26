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
const PHONE = '@media (max-width: 575px)';

/** How many rules outside the block name `.app-header`: the number the stylesheet had without it. */
const HEADER_RULES_OUTSIDE = 26;

/** How many rules outside the block name `.viewer-page__hint`: global.css L1872 and L1879 before it. */
const HINT_RULES_OUTSIDE = 2;

describe('the viewer on a phone held sideways under 576 px wide', () => {
  it('has its bounds in one media query, at the top level', () => {
    const preludes = Array.from(css.matchAll(/@media[^{]*/g), (m) => m[0].trim());
    expect(preludes.filter((p) => p === PHONE_LANDSCAPE)).toHaveLength(1);
    expect(depthAt(blockOf(PHONE_LANDSCAPE)?.start ?? 0)).toBe(0);
  });

  it('puts the series beside the image, sizes the first row from the banner and the measured header height, and makes the header one row, and hides the MPR hint from sight', () => {
    const block = blockOf(PHONE_LANDSCAPE);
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
      { selector: '.viewer-page__center', declarations: ['height: auto', 'min-height: 0'] },
      { selector: '.viewer-page__canvas, .mpr-view__grid', declarations: ['min-height: 0'] },
      { selector: '.viewer-page__series', declarations: ['display: block'] },
      {
        selector: '.series-thumb',
        declarations: ['width: 100%', 'margin-bottom: 8px', 'scroll-margin-block: 8px'],
      },
      { selector: '.panel-handle, .viewer-page__ai', declarations: ['grid-column: 1 / -1'] },
      {
        selector: '.app-main--viewer > .app-header',
        declarations: ['height: 64px', 'padding: 0 12px !important', 'flex-wrap: nowrap'],
      },
      {
        selector: '.app-main--viewer > .app-header .app-header__tagline',
        declarations: ['display: none'],
      },
      {
        selector: '.app-main--viewer > .app-header .app-header__actions',
        declarations: ['margin-inline-start: auto', 'flex-wrap: nowrap !important'],
      },
      {
        selector: '.mpr-view > .viewer-page__hint',
        declarations: [
          'position: absolute',
          'width: 1px',
          'height: 1px',
          'padding: 0',
          'margin: -1px',
          'overflow: hidden',
          'clip: rect(0, 0, 0, 0)',
          'white-space: nowrap',
          'border: 0',
        ],
      },
    ]);
  });

  it('comes after the phone block and the block from 576 px', () => {
    const block = blockOf(PHONE_LANDSCAPE);
    const landscape = blockOf(LANDSCAPE);
    // The phone block that holds the header's wrapping rules, one of several with its prelude.
    const phoneAt = css.indexOf(`${PHONE} { .app-header { height: auto;`);
    expect(block).not.toBeNull();
    expect(landscape).not.toBeNull();
    expect(phoneAt).toBeGreaterThan(0);
    let depth = 0;
    let phoneEnd = -1;
    for (let i = phoneAt + PHONE.length + 1; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      if (css[i] === '}') depth -= 1;
      if (depth === 0) {
        phoneEnd = i;
        break;
      }
    }
    expect(block?.start ?? 0).toBeGreaterThan(phoneEnd);
    expect(block?.start ?? 0).toBeGreaterThan(landscape?.end ?? Infinity);
  });

  it('leaves the 3D fold alone', () => {
    const block = blockOf(PHONE_LANDSCAPE);
    expect(block).not.toBeNull();
    const rules = rulesIn(block?.inner ?? '');
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter((r) => r.selector.includes('mesh-view'))).toEqual([]);
  });

  it('hides only the MPR hint, as .sr-only does, and keeps it in the page', () => {
    const block = blockOf(PHONE_LANDSCAPE);
    const inside = rulesIn(block?.inner ?? '').filter((r) =>
      r.selector.includes('viewer-page__hint'),
    );
    expect(inside.map((r) => r.selector)).toEqual(['.mpr-view > .viewer-page__hint']);
    const outside = css.slice(0, block?.start ?? 0) + css.slice((block?.end ?? 0) + 1);
    const srOnly = rulesIn(outside).find((r) => r.selector === '.sr-only');
    expect(srOnly).toBeDefined();
    expect(inside[0]?.declarations).toEqual(srOnly?.declarations);
    expect(inside[0]?.declarations.filter((d) => /^(display|visibility)/.test(d))).toEqual([]);
    expect(
      rulesIn(outside).filter((r) => r.selector.includes('viewer-page__hint')),
      'the hint rules the stylesheet had',
    ).toHaveLength(HINT_RULES_OUTSIDE);
  });

  it('touches the header only on the viewer route, and adds no other header rule', () => {
    const block = blockOf(PHONE_LANDSCAPE);
    const inside = rulesIn(block?.inner ?? '').filter((r) => r.selector.includes('.app-header'));
    expect(inside.length).toBeGreaterThan(0);
    for (const rule of inside) {
      expect(rule.selector.startsWith('.app-main--viewer > .app-header')).toBe(true);
    }
    const outside = css.slice(0, block?.start ?? 0) + css.slice((block?.end ?? 0) + 1);
    expect(
      rulesIn(outside).filter((r) => r.selector.includes('.app-header')),
      'every other header rule is the one the stylesheet had',
    ).toHaveLength(HEADER_RULES_OUTSIDE);
  });
});
