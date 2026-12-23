import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUNDLES, flatten } from '@/test/bundles';

const NO_BREAK_SPACE = '\u00a0';
const WORD_JOINER = '\u2060';

/** The word for "version" in each language, and what has to stand between it and its number. */
const VERSION_WORD = {
  vi: { word: 'phiên bản', glue: NO_BREAK_SPACE },
  en: { word: 'version', glue: NO_BREAK_SPACE },
  ja: { word: 'バージョン', glue: WORD_JOINER },
  ko: { word: '버전', glue: NO_BREAK_SPACE },
} as const;

describe('a version number stays with its word', () => {
  for (const [language, { word, glue }] of Object.entries(VERSION_WORD)) {
    it(`${language}: the word is joined to {{version}} or a digit`, () => {
      const pattern = new RegExp(`${word}([\\s\\u00a0\\u2060]*)(?=\\{\\{version\\}\\}|\\d)`, 'giu');
      const loose: string[] = [];
      let found = 0;
      for (const [key, text] of flatten(BUNDLES[language as keyof typeof BUNDLES])) {
        for (const match of text.matchAll(pattern)) {
          found += 1;
          if (match[1] !== glue) loose.push(key);
        }
      }
      expect(found).toBeGreaterThan(0);
      expect(loose).toEqual([]);
    });
  }
});

describe('a Korean particle stays with its bracket', () => {
  it('has no closing bracket or quote directly before a Hangul letter', () => {
    const broken = flatten(BUNDLES.ko)
      .filter(([, text]) => /[)\]」』”][가-힣]/u.test(text))
      .map(([key]) => key);
    expect(broken).toEqual([]);
  });
});

describe('the message files', () => {
  it('write a no-break space and a word joiner as escapes, never as the characters', () => {
    const dir = path.resolve(import.meta.dirname, 'locales');
    for (const language of Object.keys(BUNDLES)) {
      const source = readFileSync(path.join(dir, `${language}.ts`), 'utf8');
      expect(source, language).not.toMatch(/[\u00a0\u2060]/u);
    }
  });
});
