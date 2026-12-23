/** The `Intl` locale tag and list separator for each UI language. */
const TAGS: Readonly<Record<string, string>> = {
  vi: 'vi-VN',
  en: 'en-GB',
  ja: 'ja-JP',
  ko: 'ko-KR',
};

const FALLBACK_TAG = 'en-GB';

export function localeTag(language: string): string {
  return Object.hasOwn(TAGS, language) ? TAGS[language]! : FALLBACK_TAG;
}

/** Joins the numbers of a list: Vietnamese writes a decimal comma, so it separates with a semicolon. */
export function listSeparator(language: string): string {
  return language === 'vi' ? '; ' : ', ';
}

/** Japanese and Korean read the short date style with a two-digit year, so they spell the fields. */
export function usesExplicitDateFields(language: string): boolean {
  return language === 'ja' || language === 'ko';
}

/**
 * The words of a run time. `gap` stands between a number and its unit, `partGap` between the parts
 * ("1 min 35 s"). The number never leaves its unit, so `gap` is a no-break space, or a word joiner in
 * Japanese, which writes the unit against the number and may break a line between any two
 * characters. Korean writes it against the number too, but does not break inside a word.
 */
export interface DurationWords {
  s: string;
  min: string;
  h: string;
  gap: string;
  partGap: string;
}

const NO_BREAK_SPACE = '\u00a0';
const WORD_JOINER = '\u2060';

export const DURATION_WORDS: Readonly<Record<string, DurationWords>> = {
  vi: { s: 'giây', min: 'phút', h: 'giờ', gap: NO_BREAK_SPACE, partGap: ' ' },
  en: { s: 's', min: 'min', h: 'h', gap: NO_BREAK_SPACE, partGap: ' ' },
  ja: { s: '秒', min: '分', h: '時間', gap: WORD_JOINER, partGap: '' },
  ko: { s: '초', min: '분', h: '시간', gap: '', partGap: ' ' },
};

/** Milliseconds are a Latin unit in every language: one no-break space, as for "mm" and "ml". */
export const MILLISECONDS = `${NO_BREAK_SPACE}ms`;
