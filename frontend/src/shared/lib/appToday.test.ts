import { describe, expect, it } from 'vitest';
import { dayInZone } from './appToday';

describe('dayInZone', () => {
  it('takes the date in the given zone, not in the browser zone', () => {
    // 17:22 UTC on 1 December is already 00:22 on 2 December in Vietnam (UTC+7).
    const at = new Date('2026-12-01T17:22:00Z');
    expect(dayInZone('Asia/Ho_Chi_Minh', at)).toBe('2026-12-02');
    expect(dayInZone('UTC', at)).toBe('2026-12-01');
    expect(dayInZone('Pacific/Honolulu', at)).toBe('2026-12-01');
  });

  it('changes day at midnight in the zone', () => {
    expect(dayInZone('Asia/Ho_Chi_Minh', new Date('2026-12-01T16:59:59Z'))).toBe('2026-12-01');
    expect(dayInZone('Asia/Ho_Chi_Minh', new Date('2026-12-01T17:00:00Z'))).toBe('2026-12-02');
  });
});
