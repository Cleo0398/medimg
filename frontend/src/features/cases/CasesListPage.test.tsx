import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { PatientDto, PredictionStatus } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { RequireAuth } from '@/features/auth/RequireAuth';
import i18n from '@/i18n';
import { formatDateTime } from '@/shared/lib/format';
import { doctor, patient, researcher, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { nextUser, quiet, recordRequests, renewTokens } from '@/test/userChange';
import { API, server } from '@/test/server';
import CasesListPage from './CasesListPage';

const emptyPage = { content: [], page: 0, size: 10, totalElements: 0, totalPages: 0 };

describe('CasesListPage when empty', () => {
  it('points to the sample cases when there are no cases at all', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));
    server.use(mock.get(`${API}/patients`, () => HttpResponse.json(emptyPage)));
    renderWithProviders(<CasesListPage />, { route: '/cases' });

    expect(await screen.findByText('No cases yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Try a sample case/ })).toHaveAttribute(
      'href',
      '/samples',
    );
  });

  it('only says nothing matched when a search finds nothing', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    server.use(mock.get(`${API}/patients`, () => HttpResponse.json(emptyPage)));
    renderWithProviders(<CasesListPage />, { route: '/cases?q=zzz', path: '/cases' });

    expect(await screen.findByText('No cases match the search')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Try a sample case/ })).not.toBeInTheDocument();
  });
});

describe('CasesListPage search', () => {
  it('sends at most 100 characters of search text, the server limit', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const sent: (string | null)[] = [];
    server.use(
      mock.get(`${API}/patients`, ({ request }) => {
        sent.push(new URL(request.url).searchParams.get('q'));
        return HttpResponse.json(emptyPage);
      }),
    );
    renderWithProviders(<CasesListPage />, {
      route: `/cases?q=${'a'.repeat(150)}`,
      path: '/cases',
    });

    expect(await screen.findByText('No cases match the search')).toBeInTheDocument();
    expect(sent.at(-1)).toBe('a'.repeat(100));
    expect(screen.getByRole('searchbox')).toHaveAttribute('maxlength', '100');
  });
});

const NOTE = 'Dry cough for two weeks, no fever.';
const THUMB = 'https://files.test/case-thumb.png?sig=1';
const RUN_AT = '2026-11-25T15:10:00Z';

function pageOf(...content: PatientDto[]) {
  return { content, page: 0, size: 10, totalElements: content.length, totalPages: 1 };
}

const withStudy: PatientDto = {
  ...patient,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  code: 'CASE-A',
  note: NOTE,
  studyCount: 2,
  latestStudy: { modality: 'DX', bodyPart: 'CHEST', thumbnailUrl: THUMB },
  lastAiRun: { status: 'DONE', at: RUN_AT },
};
const ctNoThumb: PatientDto = {
  ...withStudy,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  code: 'CASE-CT',
  latestStudy: { modality: 'CT', bodyPart: 'ABDOMEN', thumbnailUrl: null },
};
const noStudy: PatientDto = {
  ...patient,
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  code: 'CASE-NONE',
  studyCount: 0,
  latestStudy: null,
  lastAiRun: null,
};

function serveList(...content: PatientDto[]) {
  server.use(mock.get(`${API}/patients`, () => HttpResponse.json(pageOf(...content))));
}

function renderList(route = '/cases') {
  useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  return renderWithProviders(<CasesListPage />, { route, path: '/cases' });
}

/** Makes `matchMedia` answer true for the queries in `matching`. */
function screenIs(...matching: string[]) {
  const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: matching.includes(query),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
  });
  return () => {
    if (original) Object.defineProperty(window, 'matchMedia', original);
  };
}

const rowOf = (code: string) => screen.getByRole('link', { name: code }).closest('tr')!;

