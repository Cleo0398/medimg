/**
 * How often a refresh whose reply never came may be sent again, and how many of its recovery
 * secrets are kept.
 *
 * Every send that gets no reply adds a secret to the list the next send presents. The server
 * recovers a lost rotation with the newest secret it armed, so that one must still be on the list
 * for as long as the recovery window is open. Without a gap between sends a page that polls while
 * offline would push it off the list within two minutes.
 *
 * With the gaps below, sixteen secrets cover every send that can still recover: the sends come at
 * 0, 0, 2, 6, 14, 30, 60, 90, 120 s and then every 30 s, so a secret is first missing from a send
 * made 390 s after it, long after the window has closed. And a request is never held for more than
 * the longest gap, whatever the network did.
 */

/** The most secrets one request presents. */
export const SECRET_LIST_LIMIT = 16;

const SECOND = 1000;

/** The wait before the next send, by the number of sends that have had no reply. */
const GAPS_MS = [0, 0, 2 * SECOND, 4 * SECOND, 8 * SECOND, 16 * SECOND];
const LONGEST_GAP_MS = 30 * SECOND;

/** Milliseconds that must pass after the last send before another one, given `unconfirmed` sends. */
export function gapBeforeSend(unconfirmed: number): number {
  return GAPS_MS[unconfirmed] ?? LONGEST_GAP_MS;
}

/**
 * The first moment, not before `now`, at which a send is allowed. A last send in the future (the
 * clock was set back) does not hold anything up.
 */
export function nextAllowedSend(now: number, lastSentAt: number, unconfirmed: number): number {
  if (lastSentAt > now) return now;
  return Math.max(now, lastSentAt + gapBeforeSend(unconfirmed));
}

/** The list after another send: the new secret goes last, and the oldest falls off a full list. */
export function appendSecret<T>(secrets: readonly T[], secret: T): T[] {
  return [...secrets, secret].slice(-SECRET_LIST_LIMIT);
}
