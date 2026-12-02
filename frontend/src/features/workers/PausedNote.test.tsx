import { screen, waitFor } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { WorkersStateDto } from '@/api/types';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import { PausedNote } from './PausedNote';

const AI_NOTE =
  'AI processing is paused by an administrator. The job will start when it is resumed.';
const INGEST_NOTE =
  'Image import is paused by an administrator. Your upload will be processed when it is resumed.';

/** Answers `GET /workers/state` and counts the requests. */
function workersState(body: WorkersStateDto) {
  const calls = { count: 0 };
  server.use(
    mock.get(`${API}/workers/state`, () => {
      calls.count += 1;
      return HttpResponse.json(body);
    }),
  );
  return calls;
}

describe('PausedNote', () => {
  it('explains the wait of an AI job while the AI queue is paused', async () => {
    workersState({ aiPaused: true, ingestPaused: false });
    renderWithProviders(<PausedNote queue="ai" waiting />);

    expect(await screen.findByText(AI_NOTE)).toBeInTheDocument();
  });

  it('is announced politely: a status region holds the note, the alert itself has no live role', async () => {
    workersState({ aiPaused: true, ingestPaused: false });
    renderWithProviders(<PausedNote queue="ai" waiting />);

    const note = await screen.findByText(AI_NOTE);
    expect(screen.getByRole('status')).toContainElement(note);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(note.closest('.ant-alert')).toHaveClass('ant-alert-info');
  });

  it('says nothing for a plain wait in a queue that runs', async () => {
    const calls = workersState({ aiPaused: false, ingestPaused: false });
    renderWithProviders(<PausedNote queue="ai" waiting />);

    await waitFor(() => expect(calls.count).toBe(1));
    expect(screen.queryByText(AI_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(INGEST_NOTE)).not.toBeInTheDocument();
  });

  it('does not ask the server when nothing waits', async () => {
    const calls = workersState({ aiPaused: true, ingestPaused: true });
    renderWithProviders(<PausedNote queue="ai" waiting={false} />);

    // Give a wrongly started request time to arrive.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.count).toBe(0);
    expect(screen.queryByText(AI_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows the import sentence for the ingest queue, and only when that queue is paused', async () => {
    workersState({ aiPaused: true, ingestPaused: true });
    renderWithProviders(<PausedNote queue="ingest" waiting />);

    expect(await screen.findByText(INGEST_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(AI_NOTE)).not.toBeInTheDocument();
  });

  it('ignores a paused AI queue for an upload', async () => {
    const calls = workersState({ aiPaused: true, ingestPaused: false });
    renderWithProviders(<PausedNote queue="ingest" waiting />);

    await waitFor(() => expect(calls.count).toBe(1));
    expect(screen.queryByText(INGEST_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(AI_NOTE)).not.toBeInTheDocument();
  });

  it('shows nothing when the state cannot be read', async () => {
    server.use(
      mock.get(`${API}/workers/state`, () => HttpResponse.json({ status: 500 }, { status: 500 })),
    );
    renderWithProviders(<PausedNote queue="ai" waiting />);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByText(AI_NOTE)).not.toBeInTheDocument();
  });
});
