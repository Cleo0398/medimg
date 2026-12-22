import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  streamPrediction,
  StreamUnavailableError,
  type PredictionStreamHandlers,
} from '@/api/predictionStream';
import type { CreatePredictionRequest, PredictionDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import i18n from '@/i18n';
import { currentQueryClient, renderWithProviders } from '@/test/render';
import { queryKeys } from '@/api/queryKeys';
import {
  changeUser,
  held,
  recordRequests,
  releaseAfterChange,
  renewTokens,
} from '@/test/userChange';
import {
  ctStudy,
  donePrediction,
  doctor,
  SEG_JOB_ID,
  segModel,
  segPrediction,
  uncheckedPrediction,
  warnedPrediction,
  JOB_ID,
  model,
  prediction,
  researcher,
  study,
  tokens,
} from '@/test/fixtures';
import { vi as viMessages } from '@/i18n/locales/vi';
import { API, server } from '@/test/server';
import { AiPanel } from './AiPanel';
import { PREDICTION_POLL_MS, PREDICTION_REREAD_MS } from './usePredictionLive';

vi.mock('@/api/predictionStream', () => ({
  streamPrediction: vi.fn(),
  StreamUnavailableError: class StreamUnavailableError extends Error {},
}));

const streamMock = vi.mocked(streamPrediction);
const SERIES_ID = study.series[0]?.id ?? '';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function CtHarness({ initialJobId = null }: { initialJobId?: string | null }) {
  const [jobId, setJobId] = useState<string | null>(initialJobId);
  return (
    <AiPanel
      studyId={ctStudy.id}
      inputType="NIFTI"
      seriesId={ctStudy.series[0]?.id ?? null}
      jobId={jobId}
      onSelectJob={setJobId}
    />
  );
}

function Harness({ initialJobId = null }: { initialJobId?: string | null }) {
  const [jobId, setJobId] = useState<string | null>(initialJobId);
  const [visible, setVisible] = useState<string[]>([]);
  return (
    <>
      <div data-testid="visible-heatmaps">{visible.join(',')}</div>
      <AiPanel
        studyId={study.id}
        inputType="IMAGE_2D"
        seriesId={SERIES_ID}
        jobId={jobId}
        onSelectJob={setJobId}
        visibleHeatmaps={visible}
        onToggleHeatmap={(label) =>
          setVisible((v) => (v.includes(label) ? v.filter((l) => l !== label) : [...v, label]))
        }
      />
    </>
  );
}

function rowLabels(): string[] {
  const table = screen.getByTestId('run-details').querySelector('tbody');
  if (!table) return [];
  return Array.from(table.querySelectorAll('tr')).map(
    (tr) => tr.querySelector('td')?.textContent?.trim() ?? '',
  );
}

/** The roles are set as attributes: jsdom gives a native table the same roles without them. */
function expectTableRoles(table: HTMLElement) {
  expect(table).toHaveAttribute('role', 'table');
  for (const group of table.querySelectorAll('thead, tbody')) {
    expect(group).toHaveAttribute('role', 'rowgroup');
  }
  for (const row of table.querySelectorAll('tr')) expect(row).toHaveAttribute('role', 'row');
  for (const cell of table.querySelectorAll('th')) {
    expect(cell).toHaveAttribute('role', 'columnheader');
  }
  for (const cell of table.querySelectorAll('td')) expect(cell).toHaveAttribute('role', 'cell');
}

describe('AiPanel', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    streamMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs a model, follows SSE progress and renders sorted findings with heatmap toggles', async () => {
    const user = userEvent.setup();
    let handlers: PredictionStreamHandlers | null = null;
    streamMock.mockImplementation((_jobId, h) => {
      handlers = h;
      return new Promise<void>(() => undefined); // stays open until the test emits events
    });

    let created: { body: CreatePredictionRequest; key: string | null } | null = null;
    server.use(
      mock.get(`${API}/models`, ({ request }) => {
        expect(new URL(request.url).searchParams.get('inputType')).toBe('IMAGE_2D');
        return HttpResponse.json([model]);
      }),
      mock.get(`${API}/studies/${study.id}/predictions`, () =>
        HttpResponse.json<PredictionDto[]>([]),
      ),
      mock.post(`${API}/predictions`, async ({ request }) => {
        created = {
          body: (await request.json()) as CreatePredictionRequest,
          key: request.headers.get('Idempotency-Key'),
        };
        return HttpResponse.json(
          { jobId: JOB_ID, status: 'QUEUED', queuePosition: 2 },
          { status: 202 },
        );
      }),
      mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(prediction())),
    );

    renderWithProviders(<Harness />);

    const run = await screen.findByRole('button', { name: /Run AI/ });
    await waitFor(() => expect(run).toBeEnabled());
    await user.click(run);

    // Queued, live over SSE.
    expect(await screen.findByText('Queue position: 2')).toBeInTheDocument();
    expect(screen.getByTestId('transport')).toHaveTextContent('Live (SSE)');
    expect(created).not.toBeNull();
    const sent = created as { body: CreatePredictionRequest; key: string | null } | null;
    expect(sent?.body).toEqual({
      studyId: study.id,
      seriesId: SERIES_ID,
      modelCode: model.code,
      params: { threshold: 0.5 },
    });
    expect(sent?.key).toMatch(UUID_RE);
    expect(streamMock).toHaveBeenCalledWith(JOB_ID, expect.any(Object), expect.any(Object));

    // progress event
    act(() => handlers?.onProgress({ jobId: JOB_ID, status: 'RUNNING', progress: 40 }));
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'AI analysis progress' })).toHaveAttribute(
      'aria-valuenow',
      '40',
    );

    // done event
    act(() => handlers?.onDone(donePrediction));
    expect(await screen.findByText('Findings')).toBeInTheDocument();
    expect(rowLabels()).toEqual(['Cardiomegaly', 'Pleural effusion', 'Atelectasis']);
    expect(screen.getByText('Vertical line = threshold 0.50')).toBeInTheDocument();
    expect(screen.getAllByTestId('threshold-line')[0]).toHaveStyle({ left: '50%' });
    expect(screen.getByText('0.87')).toBeInTheDocument();
    expect(screen.queryByTestId('transport')).not.toBeInTheDocument();

    // Only labels with a heatmap are toggles.
    const toggle = screen.getByRole('button', { name: /^eye.* Cardiomegaly$/ });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(
      screen.queryByRole('button', { name: /^eye.* Pleural effusion$/ }),
    ).not.toBeInTheDocument();
    await user.click(toggle);
    expect(screen.getByTestId('visible-heatmaps')).toHaveTextContent('Cardiomegaly');
    expect(screen.getByRole('button', { name: /^eye.* Cardiomegaly$/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  }, 40_000); // many role queries over the findings table: slow on a loaded machine

  describe('while the AI queue is paused', () => {
    const NOTE =
      'AI processing is paused by an administrator. The job will start when it is resumed.';

    function pausedBackend(job: PredictionDto) {
      server.use(
        mock.get(`${API}/workers/state`, () =>
          HttpResponse.json({ aiPaused: true, ingestPaused: false }),
        ),
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([job])),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(job)),
      );
    }

    it('tells why a queued run waits', async () => {
      streamMock.mockReturnValue(new Promise<void>(() => undefined));
      pausedBackend(prediction({ status: 'QUEUED', progress: 0 }));

      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByText(NOTE)).toBeInTheDocument();
    });

    it('says nothing about the pause for a run that is already running', async () => {
      streamMock.mockReturnValue(new Promise<void>(() => undefined));
      pausedBackend(prediction({ status: 'RUNNING', progress: 30 }));

      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByRole('progressbar')).toBeInTheDocument();
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    });

    it('shows only the refusal when the model is disabled', async () => {
      const user = userEvent.setup();
      streamMock.mockReturnValue(new Promise<void>(() => undefined));
      server.use(
        mock.get(`${API}/workers/state`, () =>
          HttpResponse.json({ aiPaused: true, ingestPaused: false }),
        ),
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () =>
          HttpResponse.json<PredictionDto[]>([]),
        ),
        mock.post(`${API}/predictions`, () =>
          HttpResponse.json(
            { status: 422, detail: 'This model is disabled by an administrator' },
            { status: 422 },
          ),
        ),
      );

      renderWithProviders(<Harness />);
      const run = await screen.findByRole('button', { name: /Run AI/ });
      await waitFor(() => expect(run).toBeEnabled());
      await user.click(run);

      expect(
        await screen.findByText('This model is disabled by an administrator'),
      ).toBeInTheDocument();
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    });
  });

  it('keeps the run details when a background re-read fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    streamMock.mockImplementation(() => new Promise<void>(() => undefined));
    let reads = 0;
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () =>
        HttpResponse.json([prediction({ status: 'RUNNING', progress: 10 })]),
      ),
      mock.get(`${API}/predictions/${JOB_ID}`, () => {
        reads += 1;
        if (reads === 1) return HttpResponse.json(prediction({ status: 'RUNNING', progress: 10 }));
        return HttpResponse.json({ status: 500, title: 'Server error' }, { status: 500 });
      }),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    expect(await screen.findByTestId('transport')).toHaveTextContent('Live (SSE)');
    await act(() => vi.advanceTimersByTimeAsync(PREDICTION_REREAD_MS));
    await waitFor(() => expect(reads).toBe(2));
    // The failed re-read is quiet: the details and the live label stay, and there is no alert.
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '10');
    expect(screen.getByTestId('transport')).toHaveTextContent('Live (SSE)');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the polling label, not an error, after three failed re-reads', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    streamMock.mockImplementation(() => new Promise<void>(() => undefined));
    let reads = 0;
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () =>
        HttpResponse.json([prediction({ status: 'RUNNING', progress: 10 })]),
      ),
      mock.get(`${API}/predictions/${JOB_ID}`, () => {
        reads += 1;
        // Reads 2 to 4 fail. Later reads succeed, so a late poll cannot show an alert.
        if (reads === 1 || reads > 4) {
          return HttpResponse.json(prediction({ status: 'RUNNING', progress: 10 }));
        }
        return HttpResponse.json({ status: 500, title: 'Server error' }, { status: 500 });
      }),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    expect(await screen.findByTestId('transport')).toHaveTextContent('Live (SSE)');
    for (let n = 2; n <= 4; n += 1) {
      await act(() => vi.advanceTimersByTimeAsync(PREDICTION_REREAD_MS));
      await waitFor(() => expect(reads).toBeGreaterThanOrEqual(n));
    }
    await waitFor(() =>
      expect(screen.getByTestId('transport')).toHaveTextContent('Fallback: polling every 2 s'),
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '10');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('falls back to polling GET /predictions/{id} when SSE is unavailable', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    streamMock.mockRejectedValue(new StreamUnavailableError());

    let polls = 0;
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () =>
        HttpResponse.json([prediction({ status: 'RUNNING', progress: 10 })]),
      ),
      mock.get(`${API}/predictions/${JOB_ID}`, () => {
        polls += 1;
        if (polls === 1) return HttpResponse.json(prediction({ status: 'RUNNING', progress: 10 }));
        if (polls === 2) return HttpResponse.json(prediction({ status: 'RUNNING', progress: 70 }));
        return HttpResponse.json(donePrediction);
      }),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    expect(await screen.findByTestId('transport')).toHaveTextContent('Fallback: polling every 2 s');
    expect(polls).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(PREDICTION_POLL_MS));
    await waitFor(() => expect(polls).toBe(2));
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '70');

    await act(() => vi.advanceTimersByTimeAsync(PREDICTION_POLL_MS));
    expect(await screen.findByText('Findings')).toBeInTheDocument();
    expect(rowLabels()[0]).toBe('Cardiomegaly');

    // Polling stops once the job is terminal.
    const settled = polls;
    await act(() => vi.advanceTimersByTimeAsync(PREDICTION_POLL_MS * 3));
    expect(polls).toBe(settled);
  });

  it('draws the threshold the run was started with and explains missing heatmaps', async () => {
    const user = userEvent.setup();
    streamMock.mockResolvedValue(undefined);
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json({ ...donePrediction, params: { threshold: 0.3 } }),
      ),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    expect(await screen.findByText('Vertical line = threshold 0.30')).toBeInTheDocument();
    expect(screen.getAllByTestId('threshold-line')[0]).toHaveStyle({ left: '30%' });

    await user.hover(screen.getByText('Pleural effusion'));
    expect(
      await screen.findByText('No heatmap (only generated for findings at or above the threshold)'),
    ).toBeInTheDocument();
  });

  describe('scores', () => {
    function serveDone(run: PredictionDto = donePrediction) {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(run)),
      );
    }

    afterEach(async () => {
      await i18n.changeLanguage('en');
    });

    it('labels the findings column Score with a help tooltip on hover and focus', async () => {
      const user = userEvent.setup();
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const header = await screen.findByRole('columnheader', { name: /Score/ });
      expect(screen.queryByText('Confidence')).not.toBeInTheDocument();
      // The icon has a short name; the long text is the tooltip's, not part of the header's name.
      const help = screen.getByRole('img', { name: 'About the score' });
      expect(header).toHaveAccessibleName('Score About the score');
      expect(header).not.toHaveAccessibleName(/Model score from 0 to 1/);
      expect(help).toHaveAttribute('tabindex', '0');

      await user.hover(help);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(
        'A score is not the chance that the finding is present.',
      );
      await user.unhover(help);
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());

      act(() => help.focus()); // the icon is in the tab order, so a keyboard user reaches it
      const tip = await screen.findByRole('tooltip');
      expect(tip).toHaveTextContent('Model score from 0 to 1.');
      // While it is open the tooltip describes the icon.
      expect(help).toHaveAttribute('aria-describedby', tip.id);
    });

    it('words the Score column and its help in Vietnamese', async () => {
      serveDone();
      await i18n.changeLanguage('vi');
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const header = await screen.findByRole('columnheader', { name: /Điểm/ });
      expect(header).toHaveAccessibleName('Điểm Về điểm số');
      const help = screen.getByRole('img', { name: 'Về điểm số' });
      act(() => help.focus());
      expect(await screen.findByRole('tooltip')).toHaveTextContent(
        'Điểm của mô hình, từ 0 đến 1. Khoảng 0,5 là ngưỡng vận hành của mô hình với từng phát hiện. Điểm số không phải là khả năng phát hiện đó có thật.',
      );
    });

    it('shows scores with two decimals, cut off, in the UI language', async () => {
      const [first] = donePrediction.findings;
      if (!first) throw new Error('fixture without findings');
      serveDone({
        ...donePrediction,
        findings: [
          ...donePrediction.findings,
          { ...first, id: 'f9', label: 'Nodule', confidence: 0.4999 },
        ],
      });
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByText('0.87')).toBeInTheDocument();
      // Just under the 0.5 threshold: cut to 0.49, below the line, not in bold.
      expect(screen.getByText('0.49')).toBeInTheDocument();
      expect(screen.queryByText('0.50')).not.toBeInTheDocument();
      expect(screen.getByText('Nodule').closest('strong')).toBeNull();
      expect(screen.getByText('Cardiomegaly')).toHaveStyle({ fontWeight: '600' });

      await act(() => i18n.changeLanguage('vi'));
      expect(await screen.findByText('0,87')).toBeInTheDocument();
      expect(screen.getByText('0,49')).toBeInTheDocument();
    });

    it('describes each score meter from 0 to 1', async () => {
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      await screen.findByText('Findings');
      const [top] = screen.getAllByRole('meter');
      expect(top).toHaveAttribute('aria-valuemin', '0');
      expect(top).toHaveAttribute('aria-valuemax', '1');
      expect(top).toHaveAttribute('aria-valuenow', '0.87');
      expect(top).toHaveAttribute('aria-valuetext', 'Score 0.87, threshold 0.50');

      await act(() => i18n.changeLanguage('vi'));
      expect(screen.getAllByRole('meter')[0]).toHaveAttribute(
        'aria-valuetext',
        'Điểm 0,87, ngưỡng 0,50',
      );
    });

    it('lists each run with its top score', async () => {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () =>
          HttpResponse.json([donePrediction]),
        ),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(donePrediction)),
      );
      renderWithProviders(<Harness />);

      expect(await screen.findByText(/Cardiomegaly · score 0\.87/)).toBeInTheDocument();
      expect(screen.queryByText(/%/)).not.toBeInTheDocument();
      await act(() => i18n.changeLanguage('vi'));
      expect(await screen.findByText(/Bóng tim to · điểm 0,87/)).toBeInTheDocument();
    });

    it("shows the run's threshold in the legend", async () => {
      serveDone({ ...donePrediction, params: { threshold: 0.3 } });
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByText('Vertical line = threshold 0.30')).toBeInTheDocument();
      await act(() => i18n.changeLanguage('vi'));
      expect(await screen.findByText('Vạch dọc = ngưỡng 0,30')).toBeInTheDocument();
    });
  });

  it('falls back to the default threshold when the run has no params', async () => {
    streamMock.mockResolvedValue(undefined);
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json({ ...donePrediction, params: {} }),
      ),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    expect(await screen.findByText('Vertical line = threshold 0.50')).toBeInTheDocument();
  });

  it('is read-only for a researcher: live progress but no run, cancel or retry', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));
    streamMock.mockImplementation(() => new Promise<void>(() => undefined));
    let modelCalls = 0;
    server.use(
      mock.get(`${API}/models`, () => {
        modelCalls += 1;
        return HttpResponse.json([model]);
      }),
      mock.get(`${API}/studies/${study.id}/predictions`, () =>
        HttpResponse.json([prediction({ status: 'RUNNING', progress: 30 })]),
      ),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'RUNNING', progress: 30 })),
      ),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    const details = await screen.findByTestId('run-details');
    expect(await within(details).findByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
    expect(within(details).getByTestId('transport')).toHaveTextContent('Live (SSE)');
    expect(screen.queryByRole('button', { name: /Run AI/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel job/ })).not.toBeInTheDocument();
    expect(modelCalls).toBe(0);
  });

  it('says the status changed when a cancel finds the job already ended, without claiming it ended', async () => {
    const user = userEvent.setup();
    streamMock.mockResolvedValue(undefined);
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'RUNNING', progress: 30 })),
      ),
      mock.post(`${API}/predictions/${JOB_ID}/cancel`, () =>
        HttpResponse.json(
          { status: 409, title: 'Conflict', detail: `Job ${JOB_ID} is already DONE` },
          { status: 409 },
        ),
      ),
    );
    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    await user.click(await screen.findByRole('button', { name: /Cancel job/ }));

    expect(await screen.findByText(i18n.t('ai.cancelConflict'))).toBeInTheDocument();
    expect(i18n.t('ai.cancelConflict')).not.toMatch(/ended|finished|done/i);
  });

  it('leaves the run of the next user alone when a cancel is answered after the user changed', async () => {
    const user = userEvent.setup();
    streamMock.mockResolvedValue(undefined);
    const response = held();
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'RUNNING', progress: 30 })),
      ),
      mock.post(`${API}/predictions/${JOB_ID}/cancel`, async () => {
        await response.gate;
        return HttpResponse.json(prediction({ status: 'CANCELLED' }));
      }),
    );
    const rec = recordRequests();
    renderWithProviders(<Harness initialJobId={JOB_ID} />);
    await user.click(await screen.findByRole('button', { name: /Cancel job/ }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'POST')).toBe(true));

    changeUser();
    const late = await releaseAfterChange(rec, response.release);
    rec.stop();

    expect(late).toEqual([]);
    expect(
      currentQueryClient().getQueryData<PredictionDto>(queryKeys.predictions.detail(JOB_ID))
        ?.status,
    ).not.toBe('CANCELLED');
  });

  it('says nothing about a refused cancel that is answered after the user changed', async () => {
    const user = userEvent.setup();
    streamMock.mockResolvedValue(undefined);
    const response = held();
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'RUNNING', progress: 30 })),
      ),
      mock.post(`${API}/predictions/${JOB_ID}/cancel`, async () => {
        await response.gate;
        return HttpResponse.json(
          { status: 409, title: 'Conflict', detail: `Job ${JOB_ID} is already DONE` },
          { status: 409 },
        );
      }),
    );
    const rec = recordRequests();
    renderWithProviders(<Harness initialJobId={JOB_ID} />);
    await user.click(await screen.findByRole('button', { name: /Cancel job/ }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'POST')).toBe(true));

    changeUser();
    const late = await releaseAfterChange(rec, response.release);
    rec.stop();

    expect(late).toEqual([]);
    expect(screen.queryByText(i18n.t('ai.cancelConflict'))).not.toBeInTheDocument();
  });

  it('leaves the run of the next user alone when a retry is answered after the user changed', async () => {
    const user = userEvent.setup();
    streamMock.mockResolvedValue(undefined);
    const response = held();
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'FAILED', error: 'Worker crashed' })),
      ),
      mock.post(`${API}/predictions/${JOB_ID}/retry`, async () => {
        await response.gate;
        return HttpResponse.json(prediction({ status: 'QUEUED' }));
      }),
    );
    const rec = recordRequests();
    renderWithProviders(<Harness initialJobId={JOB_ID} />);
    await user.click(await screen.findByRole('button', { name: /Retry job/ }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'POST')).toBe(true));

    changeUser();
    const late = await releaseAfterChange(rec, response.release);
    rec.stop();

    expect(late).toEqual([]);
    expect(
      currentQueryClient().getQueryData<PredictionDto>(queryKeys.predictions.detail(JOB_ID))
        ?.status,
    ).not.toBe('QUEUED');
  });

  it('still says the status changed when the same user gets new tokens during a cancel', async () => {
    const user = userEvent.setup();
    streamMock.mockResolvedValue(undefined);
    const response = held();
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'RUNNING', progress: 30 })),
      ),
      mock.post(`${API}/predictions/${JOB_ID}/cancel`, async () => {
        await response.gate;
        return HttpResponse.json(prediction({ status: 'CANCELLED' }));
      }),
    );
    renderWithProviders(<Harness initialJobId={JOB_ID} />);
    await user.click(await screen.findByRole('button', { name: /Cancel job/ }));

    renewTokens(doctor);
    response.release();

    await waitFor(() =>
      expect(
        currentQueryClient().getQueryData<PredictionDto>(queryKeys.predictions.detail(JOB_ID))
          ?.status,
      ).toBe('CANCELLED'),
    );
  });

  it('says only a failed or cancelled run can be retried when a retry is refused', async () => {
    const user = userEvent.setup();
    streamMock.mockResolvedValue(undefined);
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'FAILED', error: 'Worker crashed' })),
      ),
      mock.post(`${API}/predictions/${JOB_ID}/retry`, () =>
        HttpResponse.json(
          {
            status: 409,
            title: 'Conflict',
            detail: 'Only failed or cancelled jobs can be retried',
          },
          { status: 409 },
        ),
      ),
    );
    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    await user.click(await screen.findByRole('button', { name: /Retry job/ }));

    expect(await screen.findByText(i18n.t('ai.retryConflict'))).toBeInTheDocument();
  });

  it.each([
    ['en', 'Inference time: 2 min'],
    ['vi', 'Thời gian suy luận: 2 phút'],
    ['ja', '推論時間: 2\u2060分'],
    ['ko', '추론 시간: 2분'],
  ])('writes the run time of an X-ray run as minutes in %s', async (language, text) => {
    await i18n.changeLanguage(language);
    streamMock.mockResolvedValue(undefined);
    const run = prediction({ status: 'DONE', progress: 100, inferenceMs: 119_591 });
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([run])),
      mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(run)),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    const details = await screen.findByTestId('run-details');
    expect(await within(details).findByText(text)).toBeInTheDocument();
    expect(within(details).queryByText(/119591|119,591/)).not.toBeInTheDocument();
    await i18n.changeLanguage('en');
  });

  it('shows the failure reason of a failed run', async () => {
    streamMock.mockResolvedValue(undefined);
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'FAILED', error: 'Worker crashed' })),
      ),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    const details = await screen.findByTestId('run-details');
    const sentence = await within(details).findByText('Worker crashed');
    expect(sentence).toHaveAttribute('lang', 'en');
    expect(within(details).getByText(i18n.t('errors.detail'))).toBeInTheDocument();
    expect(within(details).getByRole('button', { name: /Retry job/ })).toBeInTheDocument();
    expect(streamMock).not.toHaveBeenCalled();
  });

  describe('while a worker holds the job for free memory', () => {
    const MEMORY_NOTE =
      'Waiting for the AI server to have enough free memory. The job will start on its own; if memory does not free up within 30 min, it fails and you can retry it.';
    const PAUSED_NOTE =
      'AI processing is paused by an administrator. The job will start when it is resumed.';

    function holdBackend(job: PredictionDto, paused: boolean) {
      server.use(
        mock.get(`${API}/workers/state`, () =>
          HttpResponse.json({ aiPaused: paused, ingestPaused: false }),
        ),
        mock.get(`${API}/predictions/${JOB_ID}/wait`, () =>
          HttpResponse.json({ waitingForMemory: true, queuedTimeoutMinutes: 30 }),
        ),
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([job])),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(job)),
      );
    }

    it('tells why a queued run waits', async () => {
      streamMock.mockReturnValue(new Promise<void>(() => undefined));
      holdBackend(prediction({ status: 'QUEUED', progress: 0 }), false);

      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByText(MEMORY_NOTE)).toBeInTheDocument();
      expect(screen.queryByText(PAUSED_NOTE)).not.toBeInTheDocument();
    });

    it('shows only the paused note when the queue is also paused', async () => {
      streamMock.mockReturnValue(new Promise<void>(() => undefined));
      holdBackend(prediction({ status: 'QUEUED', progress: 0 }), true);

      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByText(PAUSED_NOTE)).toBeInTheDocument();
      expect(screen.queryByText(MEMORY_NOTE)).not.toBeInTheDocument();
    });

    it('does not ask for a running run', async () => {
      streamMock.mockReturnValue(new Promise<void>(() => undefined));
      let asked = 0;
      holdBackend(prediction({ status: 'RUNNING', progress: 30 }), false);
      server.use(
        mock.get(`${API}/predictions/${JOB_ID}/wait`, () => {
          asked += 1;
          return HttpResponse.json({ waitingForMemory: true, queuedTimeoutMinutes: 30 });
        }),
      );

      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByRole('progressbar')).toBeInTheDocument();
      expect(screen.queryByText(MEMORY_NOTE)).not.toBeInTheDocument();
      expect(asked).toBe(0);
    });
  });

  describe('a run that failed for lack of memory', () => {
    const failed = prediction({
      status: 'FAILED',
      error: 'Not enough free memory on the AI server to start within 30 min',
      errorReason: { code: 'NOT_ENOUGH_MEMORY', minutes: 30 },
    });

    function failedBackend() {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(failed)),
      );
    }

    it('shows the text in English, not the raw message', async () => {
      failedBackend();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      expect(
        await within(details).findByText(
          'Not enough free memory on the AI server to start within 30 min. Try again later or ask an administrator.',
        ),
      ).toBeInTheDocument();
    });

    it('shows the text in Vietnamese when that is the language', async () => {
      await i18n.changeLanguage('vi');
      try {
        failedBackend();
        renderWithProviders(<Harness initialJobId={JOB_ID} />);

        const details = await screen.findByTestId('run-details');
        expect(
          await within(details).findByText(
            'Máy chủ AI không đủ bộ nhớ trống để bắt đầu trong 30 phút. Hãy thử lại sau hoặc báo quản trị viên.',
          ),
        ).toBeInTheDocument();
      } finally {
        await i18n.changeLanguage('en');
      }
    });
  });

  it('shows the localised reason instead of the raw error of a timed-out run', async () => {
    streamMock.mockResolvedValue(undefined);
    server.use(
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json({
          ...prediction({ status: 'FAILED', error: 'CT segmentation did not finish' }),
          errorReason: { code: 'SEGMENTATION_TIMEOUT', minutes: 15 },
        }),
      ),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    const details = await screen.findByTestId('run-details');
    expect(await within(details).findByText(/did not finish within 15 min/)).toBeInTheDocument();
    expect(within(details).queryByText('CT segmentation did not finish')).not.toBeInTheDocument();
  });

  it('hides retry of a failed run from a researcher', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));
    streamMock.mockResolvedValue(undefined);
    server.use(
      mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
      mock.get(`${API}/predictions/${JOB_ID}`, () =>
        HttpResponse.json(prediction({ status: 'FAILED', error: 'Worker crashed' })),
      ),
    );

    renderWithProviders(<Harness initialJobId={JOB_ID} />);

    const details = await screen.findByTestId('run-details');
    expect(await within(details).findByText('Worker crashed')).toBeInTheDocument();
    expect(within(details).queryByRole('button', { name: /Retry job/ })).not.toBeInTheDocument();
  });

  describe('CT volume study', () => {
    it('offers the models for the study input type and runs segmentation without a threshold', async () => {
      const user = userEvent.setup();
      streamMock.mockImplementation(() => new Promise<void>(() => undefined));
      let inputType: string | null = null;
      let created: CreatePredictionRequest | null = null;
      server.use(
        mock.get(`${API}/models`, ({ request }) => {
          inputType = new URL(request.url).searchParams.get('inputType');
          return HttpResponse.json([segModel]);
        }),
        mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([])),
        mock.post(`${API}/predictions`, async ({ request }) => {
          created = (await request.json()) as CreatePredictionRequest;
          return HttpResponse.json(
            { jobId: SEG_JOB_ID, status: 'QUEUED', queuePosition: 1 },
            { status: 202 },
          );
        }),
        mock.get(`${API}/predictions/${SEG_JOB_ID}`, () =>
          HttpResponse.json({ ...segPrediction, status: 'QUEUED', progress: 0, findings: [] }),
        ),
      );

      renderWithProviders(<CtHarness />);

      const run = await screen.findByRole('button', { name: /Run segmentation/ });
      await waitFor(() => expect(run).toBeEnabled());
      expect(inputType).toBe('NIFTI');
      expect(screen.queryByLabelText('Threshold')).not.toBeInTheDocument();
      await user.click(run);

      await waitFor(() =>
        expect(created).toEqual({
          studyId: ctStudy.id,
          seriesId: ctStudy.series[0]?.id,
          modelCode: 'ct-totalseg',
          params: {},
        }),
      );
      expect(await screen.findByTestId('transport')).toHaveTextContent('Live (SSE)');
    });

    it('lists segmented structures with their volume instead of probability bars', async () => {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
        mock.get(`${API}/studies/${ctStudy.id}/predictions`, () =>
          HttpResponse.json([segPrediction]),
        ),
        mock.get(`${API}/predictions/${SEG_JOB_ID}`, () => HttpResponse.json(segPrediction)),
      );

      renderWithProviders(<CtHarness initialJobId={SEG_JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      expect(await within(details).findByText('Structures: 3')).toBeInTheDocument();
      expect(rowLabels()).toEqual(['Liver', 'Spleen', 'Left kidney']);
      expect(within(details).getByText('1,520 ml')).toBeInTheDocument();
      expect(within(details).queryByRole('meter')).not.toBeInTheDocument();
      expect(within(details).queryByTestId('threshold-line')).not.toBeInTheDocument();
      // History summary.
      expect(
        await screen.findByText(/ct-totalseg@2\.18\.0-fast · Structures: 3/),
      ).toBeInTheDocument();
    });

    it('writes the run time of a CT run in minutes, without milliseconds', async () => {
      streamMock.mockResolvedValue(undefined);
      const run = { ...segPrediction, inferenceMs: 119_591 };
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
        mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([run])),
        mock.get(`${API}/predictions/${SEG_JOB_ID}`, () => HttpResponse.json(run)),
      );

      renderWithProviders(<CtHarness initialJobId={SEG_JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      expect(await within(details).findByText('Inference time: 2 min')).toBeInTheDocument();
      expect(within(details).queryByText(/119591|119,591/)).not.toBeInTheDocument();
      expect(details.querySelector('[title]')).toBeNull();
    });

    it('does not let a researcher run segmentation', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/studies/${ctStudy.id}/predictions`, () =>
          HttpResponse.json([segPrediction]),
        ),
        mock.get(`${API}/predictions/${SEG_JOB_ID}`, () => HttpResponse.json(segPrediction)),
      );

      renderWithProviders(<CtHarness initialJobId={SEG_JOB_ID} />);

      expect(await screen.findByText('Structures: 3')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Run segmentation/ })).not.toBeInTheDocument();
    });
  });

  describe('narrow screens', () => {
    function serveDone() {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(donePrediction)),
      );
    }

    it('marks the findings table for stacking and keeps the score help in its header', async () => {
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      await within(details).findByText('Pleural effusion');
      expect(details.querySelector('.ant-table-wrapper.stack-table')).toBeInTheDocument();
      const header = screen.getByRole('columnheader', { name: /Score/ });
      expect(header).toHaveClass('findings__score-col');
      expect(within(header).getByRole('img', { name: 'About the score' })).toBeInTheDocument();
    });

    it('puts the label of every finding in a span that can be cut', async () => {
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const toggle = await screen.findByRole('button', { name: /^eye.* Cardiomegaly$/ });
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      expect(within(toggle).getByText('Cardiomegaly')).toHaveClass('finding-label');
      expect(screen.getByText('Pleural effusion')).toHaveClass('finding-label');
    });

    it('shows the full label above the hint in the tooltip', async () => {
      const user = userEvent.setup();
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      await user.hover(await screen.findByRole('button', { name: /^eye.* Cardiomegaly$/ }));
      let tip = await screen.findByRole('tooltip');
      expect(tip.querySelector('.finding-tip__label')).toHaveTextContent('Cardiomegaly');
      expect(tip).toHaveTextContent('Toggle heatmap');
      await user.unhover(screen.getByRole('button', { name: /^eye.* Cardiomegaly$/ }));
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());

      await user.hover(screen.getByText('Pleural effusion'));
      tip = await screen.findByRole('tooltip');
      expect(tip.querySelector('.finding-tip__label')).toHaveTextContent('Pleural effusion');
      expect(tip).toHaveTextContent('No heatmap');
    });

    it('gives the findings table explicit table roles and keeps its rows', async () => {
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const table = await screen.findByRole('table');
      await within(table).findByText('Pleural effusion');
      expectTableRoles(table);
      expect(table.querySelectorAll('th')).toHaveLength(3);
      expect(table.querySelectorAll('tbody tr')).toHaveLength(3);
      // The tint for a score at or above the threshold stays on the row.
      const top = within(table).getByText('Cardiomegaly').closest('tr');
      expect(top).toHaveClass('finding-row--above');
      expect(top).toHaveAttribute('role', 'row');
    });

    it('keeps the empty row of the findings table whole', async () => {
      const user = userEvent.setup();
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
        mock.get(`${API}/predictions/${JOB_ID}`, () =>
          HttpResponse.json({
            ...donePrediction,
            findings: donePrediction.findings.map((f) => ({ ...f, reviewStatus: 'ACCEPTED' })),
          }),
        ),
      );
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      await screen.findByText('Pleural effusion');
      await user.click(screen.getByRole('checkbox', { name: 'Unreviewed only' }));
      const empty = await screen.findByText('Everything has been reviewed');
      expect(empty.closest('tr')).toHaveClass('ant-table-placeholder');
      expect(empty.closest('tr')).toHaveAttribute('role', 'row');
      expect(empty.closest('td')).toHaveAttribute('role', 'cell');
      expect(empty.closest('td')).toHaveAttribute('colspan', '3');
      expectTableRoles(screen.getByRole('table'));
    });

    it('shows the empty text of a run without findings in one cell', async () => {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
        mock.get(`${API}/predictions/${JOB_ID}`, () =>
          HttpResponse.json({ ...donePrediction, findings: [] }),
        ),
      );
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const empty = await screen.findByText('No findings');
      expect(empty.closest('td')).toHaveAttribute('colspan', '3');
      expectTableRoles(screen.getByRole('table'));
    });

    it('marks the structures table for stacking', async () => {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
        mock.get(`${API}/studies/${ctStudy.id}/predictions`, () =>
          HttpResponse.json([segPrediction]),
        ),
        mock.get(`${API}/predictions/${SEG_JOB_ID}`, () => HttpResponse.json(segPrediction)),
      );
      renderWithProviders(<CtHarness initialJobId={SEG_JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      await within(details).findByText('Liver');
      expect(details.querySelector('.ant-table-wrapper.stack-table')).toBeInTheDocument();
      expect(details.querySelector('td.structures__name-col')).toBeInTheDocument();
      expect(details.querySelector('td.structures__volume-col')).toBeInTheDocument();
      expectTableRoles(within(details).getByRole('table'));
    });

    it('shows the full name of a structure in a tooltip', async () => {
      const user = userEvent.setup();
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
        mock.get(`${API}/studies/${ctStudy.id}/predictions`, () =>
          HttpResponse.json([segPrediction]),
        ),
        mock.get(`${API}/predictions/${SEG_JOB_ID}`, () => HttpResponse.json(segPrediction)),
      );
      renderWithProviders(<CtHarness initialJobId={SEG_JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      const name = await within(details).findByText('Liver');
      expect(name).toHaveClass('structure-name__text');
      await user.hover(name);
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Liver');
    });
  });

  describe('label names', () => {
    function serveDone() {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(donePrediction)),
      );
    }

    afterEach(async () => {
      await i18n.changeLanguage('en');
    });

    it('shows the Vietnamese name, with the model label and the hint in the tooltip', async () => {
      const user = userEvent.setup();
      serveDone();
      await i18n.changeLanguage('vi');
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const toggle = await screen.findByRole('button', { name: /^eye.* Bóng tim to$/ });
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      expect(toggle.closest('td')).toHaveClass('findings__label-col');
      await user.hover(toggle);
      const tip = await screen.findByRole('tooltip');
      const first = tip.querySelector('.finding-tip__label');
      const lines = Array.from(first?.parentElement?.children ?? []).map((d) => d.textContent);
      expect(lines).toEqual([
        'Bóng tim to',
        'Tên trong mô hình: Cardiomegaly',
        viMessages.ai.toggleHeatmap,
      ]);
    });

    it('names the review buttons with the display name', async () => {
      serveDone();
      await i18n.changeLanguage('vi');
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(
        await screen.findByRole('button', { name: 'Chấp nhận Bóng tim to' }),
      ).toBeInTheDocument();
    });

    it('adds no model line when the English name is the model label', async () => {
      const user = userEvent.setup();
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      await user.hover(await screen.findByRole('button', { name: /^eye.* Cardiomegaly$/ }));
      const tip = await screen.findByRole('tooltip');
      expect(tip.querySelector('.finding-tip__model')).toBeNull();
      expect(tip).toHaveTextContent('Toggle heatmap');
    });

    it('names Effusion "Pleural effusion" and opens the model line on keyboard focus', async () => {
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const label = await screen.findByText('Pleural effusion');
      expect(label).toHaveClass('finding-label');
      expect(label).toHaveAttribute('tabindex', '0');
      act(() => label.focus());
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Model label: Effusion');
    });

    it('names the top finding in the run history and opens the model line on focus', async () => {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () =>
          HttpResponse.json([donePrediction]),
        ),
        mock.get(`${API}/predictions/${JOB_ID}`, () => HttpResponse.json(donePrediction)),
      );
      await i18n.changeLanguage('vi');
      renderWithProviders(<Harness />);

      const select = await screen.findByRole('button', { name: /Bóng tim to · điểm 0,87/ });
      expect(select).toHaveClass('run-history__select');
      act(() => select.focus());
      expect(await screen.findByRole('tooltip')).toHaveTextContent(
        'Tên trong mô hình: Cardiomegaly',
      );
    });

    it('does not make a label a tab stop when it has no model line', async () => {
      serveDone();
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByText('Atelectasis')).not.toHaveAttribute('tabindex');
    });
  });

  describe('model card link', () => {
    const OTHER_JOB_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    function serve(runs: PredictionDto[]) {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json(runs)),
        ...runs.map((r) => mock.get(`${API}/predictions/${r.jobId}`, () => HttpResponse.json(r))),
      );
    }

    const linkName = 'Model card (opens in a new tab)';

    afterEach(async () => {
      await i18n.changeLanguage('en');
    });

    it('sits in the run details next to code@version and opens the card in a new tab', async () => {
      serve([donePrediction]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      const link = await within(details).findByRole('link', { name: linkName });
      expect(link).toHaveAttribute('href', '/about#cxr-multilabel');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(link.parentElement).toHaveTextContent('cxr-multilabel@0.1.0-xrv');
    });

    it('sits beside the history row button, never inside it, one per run', async () => {
      const second = {
        ...donePrediction,
        jobId: OTHER_JOB_ID,
        queuedAt: '2026-11-20T09:10:00Z',
      };
      serve([donePrediction, second]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      await screen.findByTestId('run-details');
      const rows = Array.from(document.querySelectorAll('.run-history__item'));
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        const button = row.querySelector('button.run-history__select') as HTMLElement;
        const link = within(row as HTMLElement).getByRole('link', { name: linkName });
        expect(button.contains(link)).toBe(false);
        expect(link.parentElement).toBe(button.parentElement);
        expect(button.nextElementSibling).toBe(link);
      }
    });

    it('does not select the row when the link is used', async () => {
      const user = userEvent.setup();
      const second = { ...donePrediction, jobId: OTHER_JOB_ID, queuedAt: '2026-11-20T09:10:00Z' };
      serve([donePrediction, second]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);
      await screen.findByTestId('run-details');

      const row = document.querySelectorAll('.run-history__item')[1] as HTMLElement;
      const link = within(row).getByRole('link', { name: linkName });
      link.addEventListener('click', (e) => e.preventDefault());
      await user.click(link);

      expect(row.querySelector('button')).toHaveAttribute('aria-pressed', 'false');
    });

    it('shows nothing for a model without a card', async () => {
      const unknown = { ...donePrediction, model: { code: 'unknown-model', version: '1.0' } };
      serve([unknown]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      expect(within(details).getByText(/unknown-model@1.0/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /Model card/ })).not.toBeInTheDocument();
    });

    it('keeps the English visible text and the Vietnamese new-tab note in Vietnamese', async () => {
      await i18n.changeLanguage('vi');
      serve([donePrediction]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const details = await screen.findByTestId('run-details');
      expect(
        await within(details).findByRole('link', { name: 'Thông tin mô hình (mở trong thẻ mới)' }),
      ).toBeInTheDocument();
    });
  });

  describe('image input check', () => {
    const OTHER_JOB_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const notChest = [{ code: 'NOT_CHEST_XRAY' as const, width: null, height: null }];
    const warned = warnedPrediction(notChest);
    const okRun = {
      ...donePrediction,
      jobId: OTHER_JOB_ID,
      queuedAt: '2026-11-20T09:10:00Z',
      inputCheck: { status: 'OK' as const, reasons: [], version: '1' },
    };

    function serve(runs: PredictionDto[]) {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json(runs)),
        ...runs.map((r) => mock.get(`${API}/predictions/${r.jobId}`, () => HttpResponse.json(r))),
      );
    }

    afterEach(async () => {
      await i18n.changeLanguage('en');
    });

    it('shows the warning above the findings and keeps the findings usable', async () => {
      const user = userEvent.setup();
      serve([warned]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const box = await screen.findByTestId('input-check-notice');
      expect(box).toHaveTextContent('This image may not be a chest X-ray');
      const details = screen.getByTestId('run-details');
      const heading = within(details).getByText('Findings');
      const table = within(details).getByRole('table');
      expect(box.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(box.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(rowLabels()).toEqual(['Cardiomegaly', 'Pleural effusion', 'Atelectasis']);
      expect(screen.getByText('AI output is for research reference only.')).toBeInTheDocument();

      // A heatmap toggle does not remove or replace the box.
      await user.click(screen.getByRole('button', { name: /^eye.* Cardiomegaly$/ }));
      expect(screen.getByTestId('visible-heatmaps')).toHaveTextContent('Cardiomegaly');
      expect(screen.getByTestId('input-check-notice')).toBe(box);
    }, 40_000);

    it('says the image was not checked when the check was unavailable', async () => {
      serve([uncheckedPrediction()]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByRole('status')).toHaveTextContent(
        'The image check could not run for this result',
      );
      expect(screen.queryByTestId('input-check-notice')).not.toBeInTheDocument();
      expect(screen.queryByText('Image warning')).not.toBeInTheDocument();
    });

    it.each([
      ['an OK run', okRun],
      ['a run made before the check', { ...donePrediction, inputCheck: null }],
    ])('shows nothing new for %s', async (_name, run) => {
      serve([run]);
      renderWithProviders(<Harness initialJobId={run.jobId} />);

      await screen.findByText('Findings');
      expect(screen.queryByTestId('input-check-notice')).not.toBeInTheDocument();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.queryByText('Image warning')).not.toBeInTheDocument();
    });

    it.each(['QUEUED', 'RUNNING', 'FAILED'] as const)(
      'shows no box on a %s run even if an outcome is present',
      async (status) => {
        serve([warnedPrediction(notChest, { status, error: status === 'FAILED' ? 'boom' : null })]);
        renderWithProviders(<Harness initialJobId={JOB_ID} />);

        await within(await screen.findByTestId('run-details')).findAllByText(
          status === 'QUEUED' ? 'Queued' : status === 'RUNNING' ? 'Running' : 'Failed',
        );
        expect(screen.queryByTestId('input-check-notice')).not.toBeInTheDocument();
        expect(screen.queryByTestId('input-check-note')).not.toBeInTheDocument();
        expect(screen.queryByText('Image warning')).not.toBeInTheDocument();
      },
    );

    it('shows no box on a segmentation run', async () => {
      streamMock.mockResolvedValue(undefined);
      server.use(
        mock.get(`${API}/models`, () => HttpResponse.json([segModel])),
        mock.get(`${API}/studies/${ctStudy.id}/predictions`, () => HttpResponse.json([])),
        mock.get(`${API}/predictions/${SEG_JOB_ID}`, () =>
          HttpResponse.json({
            ...segPrediction,
            inputCheck: { status: 'WARNING', reasons: notChest, version: '1' },
          }),
        ),
      );
      renderWithProviders(<CtHarness initialJobId={SEG_JOB_ID} />);

      expect(await screen.findByText('Structures: 3')).toBeInTheDocument();
      expect(screen.queryByTestId('input-check-notice')).not.toBeInTheDocument();
    });

    it('tags only warned runs in the history and shows each run its own outcome', async () => {
      const user = userEvent.setup();
      serve([okRun, warned]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      expect(await screen.findByTestId('input-check-notice')).toBeInTheDocument();
      const tags = screen.getAllByText('Image warning');
      expect(tags).toHaveLength(1);
      expect(tags[0]?.closest('button')).toHaveAttribute('aria-pressed', 'true');

      const buttons = screen.getAllByRole('button', { pressed: false });
      const okButton = buttons.find((b) => b.classList.contains('run-history__select'));
      expect(okButton).toBeDefined();
      await user.click(okButton as HTMLElement);
      await waitFor(() =>
        expect(screen.queryByTestId('input-check-notice')).not.toBeInTheDocument(),
      );

      await user.click(screen.getByText('Image warning').closest('button') as HTMLElement);
      expect(await screen.findByTestId('input-check-notice')).toBeInTheDocument();
    }, 40_000);

    it('switches the box and the tag to Vietnamese', async () => {
      await i18n.changeLanguage('vi');
      serve([warnedPrediction([...notChest, { code: 'TOO_DARK', width: null, height: null }])]);
      renderWithProviders(<Harness initialJobId={JOB_ID} />);

      const box = await screen.findByTestId('input-check-notice');
      expect(box).toHaveTextContent('Ảnh này có thể không phải X-quang ngực');
      expect(box).toHaveTextContent('Ảnh rất tối, có thể mất chi tiết.');
      expect(await screen.findByText('Cảnh báo ảnh')).toBeInTheDocument();
      expect(screen.queryByText('Image warning')).not.toBeInTheDocument();
    });
  });
});
