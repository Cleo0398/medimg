import { en } from '../../src/i18n/locales/en';
import { ja } from '../../src/i18n/locales/ja';
import { ko } from '../../src/i18n/locales/ko';
import { vi } from '../../src/i18n/locales/vi';

/** The four interface languages, in the order of the language list. */
export const LANGS = ['vi', 'en', 'ja', 'ko'] as const;
export type Lang = (typeof LANGS)[number];

/** The message files, so a check reads the words the page shows instead of a copy of them. */
export const MESSAGES = { vi, en, ja, ko } as const;

export function isCjk(lang: Lang): lang is 'ja' | 'ko' {
  return lang === 'ja' || lang === 'ko';
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type Pick = (messages: (typeof MESSAGES)[Lang]) => string;

/** A pattern for a name that holds the text of `pick` in any of the four languages. */
export function anyOf(pick: Pick): RegExp {
  return new RegExp(`(${LANGS.map((lang) => escapeRegExp(pick(MESSAGES[lang]))).join('|')})`);
}

/** The same, for a button whose name ends in that text (its icon comes first). */
export function endingWithAny(pick: Pick): RegExp {
  return new RegExp(`${anyOf(pick).source}$`);
}

/**
 * Runs in the page. The words under `el` that a line break cut in two: a cut word has client rects
 * at two heights. Meant for Korean, whose words are set off by spaces. A line may also break after
 * a hyphen or a middle dot, so the parts either side of one count as words of their own, and only
 * words with a letter outside ASCII count: a long Latin code may be cut when it is wider than its
 * box.
 */
export function splitWords(el: Element): string[] {
  const split: string[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    for (const match of text.matchAll(/[^\s\-\u2010\u2011\u00b7]+/g)) {
      // eslint-disable-next-line no-control-regex
      if (!/[^\u0000-\u007f]/.test(match[0])) continue;
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const tops = Array.from(range.getClientRects(), (rect) => rect.top);
      // Fonts of one word may differ by a pixel; a second line is a whole line height lower.
      if (tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 4) split.push(match[0]);
    }
  }
  return split;
}

/**
 * Runs in the page. The matches of `pattern` under `el` that a line break cut in two, found by the
 * client rects of the matched text. `splitWords` skips a word with no letter outside ASCII, which
 * is what a date or a time is, so this is the check for those. `flags` are those of the pattern.
 * Text without any match is reported too, so a pattern that no longer fits cannot pass by itself.
 */
export function splitMatches(el: Element, [source, flags]: readonly [string, string]): string[] {
  const split: string[] = [];
  let found = 0;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    for (const match of text.matchAll(
      new RegExp(source, flags.includes('g') ? flags : `${flags}g`),
    )) {
      found += 1;
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const tops = Array.from(range.getClientRects(), (rect) => rect.top);
      if (tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 4) split.push(match[0]);
    }
  }
  return found === 0 ? [`nothing matches ${source}`] : split;
}

/** A date in any of the four languages ("2026. 12. 21.", "2026/12/21", "21/12/26") and a time. */
export const DATE_PATTERN = ['\\d{1,4}(?:[./]\\s?\\d{1,2}){2}\\.?', ''] as const;
export const TIME_PATTERN = ['\\d{2}:\\d{2}', ''] as const;
/** A run time: a number with its unit word, whole. */
export const RUN_TIME_PATTERN = [
  '\\d+[\\s\\u00a0\\u2060]?(?:min|s|h|phút|giây|giờ|分|秒|時間|분|초|시간)',
  '',
] as const;
/** The end of the word for "version" and its number, in any of the four languages; a break inside the word itself is allowed. */
export const VERSION_PATTERN = ['(?:bản|version|ン|전)[\\s\\u00a0\\u2060]*\\d+', 'i'] as const;
