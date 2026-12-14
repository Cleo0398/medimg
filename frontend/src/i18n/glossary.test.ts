import { describe, expect, it } from 'vitest';
import { GLOSSARY } from './glossary';
import { BUNDLES, flatten } from '@/test/bundles';

/** The sentences the safety texts were agreed as; they cite no list. */
const AGREED_WORDING = ['banner.demo', 'about.footer'];

/** A source is either marked as not checked, or names a page that was opened and the day. */
function isHonest(text: string): boolean {
  return /not checked/.test(text) || /https?:\/\/\S+.*\d{4}-\d{2}-\d{2}/.test(text);
}

const vietnamese = new Map(flatten(BUNDLES.vi));

describe('glossary', () => {
  it('names a message that exists, once, and says where the term comes from', () => {
    const keys = GLOSSARY.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((key) => !vietnamese.has(key))).toEqual([]);
    expect(GLOSSARY.filter((entry) => entry.source.trim() === '')).toEqual([]);
  });

  it('has a Japanese text for every entry, and a Korean one wherever it is written', () => {
    expect(GLOSSARY.filter((entry) => entry.ja.trim() === '')).toEqual([]);
    expect(GLOSSARY.filter((entry) => entry.ko !== undefined && entry.ko.trim() === '')).toEqual(
      [],
    );
  });

  it('has a Korean text and a Korean source for every entry once a Korean bundle exists', () => {
    if (!('ko' in BUNDLES)) return;
    expect(GLOSSARY.filter((entry) => entry.ko === undefined).map((entry) => entry.key)).toEqual(
      [],
    );
    expect(
      GLOSSARY.filter((entry) => (entry.koSource ?? '').trim() === '').map((entry) => entry.key),
    ).toEqual([]);
  });

  it('tells a check from a source that was not opened', () => {
    expect(isHonest('standard Japanese clinical term; not checked against a published list')).toBe(
      true,
    );
    expect(
      isHonest('Korean Society of Radiology, https://example.org/terms, opened 2026-12-20'),
    ).toBe(true);
    expect(isHonest('verified against the KSR glossary')).toBe(false);
    expect(isHonest('Korean Society of Radiology terminology')).toBe(false);
  });

  it('says for every term either that it was not checked, or where and when it was', () => {
    const unsupported = GLOSSARY.flatMap((entry) => [
      { key: entry.key, language: 'ja', text: entry.source },
      { key: entry.key, language: 'ko', text: entry.koSource ?? entry.source },
    ])
      .filter(({ key, text }) => !AGREED_WORDING.includes(key) && !isHonest(text))
      .map(({ key, language }) => `${key} (${language})`);
    expect(unsupported).toEqual([]);
  });

  for (const [language, messages] of Object.entries(BUNDLES)) {
    if (language !== 'ja' && language !== 'ko') continue;
    it(`is kept to by the ${language} messages`, () => {
      const texts = new Map(flatten(messages));
      const drifted = GLOSSARY.filter(
        (entry) => entry[language] !== undefined && texts.get(entry.key) !== entry[language],
      );
      expect(drifted.map((entry) => entry.key)).toEqual([]);
    });
  }
});
