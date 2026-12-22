import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type {
  QueueSettingsDto,
  ResourcesDto,
  UpdateQueueSettingsRequest,
  WorkerDto,
  WorkerSettingsDto,
} from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { admin, tokens } from '@/test/fixtures';
import { findModal } from '@/test/modal';
import { renderWithProviders } from '@/test/render';
import {
  changeUser,
  held,
  nextAdmin,
  recordRequests,
  releaseAfterChange,
  renewTokens,
} from '@/test/userChange';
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
    heldJobs: [],
    minFreeMemoryBytes: null,
    machineMemory: { availableBytes: 8 * GB, totalBytes: 16 * GB },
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

function queueSettings(overrides: Partial<QueueSettingsDto> = {}): QueueSettingsDto {
  return {
    queue: 'AI',
    paused: false,
    pausedAt: null,
    pausedBy: null,
    resumedAt: null,
    threads: null,
    minFreeMemoryBytes: null,
    version: 0,
    updatedAt: '2026-12-01T09:00:00Z',
    ...overrides,
  };
}

/** A settings backend that keeps the rows, bumps the version on a change and records every PUT. */
function settingsBackend(initial: Partial<WorkerSettingsDto> = {}) {
  const rows: WorkerSettingsDto = {
    ai: queueSettings(),
    ingest: queueSettings({ queue: 'INGEST' }),
    ...initial,
  };
  const puts: { queue: string; body: UpdateQueueSettingsRequest }[] = [];
  server.use(
    mock.get(`${API}/admin/workers/settings`, () => HttpResponse.json(rows)),
    mock.put(`${API}/admin/workers/settings/:queue`, async ({ params, request }) => {
      const queue = params.queue as 'ai' | 'ingest';
      const body = (await request.json()) as UpdateQueueSettingsRequest;
      puts.push({ queue, body });
      const row = rows[queue];
      rows[queue] = {
        ...row,
        paused: body.paused,
        threads: body.threads,
        minFreeMemoryBytes: body.minFreeMemoryBytes,
        pausedAt: body.paused ? new Date().toISOString() : null,
        pausedBy: body.paused ? { id: admin.id, fullName: admin.fullName } : null,
        version: row.version + 1,
      };
      return HttpResponse.json(rows[queue]);
    }),
  );
  return { rows, puts };
}

