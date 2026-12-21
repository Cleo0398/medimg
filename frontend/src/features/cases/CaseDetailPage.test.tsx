import { act, screen, waitFor, within } from '@testing-library/react';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PredictionDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import i18n from '@/i18n';
import { formatDateTime } from '@/shared/lib/format';
import type { PatientDto, StudyDto, UserDto } from '@/api/types';
import {
  admin,
  donePrediction,
  doctor,
  patient,
  prediction,
  researcher,
  study,
  tokens,
} from '@/test/fixtures';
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

/**
 * jsdom does no layout: the width of the table and of its box are stubbed, and the observer the
 * page uses to follow a resize is replaced by one the test can fire.
 */
const boxes = { content: 500, box: 300 };
const observers: Array<() => void> = [];

describe('AI history on the case page', () => {
  beforeEach(() => {
    boxes.content = 500;
    boxes.box = 300;
    observers.length = 0;
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(() => boxes.content);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => boxes.box);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observers.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const resize = (content: number) =>
    act(() => {
      boxes.content = content;
      for (const callback of observers) callback();
    });

  it('scrolls sideways inside a focusable region instead of widening the page', async () => {
    renderCase([donePrediction], false);

    const region = await screen.findByRole('region', { name: 'AI analysis history' });
    await waitFor(() => expect(region).toHaveAttribute('tabindex', '0'));
    expect(region).toHaveClass('study-jobs');
    expect(within(region).getByRole('table')).toBeInTheDocument();
  });

  it('writes the run time of a job in minutes and seconds, not in milliseconds', async () => {
    renderCase([{ ...donePrediction, inferenceMs: 119_591 }], false);

    const region = await screen.findByRole('region', { name: 'AI analysis history' });
    expect(await within(region).findByText('2 min')).toBeInTheDocument();
    expect(within(region).queryByText(/ms$/)).not.toBeInTheDocument();
  });

  it('is not a tab stop where the table fits its box', async () => {
    boxes.content = 300;
    renderCase([donePrediction], false);

    const region = await screen.findByRole('region', { name: 'AI analysis history' });
    await within(region).findByRole('table');
    expect(region).not.toHaveAttribute('tabindex');
  });

  it('becomes a tab stop when the table grows past its box, and stops being one when it fits', async () => {
    boxes.content = 300;
    renderCase([donePrediction], false);
    const region = await screen.findByRole('region', { name: 'AI analysis history' });
    await within(region).findByRole('table');
    expect(region).not.toHaveAttribute('tabindex');

    resize(480);
    await waitFor(() => expect(region).toHaveAttribute('tabindex', '0'));

    resize(300);
    await waitFor(() => expect(region).not.toHaveAttribute('tabindex'));
  });
});

/** The element that holds exactly `text`: the cell, or the focusable span inside it. */
const holding = (text: string) =>
  screen.findByText((_, el) =>
    el
      ? el.textContent === text && !Array.from(el.children).some((c) => c.textContent === text)
      : false,
  );

describe('top finding on the case page', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('shows the top finding with its score', async () => {
    renderCase([donePrediction], false);

    expect(await holding('Cardiomegaly · score 0.87')).toBeInTheDocument();
    await act(() => i18n.changeLanguage('vi'));
    expect(await holding('Bóng tim to · điểm 0,87')).toBeInTheDocument();
  });

  it('opens the model label from the top finding, on keyboard focus too', async () => {
    renderCase([donePrediction], false);
    await act(() => i18n.changeLanguage('vi'));

    const cell = await holding('Bóng tim to · điểm 0,87');
    expect(cell.closest('td')).toHaveClass('jobs__top-col');
    expect(cell).toHaveAttribute('tabindex', '0');
    act(() => cell.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Tên trong mô hình: Cardiomegaly');
  });

  it('keeps the score with its word, so a line breaks between the name and the score', async () => {
    renderCase([donePrediction], false);
    await screen.findByText(/Cardiomegaly/);
    const unit = () => document.querySelector('td.jobs__top-col .keep-together');

    expect(unit()).toHaveTextContent(/^score 0\.87$/);
    await act(() => i18n.changeLanguage('ja'));
    await waitFor(() => expect(unit()).toHaveTextContent(/^スコア 0\.87$/));
    // The cell reads the same as before: the unit adds no text.
    expect(unit()?.closest('td')?.textContent).toMatch(/ · スコア 0\.87$/);
  });

  it('gives the English top finding no model line and no tab stop', async () => {
    renderCase([donePrediction], false);

    expect(await holding('Cardiomegaly · score 0.87')).not.toHaveAttribute('tabindex');
  });
});

const CASE_NOTE = 'Dry cough for two weeks, no fever.';
const fullCase: PatientDto = {
  ...patient,
  note: CASE_NOTE,
  studyCount: 2,
  latestStudy: { modality: 'CR', bodyPart: 'CHEST', thumbnailUrl: null },
  lastAiRun: { status: 'DONE', at: '2026-11-25T15:10:00Z' },
};
const ctStudy: StudyDto = {
  ...study,
  inputType: 'NIFTI',
  modality: 'CT',
  bodyPart: 'ABDOMEN',
  series: study.series.map((x) => ({ ...x, thumbnailUrl: '' })),
};

function renderFullCase(user: UserDto, p: PatientDto = fullCase, studies: StudyDto[] = [study]) {
  useAuthStore.getState().setSession(tokens('acc', 'ref', user));
  server.use(
    mock.get(`${API}/patients/${p.id}`, () => HttpResponse.json(p)),
    mock.get(`${API}/patients/${p.id}/studies`, () => HttpResponse.json(studies)),
    mock.get(`${API}/studies/${study.id}/predictions`, () => HttpResponse.json([])),
  );
  renderWithProviders(<CaseDetailPage />, {
    route: `/cases/${p.id}`,
    path: '/cases/:caseId',
  });
}

describe('case summary', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('is one named section with the facts and the note, in place of the information card', async () => {
    renderFullCase(doctor);

    await screen.findByRole('heading', { name: fullCase.code });
    const summary = screen.getByRole('region', { name: 'Case information' });
    expect(summary.tagName).toBe('SECTION');
    for (const [label, value] of [
      ['Birth year', '1970'],
      ['Sex', 'Male'],
      ['Studies', '2'],
      ['Last AI run', 'Done'],
      ['Created', formatDateTime(fullCase.createdAt, 'en')],
      ['Note', CASE_NOTE],
    ] as const) {
      const fact = within(summary).getByText(label).closest<HTMLElement>('.case-summary__fact')!;
      expect(fact.querySelector('dd')).toHaveTextContent(value);
    }
    expect(document.querySelector('.ant-card-head-title')).toBeNull();
    expect(document.querySelector('.ant-descriptions')).toBeNull();
  });

  it('says when no AI ran and keeps the dash for a missing note', async () => {
    renderFullCase(doctor, { ...fullCase, note: null, lastAiRun: null });

    await screen.findByRole('heading', { name: fullCase.code });
    const summary = screen.getByRole('region', { name: 'Case information' });
    expect(within(summary).getByText('No AI run yet')).toBeInTheDocument();
    expect(
      within(summary).getByText('—', { selector: '.case-summary__note *' }),
    ).toBeInTheDocument();
  });

  it('is written in Vietnamese', async () => {
    await i18n.changeLanguage('vi');
    renderFullCase(doctor);

    await screen.findByRole('heading', { name: fullCase.code });
    const summary = screen.getByRole('region', { name: 'Thông tin ca' });
    expect(within(summary).getByText('Lần chạy AI gần nhất')).toBeInTheDocument();
    expect(within(summary).getByText('Hoàn tất')).toBeInTheDocument();
  });
});

