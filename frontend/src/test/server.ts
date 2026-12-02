import { http as mock, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';

/** Matches any origin, so relative axios/fetch URLs in jsdom are intercepted. */
export const API = '*/api/v1';

/**
 * Study-level lists every viewer asks for (slice 3): empty unless a test says otherwise, so tests
 * of earlier features need not know about them.
 */
const defaults = [
  mock.get(`${API}/studies/:id/findings`, () => HttpResponse.json([])),
  mock.get(`${API}/studies/:id/annotations`, () => HttpResponse.json([])),
  mock.get(`${API}/studies/:id/reports`, () => HttpResponse.json([])),
  // The zone of the test process, so that "today" is the same for the page and the test.
  mock.get(`${API}/settings`, () =>
    HttpResponse.json({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  ),
  // Both queues running, so tests that never pause one need not know about the pause feature.
  mock.get(`${API}/workers/state`, () =>
    HttpResponse.json({ aiPaused: false, ingestPaused: false }),
  ),
  // Nothing holds a job for memory, so a queued job shows no memory note unless a test says so.
  mock.get(`${API}/predictions/:id/wait`, () =>
    HttpResponse.json({ waitingForMemory: false, queuedTimeoutMinutes: 30 }),
  ),
  mock.get(`${API}/admin/workers/settings`, () =>
    HttpResponse.json({
      ai: runningQueue('AI'),
      ingest: runningQueue('INGEST'),
    }),
  ),
];

function runningQueue(queue: 'AI' | 'INGEST') {
  return {
    queue,
    paused: false,
    pausedAt: null,
    pausedBy: null,
    resumedAt: null,
    threads: null,
    minFreeMemoryBytes: null,
    version: 0,
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

/** Shared MSW server. Each test registers its own handlers with `server.use(...)`. */
export const server = setupServer(...defaults);