describe('ResourcesPage pause and resume', () => {
  it('pauses the AI queue after a confirmation and then shows who paused it', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources());

    const card = await screen.findByRole('region', { name: 'AI jobs' });
    expect(
      await within(card).findByText('Running', { selector: '.ant-tag span' }),
    ).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: /Pause queue/ }));

    const confirm = await findModal('Pause the AI queue?');
    expect(within(confirm).getByText(/they will not fail while paused/)).toBeInTheDocument();
    // Pausing loses nothing, so the confirm button is not the red "danger" style.
    expect(within(confirm).getByRole('button', { name: 'Pause' })).not.toHaveClass(
      'ant-btn-dangerous',
    );
    expect(puts).toHaveLength(0);
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));

    expect(await screen.findByText('AI queue paused')).toBeInTheDocument();
    expect(puts).toEqual([
      {
        queue: 'ai',
        body: { paused: true, threads: null, minFreeMemoryBytes: null, version: 0 },
      },
    ]);
    expect(await within(card).findByText('Paused')).toBeInTheDocument();
    expect(within(card).getByText(/^Paused since \d{2}:\d{2} by Demo Admin$/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /Resume queue/ })).toBeInTheDocument();
  });

  it('stays paused when a settings GET that started before the pause lands after it', async () => {
    const user = userEvent.setup();
    settingsBackend();
    const oldRows: WorkerSettingsDto = {
      ai: queueSettings(),
      ingest: queueSettings({ queue: 'INGEST' }),
    };
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gets = 0;
    server.use(
      mock.get(`${API}/admin/workers/settings`, async () => {
        gets += 1;
        if (gets === 1) return HttpResponse.json(oldRows);
        // The poll that was in flight when the PUT succeeded: it answers with the old row.
        await held;
        return HttpResponse.json(oldRows);
      }),
    );
    renderWith(resources());

    const card = await screen.findByRole('region', { name: 'AI jobs' });
    await user.click(await within(card).findByRole('button', { name: /Pause queue/ }));
    // The refetch starts (tab visible again) while the dialog is open.
    window.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(gets).toBeGreaterThan(1));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));
    expect(await within(card).findByText('Paused')).toBeInTheDocument();

    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(card).getByText('Paused')).toBeInTheDocument();
    expect(within(card).queryByText('Running', { selector: '.ant-tag span' })).toBeNull();
  });

  it('sends nothing when the confirmation is cancelled', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources());

    const card = await screen.findByRole('region', { name: 'AI jobs' });
    await user.click(await within(card).findByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts).toHaveLength(0);
    expect(within(card).getByText('Running', { selector: '.ant-tag span' })).toBeInTheDocument();
  });

  it('asks about the import queue with its own words', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources());

    const card = await screen.findByRole('region', { name: /Uploads to process/ });
    await user.click(await within(card).findByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the import queue?');
    expect(within(confirm).getByText(/Workers finish the uploads/)).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));

    expect(await screen.findByText('Import queue paused')).toBeInTheDocument();
    expect(puts.map((p) => p.queue)).toEqual(['ingest']);
  });

  it('resumes at once, without a confirmation', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({
      ai: queueSettings({
        paused: true,
        pausedAt: '2026-11-30T07:05:00Z',
        pausedBy: { id: admin.id, fullName: 'Nguyen Van A' },
        version: 3,
      }),
    });
    renderWith(resources());

    const card = await screen.findByRole('region', { name: 'AI jobs' });
    // Paused on an earlier day: the line carries the date.
    expect(
      await within(card).findByText(/^Paused since \d{1,2} \w{3}, \d{2}:\d{2} by Nguyen Van A$/),
    ).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: /Resume queue/ }));

    expect(await screen.findByText('AI queue resumed')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(puts).toEqual([
      {
        queue: 'ai',
        body: { paused: false, threads: null, minFreeMemoryBytes: null, version: 3 },
      },
    ]);
    expect(
      await within(card).findByText('Running', { selector: '.ant-tag span' }),
    ).toBeInTheDocument();
  });

  it('leaves out the name when the admin who paused it is gone', async () => {
    settingsBackend({
      ingest: queueSettings({
        queue: 'INGEST',
        paused: true,
        pausedAt: new Date().toISOString(),
        version: 1,
      }),
    });
    renderWith(resources());

    const card = await screen.findByRole('region', { name: /Uploads to process/ });
    expect(await within(card).findByText(/^Paused since \d{2}:\d{2}$/)).toBeInTheDocument();
  });

  it('shows a 409 as a warning with Reload, and keeps the stored state', async () => {
    const user = userEvent.setup();
    const { rows } = settingsBackend();
    server.use(
      mock.put(`${API}/admin/workers/settings/:queue`, () =>
        HttpResponse.json({ status: 409, detail: 'Stale version' }, { status: 409 }),
      ),
    );
    renderWith(resources());

    const card = await screen.findByRole('region', { name: 'AI jobs' });
    await user.click(await within(card).findByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));

    expect(
      await within(card).findByText(
        'Someone else changed these settings. Reload to see the latest.',
      ),
    ).toBeInTheDocument();
    // Still the stored state, not what the admin asked for.
    expect(within(card).getByText('Running', { selector: '.ant-tag span' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /Pause queue/ })).toBeInTheDocument();

    // Someone else paused it meanwhile; Reload shows that and hides the alert.
    rows.ai = queueSettings({
      paused: true,
      pausedAt: new Date().toISOString(),
      pausedBy: { id: admin.id, fullName: 'Other Admin' },
      version: 1,
    });
    await user.click(within(card).getByRole('button', { name: 'Reload' }));
    expect(await within(card).findByText(/by Other Admin/)).toBeInTheDocument();
    expect(within(card).queryByText(/Someone else changed/)).not.toBeInTheDocument();
  });

  it('shows another failure as a problem in the card, without a toast', async () => {
    const user = userEvent.setup();
    settingsBackend();
    server.use(
      mock.put(`${API}/admin/workers/settings/:queue`, () =>
        HttpResponse.json({ status: 500, detail: 'Database is down' }, { status: 500 }),
      ),
    );
    renderWith(resources());

    const card = await screen.findByRole('region', { name: 'AI jobs' });
    await user.click(await within(card).findByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));

    expect(await within(card).findByText('Could not change the queue.')).toBeInTheDocument();
    expect(within(card).getByText('Database is down')).toBeInTheDocument();
    expect(screen.queryByText('AI queue paused')).not.toBeInTheDocument();
  });

  it('keeps the counts and offers a retry when the settings do not load', async () => {
    const user = userEvent.setup();
    let fail = true;
    server.use(
      mock.get(`${API}/admin/workers/settings`, () =>
        fail
          ? HttpResponse.json({ status: 500 }, { status: 500 })
          : HttpResponse.json({
              ai: queueSettings(),
              ingest: queueSettings({ queue: 'INGEST' }),
            }),
      ),
    );
    renderWith(resources({ aiJobs: { waiting: 2, running: 1, oldestWaitingSince: null } }));

    const card = await screen.findByRole('region', { name: 'AI jobs' });
    expect(await within(card).findByText('Could not load the pause setting.')).toBeInTheDocument();
    expect(within(card).getByText('Waiting')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /Pause queue/ })).not.toBeInTheDocument();
    expect(card.querySelector('.ant-tag')).toBeNull();

    fail = false;
    await user.click(within(card).getByRole('button', { name: 'Retry' }));
    expect(await within(card).findByRole('button', { name: /Pause queue/ })).toBeInTheDocument();
  });

  it('names each queue in the button label so the two buttons differ', async () => {
    settingsBackend();
    renderWith(resources());

    expect(await screen.findByRole('button', { name: 'Pause queue: AI jobs' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Pause queue: Uploads to process (CT, DICOM, ZIP)' }),
    ).toBeInTheDocument();
  });

  it('shows a worker that reports it is paused', async () => {
    settingsBackend();
    renderWith(resources({ workers: [worker({ state: 'paused' })] }));

    const ai = await screen.findByRole('region', { name: /AI worker/ });
    expect(within(ai).getByText('Paused')).toBeInTheDocument();
  });
});

