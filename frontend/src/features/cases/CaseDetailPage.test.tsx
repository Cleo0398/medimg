import { screen } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { PredictionDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { doctor, patient, prediction, study, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import CaseDetailPage from './CaseDetailPage';

const NOTE = 'AI processing is paused by an administrator. The job will start when it is resumed.';

function renderCase(jobs: PredictionDto[], aiPaused: boolean) {
  useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  server.use(
    mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)),
    mock.get(`${API}/patients/${patient.id}/studies`, () => HttpResponse.json([study])),
    mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json(jobs)),
    mock.get(`${API}/workers/state`, () => HttpResponse.json({ aiPaused, ingestPaused: false })),
  );
  renderWithProviders(<CaseDetailPage />, {
    route: `/cases/${patient.id}`,
    path: '/cases/:caseId',
  });
}

describe('AI note on the case page', () => {
  it('explains a queued job while the AI queue is paused', async () => {
    renderCase([prediction({ status: 'QUEUED', progress: 0 })], true);

    expect(await screen.findByText(NOTE)).toBeInTheDocument();
  });

  it('says nothing for a queued job in a queue that runs', async () => {
    renderCase([prediction({ status: 'QUEUED', progress: 0 })], false);

    expect(await screen.findByText('Queued')).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it('says nothing when no job waits, even if the queue is paused', async () => {
    renderCase([prediction({ status: 'RUNNING', progress: 20 })], true);

    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});
