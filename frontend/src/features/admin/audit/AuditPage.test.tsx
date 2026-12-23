import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { useAuthStore } from '@/features/auth/authStore';
import { lastDays } from '@/shared/lib/dateRange';
import { admin, auditEntry, page, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import AuditPage from './AuditPage';

const entries = [
  auditEntry(),
  auditEntry({
    id: 2,
    occurredAt: '2026-11-26T06:00:00Z',
    username: 'doctor',
    action: 'LOGIN_FAILED',
    entityType: null,
    entityId: null,
    outcome: 'FAILURE',
    detail: { reason: 'locked' },
  }),
];

function auditBackend() {
  const lists: URLSearchParams[] = [];
  const actions: URLSearchParams[] = [];
  server.use(
    mock.get(`${API}/admin/audit`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      lists.push(params);
      return HttpResponse.json(
        page(entries, { totalElements: 120, size: Number(params.get('size')) }),
      );
    }),
    mock.get(`${API}/admin/audit/actions`, ({ request }) => {
      actions.push(new URL(request.url).searchParams);
      return HttpResponse.json(['LOGIN', 'LOGIN_FAILED', 'USER_LOCKED']);
    }),
  );
  return { lists, actions };
}

function renderAudit(route = '/admin/audit') {
  useAuthStore.getState().setSession(tokens('acc', 'ref', admin));
  return renderWithProviders(<AuditPage />, { route, path: '/admin/audit' });
}

async function rowOf(action: string): Promise<HTMLElement> {
  const tag = await screen.findByText(action, { selector: '.ant-tag' });
  return tag.closest('tr') as HTMLElement;
}

