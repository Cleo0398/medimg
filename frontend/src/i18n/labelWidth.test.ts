import { describe, expect, it } from 'vitest';
import { BUNDLES, flatten } from '@/test/bundles';

/** Width in em: a CJK character is one em wide in every CJK font, other characters about 0.55 em. */
function widthInEm(text: string): number {
  let total = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const wide =
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xff60);
    total += wide ? 1 : /\d/.test(char) ? 0.6 : 0.55;
  }
  return total;
}

/** Where a text has little room, and the most it may take, in em. */
const LIMITS: ReadonlyArray<{ name: string; max: number; keys: (key: string) => boolean }> = [
  { name: 'X-ray finding labels', max: 11, keys: (key) => key.startsWith('findingLabels.') },
  {
    name: 'navigation labels',
    max: 9,
    keys: (key) => key.startsWith('nav.') && key !== 'nav.collapse' && key !== 'nav.expand',
  },
  { name: 'cases list column headers', max: 6, keys: (key) => key.startsWith('cases.columns.') },
  { name: 'CT window presets', max: 6, keys: (key) => key.startsWith('viewer.mpr.preset.') },
  {
    name: 'report actions in the viewer bar',
    max: 6,
    keys: (key) => ['reports.short', 'reports.write', 'reports.addImage.button'].includes(key),
  },
];

/**
 * A text that may take more than its group's cap, in the language named, and why. A key is listed
 * only after its width was measured against the room it has.
 */
const PER_KEY_MAX: Readonly<Record<string, { language: string; max: number; reason: string }>> = {
  'reports.addImage.button': {
    language: 'ko',
    max: 6.6,
    reason: 'the viewer bar measures itself and falls back to icons when a label does not fit',
  },
  'cases.columns.lastAi': {
    language: 'ko',
    max: 7,
    reason:
      '128 px wide in the compact table, 112 px inside its padding; 7 em leaves room for the bold header',
  },
};

function capOf(language: string, key: string, groupMax: number): number {
  const exception = PER_KEY_MAX[key];
  return exception?.language === language ? exception.max : groupMax;
}

describe('widthInEm', () => {
  it('counts a CJK character as one em and a Latin one as about half', () => {
    expect(widthInEm('症例')).toBe(2);
    expect(widthInEm('AI')).toBeCloseTo(1.1);
    expect(widthInEm('생년')).toBe(2);
    expect(widthInEm('3D')).toBeCloseTo(1.15);
  });
});

describe('text that has little room', () => {
  for (const language of ['ja', 'ko']) {
    const messages = flatten(BUNDLES[language as keyof typeof BUNDLES]);
    for (const { name, max, keys } of LIMITS) {
      it(`keeps ${language} ${name} to ${max} em`, () => {
        const picked = messages.filter(([key]) => keys(key));
        expect(picked.length).toBeGreaterThan(0);
        const tooWide = picked
          .filter(([key, text]) => widthInEm(text) > capOf(language, key, max))
          .map(([key]) => key);
        expect(tooWide).toEqual([]);
      });
    }
  }
});
