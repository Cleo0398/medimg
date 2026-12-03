import type { InputCheckCode, InputCheckDto, InputCheckReason } from '@/api/types';

/** Fixed display order of the reasons; unknown codes are not shown. */
export const INPUT_CHECK_REASON_ORDER: readonly InputCheckCode[] = [
  'NOT_CHEST_XRAY',
  'LOW_RESOLUTION',
  'TOO_DARK',
  'TOO_BRIGHT',
];

export function orderedReasons(check: InputCheckDto): InputCheckReason[] {
  return INPUT_CHECK_REASON_ORDER.flatMap((code) => check.reasons.filter((r) => r.code === code));
}

export function isInputWarning(check: InputCheckDto | null | undefined): boolean {
  return check?.status === 'WARNING';
}
