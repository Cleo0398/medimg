import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { admin, doctor, tokens } from '@/test/fixtures';
import { useAuthStore } from './authStore';
import { sameUserSignal } from './sameUser';

describe('sameUserSignal', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  });

  afterEach(() => {
    useAuthStore.getState().clear();
  });

  it('is not aborted while the same user stays signed in', () => {
    const { signal, release } = sameUserSignal();
    expect(signal.aborted).toBe(false);
    release();
  });

  it('aborts on sign-out', () => {
    const { signal, release } = sameUserSignal();
    useAuthStore.getState().clear();
    expect(signal.aborted).toBe(true);
    release();
  });

  it('aborts when another user signs in', () => {
    const { signal, release } = sameUserSignal();
    useAuthStore.getState().setSession(tokens('acc2', 'ref2', admin));
    expect(signal.aborted).toBe(true);
    release();
  });

  it('does not abort on new tokens of the same user', () => {
    const { signal, release } = sameUserSignal();
    useAuthStore.getState().setSession(tokens('acc2', 'ref2', doctor));
    expect(signal.aborted).toBe(false);
    release();
  });

  it('does not abort on a changed profile of the same user', () => {
    const { signal, release } = sameUserSignal();
    useAuthStore
      .getState()
      .setSession(tokens('acc2', 'ref2', { ...doctor, fullName: 'Dr. Renamed' }));
    expect(signal.aborted).toBe(false);
    release();
  });

  it('stays aborted when the first user signs in again', () => {
    const { signal, release } = sameUserSignal();
    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('acc3', 'ref3', doctor));
    expect(signal.aborted).toBe(true);
    release();
  });

  it('ignores what happens after release', () => {
    const { signal, release } = sameUserSignal();
    release();
    useAuthStore.getState().setSession(tokens('acc2', 'ref2', admin));
    expect(signal.aborted).toBe(false);
  });

  it('is already aborted when nobody is signed in', () => {
    useAuthStore.getState().clear();
    const { signal, release } = sameUserSignal();
    expect(signal.aborted).toBe(true);
    release();
  });
});
