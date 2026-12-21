import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { applyStoredSession, readStoredSession, useAuthStore } from '@/features/auth/authStore';
import { sameUserSignal } from '@/features/auth/sameUser';
import { useLogout } from '@/features/auth/session';
import { hasBlockingWork, hasUnsavedWork, saveUnsavedWork } from '@/features/auth/unsavedWork';

/** How long Log out waits for the open drafts before it asks. The save itself goes on. */
export const SIGN_OUT_SAVE_LIMIT_MS = 5000;
/** A save faster than this does not show a spinner on the button. */
const SPINNER_DELAY_MS = 300;

/**
 * Log out for the header. It saves the drafts that are open first, while the doctor is still
 * signed in, and signs out once they are saved. When that fails, or is not done within
 * `SIGN_OUT_SAVE_LIMIT_MS`, it asks (`asking`): the save goes on behind the question, and if it
 * succeeds the question closes and the sign-out completes. Going back, or another user taking
 * over the tab, ends the wait and signs nobody out. With nothing unsaved it signs out at once.
 */
export function useLeaving() {
  const logout = useLogout();
  const logoutRef = useRef(logout);
  useEffect(() => {
    logoutRef.current = logout;
  });
  const [busy, setBusy] = useState(false);
  const [spinning, setSpinning] = useState(false);
  const [asking, setAsking] = useState(false);
  const runRef = useRef<{ end: () => void; finish: () => Promise<void>; asked: boolean } | null>(
    null,
  );
  const { pathname } = useLocation();

  const signOut = useCallback(async () => {
    if (runRef.current) return;
    if (!hasUnsavedWork()) {
      await logoutRef.current();
      return;
    }
    const { signal: sameUser, release } = sameUserSignal();
    if (sameUser.aborted) {
      release();
      await logoutRef.current();
      return;
    }

    const clicked = useAuthStore.getState().user?.id;
    const stop = new AbortController();
    let over = false;
    let limit: number | undefined;
    const spinner = window.setTimeout(() => setSpinning(true), SPINNER_DELAY_MS);
    const end = () => {
      if (over) return;
      over = true;
      window.clearTimeout(limit);
      window.clearTimeout(spinner);
      stop.abort();
      release();
      runRef.current = null;
      setBusy(false);
      setSpinning(false);
      setAsking(false);
    };
    /**
     * Signs out, unless the run is over or another tab has stored another user's session meanwhile:
     * this tab still holds the first user, and signing out would end the other user's session. The
     * tab is then handed over to the stored user, as for any other change of user.
     */
    const finish = async () => {
      if (over) return;
      end();
      const stored = readStoredSession();
      if (stored?.user && stored.user.id !== clicked) {
        applyStoredSession(stored);
        return;
      }
      await logoutRef.current();
    };
    const run = { end, finish, asked: false };
    runRef.current = run;
    sameUser.addEventListener('abort', end, { once: true });
    setBusy(true);

    const saving = saveUnsavedWork(stop.signal);
    const verdict = await Promise.race([
      saving.then((saved) => (saved ? 'saved' : 'failed')),
      new Promise<'slow'>((resolve) => {
        limit = window.setTimeout(() => resolve('slow'), SIGN_OUT_SAVE_LIMIT_MS);
      }),
    ]);
    if (over) return;
    if (verdict === 'saved' || (verdict === 'slow' && !hasBlockingWork())) {
      await finish();
      return;
    }
    window.clearTimeout(spinner);
    setBusy(false);
    setSpinning(false);
    run.asked = true;
    setAsking(true);
    if (verdict === 'failed') return;
    // Too slow, not failed: the save may still arrive.
    const saved = await saving;
    if (over || !saved) return;
    await finish();
  }, []);

  /** Back to the draft: nothing signs out later. */
  const stay = useCallback(() => runRef.current?.end(), []);

  /** Log out anyway: no further save, and a save still on its way is not waited for. */
  const leave = useCallback(() => void runRef.current?.finish(), []);

  useEffect(() => () => runRef.current?.end(), []);
  // Leaving the page, by a link or by the browser's Back, closes the question. The wait before it
  // goes on: the click on Log out still signs out.
  useEffect(() => {
    if (runRef.current?.asked) runRef.current.end();
  }, [pathname]);

  return { signOut, busy, spinning, asking, stay, leave };
}
