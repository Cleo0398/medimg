import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DashboardDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import i18n from '@/i18n';
import { lastDays } from '@/shared/lib/dateRange';
import { dashboard, emptyDashboard, JOB_ID, researcher, study, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import DashboardPage from './DashboardPage';

/** Answers `GET /dashboard` with `body` (or the default fixture) and records the periods asked. */
function dashboardEndpoint(
  body: (from: string, to: string) => DashboardDto | Response = () => dashboard(),
) {
  const asked: Array<{ from: string | null; to: string | null }> = [];
  server.use(
    mock.get(`${API}/dashboard`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const period = { from: params.get('from'), to: params.get('to') };
      asked.push(period);
      const result = body(period.from ?? '', period.to ?? '');
      return result instanceof Response ? result : HttpResponse.json(result);
    }),
  );
  return asked;
}

function renderDashboard(route = '/dashboard') {
  useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));
  return renderWithProviders(<DashboardPage />, { route, path: '/dashboard' });
}

/** The value shown on the stat card titled `title`. */
function card(title: string): HTMLElement {
  const heading = screen.getByText(title, { selector: '.ant-statistic-title' });
  const statistic = heading.closest<HTMLElement>('.ant-card');
  if (!statistic) throw new Error(`no card ${title}`);
  return statistic;
}

/** Reports the same 640×280 box as `getBoundingClientRect` to whoever observes. */
class FixedResizeObserver {
  private readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(): void {
    this.callback([{ contentRect: { width: 640, height: 280 } } as ResizeObserverEntry], this);
  }
  unobserve(): void {}
  disconnect(): void {}
}

/**
 * jsdom lays nothing out, so Recharts' responsive containers measure 0 × 0 and draw no chart. Gives
 * them a size, so the axes are drawn. `restoreMocks` undoes the spies after each test and
 * `unstubAllGlobals` in `afterEach` restores the ResizeObserver.
 */
function chartsHaveRoom() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    // Anything else keeps jsdom's empty box.
    return this.classList.contains('recharts-responsive-container')
      ? new DOMRect(0, 0, 640, 280)
      : new DOMRect();
  });
  // Recharts 3.11.3 reads the layout size (`clientWidth` / `clientHeight`), and only after a
  // ResizeObserver reports; jsdom has neither, so the size would stay 0 and replace the initial one.
  const room = { clientWidth: 640, clientHeight: 280 } as const;
  for (const [name, value] of Object.entries(room)) {
    vi.spyOn(HTMLElement.prototype, name as keyof typeof room, 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('recharts-responsive-container') ? value : 0;
    });
  }
  vi.stubGlobal('ResizeObserver', FixedResizeObserver);
}