describe('AuditPage', () => {
  it('shows the last 7 days by default, newest first as served, 50 per page', async () => {
    const { lists } = auditBackend();
    renderAudit();

    const locked = await rowOf('USER_LOCKED');
    expect(within(locked).getByText('admin')).toBeInTheDocument();
    expect(within(locked).getByText('Success')).toBeInTheDocument();
    expect(within(locked).getByText('203.0.113.7')).toBeInTheDocument();
    const failed = await rowOf('LOGIN_FAILED');
    expect(within(failed).getByText('Failure')).toBeInTheDocument();

    const first = lists[0];
    expect(first?.get('from')).toBe(lastDays(7).from);
    expect(first?.get('to')).toBe(lastDays(7).to);
    expect(first?.get('page')).toBe('0');
    expect(first?.get('size')).toBe('50');
    expect(first?.has('action')).toBe(false);
    expect(screen.getByText('120 entries')).toBeInTheDocument();
  });

  it('expands a row to show its JSON detail and user agent', async () => {
    const user = userEvent.setup();
    auditBackend();
    renderAudit();
    const row = await rowOf('USER_LOCKED');

    await user.click(within(row).getByRole('button', { name: /expand row/i }));
    const detail = await screen.findByTestId('audit-detail');
    expect(detail.textContent).toBe(
      JSON.stringify({ reason: 'left the team', roles: ['DOCTOR'] }, null, 2),
    );
    expect(screen.getByText('Mozilla/5.0 (test)')).toBeInTheDocument();
  });

  describe('a worker settings change', () => {
    function settingsBackend(detail: unknown) {
      server.use(
        mock.get(`${API}/admin/audit`, () =>
          HttpResponse.json(
            page(
              [
                auditEntry({
                  id: 7,
                  action: 'WORKER_SETTINGS_CHANGED',
                  entityType: 'WORKER_QUEUE',
                  entityId: 'AI',
                  detail,
                }),
              ],
              { totalElements: 1, size: 50 },
            ),
          ),
        ),
        mock.get(`${API}/admin/audit/actions`, () =>
          HttpResponse.json(['WORKER_SETTINGS_CHANGED']),
        ),
      );
    }

    async function expand() {
      const user = userEvent.setup();
      renderAudit();
      const row = await rowOf('Worker settings changed');
      await user.click(within(row).getByRole('button', { name: /expand row/i }));
    }

    it('lists each field with a label and readable values above the raw JSON', async () => {
      settingsBackend({
        paused: { from: false, to: true },
        minFreeMemoryBytes: { from: null, to: 6442450944 },
      });
      await expand();

      const changes = await screen.findByTestId('audit-changes');
      expect(
        within(changes).getByText('Minimum free memory for CT jobs: Off → 6 GB'),
      ).toBeInTheDocument();
      expect(within(changes).getByText('Paused: No → Yes')).toBeInTheDocument();
      expect(screen.getByTestId('audit-detail')).toBeInTheDocument();
    });

    it('shows a threads change, with an empty value as All cores', async () => {
      settingsBackend({ threads: { from: null, to: 2 } });
      await expand();

      expect(
        within(await screen.findByTestId('audit-changes')).getByText(
          'Threads per job: All cores → 2',
        ),
      ).toBeInTheDocument();
    });

    it('shows a threads change back to all cores', async () => {
      settingsBackend({ threads: { from: 2, to: null } });
      await expand();

      expect(
        within(await screen.findByTestId('audit-changes')).getByText(
          'Threads per job: 2 → All cores',
        ),
      ).toBeInTheDocument();
    });

    it('lists threads and memory of one save as two lines', async () => {
      settingsBackend({
        threads: { from: null, to: 2 },
        minFreeMemoryBytes: { from: null, to: 6442450944 },
      });
      await expand();

      const changes = await screen.findByTestId('audit-changes');
      expect(within(changes).getAllByRole('listitem')).toHaveLength(2);
      expect(within(changes).getByText('Threads per job: All cores → 2')).toBeInTheDocument();
    });

    it('shows a value going back to off', async () => {
      settingsBackend({ minFreeMemoryBytes: { from: 536870912, to: null } });
      await expand();

      expect(
        within(await screen.findByTestId('audit-changes')).getByText(
          'Minimum free memory for CT jobs: 0.5 GB → Off',
        ),
      ).toBeInTheDocument();
    });

    it('falls back to the raw JSON for a field it does not know', async () => {
      settingsBackend({ colour: { from: null, to: 4 } });
      await expand();

      expect(await screen.findByTestId('audit-detail')).toBeInTheDocument();
      expect(screen.queryByTestId('audit-changes')).not.toBeInTheDocument();
    });

    it('adds nothing for another action', async () => {
      const user = userEvent.setup();
      auditBackend();
      renderAudit();
      const row = await rowOf('USER_LOCKED');
      await user.click(within(row).getByRole('button', { name: /expand row/i }));
      await screen.findByTestId('audit-detail');
      expect(screen.queryByTestId('audit-changes')).not.toBeInTheDocument();
    });
  });

  it('fills the action dropdown with the actions of the period and filters by it', async () => {
    const user = userEvent.setup();
    const { lists, actions } = auditBackend();
    const { router } = renderAudit();
    await rowOf('USER_LOCKED');
    await waitFor(() => expect(actions.length).toBeGreaterThan(0));
    expect(actions[0]?.get('from')).toBe(lastDays(7).from);

    await user.click(screen.getByRole('combobox', { name: 'Action' }));
    await user.click(await screen.findByTitle('LOGIN_FAILED'));
    await user.type(screen.getByLabelText('Username'), ' doctor ');
    await user.click(screen.getByRole('combobox', { name: 'Outcome' }));
    await user.click(await screen.findByTitle('Failure'));
    await user.type(screen.getByRole('combobox', { name: 'Entity type' }), 'USER');
    await user.type(screen.getByLabelText('Entity id'), '42');
    await user.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => expect(lists.at(-1)?.get('action')).toBe('LOGIN_FAILED'));
    const last = lists.at(-1);
    expect(last?.get('username')).toBe('doctor');
    expect(last?.get('outcome')).toBe('FAILURE');
    expect(last?.get('entityType')).toBe('USER');
    expect(last?.get('entityId')).toBe('42');
    expect(router.state.location.search).toContain('action=LOGIN_FAILED');
  });

  it('pages through the server and keeps the page in the address', async () => {
    const user = userEvent.setup();
    const { lists } = auditBackend();
    const { router } = renderAudit();
    await rowOf('USER_LOCKED');

    await user.click(screen.getByRole('button', { name: 'Page 2' }));
    await waitFor(() => expect(lists.at(-1)?.get('page')).toBe('1'));
    expect(router.state.location.search).toBe('?page=2');
  });

  it('reads a custom period of up to 93 days from the address', async () => {
    const { lists } = auditBackend();
    renderAudit('/admin/audit?from=2026-08-26&to=2026-11-26');
    await rowOf('USER_LOCKED');
    expect(lists[0]?.get('from')).toBe('2026-08-26');
    expect(screen.queryByText(/is not valid/)).not.toBeInTheDocument();
  });

  it('refuses a period over 93 days from the address and shows the last 7 days', async () => {
    const { lists } = auditBackend();
    renderAudit('/admin/audit?from=2026-08-25&to=2026-11-26');

    expect(
      await screen.findByText('The period in the address is not valid; the last 7 days are shown.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(lists[0]?.get('from')).toBe(lastDays(7).from));
  });

  it('resets every filter', async () => {
    const user = userEvent.setup();
    auditBackend();
    const { router } = renderAudit('/admin/audit?action=LOGIN&outcome=FAILURE');
    await rowOf('USER_LOCKED');

    await user.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(router.state.location.search).toBe(''));
  });

  it('exports the applied filters as CSV through the authenticated client', async () => {
    const user = userEvent.setup();
    auditBackend();
    let exported = null as URLSearchParams | null;
    let auth = null as string | null;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      mock.get(`${API}/admin/audit/export.csv`, async ({ request }) => {
        exported = new URL(request.url).searchParams;
        auth = request.headers.get('Authorization');
        await gate;
        return new HttpResponse('﻿id,action\n1,USER_LOCKED\n', {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="audit.csv"',
          },
        });
      }),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderAudit('/admin/audit?action=USER_LOCKED');
    await rowOf('USER_LOCKED');

    const button = screen.getByRole('button', { name: 'Export CSV' });
    await user.click(button);
    await waitFor(() => expect(exported).not.toBeNull());
    expect(button.className).toContain('ant-btn-loading');
    release();

    expect(await screen.findByText('CSV saved as audit.csv')).toBeInTheDocument();
    expect(exported?.get('action')).toBe('USER_LOCKED');
    expect(exported?.get('from')).toBe(lastDays(7).from);
    expect(auth).toBe('Bearer acc');
    expect(click).toHaveBeenCalledTimes(1);
    const anchor = click.mock.contexts[0] as HTMLAnchorElement;
    expect(anchor.download).toBe('audit.csv');
    expect(anchor.href).toMatch(/^blob:/);
  });

  it('names the file after the period when the server sends no name, and reports failures', async () => {
    const user = userEvent.setup();
    auditBackend();
    let fail = false;
    server.use(
      mock.get(`${API}/admin/audit/export.csv`, () =>
        fail
          ? HttpResponse.json({ status: 422, detail: 'More than 100000 rows' }, { status: 422 })
          : new HttpResponse('id\n', { headers: { 'Content-Type': 'text/csv' } }),
      ),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderAudit();
    await rowOf('USER_LOCKED');

    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    const { from, to } = lastDays(7);
    expect(await screen.findByText(`CSV saved as audit-${from}-${to}.csv`)).toBeInTheDocument();
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe(`audit-${from}-${to}.csv`);

    fail = true;
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(
      await screen.findByText(`Export failed: ${i18n.t('errors.rejected', { status: 422 })}`),
    ).toBeInTheDocument();
    expect(screen.getByText('More than 100000 rows')).toHaveAttribute('lang', 'en');
    expect(click).toHaveBeenCalledTimes(1);
  });

  describe('when the user of the tab changes during the export', () => {
    const otherAdmin = { ...admin, id: '00000000-0000-4000-8000-0000000000a2', username: 'admin2' };

    /** Clicks Export CSV while the server holds the answer: `fails` makes it a refusal. */
    async function exportHeld(fails = false) {
      const user = userEvent.setup();
      auditBackend();
      const seen = { asked: 0, answered: 0 };
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        mock.get(`${API}/admin/audit/export.csv`, async () => {
          seen.asked += 1;
          await gate;
          seen.answered += 1;
          return fails
            ? HttpResponse.json({ status: 422, detail: 'More than 100000 rows' }, { status: 422 })
            : new HttpResponse('id\n', { headers: { 'Content-Type': 'text/csv' } });
        }),
      );
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      renderAudit();
      await rowOf('USER_LOCKED');
      const button = screen.getByRole('button', { name: 'Export CSV' });
      await user.click(button);
      await waitFor(() => expect(button).toHaveClass('ant-btn-loading'));
      await waitFor(() => expect(seen.asked).toBe(1));
      return { seen, release, click, button };
    }

    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 300)));

    it.each([
      ['an answer', false],
      ['a refusal', true],
    ])(
      'saves no file and shows no message for %s when another user signs in',
      async (_what, fails) => {
        const { seen, release, click } = await exportHeld(fails);

        act(() => useAuthStore.getState().setSession(tokens('b', 'b-ref', otherAdmin)));
        release();
        await waitFor(() => expect(seen.answered).toBe(1));
        await settle();

        expect(click).not.toHaveBeenCalled();
        expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
      },
    );

    it('saves nothing and shows nothing once the user signed out', async () => {
      const { seen, release, click } = await exportHeld();

      act(() => useAuthStore.getState().clear());
      release();
      await waitFor(() => expect(seen.answered).toBe(1));
      await settle();

      expect(click).not.toHaveBeenCalled();
      expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
    });

    it('still saves the file when the same user gets new tokens', async () => {
      const { release, click } = await exportHeld();

      act(() => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2', admin)));
      release();

      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    });
  });

  it('shows a load error', async () => {
    auditBackend();
    server.use(
      mock.get(`${API}/admin/audit`, () =>
        HttpResponse.json({ status: 400, detail: 'Range longer than 93 days' }, { status: 400 }),
      ),
    );
    renderAudit();
    expect(await screen.findByText('Range longer than 93 days')).toBeInTheDocument();
  });
});

