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