describe('case page buttons', () => {
  const primaries = () => Array.from(document.querySelectorAll('.ant-btn-primary'));

  it('has the upload button as its only primary button for a doctor', async () => {
    renderFullCase(doctor);

    await screen.findByRole('region', { name: 'Case information' });
    await screen.findByRole('button', { name: /Open viewer/ });
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent('Upload image');
    expect(screen.getByRole('button', { name: /Open viewer/ })).not.toHaveClass('ant-btn-primary');
  });

  it('offers no upload to a researcher', async () => {
    renderFullCase(researcher);

    await screen.findByRole('region', { name: 'Case information' });
    expect(primaries()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Upload image/ })).not.toBeInTheDocument();
  });

  it('puts mark as sample in the sample section as a secondary button, for an admin only', async () => {
    renderFullCase(admin);

    const mark = await screen.findByRole('button', { name: /Mark as sample/ });
    expect(mark).not.toHaveClass('ant-btn-primary');
    expect(mark.closest('.ant-card')).toHaveTextContent('Sample case');
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent('Upload image');
  });

  it('names a study picture by its modality alone when the body part is empty', async () => {
    renderFullCase(doctor, fullCase, [{ ...study, bodyPart: '' }]);

    const card = (await screen.findByRole('button', { name: /Open viewer/ })).closest('.ant-card')!;
    expect((card as HTMLElement).querySelector('img')).toHaveAttribute('alt', 'CR');
  });

  it('shows the dark tile with the modality for a study without a picture', async () => {
    renderFullCase(doctor, fullCase, [ctStudy]);

    const card = (await screen.findByRole('button', { name: /Open viewer/ })).closest('.ant-card')!;
    const tile = within(card as HTMLElement).getByRole('img', { name: 'CT ABDOMEN' });
    expect(tile).toHaveClass('study-card__thumb--modality');
    expect(tile).toHaveTextContent('CT');
    expect(tile).toHaveTextContent('ABDOMEN');
  });
});
