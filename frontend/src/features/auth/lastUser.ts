import { useAuthStore } from './authStore';

/**
 * The id of the user who was signed in last, kept in memory only. It starts with the session
 * restored from storage when the page loaded, which the subscription below never sees.
 */
let last: string | null = useAuthStore.getState().user?.id ?? null;

useAuthStore.subscribe((state) => {
  if (state.user) last = state.user.id;
});

export const lastUserId = (): string | null => last;

/** For tests: starts again with nobody. */
export function forgetLastUser(): void {
  last = null;
}
