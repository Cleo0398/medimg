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
 * Runs in the page. Whether every word under `el` is drawn on one line: a word that a line break
 * cut in two has client rects at two heights. Meant for Korean, whose words are set off by spaces.
 */
export function wordsStayWhole(el: Element): boolean {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    for (const match of text.matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const tops = Array.from(range.getClientRects(), (rect) => rect.top);
      // Fonts of one word may differ by a pixel; a second line is a whole line height lower.
      if (tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 4) return false;
    }
  }
  return true;
}
