import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Vitest runs with CSS off, so the banner rules are read from the stylesheet itself.
const css = readFileSync(path.resolve(import.meta.dirname, 'global.css'), 'utf8').replace(
  /\r\n/g,
  '\n',
);

function block(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no rule for ${selector}`);
  return source.slice(start, source.indexOf('\n}', start));
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

const contrastWithWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);

describe('demo banner styles', () => {
  const banner = block(css, '.demo-banner');
  const stripes = [...banner.matchAll(/#[0-9a-f]{6}/gi)]
    .map((m) => m[0])
    .filter((c) => c !== '#fff');

  it('has stripes that are at least as dark as the former darker one, with white text', () => {
    expect(new Set(stripes.map((c) => c.toLowerCase()))).toEqual(new Set(['#b45309', '#a8490a']));
    for (const stripe of stripes) {
      expect(luminance(stripe)).toBeLessThanOrEqual(luminance('#b45309') + 1e-9);
      expect(contrastWithWhite(stripe)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the desktop height at 30 px', () => {
    expect(block(css, ':root')).toContain('--banner-h: 30px;');
    expect(banner).toContain('height: var(--banner-h);');
  });

  it('wraps the text on a narrow screen and makes room for two lines', () => {
    const start = css.indexOf('@media (max-width: 480px)');
    expect(start).toBeGreaterThan(-1);
    const media = css.slice(start, css.indexOf('\n}\n', start));
    expect(media).toContain('--banner-h: 44px;');
    expect(media).toContain('white-space: normal;');
    expect(media).toContain('line-height: 1.25;');
  });

  it('takes opaque system colours and a line under forced colours', () => {
    const start = css.indexOf('@media (forced-colors: active)');
    expect(start).toBeGreaterThan(-1);
    const media = css.slice(start, css.indexOf('\n}\n', start));
    const body = /\.demo-banner \{([^}]*)\}/.exec(media)?.[1] ?? '';
    const declarations = body
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect(declarations).toEqual([
      'background-color: Canvas;',
      'color: CanvasText;',
      'border-bottom: 1px solid CanvasText;',
    ]);
  });
});
