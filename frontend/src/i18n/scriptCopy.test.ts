import { describe, expect, it } from 'vitest';
import { BUNDLES, flatten } from '@/test/bundles';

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
  ja: {
    'common.appName': 'product name',
    'common.none': 'a dash',
    'caseDetail.volume': 'a dimension count and the digits of a size',
    'caseDetail.inputTypes.NIFTI': 'file format name',
    'viewer.tabs.mpr': 'international abbreviation (multiplanar reformat)',
    'viewer.tabs.mesh': 'a dimension count',
    'viewer.mpr.window': 'W and L, the window width and level shown on every viewer',
    'review.aiLabel': 'AI and a placeholder',
    'annotations.sd': 'international abbreviation (standard deviation)',
    'reports.templates.CT': 'modality code',
    'reports.languages.en': 'the language name written in that language',
    'reports.keyImages.count': 'two numbers',
    'reports.versionShort': 'a version number',
    'admin.resources.cpu': 'international abbreviation',
  },
  ko: {
    'common.appName': 'product name',
    'common.none': 'a dash',
    'caseDetail.volume': 'a dimension count and the digits of a size',
    'caseDetail.inputTypes.NIFTI': 'file format name',
    'viewer.tabs.mpr': 'international abbreviation (multiplanar reformat)',
    'viewer.tabs.mesh': 'a dimension count',
    'viewer.mpr.window': 'W and L, the window width and level shown on every viewer',
    'review.aiLabel': 'AI and a placeholder',
    'annotations.sd': 'international abbreviation (standard deviation)',
    'reports.templates.CT': 'modality code',
    'reports.languages.en': 'the language name written in that language',
    'reports.keyImages.count': 'two numbers',
    'reports.versionShort': 'a version number',
    'admin.resources.cpu': 'international abbreviation',
  },
};

/**
 * Messages that carry no Japanese or Korean script and differ from English, per language, each
 * with the reason.
 */
const OTHER_SCRIPT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  ja: {
    'reports.languages.vi': 'the language name written in that language',
    'admin.resources.memoryOf': 'two quantities with their units',
  },
  ko: {
    'reports.languages.vi': 'the language name written in that language',
  },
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

  it('keeps an allowlist for exactly the languages it checks', () => {
    expect(Object.keys(SAME_AS_EN).sort()).toEqual(Object.keys(SCRIPTS).sort());
  });

  for (const [language, messages] of Object.entries(BUNDLES)) {
    const script = SCRIPTS[language];
    if (!script) continue;
    const allowed = SAME_AS_EN[language] ?? {};
    const written = OTHER_SCRIPT[language] ?? {};
    const entries = flatten(messages);

    it(`writes every ${language} message in its own script unless it is listed`, () => {
      const untranslated = entries
        .filter(([key, text]) => !script.test(text) && !(key in allowed) && !(key in written))
        .map(([key]) => key);
      expect(untranslated).toEqual([]);
    });

    it(`lists exactly the ${language} messages that equal the English text`, () => {
      const same = entries.filter(([key, text]) => english.get(key) === text).map(([key]) => key);
      expect(same.sort()).toEqual(Object.keys(allowed).sort());
    });
  }
});
