import { describe, expect, it } from 'vitest';
import { BUNDLES, flatten } from './testBundles';

/** The writing system each translated language has to use. */
const SCRIPTS: Readonly<Record<string, RegExp>> = {
  ja: /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/u,
  ko: /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/u,
};

/**
 * Messages that read the same as English on purpose, per language, each with the reason: an
 * international term, a proper name, a unit or an id. A new message left untranslated fails
 * the test until it is translated or listed here.
 */
export const SAME_AS_EN: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  ja: {},
  ko: {},
};

const english = new Map(flatten(BUNDLES.en));

describe('writing system of the translated files', () => {
  it('tells Japanese and Korean text apart from Latin and Vietnamese', () => {
    expect(SCRIPTS.ja!.test('保存')).toBe(true);
    expect(SCRIPTS.ja!.test('ダッシュボード')).toBe(true);
    expect(SCRIPTS.ko!.test('저장')).toBe(true);
    expect(SCRIPTS.ja!.test('Lưu lại')).toBe(false);
    expect(SCRIPTS.ko!.test('Save')).toBe(false);
  });

  it('lists no message as the same as English for a language that has no file', () => {
    expect(Object.keys(SAME_AS_EN).sort()).toEqual(Object.keys(SCRIPTS).sort());
  });

  for (const [language, messages] of Object.entries(BUNDLES)) {
    const script = SCRIPTS[language];
    if (!script) continue;
    const allowed = SAME_AS_EN[language] ?? {};
    const entries = flatten(messages);

    it(`writes every ${language} message in its own script unless it is listed`, () => {
      const untranslated = entries
        .filter(([key, text]) => !script.test(text) && !(key in allowed))
        .map(([key]) => key);
      expect(untranslated).toEqual([]);
    });

    it(`lists exactly the ${language} messages that equal the English text`, () => {
      const same = entries.filter(([key, text]) => english.get(key) === text).map(([key]) => key);
      expect(same.sort()).toEqual(Object.keys(allowed).sort());
    });
  }
});