describe('ResourcesPage memory guard input', () => {
  async function aiCard() {
    return screen.findByRole('region', { name: 'AI jobs' });
  }

  it('is on the AI card only, empty with an Off placeholder, and Save starts disabled', async () => {
    settingsBackend();
    renderWith(resources());

    const card = await aiCard();
    const input = await within(card).findByLabelText('Minimum free memory to start a CT job (GB)');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'Off');
    expect(within(card).getByText(/X-ray jobs are not affected\./)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled();

    const ingest = screen.getByRole('region', { name: /Uploads to process/ });
    expect(within(ingest).queryByLabelText(/Minimum free memory/)).not.toBeInTheDocument();
    expect(within(ingest).queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('saves the value in bytes with the current pause and version, then shows it', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({ ai: queueSettings({ version: 4 }) });
    renderWith(resources());

    const card = await aiCard();
    const input = await within(card).findByLabelText(/Minimum free memory/);
    await user.type(input, '6');
    await user.click(within(card).getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('AI settings saved')).toBeInTheDocument();
    expect(puts).toEqual([
      {
        queue: 'ai',
        body: { paused: false, threads: null, minFreeMemoryBytes: 6 * GB, version: 4 },
      },
    ]);
    expect(input).toHaveValue('6');
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled());
  });

  it('takes a comma as the decimal mark', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources());

    const card = await aiCard();
    await user.type(await within(card).findByLabelText(/Minimum free memory/), '0,5');
    await user.click(within(card).getByRole('button', { name: 'Save' }));

    await screen.findByText('AI settings saved');
    expect(puts[0]?.body.minFreeMemoryBytes).toBe(536870912);
  });

  it('turns the guard off by saving an empty field', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({ ai: queueSettings({ minFreeMemoryBytes: 6 * GB }) });
    renderWith(resources());

    const card = await aiCard();
    const input = await within(card).findByLabelText(/Minimum free memory/);
    await waitFor(() => expect(input).toHaveValue('6'));
    await user.clear(input);
    await user.click(within(card).getByRole('button', { name: 'Save' }));

    await screen.findByText('AI settings saved');
    expect(puts[0]?.body.minFreeMemoryBytes).toBeNull();
  });

  it('shows a field error and sends nothing for a value out of range', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources());

    const card = await aiCard();
    const input = await within(card).findByLabelText(/Minimum free memory/);
    for (const bad of ['0.4', '65', '1.25', 'abc']) {
      await user.clear(input);
      await user.type(input, bad);
      expect(
        within(card).getByText('Enter a number from 0.5 to 64, or leave it empty.'),
      ).toBeInTheDocument();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled();
    }
    expect(puts).toHaveLength(0);
  });

  it('warns, but still allows Save, above the total memory an AI worker reports', async () => {
    const user = userEvent.setup();
    settingsBackend();
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    const input = await within(card).findByLabelText(/Minimum free memory/);
    await user.type(input, '16');
    expect(within(card).queryByText(/CT jobs would never start/)).not.toBeInTheDocument();
    await user.type(input, '.5');
    expect(
      within(card).getByText(
        "More than this machine's total memory (16 GB): CT jobs would never start.",
      ),
    ).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('gives no warning when no AI worker reports its memory', async () => {
    const user = userEvent.setup();
    settingsBackend();
    renderWith(resources({ workers: [worker({ machineMemory: null })] }));

    const card = await aiCard();
    await user.type(await within(card).findByLabelText(/Minimum free memory/), '64');
    expect(within(card).queryByText(/CT jobs would never start/)).not.toBeInTheDocument();
  });

  it('shows a 409 with Reload, and another failure as a problem', async () => {
    const user = userEvent.setup();
    settingsBackend();
    let status = 409;
    server.use(
      mock.put(`${API}/admin/workers/settings/:queue`, () =>
        HttpResponse.json({ status, detail: 'Nope' }, { status }),
      ),
    );
    renderWith(resources());

    const card = await aiCard();
    await user.type(await within(card).findByLabelText(/Minimum free memory/), '6');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    expect(
      await within(card).findByText(
        'Someone else changed these settings. Reload to see the latest.',
      ),
    ).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Reload' })).toBeInTheDocument();

    status = 500;
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    expect(await within(card).findByText('Could not save the AI settings.')).toBeInTheDocument();
    expect(screen.queryByText('AI settings saved')).not.toBeInTheDocument();
  });

  it('keeps the saved guard in the body when the queue is paused afterwards', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({ ai: queueSettings({ minFreeMemoryBytes: 6 * GB }) });
    renderWith(resources());

    const card = await aiCard();
    await user.click(await within(card).findByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));

    await screen.findByText('AI queue paused');
    expect(puts[0]?.body).toEqual({
      paused: true,
      threads: null,
      minFreeMemoryBytes: 6 * GB,
      version: 0,
    });
  });
});

