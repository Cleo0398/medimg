import { describe, expect, it } from 'vitest';
import { appendSecret, gapBeforeSend, nextAllowedSend, SECRET_LIST_LIMIT } from './refreshSpacing';

const SECOND = 1000;
const WINDOW = 120 * SECOND;
const LONGEST_WAIT = 30 * SECOND;

/** Every send at the first moment it is allowed, each one never answered. */
function earliestSends(count: number): { at: number; presented: number[] }[] {
  const sends: { at: number; presented: number[] }[] = [];
  let secrets: number[] = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    at = i === 0 ? 0 : nextAllowedSend(at, at, secrets.length);
    sends.push({ at, presented: secrets });
    secrets = appendSecret(secrets, i);
  }
  return sends;
}

describe('the gap before a send', () => {
  it.each([
    [0, 0],
    [1, 0],
    [2, 2],
    [3, 4],
    [4, 8],
    [5, 16],
    [6, 30],
    [7, 30],
    [16, 30],
  ])('after %i unconfirmed sends is %i s', (sends, seconds) => {
    expect(gapBeforeSend(sends)).toBe(seconds * SECOND);
  });

  it('never exceeds 30 s, for any number of sends', () => {
    for (let n = 0; n <= 40; n += 1) {
      expect(gapBeforeSend(n)).toBeLessThanOrEqual(LONGEST_WAIT);
    }
  });

  it('never shrinks as the list grows', () => {
    for (let n = 1; n <= 40; n += 1) {
      expect(gapBeforeSend(n)).toBeGreaterThanOrEqual(gapBeforeSend(n - 1));
    }
  });
});

describe('the next allowed send', () => {
  it('is the last send plus the gap', () => {
    expect(nextAllowedSend(5 * SECOND, 4 * SECOND, 2)).toBe(6 * SECOND);
  });

  it('is now once the gap has passed', () => {
    expect(nextAllowedSend(9 * SECOND, 4 * SECOND, 2)).toBe(9 * SECOND);
  });

  it('is now when the last send is in the future, as after the clock was set back', () => {
    expect(nextAllowedSend(5 * SECOND, 3_600 * SECOND, 20)).toBe(5 * SECOND);
  });

  it('is now when nothing was sent yet', () => {
    expect(nextAllowedSend(5 * SECOND, 0, 0)).toBe(5 * SECOND);
  });

  it('is at most 30 s after any moment, whatever the last send and the list', () => {
    const sends = earliestSends(24);
    for (let moment = 0; moment <= 600 * SECOND; moment += 100) {
      let index = -1;
      for (let i = 0; i < sends.length && (sends[i]?.at ?? Infinity) <= moment; i += 1) index = i;
      const last = sends[index]?.at ?? 0;
      const unconfirmed = Math.min(index + 1, SECRET_LIST_LIMIT);
      expect(nextAllowedSend(moment, last, unconfirmed)).toBeLessThanOrEqual(moment + LONGEST_WAIT);
    }
  });
});

describe('the list of unconfirmed secrets', () => {
  it('grows by one per send, oldest first', () => {
    expect(appendSecret(['a'], 'b')).toEqual(['a', 'b']);
  });

  it('drops the oldest when a send would make it longer than the limit', () => {
    const full = Array.from({ length: SECRET_LIST_LIMIT }, (_, i) => i);
    expect(appendSecret(full, 99)).toEqual([...full.slice(1), 99]);
    expect(appendSecret(full, 99)).toHaveLength(SECRET_LIST_LIMIT);
  });

  it('does not change the list it is given', () => {
    const list = ['a'];
    appendSecret(list, 'b');
    expect(list).toEqual(['a']);
  });
});

describe('sends made at the first allowed moment', () => {
  it('come at 0, 0, 2, 6, 14, 30, 60 and 90 s, then every 30 s', () => {
    const times = earliestSends(12).map((send) => send.at / SECOND);
    expect(times).toEqual([0, 0, 2, 6, 14, 30, 60, 90, 120, 150, 180, 210]);
  });

  it('are eight inside the two-minute window', () => {
    const inside = earliestSends(40).filter((send) => send.at < WINDOW);
    expect(inside).toHaveLength(8);
  });

  it('present a secret on every send that can still recover with it', () => {
    // The secret the server armed is the one of send k. The window closes 120 s after the first
    // rotation, which cannot be later than send k was answered. A send further than 390 s after
    // send k is therefore always too late to matter, and until then the secret must be on the list.
    const sends = earliestSends(60);
    for (let k = 0; k < sends.length; k += 1) {
      const sentAt = sends[k]?.at ?? 0;
      for (let j = k + 1; j < sends.length; j += 1) {
        const later = sends[j];
        if (!later || later.at - sentAt >= 390 * SECOND) break;
        expect(later.presented, `send ${j} presents the secret of send ${k}`).toContain(k);
      }
    }
  });

  it('first miss the oldest secret 390 s after it was sent, which is past any window', () => {
    const sends = earliestSends(20);
    const first = sends[0];
    const missing = sends[SECRET_LIST_LIMIT + 1];
    expect(missing?.presented).not.toContain(0);
    expect((missing?.at ?? 0) - (first?.at ?? 0)).toBe(390 * SECOND);
  });
});