describe('CasesListPage rows', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('shows the latest study as a 64 px picture that is never cropped and names nothing twice', async () => {
    serveList(withStudy);
    renderList();

    const row = (await screen.findByRole('link', { name: 'CASE-A' })).closest('tr')!;
    const image = row.querySelector('img')!;
    expect(image).toHaveAttribute('src', THUMB);
    expect(image).toHaveAttribute('alt', '');
    expect(image).toHaveAttribute('loading', 'lazy');
    expect(image).toHaveAttribute('width', '64');
    expect(image).toHaveAttribute('height', '64');
    expect(within(row).getByText('1970')).toBeInTheDocument();
    expect(within(row).getByText('Male')).toBeInTheDocument();
    expect(within(row).getByText('2')).toBeInTheDocument();
  });

  it('shows the modality on a dark tile for a study without a picture', async () => {
    serveList(ctNoThumb);
    renderList();

    const row = (await screen.findByRole('link', { name: 'CASE-CT' })).closest('tr')!;
    const tile = within(row).getByRole('img', { name: 'CT ABDOMEN' });
    expect(tile).toHaveTextContent('CT');
    expect(row.querySelector('img')).toBeNull();
  });

  it('says there is no study and no AI run for a case that has neither', async () => {
    serveList(noStudy);
    renderList();

    const row = (await screen.findByRole('link', { name: 'CASE-NONE' })).closest('tr')!;
    expect(within(row).getByRole('img', { name: 'No studies yet' })).toBeInTheDocument();
    expect(within(row).getByText('No AI run yet')).toBeInTheDocument();
    expect(row.querySelector('.ant-tag')).toBeNull();
  });

  it.each<[PredictionStatus, string]>([
    ['QUEUED', 'Queued'],
    ['RUNNING', 'Running'],
    ['DONE', 'Done'],
    ['FAILED', 'Failed'],
    ['CANCELLED', 'Cancelled'],
  ])('shows the last AI run as %s with its word and its time', async (status, word) => {
    serveList({ ...withStudy, lastAiRun: { status, at: RUN_AT } });
    renderList();

    const row = (await screen.findByRole('link', { name: 'CASE-A' })).closest('tr')!;
    expect(row.querySelector(`.ant-tag[data-status="${status}"]`)).toHaveTextContent(word);
    expect(within(row).getByText(formatDateTime(RUN_AT, 'en'))).toBeInTheDocument();
  });

  it('writes the status and the empty cells in Vietnamese', async () => {
    await i18n.changeLanguage('vi');
    serveList(withStudy, noStudy);
    renderList();

    const row = (await screen.findByRole('link', { name: 'CASE-A' })).closest('tr')!;
    expect(within(row).getByText('Hoàn tất')).toBeInTheDocument();
    expect(within(rowOf('CASE-NONE')).getByText('Chưa chạy AI')).toBeInTheDocument();
    expect(
      within(rowOf('CASE-NONE')).getByRole('img', { name: 'Chưa có ca chụp' }),
    ).toBeInTheDocument();
  });

  it('opens the case from the code link and from a click on the row', async () => {
    const user = userEvent.setup();
    serveList(withStudy);
    const { router } = renderList();

    const link = await screen.findByRole('link', { name: 'CASE-A' });
    expect(link).toHaveAttribute('href', `/cases/${withStudy.id}`);
    expect(link.closest('tr')!.querySelectorAll('a')).toHaveLength(1);
    await user.click(within(link.closest('tr')!).getByText('1970'));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/cases/${withStudy.id}`));
  });
});

describe('CasesListPage note', () => {
  const noteCopies = () =>
    screen
      .getAllByText(NOTE)
      .filter((el) => !el.closest('[aria-hidden="true"]') && el.closest('.ant-table-tbody'));

  it('sits under the case code between 800 and 1200 px, as the only copy', async () => {
    serveList(withStudy);
    renderList();

    const row = (await screen.findByRole('link', { name: 'CASE-A' })).closest('tr')!;
    expect(noteCopies()).toHaveLength(1);
    expect(noteCopies()[0]!.closest('td')).toBe(within(row).getByRole('link').closest('td'));
  });

  it('has a column of its own from 1200 px', async () => {
    const restore = screenIs('(min-width: 1200px)');
    try {
      serveList(withStudy);
      renderList();

      const row = (await screen.findByRole('link', { name: 'CASE-A' })).closest('tr')!;
      expect(noteCopies()).toHaveLength(1);
      expect(noteCopies()[0]!.closest('td')).not.toBe(within(row).getByRole('link').closest('td'));
      expect(screen.getByRole('columnheader', { name: 'Note' })).toBeInTheDocument();
      expect(noteCopies()[0]).toHaveAttribute('title', NOTE);
    } finally {
      restore();
    }
  });

  it('is a labelled cell of the stacked row at 800 px and below', async () => {
    const restore = screenIs('(max-width: 800px)');
    try {
      serveList(withStudy);
      renderList();

      await screen.findByRole('link', { name: 'CASE-A' });
      expect(noteCopies()).toHaveLength(1);
      expect(noteCopies()[0]!.closest('td')).toHaveAttribute('data-label', 'Note');
    } finally {
      restore();
    }
  });

  it('labels every stacked cell with its column title, and keeps the header row', async () => {
    const restore = screenIs('(max-width: 800px)');
    try {
      serveList(withStudy);
      renderList();

      const row = (await screen.findByRole('link', { name: 'CASE-A' })).closest('tr')!;
      const labels = Array.from(row.querySelectorAll('td[data-label]')).map((td) =>
        td.getAttribute('data-label'),
      );
      expect(labels).toEqual(['Birth year', 'Sex', 'Studies', 'Created', 'Last AI run', 'Note']);
      expect(screen.getAllByRole('columnheader').length).toBeGreaterThanOrEqual(8);
      expect(screen.getByRole('table').closest('.cases-table')).not.toBeNull();
    } finally {
      restore();
    }
  });
});

describe('CasesListPage empty and loading states', () => {
  it('offers a new case only to a role that can create one', async () => {
    serveList();
    renderList();

    expect(await screen.findByText('No cases yet')).toBeInTheDocument();
    const frame = document.querySelector<HTMLElement>('.cases-empty')!;
    expect(within(frame).getByRole('button', { name: /New case/ })).toBeInTheDocument();
    // The header button is left out while the empty state offers the same action.
    expect(screen.getAllByRole('button', { name: /New case/ })).toHaveLength(1);
    expect(screen.getByRole('link', { name: /Try a sample case/ })).toBeInTheDocument();
  });

  it('keeps the new case button out of the empty state of a researcher', async () => {
    server.use(mock.get(`${API}/patients`, () => HttpResponse.json(pageOf())));
    useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));
    renderWithProviders(<CasesListPage />, { route: '/cases', path: '/cases' });

    expect(await screen.findByText('No cases yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New case/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Try a sample case/ })).toBeInTheDocument();
  });

  it('clears a search with no match, resets the page and moves focus to the search box', async () => {
    const user = userEvent.setup();
    serveList();
    const { router } = renderList('/cases?q=zzz&page=3');

    expect(await screen.findByText('No cases match the search')).toBeInTheDocument();
    const frame = document.querySelector<HTMLElement>('.cases-empty')!;
    expect(within(frame).queryByRole('button', { name: /New case/ })).toBeNull();
    expect(screen.getAllByRole('button', { name: /New case/ })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Clear search' }));

    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(screen.getByRole('searchbox')).toHaveFocus();
    expect(screen.getByRole('searchbox')).toHaveValue('');
  });

  it('shows a busy skeleton on the first load', async () => {
    server.use(
      mock.get(`${API}/patients`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json(pageOf(withStudy));
      }),
    );
    renderList();

    const busy = document.querySelector('[aria-busy="true"]');
    expect(busy).not.toBeNull();
    expect(within(busy as HTMLElement).getByRole('status')).toHaveTextContent('Loading…');
    expect(await screen.findByRole('link', { name: 'CASE-A' })).toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });
});

describe('CasesListPage layout', () => {
  it('lays the columns out at fixed widths so a long note cannot widen the code column', async () => {
    serveList({ ...withStudy, note: 'x'.repeat(600) });
    renderList();

    await screen.findByRole('link', { name: 'CASE-A' });
    const wrapper = document.querySelector('.cases-table')!;
    expect(wrapper.querySelector('table')).toHaveStyle({ tableLayout: 'fixed' });
    expect(wrapper).toHaveClass('cases-table--compact');
  });

  it('offers a break after every dash and underscore of a long code without changing its name', async () => {
    const code = 'SAMPLE-CXR-00000045_000';
    serveList({ ...withStudy, code });
    renderList();

    const link = await screen.findByRole('link', { name: code });
    expect(link).toHaveTextContent(code);
    expect(link.innerHTML.replace(/<\/?strong[^>]*>|<span[^>]*>|<\/span>/g, '')).toContain(
      'SAMPLE-<wbr>CXR-<wbr>00000045_<wbr>000',
    );
  });

  it('right-aligns the study count in the table but not in the stacked cards', async () => {
    serveList(withStudy);
    const wide = screenIs('(min-width: 1200px)');
    try {
      const first = renderList();
      expect((await screen.findByText('2', { selector: 'td' })).style.textAlign).toBe('right');
      first.unmount();
    } finally {
      wide();
    }
    const stacked = screenIs('(max-width: 800px)');
    try {
      renderList();
      expect((await screen.findByText('2', { selector: 'td' })).style.textAlign).toBe('');
    } finally {
      stacked();
    }
  });

  it('keeps the full width columns from 1200 px', async () => {
    const restore = screenIs('(min-width: 1200px)');
    try {
      serveList(withStudy);
      renderList();

      await screen.findByRole('link', { name: 'CASE-A' });
      expect(document.querySelector('.cases-table')).not.toHaveClass('cases-table--compact');
    } finally {
      restore();
    }
  });
});

describe('CasesListPage expired pictures', () => {
  it('asks the server for fresh links once, then shows the tile', async () => {
    let calls = 0;
    server.use(
      mock.get(`${API}/patients`, () => {
        calls += 1;
        const thumbnailUrl = `${THUMB}&n=${calls}`;
        return HttpResponse.json(
          pageOf({
            ...withStudy,
            latestStudy: { modality: 'DX', bodyPart: 'CHEST', thumbnailUrl },
          }),
        );
      }),
    );
    renderList();

    const first = (await screen.findByRole('link', { name: 'CASE-A' }))
      .closest('tr')!
      .querySelector('img')!;
    expect(first).toHaveAttribute('src', `${THUMB}&n=1`);
    fireEvent.error(first);

    await waitFor(() => expect(calls).toBe(2));
    const second = await waitFor(() => {
      const img = rowOf('CASE-A').querySelector('img');
      expect(img).toHaveAttribute('src', `${THUMB}&n=2`);
      return img!;
    });
    fireEvent.error(second);

    expect(
      await within(rowOf('CASE-A')).findByRole('img', { name: 'DX CHEST' }),
    ).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(calls).toBe(2);
  });
});

describe('CasesListPage when the user changes while a case is created', () => {
  it('opens no case and shows no message for the next user', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    serveList(patient);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      mock.post(`${API}/patients`, async () => {
        await held;
        return HttpResponse.json({ ...patient, id: 'new-case', code: 'CASE-NEW' }, { status: 201 });
      }),
    );
    const rec = recordRequests();
    const { router } = renderWithProviders(
      <RequireAuth>
        <CasesListPage />
      </RequireAuth>,
      {
        route: '/cases',
        path: '/cases',
        extraRoutes: [{ path: '/', element: <div>The dashboard</div> }],
      },
    );
    await user.click(
      (await screen.findAllByRole('button', { name: /New case/ }))[0] as HTMLElement,
    );
    const dialog = within(await screen.findByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'POST')).toBe(true));

    act(() => useAuthStore.getState().clear());
    await screen.findByText(/^\/login$/);
    await quiet();
    const from = rec.all.length;
    release();
    await quiet();

    expect(screen.getByTestId('location')).toHaveTextContent(/^\/login$/);
    expect(document.querySelector('.ant-message-notice')).toBeNull();
    act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', nextUser)));
    await act(() => router.navigate('/'));
    await quiet();

    expect(screen.getByText('The dashboard')).toBeInTheDocument();
    expect(document.querySelector('.ant-message-notice')).toBeNull();
    expect(rec.since(from)).toEqual([]);
    rec.stop();
  });

  it('opens the case and says so when the same user gets new tokens meanwhile', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    let lists = 0;
    server.use(
      mock.get(`${API}/patients`, () => {
        lists += 1;
        return HttpResponse.json(pageOf(patient));
      }),
    );
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      mock.post(`${API}/patients`, async () => {
        await held;
        return HttpResponse.json({ ...patient, id: 'new-case', code: 'CASE-NEW' }, { status: 201 });
      }),
    );
    renderWithProviders(<CasesListPage />, { route: '/cases', path: '/cases' });
    await user.click(
      (await screen.findAllByRole('button', { name: /New case/ }))[0] as HTMLElement,
    );
    const dialog = within(await screen.findByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Create' }));
    const listsBefore = lists;

    renewTokens(doctor);
    release();

    expect(await screen.findByText('Case CASE-NEW created')).toBeInTheDocument();
    expect(await screen.findByTestId('location')).toHaveTextContent('/cases/new-case');
    await waitFor(() => expect(lists).toBeGreaterThan(listsBefore));
  });
});
