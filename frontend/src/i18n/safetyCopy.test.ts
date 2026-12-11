import { describe, expect, it } from 'vitest';
import { BUNDLES, flatten } from '@/test/bundles';
import { SAFETY_TEXTS } from './glossary';

/**
 * Every sentence that says 診断, per language, reviewed one by one: each one denies that the app
 * diagnoses, or names the diagnostic accuracy that was not evaluated. A new or changed sentence
 * fails the test until it is read and listed here.
 */
const DIAGNOSIS_SENTENCES: Readonly<Record<string, readonly string[]>> = {
  ja: [
    'AIの結果は診断ではなく、医療機器でもありません',
    'MedImgは、このモデルの診断精度を評価していません',
    '学習ラベルは報告書の文章から自動抽出したもので、確定診断ではありません',
    '診断ではありません',
    '診断には使用できません',
    '診断目的には使用しないでください',
  ],
};

function sentencesWith(language: string, word: string): string[] {
  const messages = flatten(BUNDLES[language as keyof typeof BUNDLES]);
  const sentences = messages.flatMap(([, text]) => text.split(/[。！？\n]/));
  return [...new Set(sentences.map((s) => s.trim()).filter((s) => s.includes(word)))].sort();
}

describe('safety texts', () => {
  it('are word for word in ja', () => {
    const messages = new Map(flatten(BUNDLES.ja));
    expect(SAFETY_TEXTS).toHaveLength(2);
    for (const { key, ja } of SAFETY_TEXTS) {
      expect(messages.get(key), key).toBe(ja);
    }
  });

  for (const [language, expected] of Object.entries(DIAGNOSIS_SENTENCES)) {
    it(`say 診断 in ${language} only in the sentences that were reviewed`, () => {
      expect(sentencesWith(language, '診断')).toEqual([...expected].sort());
    });
  }
});
