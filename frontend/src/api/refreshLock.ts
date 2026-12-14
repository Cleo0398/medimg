const LOCK_NAME = 'medimg.auth.refresh';

/**
 * Runs `task` while no other tab of this browser is refreshing the session. Refresh tokens rotate,
 * so two tabs refreshing with the same token would make the server treat the second as a reuse.
 * The browser frees the lock when the page goes away, so a closed tab never leaves it held.
 * Where Web Locks do not exist (plain http on a LAN address, older browsers) the task simply runs.
 */
export function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return task();
  return locks.request(LOCK_NAME, { mode: 'exclusive' }, task);
}
