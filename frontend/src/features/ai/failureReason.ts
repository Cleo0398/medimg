import type { TFunction } from 'i18next';
import type { PredictionDto, PredictionErrorReason } from '@/api/types';

/** One i18n key per failure code under `ai.failure.*`; a new code fails the type check until it has one. */
const FAILURE_KEYS = {
  NOT_ENOUGH_MEMORY: 'ai.failure.notEnoughMemory',
  SEGMENTATION_TIMEOUT: 'ai.failure.segmentationTimeout',
  JOB_TIMEOUT: 'ai.failure.jobTimeout',
} as const satisfies Record<PredictionErrorReason['code'], `ai.failure.${string}`>;

type FailureKey = (typeof FAILURE_KEYS)[keyof typeof FAILURE_KEYS];

/** The text of a failed run: the localised reason when core sent a known code, else `error`. */
export function failureText(
  t: TFunction,
  p: Pick<PredictionDto, 'error' | 'errorReason'>,
): string | undefined {
  const reason = p.errorReason;
  // A code this client does not know yet (newer core) is looked up too: it finds no key.
  const key = reason
    ? (FAILURE_KEYS as Partial<Record<string, FailureKey>>)[reason.code]
    : undefined;
  if (reason && key) return t(key, { minutes: reason.minutes });
  return p.error ?? undefined;
}