describe('ResourcesPage threads input', () => {
  const LABEL = 'Threads per job';
  const LOW = 'With very few threads, a large CT scan can run past the time limit and fail.';
  const NO_CORES =
    'No AI worker is reporting its cores right now, so any value from 1 to 64 is accepted.';
  const ABOVE = 'Workers use at most their own cores.';

  async function aiCard() {
    return screen.findByRole('region', { name: 'AI jobs' });
  }

  it('is on the AI card only, empty with an All cores placeholder', async () => {
    settingsBackend();
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    const input = await within(card).findByLabelText(LABEL);
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'All cores');
    expect(within(card).getByText(/Fewer threads keep the machine responsive/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled();
    const ingest = screen.getByRole('region', { name: /Uploads to process/ });
    expect(within(ingest).queryByLabelText(LABEL)).not.toBeInTheDocument();
  });

  it('refuses values the workers cannot use and sends nothing', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    const input = await within(card).findByLabelText(LABEL);
    for (const bad of ['4', '0', '1.5', 'abc']) {
      await user.clear(input);
      await user.type(input, bad);
      expect(
        within(card).getByText('Enter a whole number from 1 to 3, or leave it empty.'),
      ).toBeInTheDocument();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled();
    }
    expect(puts).toEqual([]);
  });

  it('saves a valid value with the stored pause, memory guard and version', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({
      ai: queueSettings({ version: 2, minFreeMemoryBytes: 4 * GB }),
    });
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    const input = await within(card).findByLabelText(LABEL);
    await user.type(input, '2');
    await user.click(within(card).getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('AI settings saved')).toBeInTheDocument();
    expect(puts).toEqual([
      {
        queue: 'ai',
        body: { paused: false, threads: 2, minFreeMemoryBytes: 4 * GB, version: 2 },
      },
    ]);
    expect(input).toHaveValue('2');
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled());
  });

  it('clears a saved value by saving an empty field', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({ ai: queueSettings({ threads: 2 }) });
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    const input = await within(card).findByLabelText(LABEL);
    await waitFor(() => expect(input).toHaveValue('2'));
    await user.clear(input);
    await user.click(within(card).getByRole('button', { name: 'Save' }));

    await screen.findByText('AI settings saved');
    expect(puts[0]?.body.threads).toBeNull();
    expect(input).toHaveValue('');
  });

  it('accepts 1 to 64 and explains why when no AI worker reports its cores', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources({ workers: [worker({ cpu: { usedCores: null, limitCores: null } })] }));

    const card = await aiCard();
    expect(await within(card).findByText(NO_CORES)).toBeInTheDocument();
    const input = within(card).getByLabelText(LABEL);
    await user.type(input, '65');
    expect(
      within(card).getByText('Enter a whole number from 1 to 64, or leave it empty.'),
    ).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(input);
    await user.type(input, '64');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    await screen.findByText('AI settings saved');
    expect(puts[0]?.body.threads).toBe(64);
  });

  it('hides the no-cores line when a worker reports its cores', async () => {
    settingsBackend();
    renderWith(resources({ workers: [worker()] }));
    const card = await aiCard();
    await within(card).findByLabelText(LABEL);
    expect(within(card).queryByText(NO_CORES)).not.toBeInTheDocument();
  });

  it('shows a saved value above the max with a help line and does not block the memory field', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({ ai: queueSettings({ threads: 8 }) });
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    const input = await within(card).findByLabelText(LABEL);
    await waitFor(() => expect(input).toHaveValue('8'));
    expect(within(card).getByText(ABOVE)).toBeInTheDocument();
    expect(input).not.toHaveAttribute('aria-invalid', 'true');
    expect(within(card).queryByText(/Enter a whole number/)).not.toBeInTheDocument();

    await user.type(within(card).getByLabelText(/Minimum free memory/), '6');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    await screen.findByText('AI settings saved');
    expect(puts[0]?.body).toEqual({
      paused: false,
      threads: 8,
      minFreeMemoryBytes: 6 * GB,
      version: 0,
    });
  });

  it('shows the low-threads help for 1 and 2 only', async () => {
    const user = userEvent.setup();
    settingsBackend();
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    const input = await within(card).findByLabelText(LABEL);
    expect(within(card).queryByText(LOW)).not.toBeInTheDocument();
    for (const [text, shown] of [
      ['1', true],
      ['2', true],
      ['3', false],
      ['', false],
    ] as const) {
      await user.clear(input);
      if (text) await user.type(input, text);
      if (shown) expect(within(card).getByText(LOW)).toBeInTheDocument();
      else expect(within(card).queryByText(LOW)).not.toBeInTheDocument();
    }
  });

  it('shows the low-threads help for a saved 2, and a field error replaces it', async () => {
    const user = userEvent.setup();
    settingsBackend({ ai: queueSettings({ threads: 2 }) });
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    expect(await within(card).findByText(LOW)).toBeInTheDocument();
    const input = within(card).getByLabelText(LABEL);
    await user.clear(input);
    await user.type(input, '0');
    expect(within(card).queryByText(LOW)).not.toBeInTheDocument();
    expect(within(card).getByText(/Enter a whole number/)).toBeInTheDocument();
  });

  it('sends both fields in one request, and shows a 409 with Reload', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend();
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    await user.type(await within(card).findByLabelText(LABEL), '2');
    await user.type(within(card).getByLabelText(/Minimum free memory/), '6');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    await screen.findByText('AI settings saved');
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body).toEqual({
      paused: false,
      threads: 2,
      minFreeMemoryBytes: 6 * GB,
      version: 0,
    });

    server.use(
      mock.put(`${API}/admin/workers/settings/:queue`, () =>
        HttpResponse.json({ status: 409, detail: 'Nope' }, { status: 409 }),
      ),
    );
    await user.clear(within(card).getByLabelText(LABEL));
    await user.type(within(card).getByLabelText(LABEL), '1');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    expect(
      await within(card).findByText(
        'Someone else changed these settings. Reload to see the latest.',
      ),
    ).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });

  it('keeps the saved threads in the body when the queue is paused afterwards', async () => {
    const user = userEvent.setup();
    const { puts } = settingsBackend({ ai: queueSettings({ threads: 2 }) });
    renderWith(resources({ workers: [worker()] }));

    const card = await aiCard();
    await user.click(await within(card).findByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));
    await screen.findByText('AI queue paused');
    expect(puts[0]?.body.threads).toBe(2);
  });

  it('shows the heartbeat count on the worker card once', async () => {
    settingsBackend();
    renderWith(resources({ workers: [worker({ threads: 2 })] }));
    expect(await screen.findAllByText('Threads per job: 2')).toHaveLength(1);
  });
});

