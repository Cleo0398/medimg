import { screen, within } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { ResourcesDto, WorkerDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { admin, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import ResourcesPage from './ResourcesPage';
import { millisBetween, percentOf, workerState } from './resources';

const GB = 1024 ** 3;
const NOW = '2026-12-01T10:05:00Z';

function worker(overrides: Partial<WorkerDto> = {}): WorkerDto {
  return {
    workerId: 'a1b2c3d4e5f6a7b8',
    role: 'ai',
    kind: 'cpu',
    stream: 'ai.jobs.cpu',
    state: 'idle',
    job: null,
    cpu: { usedCores: 0.2, limitCores: 3 },
    memory: { usedBytes: 2 * GB, limitBytes: 6 * GB, peakBytes: 3 * GB },
    threads: 3,
    startedAt: '2026-12-01T09:00:00Z',
    reportedAt: '2026-12-01T10:04:58Z',
    ...overrides,
  };
}

function resources(overrides: Partial<ResourcesDto> = {}): ResourcesDto {
  return {
    generatedAt: NOW,
    workers: [],
    aiJobs: { waiting: 0, running: 0, oldestWaitingSince: null },
    ingestJobs: { waiting: 0, running: 0, oldestWaitingSince: null },
    ...overrides,
  };
}

function renderWith(body: ResourcesDto) {
  useAuthStore.getState().setSession(tokens('acc', 'ref', admin));
  server.use(mock.get(`${API}/admin/resources`, () => HttpResponse.json(body)));
  renderWithProviders(<ResourcesPage />, { route: '/admin/resources' });
}

describe('ResourcesPage', () => {
  it('shows what each worker does with its CPU and memory against its limits', async () => {
    renderWith(
      resources({
        workers: [
          worker({
            state: 'busy',
            job: {
              id: 'job-1',
              startedAt: '2026-12-01T10:03:30Z',
              progress: 40,
              modelCode: 'ct-totalseg',
              inputType: null,
            },
            cpu: { usedCores: 2.85, limitCores: 3 },
            memory: { usedBytes: 4.75 * GB, limitBytes: 6 * GB, peakBytes: 5.1 * GB },
          }),
          worker({
            workerId: 'ingest01',
            role: 'ingest',
            kind: null,
            stream: 'imaging.jobs',
            threads: 2,
            cpu: { usedCores: 0, limitCores: 2 },
            memory: { usedBytes: 300 * 1024 * 1024, limitBytes: 2 * GB, peakBytes: null },
          }),
        ],
        aiJobs: { waiting: 2, running: 1, oldestWaitingSince: '2026-12-01T10:02:00Z' },
      }),
    );

    const ai = await screen.findByRole('region', { name: /AI worker \(CPU\)/ });
    expect(within(ai).getByText('Busy')).toBeInTheDocument();
    expect(within(ai).getByText('2.9 of 3 cores')).toBeInTheDocument();
    expect(within(ai).getByText(/4\.8 GB of 6 GB/)).toBeInTheDocument();
    expect(within(ai).getByText(/Peak 5\.1 GB/)).toBeInTheDocument();
    expect(within(ai).getByText('Threads per job: 3')).toBeInTheDocument();
    expect(within(ai).getByText('Running model ct-totalseg for 1 min 30 s')).toBeInTheDocument();
    // 95 % of the CPU limit: shown as a warning bar
    expect(within(ai).getByRole('progressbar', { name: 'CPU' })).toHaveAttribute(
      'aria-valuenow',
      '95',
    );

    const ingest = screen.getByRole('region', { name: /Ingest worker/ });
    expect(within(ingest).getByText('Idle')).toBeInTheDocument();
    expect(within(ingest).getByText('300 MB of 2 GB')).toBeInTheDocument();
    expect(within(ingest).getByText('No job')).toBeInTheDocument();

    const aiQueue = screen.getByRole('region', { name: 'AI jobs' });
    expect(within(aiQueue).getByText('Longest wait: 3 min')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /Uploads to process/ })).toHaveTextContent(
      'Nothing waits',
    );
    expect(screen.queryByText(/No AI worker is running/)).not.toBeInTheDocument();
  });

  it('warns when no AI worker runs while jobs wait', async () => {
    renderWith(
      resources({
        workers: [worker({ workerId: 'ingest01', role: 'ingest', kind: null })],
        aiJobs: { waiting: 4, running: 0, oldestWaitingSince: '2026-12-01T09:50:00Z' },
      }),
    );

    const alert = await screen.findByText(/No AI worker is running/);
    expect(alert.closest('.ant-alert')).toHaveClass('ant-alert-error');
    expect(screen.queryByText(/No ingest worker is running/)).not.toBeInTheDocument();
  });

  it('shows an older worker that only reports it is alive', async () => {
    renderWith(
      resources({
        workers: [
          worker({
            state: 'unknown',
            cpu: { usedCores: null, limitCores: null },
            memory: { usedBytes: null, limitBytes: null, peakBytes: null },
            threads: null,
            startedAt: null,
            reportedAt: null,
          }),
        ],
      }),
    );

    const ai = await screen.findByRole('region', { name: /AI worker/ });
    expect(within(ai).getByText('Unknown')).toBeInTheDocument();
    expect(within(ai).getAllByText('Not reported by this worker')).toHaveLength(2);
    expect(within(ai).queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('says when a worker has not reported for a while', async () => {
    renderWith(resources({ workers: [worker({ reportedAt: '2026-12-01T10:04:00Z' })] }));

    expect(
      await screen.findByText('No report for 1 min: the worker may be stuck or overloaded'),
    ).toBeInTheDocument();
  });

  it('shows a worker without limits, and CPU before the second sample', async () => {
    renderWith(
      resources({
        workers: [
          worker({
            cpu: { usedCores: null, limitCores: 3 },
            memory: { usedBytes: GB, limitBytes: null, peakBytes: null },
          }),
        ],
      }),
    );

    const ai = await screen.findByRole('region', { name: /AI worker/ });
    expect(within(ai).getByText('Measuring…')).toBeInTheDocument();
    expect(within(ai).getByText('1 GB (no limit)')).toBeInTheDocument();
  });
});

describe('resource helpers', () => {
  it('computes a share of a limit only when both are known', () => {
    expect(percentOf(1.5, 3)).toBe(50);
    expect(percentOf(7, 6)).toBe(100);
    expect(percentOf(null, 3)).toBeNull();
    expect(percentOf(1, null)).toBeNull();
    expect(percentOf(1, 0)).toBeNull();
  });

  it('maps an unexpected state to unknown', () => {
    expect(workerState('busy')).toBe('busy');
    expect(workerState('rebooting')).toBe('unknown');
  });

  it('measures time against the given clock', () => {
    expect(millisBetween('2026-12-01T10:00:00Z', Date.parse('2026-12-01T10:00:05Z'))).toBe(5000);
    expect(millisBetween('2026-12-01T10:00:10Z', Date.parse('2026-12-01T10:00:05Z'))).toBe(0);
    expect(millisBetween(null, 0)).toBeNull();
    expect(millisBetween('not a time', 0)).toBeNull();
  });
});
