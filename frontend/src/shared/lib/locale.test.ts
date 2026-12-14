import { describe, expect, it } from 'vitest';
import { listSeparator, localeTag, usesExplicitDateFields } from './locale';

describe('usesExplicitDateFields', () => {
  it('is true for Japanese and Korean only', () => {
    expect(['vi', 'en', 'ja', 'ko', 'fr'].filter(usesExplicitDateFields)).toEqual(['ja', 'ko']);
  });
});

describe('localeTag', () => {
  it.each([
    ['vi', 'vi-VN'],
    ['en', 'en-GB'],
    ['ja', 'ja-JP'],
    ['ko', 'ko-KR'],
  ])('maps %s to %s', (language, tag) => {
    expect(localeTag(language)).toBe(tag);
  });

  it('falls back to British English for anything else', () => {
    expect(localeTag('fr')).toBe('en-GB');
    expect(localeTag('')).toBe('en-GB');
    expect(localeTag('vi-VN')).toBe('en-GB');
  });
});

describe('listSeparator', () => {
  it('uses a semicolon only where the comma is the decimal mark', () => {
    expect(listSeparator('vi')).toBe('; ');
    expect(listSeparator('en')).toBe(', ');
    expect(listSeparator('ja')).toBe(', ');
    expect(listSeparator('ko')).toBe(', ');
    expect(listSeparator('fr')).toBe(', ');
  });
});
