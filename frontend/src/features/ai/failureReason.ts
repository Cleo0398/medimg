import type { TFunction } from 'i18next';
import type { PredictionDto } from '@/api/types';

/** One i18n key per failure code under `ai.failure.*`; a code missing here shows the raw message. */
const FAILURE_KEYS = {
  SEGMENTATION_TIMEOUT: 'ai.failure.segmentationTimeout',
  JOB_TIMEOUT: 'ai.failure.jobTimeout',
} as const;

/** The text of a failed run: the localised reason when core sent a known code, else `error`. */
export function failureText(
  t: TFunction,
  p: Pick<PredictionDto, 'error' | 'errorReason'>,
): string | undefined {
  const key = p.errorReason
    ? (FAILURE_KEYS as Record<string, string | undefined>)[p.errorReason.code]
    : undefined;
  return key === 'ai.failure.segmentationTimeout' || key === 'ai.failure.jobTimeout'
    ? t(key, { minutes: p.errorReason?.minutes })
    : (p.error ?? undefined);
}
