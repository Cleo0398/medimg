import { useCallback, useRef } from 'react';

/** Presigned URLs expire after 15 min; refetching returns fresh ones. Cap retries per page. */
export const MAX_URL_REFRESHES = 3;

/**
 * Shared budget for "a presigned URL failed, refetch to get a fresh one": at most `max` refetches
 * until something loads again (`reset`), so a permanently broken object cannot loop. `spend` returns
 * what the refetch returned, or `undefined` when the budget is used up and nothing was refetched.
 */
export function useRefreshBudget(max = MAX_URL_REFRESHES) {
  const used = useRef(0);
  const spend = useCallback(
    <T>(refetch: () => T): T | undefined => {
      if (used.current >= max) return undefined;
      used.current += 1;
      return refetch();
    },
    [max],
  );
  const reset = useCallback(() => {
    used.current = 0;
  }, []);
  return { spend, reset };
}

export type RefreshBudget = ReturnType<typeof useRefreshBudget>;
