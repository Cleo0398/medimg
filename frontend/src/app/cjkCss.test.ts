import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Vitest runs with CSS off, so the rules are read from the stylesheet itself.
const source = readFileSync(path.resolve(import.meta.dirname, 'global.css'), 'utf8');

/** The stylesheet on one line per whitespace run, so a selector the formatter wrapped still reads whole. */
const css = source.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')');

/** The rules of `global.css` for one selector, in order; a selector in a list counts too. */
function rulesFor(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Array.from(
    css.matchAll(new RegExp(`${escaped}\\s*[,{]([^}]*)\\}`, 'g')),
    (m) => m[1] ?? '',
  );
}

const CJK = ':is(:lang(ja), :lang(ko))';

describe('line breaking for Japanese and Korean', () => {
  it('keeps Korean words whole by a variable the rules that reset word breaking read', () => {
    expect(rulesFor(':root:lang(ko)').join('')).toMatch(/--cjk-word-break:\s*keep-all/);
    expect(rulesFor(':root:lang(ko)').join('')).toMatch(/(^|[\s;])word-break:\s*keep-all/);
  });

  it('has no rule left that forces ordinary word breaking whatever the language', () => {
    expect(css).not.toMatch(/word-break:\s*normal/);
    expect(css.match(/word-break:\s*var\(--cjk-word-break,\s*normal\)/g)?.length).toBeGreaterThan(
      5,
    );
  });

  it('keeps Korean table headers and cells whole as well', () => {
    expect(rulesFor(':root:lang(ko) .ant-table-wrapper .ant-table-cell').join('')).toMatch(
      /word-break:\s*keep-all/,
    );
  });

  it.each([
    ':root:lang(ko) .ant-typography',
    ':root:lang(ko) .ant-alert',
    ':root:lang(ko) .ant-descriptions-item-content',
    ':root:lang(ko) .ant-steps-item-title',
    ':root:lang(ko) .ant-steps-item-content',
  ])('keeps Korean whole in %s', (selector) => {
    expect(rulesFor(selector).join('')).toMatch(/word-break:\s*keep-all/);
  });

  it.each([
    ':root:lang(ko) .ant-typography:not(.finding-label)',
    ':root:lang(ko) .ant-alert',
    ':root:lang(ko) .ant-descriptions-item-content',
    ':root:lang(ko) .ant-steps-item-title',
    ':root:lang(ko) .ant-steps-item-content',
  ])('breaks a word longer than its box in %s, and only that', (selector) => {
    expect(rulesFor(selector).join('')).toMatch(/overflow-wrap:\s*break-word/);
  });

  it('leaves the finding names to be cut with an ellipsis', () => {
    expect(rulesFor(':root:lang(ko) .ant-typography').join('')).not.toMatch(/overflow-wrap/);
  });

  it('breaks Japanese text by the strict rules', () => {
    expect(rulesFor(':root:lang(ja)').join('')).toMatch(/line-break:\s*strict/);
  });
});

describe('type that has no meaning in Japanese and Korean', () => {
  it('has no tracking or slant on text that is translated', () => {
    const tracked = rulesFor(
      `${CJK} :is(.demo-banner, .app-sider__name, .login-page__brand h1, .viewer-page__series-title, .mpr-view__label, .mesh-view__clip legend)`,
    );
    expect(tracked.join('')).toMatch(/letter-spacing:\s*0\b/);
    expect(rulesFor(`${CJK} .annotation-row__note`).join('')).toMatch(/font-style:\s*normal/);
  });
});

describe('line height for Japanese and Korean', () => {
  it('gives the no-study tile an 18 px line', () => {
    expect(rulesFor(`${CJK} .case-thumb--no-study`).join('')).toMatch(/line-height:\s*18px/);
  });

  it('gives the banner room for two lines of CJK text', () => {
    expect(rulesFor(`${CJK} .demo-banner`).join('')).toMatch(/line-height:\s*1\.35/);
  });
});

describe('the language control', () => {
  const NARROW = '@media (max-width: 767px) {';

  /** The text of the narrow-screen block, up to its closing brace. */
  function narrowBlock(): string {
    const start = css.indexOf(NARROW, css.indexOf('.lang-select {'));
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    for (let i = start + NARROW.length - 1; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      if (css[i] === '}') depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
    return '';
  }

  it('is 140 px wide with the name shown, and the code hidden', () => {
    expect(rulesFor('.lang-select__control').join('')).toMatch(/width:\s*140px/);
    expect(rulesFor('.lang-select__code').join('')).toMatch(/display:\s*none/);
    expect(rulesFor('.lang-select__list').join('')).toMatch(/min-width:\s*140px/);
  });

  it('shows the code in 68 px below 768 px in the header and on the About page only', () => {
    const narrow = narrowBlock();
    for (const place of ['.app-header', '.about-page__actions']) {
      expect(narrow).toContain(`${place} .lang-select__control`);
      expect(narrow).toContain(`${place} .lang-select__code`);
    }
    expect(narrow).toMatch(/\.lang-select__control[^{]*\{[^}]*width:\s*68px/);
    expect(narrow).not.toContain('.login-page__lang');
  });

  it('keeps the name for a screen reader when the code is shown', () => {
    const name = /\.lang-select__name[^{]*\{([^}]*)\}/.exec(narrowBlock())?.[1] ?? '';
    expect(name).toMatch(/clip:\s*rect\(0,\s*0,\s*0,\s*0\)/);
    expect(name).not.toMatch(/display:\s*none/);
  });

  it('hides the globe from 768 px down', () => {
    expect(narrowBlock()).toMatch(/\.lang-select__globe[^{]*\{[^}]*display:\s*none/);
  });
});
