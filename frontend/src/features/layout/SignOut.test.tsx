import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { KeyImageOrderItem, ReportDto, UpdateReportRequest, UserDto } from '@/api/types';
import { AppProviders } from '@/app/AppProviders';
import {
  AUTH_STORAGE_KEY,
  readStoredSession,
  setUserChangedHandler,
  useAuthStore,
} from '@/features/auth/authStore';
import { RequireAuth } from '@/features/auth/RequireAuth';
import ReportPage from '@/features/reports/ReportPage';
import { setLanguage } from '@/i18n';
import { doctor, patient, report, study, tokens } from '@/test/fixtures';
import { createTestQueryClient, LocationProbe } from '@/test/render';
import { API, server } from '@/test/server';
import AppLayout from './AppLayout';

type Answer = 'ok' | 500 | 409;

interface Options {
  /** What each save is answered with, in order; the rest are saved. */
  answers?: Answer[];
  /** Each save waits for its gate, in order, before it is answered. */
  holds?: Array<Promise<void> | undefined>;
  initial?: ReportDto;
}

interface Seen {
  puts: Array<{ body: UpdateReportRequest; auth: string | null }>;
  /** The requests of the draft and the sign-out, in the order they reached the server. */
  events: string[];
}

const TITLE = 'Your latest changes to the draft are not saved yet';
const STAY = 'Back to the draft';
const LEAVE = 'Log out anyway';

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** The report API of the page, and the sign-out. */
function serveApp({ answers = [], holds = [], initial = report() }: Options = {}): Seen {
  let current = initial;
  const seen: Seen = { puts: [], events: [] };
  server.use(
    mock.get(`${API}/studies/${study.id}`, () => HttpResponse.json(study)),
    mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)),
    mock.get(`${API}/studies/${study.id}/reports`, () =>
      HttpResponse.json([
        {
          id: current.id,
          version: current.version,
          status: current.status,
          signedBy: current.signedBy,
          signedAt: current.signedAt,
          updatedAt: current.updatedAt,
        },
      ]),
    ),
    mock.get(`${API}/reports/:id`, () => HttpResponse.json(current)),
    mock.put(`${API}/reports/:id`, async ({ request }) => {
      const body = (await request.json()) as UpdateReportRequest;
      const index = seen.puts.length;
      seen.puts.push({ body, auth: request.headers.get('Authorization') });
      seen.events.push('PUT');
      await holds[index];
      const answer = answers[index] ?? 'ok';
      if (answer !== 'ok') {
        return HttpResponse.json({ status: answer, detail: 'refused' }, { status: answer });
      }
      const { rowVersion, keyImages: items, ...sections } = body;
      const keyImages = items
        ? items.map((item: KeyImageOrderItem, position) => {
            const image = current.keyImages.find((k) => k.id === item.id);
            if (!image) throw new Error(`unknown key image ${item.id}`);
            return { ...image, position, caption: item.caption ?? image.caption };
          })
        : current.keyImages;
      current = { ...current, ...sections, keyImages, rowVersion: rowVersion + 1 };
      return HttpResponse.json(current);
    }),
    mock.post(`${API}/auth/logout`, () => {
      seen.events.push('logout');
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return seen;
}

const otherDoctor: UserDto = {
  ...doctor,
  id: '00000000-0000-4000-8000-0000000000d2',
  username: 'doctor2',
};

/** The app around the report page: the sign-in guard and the layout with both Log out controls. */
function openApp() {
  useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  const router = createMemoryRouter(
    [
      {
        element: (
          <RequireAuth>
            <AppLayout />
          </RequireAuth>
        ),
        children: [
          { path: '/studies/:studyId/report', element: <ReportPage /> },
          { path: '/cases', element: <div>The cases page</div> },
        ],
      },
      { path: '*', element: <LocationProbe /> },
    ],
    { initialEntries: [`/studies/${study.id}/report`] },
  );
  const view = render(
    <AppProviders queryClient={createTestQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router };
}

const logoutButton = () => screen.getByRole('button', { name: 'Log out' });

async function logoutFromMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Account menu' }));
  await user.click(await screen.findByRole('menuitem', { name: /Log out/ }));
}

const signedOut = () => screen.findByText(/^\/login$/);

/** Whatever a late answer would set off has had time to happen. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** Another tab signed in as someone else: storage holds that user, this tab still holds the doctor. */
function storeOtherUsersSession() {
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({
      state: { refreshToken: 'ref-b', user: otherDoctor, pendingRefresh: null },
      version: 1,
    }),
  );
}

