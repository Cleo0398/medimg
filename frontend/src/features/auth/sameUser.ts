import { useAuthStore } from './authStore';

/**
 * For work that takes several requests: `signal` aborts once this tab no longer holds the user it
 * was started for, by a sign-out or another sign-in. New tokens of the same user change nothing.
 * Once aborted it stays aborted, also if the first user signs in again.
 */
export function sameUserSignal(): { signal: AbortSignal; release: () => void } {
  const controller = new AbortController();
  const userId = useAuthStore.getState().user?.id ?? null;
  let unsubscribe: () => void = () => undefined;
  const release = () => unsubscribe();
  const check = () => {
    if (useAuthStore.getState().user?.id === userId) return;
    controller.abort();
    release();
  };
  unsubscribe = useAuthStore.subscribe(check);
  if (userId === null) controller.abort();
  return { signal: controller.signal, release };
}
