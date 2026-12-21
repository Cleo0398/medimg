import { afterEach, describe, expect, it } from 'vitest';
import {
  hasBlockingWork,
  hasUnsavedWork,
  registerUnsavedWork,
  saveUnsavedWork,
} from './unsavedWork';

const removers: Array<() => void> = [];
function register(entry: Parameters<typeof registerUnsavedWork>[0]) {
  const remove = registerUnsavedWork(entry);
  removers.push(remove);
  return remove;
}

afterEach(() => {
  while (removers.length > 0) removers.pop()?.();
});

describe('unsaved work', () => {
  it('has nothing to wait for when nothing is registered or everything is saved', async () => {
    expect(hasUnsavedWork()).toBe(false);
    expect(await saveUnsavedWork()).toBe(true);

    register({ isUnsaved: () => false, save: () => Promise.resolve(true) });
    expect(hasUnsavedWork()).toBe(false);
    expect(await saveUnsavedWork()).toBe(true);
  });

  it('saves what is unsaved and answers true once it is', async () => {
    let unsaved = true;
    register({
      isUnsaved: () => unsaved,
      save: () => {
        unsaved = false;
        return Promise.resolve(true);
      },
    });
    expect(hasUnsavedWork()).toBe(true);
    expect(hasBlockingWork()).toBe(true);
    expect(await saveUnsavedWork()).toBe(true);
  });

  it('answers false when a save fails, and does not try again by itself', async () => {
    let saves = 0;
    register({
      isUnsaved: () => true,
      save: () => {
        saves += 1;
        return Promise.resolve(false);
      },
    });
    expect(await saveUnsavedWork()).toBe(false);
    expect(saves).toBe(1);
  });

  it('saves again what was added while a save ran', async () => {
    let unsaved = true;
    let saves = 0;
    register({
      isUnsaved: () => unsaved,
      save: () => {
        saves += 1;
        // More text arrives during the first save only.
        unsaved = saves === 1;
        return Promise.resolve(true);
      },
    });
    expect(await saveUnsavedWork()).toBe(true);
    expect(saves).toBe(2);
  });

  it('stops saving more once the caller has given up', async () => {
    const stop = new AbortController();
    let saves = 0;
    register({
      isUnsaved: () => true,
      save: () => {
        saves += 1;
        stop.abort();
        return Promise.resolve(true);
      },
    });
    expect(await saveUnsavedWork(stop.signal)).toBe(false);
    expect(saves).toBe(1);
  });

  it('does not wait for an entry that was removed while the others were saving', async () => {
    let release: (ok: boolean) => void = () => undefined;
    let slowUnsaved = true;
    const removeSlow = register({
      isUnsaved: () => slowUnsaved,
      save: () => new Promise<boolean>((resolve) => (release = resolve)),
    });
    const done = saveUnsavedWork();
    removeSlow();
    slowUnsaved = false;
    release(true);
    expect(await done).toBe(true);
  });

  it('does not count a failure of an entry that was removed meanwhile', async () => {
    let fail: (ok: boolean) => void = () => undefined;
    const removeEditor = register({
      isUnsaved: () => true,
      save: () => new Promise<boolean>((resolve) => (fail = resolve)),
    });
    register({ silent: true, isUnsaved: () => true, save: () => Promise.resolve(true) });
    const done = saveUnsavedWork();
    removeEditor();
    fail(false);
    expect(await done).toBe(true);
  });

  it('waits for an entry that may fail without blocking, and ignores its failure', async () => {
    let finish: (ok: boolean) => void = () => undefined;
    register({
      silent: true,
      isUnsaved: () => true,
      save: () => new Promise<boolean>((resolve) => (finish = resolve)),
    });
    expect(hasUnsavedWork()).toBe(true);
    expect(hasBlockingWork()).toBe(false);

    let answered = false;
    const done = saveUnsavedWork().then((ok) => {
      answered = true;
      return ok;
    });
    await Promise.resolve();
    expect(answered).toBe(false);
    finish(false);
    expect(await done).toBe(true);
  });
});
