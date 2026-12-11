import { describe, expect, it } from 'vitest';
import {
  formatDay,
  formatBytes,
  formatDurationMs,
  formatNumber,
  formatRate,
  formatScore,
  formatSinceInZone,
  formatSpacing,
} from './format';

describe('formatScore', () => {
  it('cuts to two decimals in English and Vietnamese', () => {
    const cases: Array<[number, string, string]> = [
      [0, '0.00', '0,00'],
      [0.4999, '0.49', '0,49'],
      [0.5, '0.50', '0,50'],
      [0.87, '0.87', '0,87'],
      [1, '1.00', '1,00'],
      // Values whose binary form sits just under the decimal: cutting must not lose a hundredth.
      [0.29, '0.29', '0,29'],
      [0.57, '0.57', '0,57'],
    ];
    for (const [value, en, vi] of cases) {
      expect(formatScore(value, 'en')).toBe(en);
      expect(formatScore(value, 'vi')).toBe(vi);
    }
  });
});

describe('locale formatting', () => {
  it('groups thousands per language', () => {
    expect(formatNumber(1234567, 'en')).toBe('1,234,567');
    expect(formatNumber(1234567, 'vi')).toBe('1.234.567');
  });

  it('formats rates as percentages, "—" when there is none', () => {
    expect(formatRate(0.75, 'en')).toBe('75%');
    expect(formatRate(0.8735, 'en')).toBe('87.4%');
    expect(formatRate(0.8735, 'vi')).toMatch(/^87,4\s?%$/);
    expect(formatRate(null, 'en')).toBe('—');
    expect(formatRate(0, 'en')).toBe('0%');
  });

  it('formats durations in ms, s, then min', () => {
    expect(formatDurationMs(812, 'en')).toBe('812 ms');
    expect(formatDurationMs(2150, 'en')).toBe('2.2 s');
    expect(formatDurationMs(2150, 'vi')).toBe('2,2 s');
    expect(formatDurationMs(95_000, 'en')).toBe('1 min 35 s');
    expect(formatDurationMs(120_000, 'en')).toBe('2 min');
    expect(formatDurationMs(null, 'en')).toBe('—');
  });

  it('shows a calendar day without shifting it by the time zone', () => {
    expect(formatDay('2026-11-01', 'en')).toBe('01/11');
    expect(formatDay('2026-11-01', 'en', 'medium')).toBe('01/11/2026');
    expect(formatDay('2026-11-01', 'vi', 'medium')).toBe('01/11/2026');
    expect(formatDay('not-a-day', 'en')).toBe('not-a-day');
  });
});

describe('formatBytes', () => {
  it('uses binary units, one decimal from GB up', () => {
    expect(formatBytes(512, 'en')).toBe('512 B');
    expect(formatBytes(300 * 1024 * 1024, 'en')).toBe('300 MB');
    expect(formatBytes(6 * 1024 ** 3, 'en')).toBe('6 GB');
    expect(formatBytes(4.75 * 1024 ** 3, 'en')).toBe('4.8 GB');
    expect(formatBytes(4.75 * 1024 ** 3, 'vi')).toBe('4,8 GB');
    expect(formatBytes(null, 'en')).toBe('—');
  });
});

describe('formatSinceInZone', () => {
  const zone = 'Asia/Ho_Chi_Minh';

  it('shows only the time when the day in the zone is today', () => {
    // 07:05 UTC is 14:05 in Ho Chi Minh City.
    const now = new Date('2026-12-01T09:00:00Z');
    expect(formatSinceInZone('2026-12-01T07:05:00Z', zone, 'en', now)).toBe('14:05');
    expect(formatSinceInZone('2026-12-01T07:05:00Z', zone, 'vi', now)).toBe('14:05');
  });

  it('adds the date when the day in the zone is not today, even if the UTC day is the same', () => {
    // 18:00 UTC on 1 Dec is already 2 Dec in Ho Chi Minh City; "now" is 2 Dec there as well.
    const now = new Date('2026-12-02T10:00:00Z');
    // 16:30 UTC on 1 Dec is 23:30 on 1 Dec there: the previous day in the zone, same UTC day as now-ish.
    expect(formatSinceInZone('2026-12-01T16:30:00Z', zone, 'vi', now)).toBe('01/12, 23:30');
    expect(formatSinceInZone('2026-12-01T16:30:00Z', zone, 'en', now)).toBe('1 Dec, 23:30');
  });

  it('counts the day in the zone, not in UTC', () => {
    // Both are 1 Dec in UTC, but 2 Dec at 00:30 in the zone is "today" for a clock at 2 Dec 02:00 there.
    const now = new Date('2026-12-01T19:00:00Z');
    expect(formatSinceInZone('2026-12-01T17:30:00Z', zone, 'en', now)).toBe('00:30');
  });

  it('gives a dash for a missing or invalid time', () => {
    expect(formatSinceInZone(null, zone, 'en')).toBe('—');
    expect(formatSinceInZone('nope', zone, 'en')).toBe('—');
  });
});

describe('formatSpacing', () => {
  it('writes a voxel spacing with the decimal sign of the language', () => {
    expect(formatSpacing([1.5, 1.5, 2.5], 2, 'vi')).toBe('1,50 × 1,50 × 2,50 mm');
    expect(formatSpacing([1.5, 1.5, 2.5], 2, 'en')).toBe('1.50 × 1.50 × 2.50 mm');
  });

  it('writes a pixel spacing with three decimals', () => {
    expect(formatSpacing([0.3, 0.3], 3, 'vi')).toBe('0,300 × 0,300 mm');
    expect(formatSpacing([0.3, 0.3], 3, 'en')).toBe('0.300 × 0.300 mm');
  });
});
