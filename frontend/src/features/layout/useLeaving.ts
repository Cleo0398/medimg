import { App } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker } from 'react-router';
import { applyStoredSession, readStoredSession, useAuthStore } from '@/features/auth/authStore';
import { sameUserSignal } from '@/features/auth/sameUser';
import { useLogout } from '@/features/auth/session';
import { hasBlockingWork, hasUnsavedWork, saveUnsavedWork } from '@/features/auth/unsavedWork';

/** How long a log-out or a page change waits for the open drafts before it asks. The save goes on. */
export const LEAVING_SAVE_LIMIT_MS = 5000;
/** A save faster than this shows no sign that something is going on. */
const SIGN_DELAY_MS = 300;
const SAVING_KEY = 'leaving-saving';

type Kind = 'logout' | 'page';

interface Target {
  /** Opened through the router (a link, a menu item, Back), which holds it meanwhile. */
  link: boolean;
  go: () => void;
  drop: () => void;
}

interface Run {
  kind: Kind;
  /** Drops what was asked: nothing is signed out, no page opens. */
  end: () => void;
  /** Does what was asked. */
  finish: () => Promise<void>;
}

/**
 * Logging out, and leaving the report draft for another page or another version, with drafts that
 * are open. Both save them first, while the doctor is still signed in, and go on once they are
 * saved. When that fails, or is not done within `LEAVING_SAVE_LIMIT_MS`, they ask (`asking`): the
 * save goes on behind the question, and if it succeeds the question closes and the doctor's
 * choice is carried out. Going back, or another user taking over the tab, drops the choice. With
 * nothing unsaved they go on at once.
 *
 * One run at a time. A log-out takes over a page change that is held, and a page change during a
 * log-out is ignored: the draft stays where it is until the log-out has ended.
 */
export function useLeaving() {
  const { t } = useTranslation();
  const logout = useLogout();
  const logoutRef = useRef(logout);
  const { message: messageApi } = App.useApp();
  const messageRef = useRef(messageApi);
  const savingText = useRef(t('reports.save.saving'));
  useEffect(() => {
    logoutRef.current = logout;
    messageRef.current = messageApi;
    savingText.current = t('reports.save.saving');
  });
  const [busy, setBusy] = useState(false);
  const [spinning, setSpinning] = useState(false);
  const [asking, setAsking] = useState<Kind | null>(null);
  const runRef = useRef<Run | null>(null);

  /** One run: save, wait, ask, then `done` or `dropped`. */
  const start = useCallback(
    async (kind: Kind, done: () => Promise<void> | void, dropped: () => void) => {
      const { signal: sameUser, release } = sameUserSignal();
      if (sameUser.aborted) {
        release();
        await done();
        return;
      }
      const clicked = useAuthStore.getState().user?.id;
      const stop = new AbortController();
      let over = false;
      let limit: number | undefined;
      const sign = window.setTimeout(() => {
        if (kind === 'logout') setSpinning(true);
        else
          void messageRef.current.open({
            key: SAVING_KEY,
            type: 'loading',
            content: savingText.current,
            duration: 0,
          });
      }, SIGN_DELAY_MS);
      const close = () => {
        over = true;
        window.clearTimeout(limit);
        window.clearTimeout(sign);
        messageRef.current.destroy(SAVING_KEY);
        stop.abort();
        release();
        runRef.current = null;
        setBusy(false);
        setSpinning(false);
        setAsking(null);
      };
      const end = () => {
        if (over) return;
        close();
        dropped();
      };
      /**
       * A log-out is not carried out when another tab has stored another user's session meanwhile:
       * this tab still holds the first user, and signing out would end the other user's session.
       * The tab is then handed over to the stored user, as for any other change of user.
       */
      const finish = async () => {
        if (over) return;
        close();
        if (kind === 'logout') {
          const stored = readStoredSession();
          if (stored?.user && stored.user.id !== clicked) {
            applyStoredSession(stored);
            return;
          }
        }
        await done();
      };
      const run: Run = { kind, end, finish };
      runRef.current = run;
      sameUser.addEventListener('abort', end, { once: true });
      setBusy(kind === 'logout');

      const saving = saveUnsavedWork(stop.signal);
      const verdict = await Promise.race([
        saving.then((saved) => (saved ? 'saved' : 'failed')),
        new Promise<'slow'>((resolve) => {
          limit = window.setTimeout(() => resolve('slow'), LEAVING_SAVE_LIMIT_MS);
        }),
      ]);
      if (over) return;
      if (verdict === 'saved' || (verdict === 'slow' && !hasBlockingWork())) {
        await finish();
        return;
      }
      window.clearTimeout(sign);
      messageRef.current.destroy(SAVING_KEY);
      setBusy(false);
      setSpinning(false);
      setAsking(kind);
      if (verdict === 'failed') return;
      // Too slow, not failed: the save may still arrive.
      const saved = await saving;
      if (over || !saved) return;
      await finish();
    },
    [],
  );

  const signOut = useCallback(async () => {
    if (runRef.current?.kind === 'logout') return;
    // A log-out takes over a page change that is held.
    runRef.current?.end();
    if (!hasUnsavedWork()) {
      await logoutRef.current();
      return;
    }
    await start(
      'logout',
      () => logoutRef.current(),
      () => undefined,
    );
  }, [start]);

  /** What the page run opens when it ends well; a later choice replaces an earlier one. */
  const targetRef = useRef<Target | null>(null);
  const aim = useCallback(
    (target: Target) => {
      const earlier = targetRef.current;
      targetRef.current = target;
      // A link replaced by a link needs no release: the router holds the later one only.
      if (earlier && !(earlier.link && target.link)) earlier.drop();
      if (runRef.current) return;
      void start(
        'page',
        () => {
          const chosen = targetRef.current;
          targetRef.current = null;
          chosen?.go();
        },
        () => {
          const chosen = targetRef.current;
          targetRef.current = null;
          chosen?.drop();
        },
      );
    },
    [start],
  );

  // Every change of page goes through the router's hold, which looks at two flags only.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      currentLocation.pathname !== nextLocation.pathname &&
      (runRef.current?.kind === 'logout' || hasBlockingWork()),
  );
  const blockerRef = useRef(blocker);
  useEffect(() => {
    blockerRef.current = blocker;
  });
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    // During a log-out the page change is ignored.
    if (runRef.current?.kind === 'logout') {
      blocker.reset();
      return;
    }
    aim({
      link: true,
      go: () => {
        if (blockerRef.current.state === 'blocked') blockerRef.current.proceed();
      },
      drop: () => {
        if (blockerRef.current.state === 'blocked') blockerRef.current.reset();
      },
    });
  }, [blocker, aim]);

  /** Leaving this draft for another version of the same report. */
  const confirmLeave = useCallback(
    (go: () => void) => {
      if (runRef.current?.kind === 'logout') return;
      if (!runRef.current && !hasBlockingWork()) {
        go();
        return;
      }
      aim({ link: false, go, drop: () => undefined });
    },
    [aim],
  );

  /** Back to the draft: nothing happens later. */
  const stay = useCallback(() => runRef.current?.end(), []);

  /** Leave anyway: no further save is waited for, and a save still on its way is not either. */
  const leave = useCallback(() => void runRef.current?.finish(), []);

  useEffect(() => () => runRef.current?.end(), []);

  return { signOut, confirmLeave, busy, spinning, asking, stay, leave };
}
