import { beforeEach, describe, expect, it, vi } from 'vitest';
import { doctor, researcher, tokens } from '@/test/fixtures';
import { AUTH_STORAGE_KEY, useAuthStore } from './authStore';
import { forgetLastUser, lastUserId } from './lastUser';

describe('lastUserId', () => {
  beforeEach(() => forgetLastUser());

  it('holds nothing before anyone has signed in', () => {
    expect(lastUserId()).toBeNull();
  });

  it('holds the user who signed in, also after the sign-out and after a renewal', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    expect(lastUserId()).toBe(doctor.id);
    useAuthStore.getState().setSession(tokens('acc-2', 'ref-2', doctor));
    useAuthStore.getState().clear();
    expect(lastUserId()).toBe(doctor.id);
  });

  it('follows the next user who signs in', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    useAuthStore.getState().clear();
    useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', researcher));
    expect(lastUserId()).toBe(researcher.id);
  });

  it('knows the user of a session that was restored from storage when the page loaded', async () => {
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        state: { refreshToken: 'ref', user: doctor, pendingRefresh: null },
        version: 1,
      }),
    );
    vi.resetModules();
    const fresh = await import('./lastUser');
    expect(fresh.lastUserId()).toBe(doctor.id);
  });
});
