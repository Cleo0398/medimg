import type { TFunction } from 'i18next';
import type { PredictionDto, PredictionErrorReason } from '@/api/types';

/** One i18n key per failure code under `ai.failure.*`; a new code fails the type check until it has one. */
const FAILURE_KEYS = {
  NOT_ENOUGH_MEMORY: 'ai.failure.notEnoughMemory',
  SEGMENTATION_TIMEOUT: 'ai.failure.segmentationTimeout',
  JOB_TIMEOUT: 'ai.failure.jobTimeout',
} as const satisfies Record<PredictionErrorReason['code'], `ai.failure.${string}`>;

type FailureKey = (typeof FAILURE_KEYS)[keyof typeof FAILURE_KEYS];

/**
 * What to show for a failed run: the text in the language of the page when core sent a known
 * code, otherwise the worker's own sentence, which is English, as the detail.
 */
export function failureParts(
  t: TFunction,
  p: Pick<PredictionDto, 'error' | 'errorReason'>,
): { text: string | null; detail: string | null } {
  const reason = p.errorReason;
  // A code this client does not know yet (newer core) is looked up too: it finds no key.
  const key = reason
    ? (FAILURE_KEYS as Partial<Record<string, FailureKey>>)[reason.code]
    : undefined;
  if (reason && key) return { text: t(key, { minutes: reason.minutes }), detail: null };
  return { text: null, detail: p.error ?? null };
}
