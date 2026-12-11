import { describe, expect, it } from 'vitest';
import { formatDateTime } from './format';

describe('formatDateTime clock', () => {
  const afternoon = '2026-12-01T14:05:00';

  it.each(['vi', 'en', 'ja', 'ko', 'fr'])('shows a 24-hour clock in %s', (language) => {
    const text = formatDateTime(afternoon, language);
    expect(text).toMatch(/14:05/);
    expect(text).not.toMatch(/오후|午後|[ap]\.?m/i);
  });
});