describe('ResourcesPage worker cards and memory', () => {
  const held = (id: string) => ({
    id,
    modelCode: 'ct-totalseg',
    heldSince: '2026-12-01T10:00:00Z',
  });

  it('shows the waiting state, the held line and the machine memory', async () => {
    settingsBackend();
    renderWith(
      resources({
        workers: [
          worker({
            state: 'waitingForMemory',
            heldJobs: [held('j1')],
            minFreeMemoryBytes: 6 * GB,
            machineMemory: { availableBytes: 2 * GB, totalBytes: 16 * GB },
          }),
        ],
      }),
    );

    const ai = await screen.findByRole('region', { name: /AI worker/ });
    expect(within(ai).getByText('Waiting for free memory')).toBeInTheDocument();
    expect(within(ai).getByText('Holding a CT job until 6 GB is free')).toBeInTheDocument();
    expect(within(ai).getByText('Machine memory: 2 GB free of 16 GB')).toBeInTheDocument();
  });

  it('counts two or more held jobs', async () => {
    settingsBackend();
    renderWith(
      resources({
        workers: [
          worker({
            state: 'waitingForMemory',
            heldJobs: [held('j1'), held('j2')],
            minFreeMemoryBytes: 6 * GB,
          }),
        ],
      }),
    );

    const ai = await screen.findByRole('region', { name: /AI worker/ });
    expect(within(ai).getByText('Holding 2 CT jobs until 6 GB is free')).toBeInTheDocument();
  });

  it('shows Paused, not waiting, when paused with a held job, and still the held line', async () => {
    settingsBackend();
    renderWith(
      resources({
        workers: [worker({ state: 'paused', heldJobs: [held('j1')], minFreeMemoryBytes: 6 * GB })],
      }),
    );

    const ai = await screen.findByRole('region', { name: /AI worker/ });
    expect(within(ai).getByText('Paused')).toBeInTheDocument();
    expect(within(ai).queryByText('Waiting for free memory')).not.toBeInTheDocument();
    expect(within(ai).getByText('Holding a CT job until 6 GB is free')).toBeInTheDocument();
  });

  it('shows the machine memory without a held job, and says when it is not reported', async () => {
    settingsBackend();
    renderWith(
      resources({
        workers: [
          worker(),
          worker({ workerId: 'zzzzzzzzzzzz9999', machineMemory: null }),
          worker({ workerId: 'ingest01', role: 'ingest', kind: null, machineMemory: null }),
        ],
      }),
    );

    const [first, second] = await screen.findAllByRole('region', { name: /AI worker/ });
    expect(
      within(first as HTMLElement).getByText('Machine memory: 8 GB free of 16 GB'),
    ).toBeInTheDocument();
    expect(within(first as HTMLElement).queryByText(/Holding/)).not.toBeInTheDocument();
    expect(
      within(second as HTMLElement).getByText('Machine memory: not reported'),
    ).toBeInTheDocument();
    const ingest = screen.getByRole('region', { name: /Ingest worker/ });
    expect(within(ingest).queryByText(/Machine memory/)).not.toBeInTheDocument();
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
    expect(workerState('paused')).toBe('paused');
    expect(workerState('rebooting')).toBe('unknown');
  });

  it('measures time against the given clock', () => {
    expect(millisBetween('2026-12-01T10:00:00Z', Date.parse('2026-12-01T10:00:05Z'))).toBe(5000);
    expect(millisBetween('2026-12-01T10:00:10Z', Date.parse('2026-12-01T10:00:05Z'))).toBe(0);
    expect(millisBetween(null, 0)).toBeNull();
    expect(millisBetween('not a time', 0)).toBeNull();
  });
});

