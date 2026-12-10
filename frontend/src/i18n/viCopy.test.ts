import { describe, expect, it } from 'vitest';
import { vi as viMessages } from './locales/vi';

/** English words that must not show on a Vietnamese screen. Case-insensitive, whole words. */
const ENGLISH =
  /\b(annotations?|findings?|heatmaps?|viewer|study|studies|audit|model card|overlay|thumbnails?|volumes?|pixels?|rescale|camera|tabs?|dataset|jobs?|access token)\b|\(DONE\)/i;

/** Vietnamese wording that was replaced by a clearer word. These are not English words. */
const REPLACED = ['Nghiên cứu ảnh', 'Thước ngắm', 'Thẻ mô hình', 'Mở viewer'];

/** Strings that may keep a banned word, with the reason. Empty unless a quote needs it. */
const ALLOWED: Record<string, string> = {};

function flatten(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]];
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      flatten(child, path ? `${path}.${key}` : key),
    );
  }
  return [];
}

const strings = flatten(viMessages);

describe('Vietnamese copy', () => {
  it('reads every vi string', () => {
    expect(strings.length).toBeGreaterThan(900);
  });

  it('has no English word from the replaced list', () => {
    const hits = strings
      .filter(([key]) => !(key in ALLOWED))
      .filter(([, text]) => ENGLISH.test(text))
      .map(([key, text]) => `${key}: ${text}`);
    expect(hits).toEqual([]);
  });

  it('has none of the wording that was replaced', () => {
    const hits = strings
      .filter(([, text]) => REPLACED.some((phrase) => text.includes(phrase)))
      .map(([key, text]) => `${key}: ${text}`);
    expect(hits).toEqual([]);
  });

  it('names roles, the model card, the crosshair and the viewer link in Vietnamese', () => {
    expect(viMessages.roles.RESEARCHER).toBe('Nhà nghiên cứu');
    expect(viMessages.roles.ADMIN).toBe('Quản trị viên');
    expect(viMessages.nav.admin).toBe('Quản trị');
    expect(viMessages.viewer.mpr.crosshairs).toBe('Tâm ngắm');
    expect(viMessages.about.modelCard).toBe('Thông tin mô hình');
    expect(viMessages.about.cardLink).toBe('Thông tin mô hình đầy đủ (GitHub)');
    expect(viMessages.caseDetail.openViewer).toBe('Mở trình xem ảnh');
    expect(viMessages.upload.openViewer).toBe('Mở trình xem ảnh');
  });

  it('uses "lượt chạy" for a job and "ca chụp" for a study', () => {
    expect(viMessages.ai.cancelJob).toBe('Hủy lượt chạy');
    expect(viMessages.ai.retryJob).toBe('Chạy lại');
    expect(viMessages.ai.started).toBe('Đã gửi yêu cầu chạy AI');
    expect(viMessages.dashboard.cards.studies).toBe('Ca chụp');
  });
});
