import { screen, waitFor } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import { MemoryNote } from './MemoryNote';

const NOTE =
  'Waiting for the AI server to have enough free memory. The job will start on its own; if memory does not free up within 30 min, it fails and you can retry it.';

function backend(options: { waiting: boolean; paused?: boolean }) {
  const waits: string[] = [];
  server.use(
    mock.get(`${API}/predictions/:id/wait`, ({ params }) => {
      waits.push(String(params.id));
      return HttpResponse.json({ waitingForMemory: options.waiting, queuedTimeoutMinutes: 30 });
    }),
    mock.get(`${API}/workers/state`, () =>
      HttpResponse.json({ aiPaused: options.paused ?? false, ingestPaused: false }),
    ),
  );
  return waits;
}

describe('MemoryNote', () => {
  it('tells a user why a queued job waits, with the timeout and no machine details', async () => {
    backend({ waiting: true });
    renderWithProviders(<MemoryNote jobId="job-1" waiting />);

    const note = await screen.findByText(NOTE);
    expect(note.closest('[role="status"]')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/GB|worker id/i);
  });

  it('shows nothing when no worker holds the job', async () => {
    const waits = backend({ waiting: false });
    renderWithProviders(<MemoryNote jobId="job-1" waiting />);

    await waitFor(() => expect(waits).toHaveLength(1));
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it('shows nothing when the AI queue is paused: the paused note wins', async () => {
    const waits = backend({ waiting: true, paused: true });
    renderWithProviders(<MemoryNote jobId="job-1" waiting />);

    await waitFor(() => expect(waits).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it('asks nothing while the job is not queued', async () => {
    const waits = backend({ waiting: true });
    renderWithProviders(<MemoryNote jobId="job-1" waiting={false} />);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(waits).toHaveLength(0);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('says nothing when the question fails: it never claims a hold it could not confirm', async () => {
    server.use(
      mock.get(`${API}/predictions/:id/wait`, () =>
        HttpResponse.json({ status: 500 }, { status: 500 }),
      ),
    );
    renderWithProviders(<MemoryNote jobId="job-1" waiting />);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});
