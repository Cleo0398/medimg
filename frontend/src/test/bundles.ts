import type { Language } from '@/i18n';
import { en } from '@/i18n/locales/en';
import { ja } from '@/i18n/locales/ja';
import { ko } from '@/i18n/locales/ko';
import { vi, type Messages } from '@/i18n/locales/vi';

/**
 * Every language the app has a message file for, for the tests that compare the files. A language
 * is added here together with its file.
 */
export const BUNDLES: Readonly<Record<Language, Messages>> = { vi, en, ja, ko };

/** A message file as `[dotted key, text]` pairs. */
export function flatten(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]];
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      flatten(child, path ? `${path}.${key}` : key),
    );
  }
  return [];
}