describe('AuditPage period and the server time zone', () => {
  // 17:22 UTC on 1 December: still the 1st for a browser in UTC or Honolulu, already the 2nd in Vietnam.
  const NOW = new Date('2026-12-01T17:22:00Z');

  it.each([
    ['Asia/Ho_Chi_Minh', '2026-11-26', '2026-12-02'],
    ['Pacific/Honolulu', '2026-11-25', '2026-12-01'],
  ])('ends the default period on today in the server zone %s', async (zone, from, to) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      server.use(mock.get(`${API}/settings`, () => HttpResponse.json({ zone })));
      const { lists } = auditBackend();
      renderAudit();

      await waitFor(() => expect(lists.length).toBeGreaterThan(0));
      // Never asked with the browser's own date first.
      expect(lists.map((p) => [p.get('from'), p.get('to')])).toEqual(lists.map(() => [from, to]));
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a throttled sign-in', () => {
    function throttledBackend(detail: unknown) {
      server.use(
        mock.get(`${API}/admin/audit`, () =>
          HttpResponse.json(
            page(
              [
                auditEntry({
                  id: 9,
                  action: 'LOGIN_THROTTLED',
                  entityType: 'USER',
                  outcome: 'FAILURE',
                  detail,
                }),
              ],
              { totalElements: 1, size: 50 },
            ),
          ),
        ),
        mock.get(`${API}/admin/audit/actions`, () => HttpResponse.json(['LOGIN_THROTTLED'])),
      );
    }

    async function expandRow(label: string) {
      const user = userEvent.setup();
      renderAudit();
      const row = await rowOf(label);
      expect(within(row).queryByText('LOGIN_THROTTLED')).not.toBeInTheDocument();
      // The expand button's name follows the UI language, so find it by its class.
      await user.click(row.querySelector('.ant-table-row-expand-icon') as HTMLElement);
    }

    it.each([
      ['ACCOUNT_ADDRESS', 'Account from one address'],
      ['ADDRESS', 'One address, many accounts'],
      ['ACCOUNT', 'Account from many addresses'],
      ['PASSWORD_CHANGE', 'Password change'],
    ])('labels the action and the scope %s', async (scope, text) => {
      throttledBackend({ scope, failures: 5, blockSeconds: 900 });
      await expandRow('Sign-in throttled');

      const scopeRow = await screen.findByTestId('audit-scope');
      expect(scopeRow).toHaveTextContent(text);
      expect(scopeRow.closest('tr')).toHaveTextContent('Scope');
      expect(screen.getByTestId('audit-detail')).toBeInTheDocument();
    });

    it('shows the code of a scope it does not know', async () => {
      throttledBackend({ scope: 'SOMETHING_ELSE', failures: 5, blockSeconds: 900 });
      await expandRow('Sign-in throttled');

      expect(await screen.findByTestId('audit-scope')).toHaveTextContent('SOMETHING_ELSE');
    });

    it('reads a detail that arrives as a JSON string', async () => {
      throttledBackend(JSON.stringify({ scope: 'ADDRESS', failures: 20, blockSeconds: 900 }));
      await expandRow('Sign-in throttled');

      expect(await screen.findByTestId('audit-scope')).toHaveTextContent(
        'One address, many accounts',
      );
    });

    it('writes the labels in Vietnamese', async () => {
      throttledBackend({ scope: 'ACCOUNT_ADDRESS', failures: 5, blockSeconds: 900 });
      await i18n.changeLanguage('vi');
      try {
        await expandRow('Đăng nhập bị tạm chặn');
        const scopeRow = await screen.findByTestId('audit-scope');
        expect(scopeRow).toHaveTextContent('Tài khoản từ một địa chỉ');
        expect(scopeRow.closest('tr')).toHaveTextContent('Phạm vi');
      } finally {
        await i18n.changeLanguage('en');
      }
    });
  });

  it('shows a readable label for a worker settings change, and the code of an unknown action', async () => {
    const user = userEvent.setup();
    server.use(
      mock.get(`${API}/admin/audit`, () =>
        HttpResponse.json(
          page(
            [
              auditEntry({
                id: 7,
                action: 'WORKER_SETTINGS_CHANGED',
                entityType: 'WORKER_QUEUE',
                entityId: 'AI',
                detail: { paused: { from: false, to: true } },
              }),
              auditEntry({ id: 8, action: 'SOMETHING_NEW' }),
            ],
            { totalElements: 2, size: 50 },
          ),
        ),
      ),
      mock.get(`${API}/admin/audit/actions`, () =>
        HttpResponse.json(['SOMETHING_NEW', 'WORKER_SETTINGS_CHANGED']),
      ),
    );
    renderAudit();

    const row = await rowOf('Worker settings changed');
    expect(within(row).queryByText('WORKER_SETTINGS_CHANGED')).not.toBeInTheDocument();
    expect(await rowOf('SOMETHING_NEW')).toBeInTheDocument();

    // The action filter offers the same label.
    await user.click(screen.getByRole('combobox', { name: 'Action' }));
    expect(
      await screen.findByText('Worker settings changed', {
        selector: '.ant-select-item-option-content',
      }),
    ).toBeInTheDocument();
  });
});
