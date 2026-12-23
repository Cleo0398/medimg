import { afterAll, describe, expect, it } from 'vitest';
import type { UploadErrorReason } from '@/api/types';
import i18n, { setLanguage } from '@/i18n';
import { UPLOAD_FAILURE_CODES, uploadFailureParts } from './uploadFailure';

const LANGUAGES = ['vi', 'en', 'ja', 'ko'] as const;

/** The numbers each code carries, as core sends them. */
const NUMBERS: Record<UploadErrorReason['code'], Record<string, number>> = {
  WRONG_CONTENT: {},
  UNREADABLE_FILE: {},
  ZIP_NOT_ACCEPTED: {},
  NO_IMAGES: {},
  TOO_FEW_SLICES: { slices: 8, minSlices: 20 },
  SLICES_DIFFER: {},
  NOT_AN_XRAY: {},
  UNSUPPORTED_SCAN: {},
  IMAGE_TOO_LARGE: { width: 12345, height: 23456, maxMegapixels: 50 },
  IMAGE_TOO_SMALL: { width: 100, height: 200, minSide: 256 },
  SCAN_TOO_LARGE: {},
};

/** The codes whose English sentence says more than the text does. */
const WITH_SENTENCE = [
  'UNREADABLE_FILE',
  'ZIP_NOT_ACCEPTED',
  'SLICES_DIFFER',
  'NOT_AN_XRAY',
  'UNSUPPORTED_SCAN',
  'SCAN_TOO_LARGE',
];

const SENTENCE = 'Pixel data of IMG_0001.dcm cannot be decoded';

const parts = (code: UploadErrorReason['code'], numbers = NUMBERS[code]) =>
  uploadFailureParts(i18n.t, i18n.language, {
    error: SENTENCE,
    errorReason: { code, numbers },
  });

describe('uploadFailureParts', () => {
  afterAll(async () => {
    await setLanguage('en');
  });

  it('knows exactly the eleven codes', () => {
    expect([...UPLOAD_FAILURE_CODES].sort()).toEqual(Object.keys(NUMBERS).sort());
  });

  for (const language of LANGUAGES) {
    it(`has a text for every code in ${language}, with all its numbers and nothing left over`, async () => {
      await setLanguage(language);
      for (const code of UPLOAD_FAILURE_CODES) {
        const { text } = parts(code);
        expect(text, code).toEqual(expect.any(String));
        expect(text, code).not.toMatch(/\{\{|\}\}|upload\.failure/);
        expect(text?.length, code).toBeGreaterThan(20);
      }
    });
  }

  it('writes the numbers in the form of the language', async () => {
    await setLanguage('en');
    expect(parts('IMAGE_TOO_LARGE').text).toBe(
      'The image is 12,345\u00a0×\u00a023,456\u00a0pixels, over the limit of 50\u00a0megapixels. Upload a smaller image.',
    );
    await setLanguage('vi');
    expect(parts('IMAGE_TOO_LARGE').text).toContain('12.345\u00a0×\u00a023.456\u00a0điểm ảnh');
    await setLanguage('ja');
    expect(parts('IMAGE_TOO_LARGE').text).toContain('12,345\u00a0×\u00a023,456ピクセル');
    await setLanguage('ko');
    expect(parts('IMAGE_TOO_LARGE').text).toContain('12,345\u00a0×\u00a023,456픽셀');
  });

  it('reads well with one slice', async () => {
    await setLanguage('en');
    expect(parts('TOO_FEW_SLICES', { slices: 1, minSlices: 20 }).text).toBe(
      'Slices found: 1. At least 20 are needed. Upload the whole series, or one with more slices.',
    );
    await setLanguage('ja');
    expect(parts('TOO_FEW_SLICES', { slices: 1, minSlices: 20 }).text).toContain('1枚');
    await setLanguage('ko');
    expect(parts('TOO_FEW_SLICES', { slices: 1, minSlices: 20 }).text).toContain('1장');
  });

  it('keeps the English sentence only for the codes where it says more', async () => {
    await setLanguage('en');
    for (const code of UPLOAD_FAILURE_CODES) {
      expect(parts(code).detail, code).toBe(WITH_SENTENCE.includes(code) ? SENTENCE : null);
    }
  });

  it('falls back to the sentence for no reason, an unknown code or a missing number', async () => {
    await setLanguage('en');
    const fallback = { text: null, detail: SENTENCE };
    const call = (errorReason: unknown) =>
      uploadFailureParts(i18n.t, 'en', {
        error: SENTENCE,
        errorReason: errorReason as UploadErrorReason | null | undefined,
      });
    expect(call(null)).toEqual(fallback);
    expect(call(undefined)).toEqual(fallback);
    expect(call({ code: 'SOMETHING_NEW', numbers: {} })).toEqual(fallback);
    expect(call({ code: 'TOO_FEW_SLICES', numbers: { slices: 8 } })).toEqual(fallback);
    expect(call({ code: 'TOO_FEW_SLICES', numbers: { slices: 8, minSlices: 'x' } })).toEqual(
      fallback,
    );
    expect(call({ code: 'TOO_FEW_SLICES' })).toEqual(fallback);
    expect(call({ code: 'IMAGE_TOO_LARGE', numbers: { width: 1, height: 2 } })).toEqual(fallback);
  });

  it('gives no detail when there is neither a reason nor a sentence', async () => {
    await setLanguage('en');
    expect(uploadFailureParts(i18n.t, 'en', { error: null, errorReason: null })).toEqual({
      text: null,
      detail: null,
    });
  });
});