const SAVE_WAIT = { timeout: 4000 };
/** The save may run for 5 s before the dialog asks. */
const LONG = 20_000;

async function typeImpression(text: string) {
  const impression = await screen.findByLabelText('Impression');
  fireEvent.change(impression, { target: { value: text } });
  return impression;
}

describe('Log out with a draft open', () => {
  beforeEach(async () => {
    await setLanguage('en');
  });
  afterEach(() => {
    setUserChangedHandler(null);
    act(() => useAuthStore.getState().clear());
    localStorage.clear();
    sessionStorage.clear();
  });

  describe('when the draft can be saved', () => {
    it('saves the text typed a moment ago as the doctor, then signs out (button)', async () => {
      const user = userEvent.setup();
      const seen = serveApp();
      openApp();
      await typeImpression('Quick note.');

      await user.click(logoutButton());

      await signedOut();
      expect(seen.events).toEqual(['PUT', 'logout']);
      expect(seen.puts[0]?.auth).toBe('Bearer acc');
      expect(seen.puts[0]?.body.impression).toBe('Quick note.');
    });

    it('does the same from the account menu', async () => {
      const user = userEvent.setup();
      const seen = serveApp();
      openApp();
      await typeImpression('From the menu.');

      await logoutFromMenu(user);

      await signedOut();
      expect(seen.events).toEqual(['PUT', 'logout']);
      expect(seen.puts[0]?.body.impression).toBe('From the menu.');
    });

    it('keeps no report text in browser storage', async () => {
      const user = userEvent.setup();
      serveApp();
      openApp();
      await typeImpression('Private words.');

      await user.click(logoutButton());
      await signedOut();

      const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
      expect(stored).not.toContain('Private words.');
    });

    it('saves text typed while the first save runs, in the same wait', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      openApp();
      const impression = await typeImpression('First.');
      await waitFor(() => expect(seen.puts).toHaveLength(1), SAVE_WAIT);

      await user.click(logoutButton());
      fireEvent.change(impression, { target: { value: 'First. And more.' } });
      hold.open();

      await signedOut();
      expect(seen.puts).toHaveLength(2);
      expect(seen.puts[1]?.body.impression).toBe('First. And more.');
      expect(seen.events).toEqual(['PUT', 'PUT', 'logout']);
    });

    it('signs out at once, with no request, when nothing is unsaved', async () => {
      const user = userEvent.setup();
      const seen = serveApp();
      openApp();
      await screen.findByLabelText('Impression');

      await user.click(logoutButton());

      await signedOut();
      expect(seen.events).toEqual(['logout']);
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });

    it('sends one save and one sign-out for two clicks', async () => {
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      openApp();
      await typeImpression('Twice.');

      const button = logoutButton();
      fireEvent.click(button);
      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-busy', 'true');
      hold.open();

      await signedOut();
      expect(seen.events).toEqual(['PUT', 'logout']);
    });
  });

  describe('when the draft cannot be saved', () => {
    it('asks, and stays signed in, after a server error', async () => {
      const seen = serveApp({ answers: [500] });
      openApp();
      await typeImpression('Not sent.');

      fireEvent.click(logoutButton());

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(seen.events).toEqual(['PUT']);
      expect(useAuthStore.getState().user).not.toBeNull();
      await waitFor(() => expect(screen.getByRole('button', { name: STAY })).toHaveFocus());
    });

    it('goes back to the draft with the text, and the log-out stays undone', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ answers: [500] });
      openApp();
      const impression = await typeImpression('Keep me.');
      await user.click(logoutButton());
      await screen.findByText(TITLE);

      await user.click(screen.getByRole('button', { name: STAY }));

      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());
      expect(impression).toHaveValue('Keep me.');
      await settle();
      expect(seen.events).toEqual(['PUT']);
      expect(logoutButton()).toHaveFocus();
    });

    it('closes the dialog with Escape, as going back', async () => {
      const user = userEvent.setup();
      serveApp({ answers: [500] });
      openApp();
      await typeImpression('Escape.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await user.keyboard('{Escape}');

      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());
      expect(useAuthStore.getState().user).not.toBeNull();
    });

    it('logs out anyway without sending another save', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ answers: [500] });
      openApp();
      await typeImpression('Dropped.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await user.click(screen.getByRole('button', { name: LEAVE }));

      await signedOut();
      expect(seen.events).toEqual(['PUT', 'logout']);
    });

    it('asks after a conflict as well', async () => {
      const seen = serveApp({ answers: [409] });
      openApp();
      await typeImpression('Out of date.');

      fireEvent.click(logoutButton());

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(seen.events).toEqual(['PUT']);
    });

    it('asks when a caption save that was in flight fails', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const image = { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/k1.png' };
      const seen = serveApp({
        initial: report({ keyImages: [image] }),
        answers: [500],
        holds: [hold.opened],
      });
      openApp();
      const caption = await screen.findByLabelText('Caption of key image 1');
      await user.clear(caption);
      await user.type(caption, 'New caption{Enter}');
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      fireEvent.click(logoutButton());
      hold.open();

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(seen.events).toEqual(['PUT']);
      expect(useAuthStore.getState().user).not.toBeNull();
    });

    it('does not spin on the button once the dialog is open', async () => {
      serveApp({ answers: [500] });
      openApp();
      await typeImpression('Fails quickly.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await settle();

      expect(logoutButton()).not.toHaveClass('ant-btn-loading');
    });

    it('is an alert dialog, named by its title and described by its text', async () => {
      serveApp({ answers: [500] });
      openApp();
      await typeImpression('Announced.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      const dialog = screen.getByRole('alertdialog');
      expect(dialog).toHaveTextContent(TITLE);
      expect(dialog).toHaveAccessibleDescription(
        'Go back to the draft to try again or copy the text. If you log out now, the latest changes may be lost.',
      );
    });

    it('returns the focus to the Log out button when the dialog came from the account menu', async () => {
      const user = userEvent.setup();
      // Opening the menu can take longer than the autosave pause, so the first saves are all refused.
      serveApp({ answers: [500, 500, 500] });
      openApp();
      await typeImpression('From the menu.');
      await logoutFromMenu(user);
      await screen.findByText(TITLE);

      await user.click(screen.getByRole('button', { name: STAY }));

      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());
      expect(logoutButton()).toHaveFocus();
    });

    it('signs nobody out when another tab stored a different user while the save was held', async () => {
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      openApp();
      await typeImpression('Held.');
      fireEvent.click(logoutButton());
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      storeOtherUsersSession();
      hold.open();
      await settle();

      // The tab is handed over to the stored user, as everywhere else.
      expect(userChanged).toHaveBeenCalledTimes(1);
      expect(seen.events).toEqual(['PUT']);
      expect(readStoredSession()?.user?.id).toBe(otherDoctor.id);
      expect(useAuthStore.getState().user?.id).toBe(doctor.id);
    });

    it("does not log out anyway over another tab's user", async () => {
      const user = userEvent.setup();
      const seen = serveApp({ answers: [500] });
      openApp();
      await typeImpression('Dropped.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      const userChanged = vi.fn();
      setUserChangedHandler(userChanged);
      storeOtherUsersSession();
      await user.click(screen.getByRole('button', { name: LEAVE }));
      await settle();

      expect(userChanged).toHaveBeenCalledTimes(1);
      expect(seen.events).toEqual(['PUT']);
      expect(readStoredSession()?.user?.id).toBe(otherDoctor.id);
    });

    it('still signs out when the page is left while the save runs, with no question', async () => {
      const hold = gate();
      const seen = serveApp({ answers: [500], holds: [hold.opened] });
      const { router } = openApp();
      await typeImpression('Left meanwhile.');
      fireEvent.click(logoutButton());
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      await act(() => router.navigate('/cases'));
      hold.open();

      await signedOut();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      // The page's own last save is the second request.
      expect(seen.events).toEqual(['PUT', 'PUT', 'logout']);
    });

    it('closes the question when another page is opened, and stays signed in', async () => {
      const seen = serveApp({ answers: [500] });
      const { router } = openApp();
      await typeImpression('Question open.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await act(() => router.navigate('/cases'));

      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());
      await settle();
      expect(useAuthStore.getState().user).not.toBeNull();
      expect(seen.events.filter((e) => e === 'logout')).toEqual([]);
    });

    it(
      'opens the dialog after 5 s of a slow save, and completes the log-out if it then succeeds',
      async () => {
        const hold = gate();
        const seen = serveApp({ holds: [hold.opened] });
        openApp();
        await typeImpression('Slow line.');

        fireEvent.click(logoutButton());
        expect(await screen.findByText(TITLE, undefined, { timeout: 8000 })).toBeInTheDocument();
        expect(seen.events).toEqual(['PUT']);
        hold.open();

        await signedOut();
        expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
        expect(seen.events).toEqual(['PUT', 'logout']);
      },
      LONG,
    );

    it(
      'does not sign out for a save that arrives after going back to the draft',
      async () => {
        const user = userEvent.setup();
        const hold = gate();
        const seen = serveApp({ holds: [hold.opened] });
        openApp();
        await typeImpression('Late line.');
        fireEvent.click(logoutButton());
        await screen.findByText(TITLE, undefined, { timeout: 8000 });

        await user.click(screen.getByRole('button', { name: STAY }));
        hold.open();
        await waitFor(() => expect(screen.getByTestId('save-state')).toHaveTextContent('saved'), {
          timeout: 4000,
        });
        await settle();

        expect(useAuthStore.getState().user).not.toBeNull();
        expect(seen.events).toEqual(['PUT']);
      },
      LONG,
    );
  });

  describe('when the page was already left', () => {
    it('waits for its last save, and then signs out with no dialog', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      const { router } = openApp();
      await typeImpression('Left behind.');
      await act(() => router.navigate('/cases'));
      await screen.findByText('The cases page');
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      await user.click(logoutButton());
      await settle();
      expect(seen.events).toEqual(['PUT']);
      hold.open();

      await signedOut();
      expect(seen.events).toEqual(['PUT', 'logout']);
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });

    it('does not make the next user wait for the last save of a page that was left', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      const { router } = openApp();
      await typeImpression('Left behind.');
      await act(() => router.navigate('/cases'));
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
      await user.click(logoutButton());

      await signedOut();
      expect(seen.events).toEqual(['PUT', 'logout']);
    });

    it('signs out with no dialog when that last save fails', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ answers: [500] });
      const { router } = openApp();
      await typeImpression('Lost quietly.');
      await act(() => router.navigate('/cases'));
      await screen.findByText('The cases page');
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      await user.click(logoutButton());

      await signedOut();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });
  });

  describe('when another user takes over the tab', () => {
    it('signs nobody out and sends nothing for the new user while the save runs', async () => {
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      openApp();
      const impression = await typeImpression('First.');
      await waitFor(() => expect(seen.puts).toHaveLength(1), SAVE_WAIT);
      fireEvent.change(impression, { target: { value: 'First. More.' } });
      fireEvent.click(logoutButton());

      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
      hold.open();
      await settle();

      expect(useAuthStore.getState().user?.id).toBe(otherDoctor.id);
      expect(seen.events).toEqual(['PUT']);
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });

    it('closes the dialog with no message and signs nobody out', async () => {
      const seen = serveApp({ answers: [500] });
      openApp();
      await typeImpression('Shown to nobody else.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));

      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());
      await settle();
      expect(useAuthStore.getState().user?.id).toBe(otherDoctor.id);
      expect(seen.events).toEqual(['PUT']);
    });
  });
});
