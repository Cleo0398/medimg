import { expect, vi } from 'vitest';
import { authHttp } from '@/api/http';
import { server } from './server';

const isLogout = (url: string | undefined) => url?.endsWith('/auth/logout') ?? false;

let sent = 0;
let arrived = 0;
authHttp.interceptors.request.use((config) => {
  if (isLogout(config.url)) sent += 1;
  return config;
});
server.events.on('request:start', ({ request }) => {
  if (isLogout(request.url)) arrived += 1;
});

/**
 * The client gives a token back without waiting for the request, so it can still be on its way when
 * a test ends, and the next test would count it as its own. Call this in `afterEach`.
 */
export async function handBacksArrived(): Promise<void> {
  await vi.waitFor(() => expect(arrived).toBe(sent));
}
