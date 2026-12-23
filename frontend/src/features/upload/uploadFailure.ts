import type { TFunction } from 'i18next';
import type { UploadDto, UploadErrorReason } from '@/api/types';
import type { Messages } from '@/i18n/locales/vi';
import { formatNumber } from '@/shared/lib/format';

type Code = UploadErrorReason['code'];
type NumberName = 'slices' | 'minSlices' | 'width' | 'height' | 'maxMegapixels' | 'minSide';

interface Entry {
  key: `upload.failure.${keyof Messages['upload']['failure']}`;
  /** The whole numbers the text needs, by the names core sends them under. */
  numbers: readonly NumberName[];
  /** Whether the worker's English sentence says more than the text does. */
  sentence: boolean;
}

/** One entry per code; a new code fails the type check until it has a text. */
const FAILURES = {
  WRONG_CONTENT: { key: 'upload.failure.wrongContent', numbers: [], sentence: false },
  UNREADABLE_FILE: { key: 'upload.failure.unreadableFile', numbers: [], sentence: true },
  ZIP_NOT_ACCEPTED: { key: 'upload.failure.zipNotAccepted', numbers: [], sentence: true },
  NO_IMAGES: { key: 'upload.failure.noImages', numbers: [], sentence: false },
  TOO_FEW_SLICES: {
    key: 'upload.failure.tooFewSlices',
    numbers: ['slices', 'minSlices'],
    sentence: false,
  },
  SLICES_DIFFER: { key: 'upload.failure.slicesDiffer', numbers: [], sentence: true },
  NOT_AN_XRAY: { key: 'upload.failure.notAnXray', numbers: [], sentence: true },
  UNSUPPORTED_SCAN: { key: 'upload.failure.unsupportedScan', numbers: [], sentence: true },
  IMAGE_TOO_LARGE: {
    key: 'upload.failure.imageTooLarge',
    numbers: ['width', 'height', 'maxMegapixels'],
    sentence: false,
  },
  IMAGE_TOO_SMALL: {
    key: 'upload.failure.imageTooSmall',
    numbers: ['width', 'height', 'minSide'],
    sentence: false,
  },
  SCAN_TOO_LARGE: { key: 'upload.failure.scanTooLarge', numbers: [], sentence: true },
} as const satisfies Record<Code, Entry>;

export const UPLOAD_FAILURE_CODES = Object.keys(FAILURES) as Code[];

/**
 * What to show for a refused file: the text in the language of the page when core sent a known
 * code with every number it needs, otherwise the worker's own sentence, which is English, as the
 * detail. The sentence stays below the text only for the codes where it says more.
 */
export function uploadFailureParts(
  t: TFunction,
  language: string,
  p: Pick<UploadDto, 'error' | 'errorReason'>,
): { text: string | null; detail: string | null } {
  const fallback = { text: null, detail: p.error ?? null };
  const reason = p.errorReason;
  // A code this client does not know yet (newer core) is looked up too: it finds no entry.
  const entry = reason ? (FAILURES as Partial<Record<string, Entry>>)[reason.code] : undefined;
  if (!reason || !entry) return fallback;
  const values: Partial<Record<NumberName, string>> = {};
  for (const name of entry.numbers) {
    const value = reason.numbers?.[name];
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    values[name] = formatNumber(value, language);
  }
  return { text: t(entry.key, values), detail: entry.sentence ? (p.error ?? null) : null };
}
