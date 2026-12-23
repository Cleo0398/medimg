import { describe, expect, it } from 'vitest';
import { formatClockTime, formatDateTime } from './format';

describe('formatDateTime clock', () => {
  const afternoon = '2026-12-01T14:05:00';

  it.each(['vi', 'en', 'ja', 'ko', 'fr'])('shows a 24-hour clock in %s', (language) => {
    const text = formatDateTime(afternoon, language);
    expect(text).toMatch(/14:05/);
    expect(text).not.toMatch(/오후|午後|[ap]\.?m/i);
  });
});

describe('formatDateTime in each language', () => {
  const afternoon = '2026-12-11T14:05:00';

  it('keeps the short date style in Vietnamese and English', () => {
    expect(formatDateTime(afternoon, 'vi')).toBe('14:05 11/12/26');
    expect(formatDateTime(afternoon, 'en')).toBe('11/12/2026, 14:05');
  });

  it('writes the year in full, then month, day and time, in the order each language reads', () => {
    expect(formatDateTime(afternoon, 'ja')).toBe('2026/12/11 14:05');
    expect(formatDateTime(afternoon, 'ko')).toBe('2026.\u00a012.\u00a011. 14:05');
  });
});

describe('formatClockTime', () => {
  const afternoon = new Date('2026-12-11T14:05:09').getTime();

  it.each(['vi', 'en', 'ja', 'ko'])('shows seconds and a 24-hour clock in %s', (language) => {
    const text = formatClockTime(afternoon, language);
    expect(text).toMatch(/14:05:09/);
    expect(text).not.toMatch(/오후|午後|[ap]\.?m/i);
  });
});
