import { describe, expect, it } from 'vitest';
import { BUNDLES, flatten } from '@/test/bundles';
import { SAFETY_TEXTS } from './glossary';

/**
 * Every sentence that says 診断 or 진단, per language, reviewed one by one: each one denies that the app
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
  ko: [
    'AI 결과는 진단이 아니며 의료기기도 아닙니다',
    'MedImg는 이 모델의 진단 정확도를 평가하지 않았습니다',
    '학습 라벨은 판독문에서 자동으로 추출한 것으로 확정 진단이 아닙니다',
    '진단이 아닙니다',
    '진단용으로 사용할 수 없습니다',
    '진단 목적으로 사용하지 마십시오',
  ],
};

/**
 * The Korean messages that may use the most formal command ending (-십시오, 주십시오): the long
 * safety sentence only. Every other instruction uses -세요 or -해 주세요.
 */
const FORMAL_COMMAND_KEYS: readonly string[] = ['about.footer'];

const SENTENCE_ENDS: Readonly<Record<string, RegExp>> = { ja: /[。！？\n]/, ko: /[.!?\n]/ };
const DIAGNOSIS_WORD: Readonly<Record<string, string>> = { ja: '診断', ko: '진단' };

function sentencesWith(language: string, word: string): string[] {
  const messages = flatten(BUNDLES[language as keyof typeof BUNDLES]);
  const sentences = messages.flatMap(([, text]) => text.split(SENTENCE_ENDS[language]!));
  return [...new Set(sentences.map((s) => s.trim()).filter((s) => s.includes(word)))].sort();
}

describe('safety texts', () => {
  for (const language of ['ja', 'ko'] as const) {
    it(`are word for word in ${language}`, () => {
      const messages = new Map(flatten(BUNDLES[language]));
      expect(SAFETY_TEXTS).toHaveLength(2);
      for (const entry of SAFETY_TEXTS) {
        expect(messages.get(entry.key), entry.key).toBe(entry[language]);
      }
    });
  }

  it('uses the formal command ending in Korean only where it was agreed', () => {
    expect(FORMAL_COMMAND_KEYS.length).toBeGreaterThan(0);
    const formal = flatten(BUNDLES.ko)
      .filter(([, text]) => text.includes('십시오'))
      .map(([key]) => key);
    expect(formal.length).toBeGreaterThan(0);
    expect(formal.sort()).toEqual([...FORMAL_COMMAND_KEYS].sort());
  });

  it('keeps every formal command in a safety text', () => {
    const safetyKeys = SAFETY_TEXTS.map((entry) => entry.key);
    expect(FORMAL_COMMAND_KEYS.filter((key) => !safetyKeys.includes(key))).toEqual([]);
  });

  for (const [language, expected] of Object.entries(DIAGNOSIS_SENTENCES)) {
    it(`say the word for diagnosis in ${language} only in the sentences that were reviewed`, () => {
      expect(expected.length).toBeGreaterThan(0);
      const found = sentencesWith(language, DIAGNOSIS_WORD[language]!);
      expect(found.length).toBeGreaterThan(0);
      expect(found).toEqual([...expected].sort());
    });
  }
});
