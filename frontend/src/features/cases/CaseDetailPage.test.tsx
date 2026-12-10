import { act, screen, within } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { PredictionDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import i18n from '@/i18n';
import { donePrediction, doctor, patient, prediction, study, tokens } from '@/test/fixtures';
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

describe('AI history on the case page', () => {
  it('scrolls sideways inside a focusable region instead of widening the page', async () => {
    renderCase([donePrediction], false);

    const region = await screen.findByRole('region', { name: 'AI analysis history' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toHaveClass('study-jobs');
    expect(within(region).getByRole('table')).toBeInTheDocument();
  });

  it('is not a tab stop on a wide screen', async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: true,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      }),
    });
    try {
      renderCase([donePrediction], false);

      const region = await screen.findByRole('region', { name: 'AI analysis history' });
      expect(region).not.toHaveAttribute('tabindex');
    } finally {
      if (original) Object.defineProperty(window, 'matchMedia', original);
    }
  });
});

describe('top finding on the case page', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('shows the top finding with its score', async () => {
    renderCase([donePrediction], false);

    expect(await screen.findByText('Cardiomegaly · score 0.87')).toBeInTheDocument();
    await act(() => i18n.changeLanguage('vi'));
    expect(await screen.findByText('Bóng tim to · điểm 0,87')).toBeInTheDocument();
  });

  it('opens the model label from the top finding, on keyboard focus too', async () => {
    renderCase([donePrediction], false);
    await act(() => i18n.changeLanguage('vi'));

    const cell = await screen.findByText('Bóng tim to · điểm 0,87');
    expect(cell.closest('td')).toHaveClass('jobs__top-col');
    expect(cell).toHaveAttribute('tabindex', '0');
    act(() => cell.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Tên trong mô hình: Cardiomegaly');
  });

  it('gives the English top finding no model line and no tab stop', async () => {
    renderCase([donePrediction], false);

    expect(await screen.findByText('Cardiomegaly · score 0.87')).not.toHaveAttribute('tabindex');
  });
});