describe('ResourcesPage when the user changes while a write is on its way', () => {
  it('shows no message for a pause that is answered after the change', async () => {
    const user = userEvent.setup();
    settingsBackend();
    const response = held();
    server.use(
      mock.put(`${API}/admin/workers/settings/:queue`, async () => {
        await response.gate;
        return HttpResponse.json(queueSettings({ paused: true, version: 1 }));
      }),
    );
    const rec = recordRequests();
    renderWith(resources());
    const card = await screen.findByRole('region', { name: 'AI jobs' });
    await within(card).findByText('Running', { selector: '.ant-tag span' });
    await user.click(within(card).getByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'PUT')).toBe(true));

    changeUser(nextAdmin);
    const late = await releaseAfterChange(rec, response.release);
    rec.stop();

    expect(screen.queryByText('AI queue paused')).not.toBeInTheDocument();
    expect(late).toEqual([]);
  });

  it('shows no message for a memory guard that is saved after the change', async () => {
    const user = userEvent.setup();
    settingsBackend();
    const response = held();
    server.use(
      mock.put(`${API}/admin/workers/settings/:queue`, async () => {
        await response.gate;
        return HttpResponse.json(queueSettings({ minFreeMemoryBytes: 6 * GB, version: 1 }));
      }),
    );
    const rec = recordRequests();
    renderWith(resources());
    const card = await screen.findByRole('region', { name: 'AI jobs' });
    const input = await within(card).findByLabelText(/Minimum free memory/);
    await user.type(input, '6');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'PUT')).toBe(true));

    changeUser(nextAdmin);
    const late = await releaseAfterChange(rec, response.release);
    rec.stop();

    expect(screen.queryByText('AI settings saved')).not.toBeInTheDocument();
    expect(late).toEqual([]);
  });
});

describe('ResourcesPage when the same user gets new tokens while a write is on its way', () => {
  it('still shows the message of a pause', async () => {
    const user = userEvent.setup();
    settingsBackend();
    const response = held();
    server.use(
      mock.put(`${API}/admin/workers/settings/:queue`, async () => {
        await response.gate;
        return HttpResponse.json(queueSettings({ paused: true, version: 1 }));
      }),
    );
    renderWith(resources());
    const card = await screen.findByRole('region', { name: 'AI jobs' });
    await within(card).findByText('Running', { selector: '.ant-tag span' });
    await user.click(within(card).getByRole('button', { name: /Pause queue/ }));
    const confirm = await findModal('Pause the AI queue?');
    await user.click(within(confirm).getByRole('button', { name: 'Pause' }));

    renewTokens(admin);
    response.release();

    expect(await screen.findByText('AI queue paused')).toBeInTheDocument();
  });
});