describe('DashboardPage', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await i18n.changeLanguage('en');
  });

  it('loads the last 30 days by default and shows the totals', async () => {
    const asked = dashboardEndpoint();
    renderDashboard();

    expect(screen.getByRole('status', { name: 'Loading…' })).toBeInTheDocument();
    expect(await screen.findByText('New cases')).toBeInTheDocument();
    expect(asked[0]).toEqual(lastDays(30));
    expect(screen.getByRole('radio', { name: '30 days' })).toBeChecked();

    expect(within(card('New cases')).getByText('12')).toBeInTheDocument();
    expect(within(card('Studies')).getByText('15')).toBeInTheDocument();
    expect(within(card('AI jobs')).getByText('1,234')).toBeInTheDocument();
    expect(within(card('AI jobs')).getByText('4 failed')).toBeInTheDocument();
    expect(within(card('Signed reports')).getByText('7')).toBeInTheDocument();
    expect(within(card('Signed reports')).getByText('2 drafts')).toBeInTheDocument();
    expect(within(card('AI findings accepted')).getByText('75%')).toBeInTheDocument();
    expect(within(card('AI findings accepted')).getByText('of 40 reviewed')).toBeInTheDocument();
  });

  const CARD_ICONS: Array<[string, string]> = [
    ['New cases', 'folder-open'],
    ['Studies', 'picture'],
    ['AI jobs', 'experiment'],
    ['Signed reports', 'file-done'],
    ['AI findings accepted', 'check-square'],
  ];

  it('gives each stat card its icon in a tile hidden from screen readers', async () => {
    dashboardEndpoint();
    renderDashboard();

    await screen.findByText('New cases');
    for (const [title, icon] of CARD_ICONS) {
      const tile = card(title).querySelector('.stat-card__icon');
      expect(tile, title).toHaveAttribute('aria-hidden', 'true');
      expect(tile?.querySelector(`.anticon-${icon}`), title).not.toBeNull();
    }
    expect(document.querySelectorAll('.stat-card__icon')).toHaveLength(5);
    // The tile is decoration: neither the icon nor a link is a stop for assistive technology.
    expect(screen.queryByRole('img', { name: /folder-open|picture|experiment/ })).toBeNull();
    expect(card('New cases').querySelector('a, button')).toBeNull();
    expect(within(card('New cases')).getByText('12')).toBeInTheDocument();
  });

  it('keeps the icons and shows 0 on the cards of a period with no data', async () => {
    dashboardEndpoint(() => emptyDashboard);
    renderDashboard();

    await screen.findByText('No activity in this period');
    for (const [title, icon] of CARD_ICONS) {
      expect(card(title).querySelector(`.stat-card__icon .anticon-${icon}`), title).not.toBeNull();
    }
    expect(within(card('New cases')).getByText('0')).toBeInTheDocument();
    expect(within(card('AI jobs')).getByText('0 failed')).toBeInTheDocument();
  });

  it('formats numbers for the Vietnamese locale', async () => {
    await i18n.changeLanguage('vi');
    dashboardEndpoint();
    renderDashboard();

    expect(
      await screen.findByText('Lượt chạy AI', { selector: '.ant-statistic-title' }),
    ).toBeInTheDocument();
    expect(within(card('Lượt chạy AI')).getByText('1.234')).toBeInTheDocument();
  });

  it('switches to a preset period and keeps it in the address', async () => {
    const user = userEvent.setup();
    const asked = dashboardEndpoint();
    const { router } = renderDashboard();
    await screen.findByText('New cases');

    await user.click(screen.getByText('7 days'));
    await waitFor(() => expect(asked.at(-1)).toEqual(lastDays(7)));
    expect(router.state.location.search).toBe('?days=7');

    await user.click(screen.getByText('90 days'));
    await waitFor(() => expect(asked.at(-1)).toEqual(lastDays(90)));
  });

  it('offers the period as a drop-down on a narrow screen, which cannot fit four buttons', async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: query === '(max-width: 575px)',
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      }),
    });
    try {
      const user = userEvent.setup();
      const asked = dashboardEndpoint();
      const { router } = renderDashboard();
      await screen.findByText('New cases');

      expect(screen.queryByRole('radio', { name: '30 days' })).not.toBeInTheDocument();
      // One name for the control: the surrounding group is not labelled again.
      expect(screen.queryByRole('group', { name: 'Period' })).not.toBeInTheDocument();
      expect(screen.getAllByLabelText('Period')).toHaveLength(1);
      const select = screen.getByRole('combobox', { name: 'Period' });
      await user.click(select);
      await user.click(await screen.findByTitle('7 days'));
      await waitFor(() => expect(asked.at(-1)).toEqual(lastDays(7)));
      expect(router.state.location.search).toBe('?days=7');
    } finally {
      if (original) Object.defineProperty(window, 'matchMedia', original);
    }
  });

  it('keeps the previous numbers on screen while a new period loads', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      mock.get(`${API}/dashboard`, async ({ request }) => {
        const from = new URL(request.url).searchParams.get('from');
        if (from === lastDays(7).from) {
          await gate;
          return HttpResponse.json(dashboard({ totals: { ...dashboard().totals, cases: 99 } }));
        }
        return HttpResponse.json(dashboard());
      }),
    );
    renderDashboard();
    await screen.findByText('New cases');

    await user.click(screen.getByText('7 days'));
    // Still the 30-day figure while the 7-day one is pending.
    expect(within(card('New cases')).getByText('12')).toBeInTheDocument();
    release();
    expect(await within(card('New cases')).findByText('99')).toBeInTheDocument();
  });

  it('reads a custom period from the address', async () => {
    const asked = dashboardEndpoint();
    renderDashboard('/dashboard?from=2026-01-01&to=2026-03-31');

    await screen.findByText('New cases');
    expect(asked[0]).toEqual({ from: '2026-01-01', to: '2026-03-31' });
    expect(screen.getByRole('radio', { name: 'Custom' })).toBeChecked();
    expect(screen.getByText('01/01/2026 – 31/03/2026')).toBeInTheDocument();
  });

  it('falls back to 30 days, and says so, for a period it cannot show', async () => {
    const asked = dashboardEndpoint();
    renderDashboard('/dashboard?from=2024-01-01&to=2026-01-01');

    expect(
      await screen.findByText(
        'The period in the address is not valid; the last 30 days are shown.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(asked[0]).toEqual(lastDays(30)));
  });

  it('offers no future day in the custom period picker', async () => {
    const user = userEvent.setup();
    dashboardEndpoint();
    renderDashboard('/dashboard?days=7');
    await screen.findByText('New cases');

    await user.click(screen.getByText('Custom'));
    const [picker] = screen.getAllByRole('textbox', { name: 'Custom period' });
    await user.click(picker as HTMLElement);
    const today = lastDays(1).to;
    const cell = await waitFor(() => {
      const td = document.querySelector<HTMLElement>(`td[title="${today}"]`);
      if (!td) throw new Error('calendar not open');
      return td;
    });
    expect(cell.className).not.toContain('ant-picker-cell-disabled');
    const tomorrow = document.querySelector<HTMLElement>(
      `td[title="${new Date(Date.parse(`${today}T12:00:00`) + 86_400_000).toISOString().slice(0, 10)}"]`,
    );
    // Tomorrow may sit in the next month's panel; when shown, it is disabled.
    if (tomorrow) expect(tomorrow.className).toContain('ant-picker-cell-disabled');
  });

  /** Opens the calendar on a January range, moves the second panel to March, and reads it back. */
  async function moveToMarch(user: ReturnType<typeof userEvent.setup>) {
    const [picker] = screen.getAllByRole('textbox', { name: 'Custom period' });
    await user.click(picker as HTMLElement);
    const month = () => document.querySelectorAll('.ant-picker-month-btn')[1]?.textContent;
    await waitFor(() => expect(month()).toBe('Feb'));
    const next = document.querySelectorAll<HTMLElement>('.ant-picker-header-next-btn');
    await user.click(next[next.length - 1] as HTMLElement);
    await waitFor(() => expect(month()).toBe('Mar'));
    return month;
  }

  it('keeps the month the user moved to when the figures arrive', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      mock.get(`${API}/dashboard`, async () => {
        await gate;
        return HttpResponse.json(dashboard());
      }),
    );
    renderDashboard('/dashboard?from=2026-01-01&to=2026-01-15');
    const month = await moveToMarch(user);

    release();
    await screen.findByText('New cases');
    expect(month()).toBe('Mar');
  });

  it('keeps the month the user moved to when the settings arrive', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let figuresAsked = false;
    server.use(
      mock.get(`${API}/settings`, async () => {
        await gate;
        return HttpResponse.json({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      }),
      mock.get(`${API}/dashboard`, () => {
        figuresAsked = true;
        return HttpResponse.json(dashboard());
      }),
    );
    renderDashboard('/dashboard?from=2026-01-01&to=2026-01-15');
    const month = await moveToMarch(user);

    release();
    // The figures are only asked for once the settings are in, so the page has rendered again.
    await waitFor(() => expect(figuresAsked).toBe(true));
    await screen.findByText('New cases');
    expect(month()).toBe('Mar');
  });

  it('shows the new dates when the range changes outside the calendar', async () => {
    dashboardEndpoint();
    const { router } = renderDashboard('/dashboard?from=2026-01-01&to=2026-01-15');
    await screen.findByText('New cases');
    const dates = () =>
      screen
        .getAllByRole('textbox', { name: 'Custom period' })
        .map((el) => (el as HTMLInputElement).value);
    expect(dates()).toEqual(['01/01/2026', '15/01/2026']);

    await act(() => router.navigate('/dashboard?from=2026-02-03&to=2026-02-20'));

    await waitFor(() => expect(dates()).toEqual(['03/02/2026', '20/02/2026']));
  });

  it('draws the daily chart and the label chart lazily, with tables for screen readers', async () => {
    dashboardEndpoint();
    renderDashboard();

    expect(await screen.findByTestId('daily-chart')).toBeInTheDocument();
    expect(await screen.findByTestId('label-chart')).toBeInTheDocument();
    const daily = screen.getByRole('table', { name: 'Activity per day (table)' });
    const rows = within(daily).getAllByRole('row');
    // Header + one row per day, empty days included.
    expect(rows).toHaveLength(4);
    expect(
      within(rows[3] as HTMLElement)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['3', '8', '1']);
    const labels = screen.getByRole('table', { name: 'Accepted AI findings by label (table)' });
    expect(within(labels).getByRole('rowheader', { name: 'Cardiomegaly' })).toBeInTheDocument();
    expect(within(labels).getByText('14')).toBeInTheDocument();
  });

  it('names the labels for people: CT structures translated, chest X-ray labels as they are', async () => {
    chartsHaveRoom();
    dashboardEndpoint(() =>
      dashboard({
        labels: [
          { label: 'Cardiomegaly', accepted: 14 },
          { label: 'kidney_left', accepted: 6 },
        ],
      }),
    );
    renderDashboard();

    const chart = await screen.findByTestId('label-chart');
    expect(await within(chart).findByText('Left kidney')).toBeInTheDocument();
    expect(within(chart).getByText('Cardiomegaly')).toBeInTheDocument();
    expect(within(chart).queryByText('kidney_left')).not.toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Accepted AI findings by label (table)' });
    expect(within(table).getByRole('rowheader', { name: 'Left kidney' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'Cardiomegaly' })).toBeInTheDocument();
    expect(within(table).queryByText('kidney_left')).not.toBeInTheDocument();

    await i18n.changeLanguage('vi');
    expect(await within(table).findByRole('rowheader', { name: 'Thận trái' })).toBeInTheDocument();
    // The hidden table names a label and then the model's own name.
    expect(
      within(table).getByRole('rowheader', {
        name: 'Bóng tim to. Tên trong mô hình: Cardiomegaly',
      }),
    ).toBeInTheDocument();
  });

  it('shows processing times per model, the review split and the breakdowns', async () => {
    dashboardEndpoint();
    renderDashboard();

    const processing = (await screen.findByText('Processing time per model')).closest(
      '.ant-card',
    ) as HTMLElement;
    const cxr = within(processing).getByText('cxr-multilabel', { selector: 'code' }).closest('tr');
    expect(cxr).not.toBeNull();
    expect(
      within(cxr as HTMLElement)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['cxr-multilabel', '1,100', '2.2\u00a0s', '1.8\u00a0s', '5.4\u00a0s']);
    const ct = within(processing)
      .getByText('ct-totalseg', { selector: 'code' })
      .closest('tr') as HTMLElement;
    expect(within(ct).getByText('1 min 35 s')).toBeInTheDocument();

    const review = screen.getByText('Review of AI findings').closest('.ant-card') as HTMLElement;
    expect(within(review).getByText('25')).toBeInTheDocument();
    expect(within(review).getByText('(62.5%)')).toBeInTheDocument();
    expect(within(review).getByText('Rejected')).toBeInTheDocument();

    const studies = screen.getByText('Studies by input type').closest('.ant-card') as HTMLElement;
    expect(within(studies).getByText('2D image')).toBeInTheDocument();
    expect(within(studies).getByText('NIfTI')).toBeInTheDocument();
  });

  it('links each recent job to the viewer on that run', async () => {
    dashboardEndpoint();
    renderDashboard();

    const link = await screen.findByRole('link', { name: 'Open in viewer' });
    expect(link).toHaveAttribute('href', `/studies/${study.id}?job=${JOB_ID}`);
  });

  it('says when nothing happened in the period, without empty charts', async () => {
    dashboardEndpoint(() => emptyDashboard);
    renderDashboard();

    expect(await screen.findByText('No activity in this period')).toBeInTheDocument();
    expect(screen.queryByTestId('daily-chart')).not.toBeInTheDocument();
    expect(within(card('AI findings accepted')).getByText('—')).toBeInTheDocument();
    expect(screen.getByText('Nothing reviewed yet')).toBeInTheDocument();
    expect(screen.getByText('No AI job yet')).toBeInTheDocument();
  });

  it('says when no AI finding was accepted, still drawing the daily chart', async () => {
    dashboardEndpoint(() => dashboard({ labels: [] }));
    renderDashboard();

    expect(
      await screen.findByText('No AI finding was accepted in this period'),
    ).toBeInTheDocument();
    expect(await screen.findByTestId('daily-chart')).toBeInTheDocument();
    expect(screen.queryByTestId('label-chart')).not.toBeInTheDocument();
  });

  it('shows a load error with a retry', async () => {
    const user = userEvent.setup();
    let fail = true;
    server.use(
      mock.get(`${API}/dashboard`, () =>
        fail
          ? HttpResponse.json(
              { status: 500, title: 'Internal error', detail: 'Database down' },
              { status: 500 },
            )
          : HttpResponse.json(dashboard()),
      ),
    );
    renderDashboard();

    expect(await screen.findByText('Database down')).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('New cases')).toBeInTheDocument();
    expect(screen.queryByText('Database down')).not.toBeInTheDocument();
  });

  it('shows the server reason when it refuses the period (400)', async () => {
    dashboardEndpoint(() =>
      HttpResponse.json(
        { status: 400, title: 'Bad Request', detail: 'from must not be after to' },
        { status: 400 },
      ),
    );
    renderDashboard();
    expect(await screen.findByText('from must not be after to')).toBeInTheDocument();
  });
});

describe('DashboardPage period and the server time zone', () => {
  // 17:22 UTC on 1 December: already the 2nd in Vietnam, still the 1st in Honolulu.
  it.each([
    ['Asia/Ho_Chi_Minh', '2026-11-03', '2026-12-02'],
    ['Pacific/Honolulu', '2026-11-02', '2026-12-01'],
  ])('ends the default 30 days on today in the server zone %s', async (zone, from, to) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T17:22:00Z'));
    try {
      server.use(mock.get(`${API}/settings`, () => HttpResponse.json({ zone })));
      const asked = dashboardEndpoint();
      renderDashboard();

      await waitFor(() => expect(asked.length).toBeGreaterThan(0));
      // Never asked with the browser's own date first.
      expect(asked).toEqual(asked.map(() => ({ from, to })));
    } finally {
      vi.useRealTimers();
    }
  });
});
