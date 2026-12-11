import { describe, expect, it } from 'vitest';
import { BUNDLES, flatten } from '@/test/bundles';

/** Each safety text, word for word, per language. A language is added with its file. */
const SAFETY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  ja: {
    'banner.demo': '研究用デモです。診断には使用できません',
    'about.footer':
      '研究用デモです。診断目的には使用しないでください。結果は必ず資格のある医療従事者が確認してください。',
  },
};

/** Words that turn a Japanese sentence about 診断 into a refusal or a denial. */
const NEGATION = /ません|ではなく|ではない|ないで|できない/;

describe('safety texts', () => {
  for (const [language, texts] of Object.entries(SAFETY)) {
    const messages = new Map(flatten(BUNDLES[language as keyof typeof BUNDLES]));
    it(`are word for word in ${language}`, () => {
      for (const [key, text] of Object.entries(texts)) {
        expect(messages.get(key), key).toBe(text);
      }
    });
  }

  it('say 診断 in Japanese only to deny it', () => {
    const offenders: string[] = [];
    for (const [key, text] of flatten(BUNDLES.ja)) {
      for (const sentence of text.split('。')) {
        if (sentence.includes('診断') && !NEGATION.test(sentence))
          offenders.push(`${key}: ${sentence}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
