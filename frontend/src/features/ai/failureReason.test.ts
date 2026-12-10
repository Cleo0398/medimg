import { describe, expect, it } from 'vitest';
import type { PredictionDto } from '@/api/types';
import i18n from '@/i18n';
import { failureText } from './failureReason';

const failed = (p: Pick<PredictionDto, 'error' | 'errorReason'>) => p;

describe('failureText', () => {
  it('writes the segmentation timeout in English and Vietnamese', async () => {
    const p = failed({
      error: 'CT segmentation did not finish',
      errorReason: { code: 'SEGMENTATION_TIMEOUT', minutes: 15 },
    });
    await i18n.changeLanguage('en');
    expect(failureText(i18n.t, p)).toBe(
      'The CT segmentation did not finish within 15 min and was stopped. You can run it again; if it keeps happening, ask an administrator.',
    );
    await i18n.changeLanguage('vi');
    expect(failureText(i18n.t, p)).toBe(
      'Phân đoạn CT không xong trong 15 phút nên đã bị dừng. Bạn có thể chạy lại; nếu vẫn lặp lại, hãy báo quản trị viên.',
    );
  });

  it('writes the job timeout in both languages', async () => {
    const p = failed({ error: 'x', errorReason: { code: 'JOB_TIMEOUT', minutes: 10 } });
    await i18n.changeLanguage('en');
    expect(failureText(i18n.t, p)).toBe(
      'The AI job did not finish within 10 min and was stopped. You can run it again.',
    );
    await i18n.changeLanguage('vi');
    expect(failureText(i18n.t, p)).toBe(
      'Lượt chạy AI không xong trong 10 phút nên đã bị dừng. Bạn có thể chạy lại.',
    );
  });

  it('writes the memory guard failure in both languages', async () => {
    const p = failed({
      error: 'Not enough free memory on the AI server to start within 30 min',
      errorReason: { code: 'NOT_ENOUGH_MEMORY', minutes: 30 },
    });
    await i18n.changeLanguage('en');
    expect(failureText(i18n.t, p)).toBe(
      'Not enough free memory on the AI server to start within 30 min. Try again later or ask an administrator.',
    );
    await i18n.changeLanguage('vi');
    expect(failureText(i18n.t, p)).toBe(
      'Máy chủ AI không đủ bộ nhớ trống để bắt đầu trong 30 phút. Hãy thử lại sau hoặc báo quản trị viên.',
    );
  });

  it('falls back to the raw message without a reason or with an unknown code', async () => {
    await i18n.changeLanguage('en');
    expect(failureText(i18n.t, failed({ error: 'Worker crashed' }))).toBe('Worker crashed');
    expect(failureText(i18n.t, failed({ error: 'Boom', errorReason: null }))).toBe('Boom');
    const unknown = {
      code: 'SOMETHING_NEW',
      minutes: 3,
    } as unknown as PredictionDto['errorReason'];
    expect(failureText(i18n.t, failed({ error: 'Boom', errorReason: unknown }))).toBe('Boom');
    expect(failureText(i18n.t, failed({ error: null }))).toBeUndefined();
  });
});
