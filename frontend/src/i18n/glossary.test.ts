import { describe, expect, it } from 'vitest';
import { GLOSSARY } from './glossary';
import { BUNDLES, flatten } from '@/test/bundles';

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

  it('never says a term was checked against a list unless it says it was not', () => {
    const claims = GLOSSARY.flatMap((entry) => [entry.source, entry.koSource ?? '']).filter(
      (text) => /checked against|checked entry/.test(text),
    );
    expect(claims.filter((text) => !/not checked/.test(text))).toEqual([]);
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
