import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useAuthStore } from '@/features/auth/authStore';
import { setLanguage } from '@/i18n';
import { finalReport, report, tokens } from '@/test/fixtures';
import { findModal } from '@/test/modal';
import { windowOf } from '@/test/viewport';
import { API, server } from '@/test/server';
import { hasBlockingWork } from '@/features/auth/unsavedWork';
import {
  gate,
  goToCases,
  logoutButton,
  LONG,
  openApp,
  otherDoctor,
  SAVE_WAIT,
  serveApp,
  settle,
  signedOut,
  STAY,
  TITLE,
  typeImpression,
} from '@/test/leavingApp';

const LEAVE_PAGE = 'Leave anyway';
const BODY =
  'Go back to the draft to try again or copy the text. If you leave this draft now, the latest changes may be lost.';

const onCases = () => screen.queryByText('The cases page');
const messageShown = () =>
  document.querySelector('.ant-message-notice:not(.ant-message-fade-leave)');

describe('Leaving a draft whose save does not work', () => {
  beforeEach(async () => {
    await setLanguage('en');
  });
  afterEach(() => {
    act(() => useAuthStore.getState().clear());
    localStorage.clear();
    sessionStorage.clear();
  });

  describe('every way out', () => {
    it('asks when a link is followed and the save is refused, and keeps the text', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ otherwise: 500 });
      const { router } = openApp();
      const impression = await typeImpression('Not saved.');

      await goToCases(user);

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(screen.getByText(BODY)).toBeInTheDocument();
      expect(onCases()).not.toBeInTheDocument();
      expect(router.state.location.pathname).toMatch(/\/report$/);
      expect(impression).toHaveValue('Not saved.');
      expect(seen.events).toEqual(['PUT']);
      expect(screen.getByRole('button', { name: STAY })).toHaveFocus();
    });

    it('asks at once, with no request, when a conflict is already shown', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ answers: [409] });
      openApp();
      await typeImpression('Out of date.');
      await screen.findByText('This draft was changed elsewhere', undefined, SAVE_WAIT);

      await goToCases(user);

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(seen.events).toEqual(['PUT']);
    });

    it('asks from the account menu', async () => {
      const user = userEvent.setup();
      serveApp({ otherwise: 500 });
      openApp();
      await typeImpression('From the menu.');

      await user.click(screen.getByRole('button', { name: 'Account menu' }));
      await user.click(await screen.findByRole('menuitem', { name: /Change password/ }));

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(screen.queryByText('The password page')).not.toBeInTheDocument();
    });

    describe('from the menu of a phone', () => {
      let win: ReturnType<typeof windowOf>;
      beforeEach(() => {
        win = windowOf(375);
      });
      afterEach(() => win.restore());

      async function chooseCases(user: ReturnType<typeof userEvent.setup>) {
        await user.click(screen.getByRole('button', { name: 'Open menu' }));
        const menu = await screen.findByRole('dialog', { name: 'Main menu' });
        await user.click(within(menu).getByRole('menuitem', { name: /Cases/ }));
      }

      it('asks on an entry; Stay keeps the menu closed, focus on its button', async () => {
        const user = userEvent.setup();
        serveApp({ otherwise: 500 });
        const { router } = openApp();
        const impression = await typeImpression('From the phone menu.');

        await chooseCases(user);

        expect(await screen.findByText(TITLE)).toBeInTheDocument();
        expect(screen.queryByRole('dialog', { name: 'Main menu' })).not.toBeInTheDocument();
        expect(router.state.location.pathname).toMatch(/\/report$/);
        expect(screen.getByRole('button', { name: STAY })).toHaveFocus();

        await user.click(screen.getByRole('button', { name: STAY }));
        expect(impression).toHaveValue('From the phone menu.');
        const open = screen.getByRole('button', { name: 'Open menu' });
        expect(open).toHaveFocus();
        expect(open).toHaveAttribute('aria-expanded', 'false');
      });

      it('goes on after "Leave anyway", with the focus on the menu button', async () => {
        const user = userEvent.setup();
        serveApp({ otherwise: 500 });
        openApp();
        await typeImpression('Leaving from the phone.');

        await chooseCases(user);
        await user.click(await screen.findByRole('button', { name: LEAVE_PAGE }));

        expect(await screen.findByText('The cases page')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open menu' })).toHaveFocus();
      });
    });

    it('asks on the browser Back, and Back to the draft keeps the address', async () => {
      const user = userEvent.setup();
      serveApp({ otherwise: 500 });
      const { router } = openApp({ earlierPage: true });
      const impression = await typeImpression('Back is held.');

      await act(() => router.navigate(-1));
      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: STAY }));

      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());
      expect(router.state.location.pathname).toMatch(/\/report$/);
      expect(impression).toHaveValue('Back is held.');
    });

    it('asks when another version is chosen in the list', async () => {
      const user = userEvent.setup();
      const seen = serveApp({
        otherwise: 500,
        initial: report({ version: 2 }),
        others: [finalReport({ id: 'rep-0', version: 1 })],
      });
      openApp();
      const impression = await typeImpression('Second version.');

      await user.click(await screen.findByRole('button', { name: /Version 1|Signed/ }));

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(screen.getByText(BODY)).toBeInTheDocument();
      expect(impression).toHaveValue('Second version.');
      expect(seen.events).toEqual(['PUT']);
    });

    it('asks when a caption save that was in flight fails', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const image = { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/k1.png' };
      const seen = serveApp({
        initial: report({ keyImages: [image] }),
        otherwise: 500,
        holds: [hold.opened],
      });
      openApp();
      const caption = await screen.findByLabelText('Caption of key image 1');
      await user.clear(caption);
      await user.type(caption, 'New caption{Enter}');
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      await goToCases(user);
      hold.open();

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(onCases()).not.toBeInTheDocument();
    });
  });

  describe('when the save works', () => {
    it('saves first and opens the page afterwards, with no question', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      openApp();
      await typeImpression('Saved, then gone.');

      await goToCases(user);
      await waitFor(() => expect(seen.puts).toHaveLength(1));
      expect(onCases()).not.toBeInTheDocument();
      hold.open();

      expect(await screen.findByText('The cases page')).toBeInTheDocument();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(seen.puts[0]?.body.impression).toBe('Saved, then gone.');
      expect(seen.events).toEqual(['PUT']);
    });

    it('opens the page at once, with no request, when nothing is unsaved', async () => {
      const user = userEvent.setup();
      const seen = serveApp();
      openApp();
      await screen.findByLabelText('Impression');

      await goToCases(user);

      expect(await screen.findByText('The cases page')).toBeInTheDocument();
      expect(seen.events).toEqual([]);
      expect(messageShown()).toBeNull();
    });

    it('shows no sign for a quick save and "Saving…" at the top for a slow one', async () => {
      const user = userEvent.setup();
      const hold = gate();
      serveApp({ holds: [hold.opened] });
      openApp();
      await typeImpression('Slow save.');

      await goToCases(user);
      expect(messageShown()).toBeNull();
      await waitFor(() => expect(messageShown()).not.toBeNull(), { timeout: 2000 });
      expect(messageShown()).toHaveTextContent('Saving…');

      hold.open();
      await screen.findByText('The cases page');
      await waitFor(() => expect(messageShown()).toBeNull());
    });
  });

  describe('the question', () => {
    it(
      'opens after 5 s of a slow save, and the page opens when the save then succeeds',
      async () => {
        const user = userEvent.setup();
        const hold = gate();
        const seen = serveApp({ holds: [hold.opened] });
        openApp();
        await typeImpression('Slow line.');

        await goToCases(user);
        expect(await screen.findByText(TITLE, undefined, { timeout: 8000 })).toBeInTheDocument();
        expect(seen.events).toEqual(['PUT']);
        hold.open();

        expect(await screen.findByText('The cases page')).toBeInTheDocument();
        expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      },
      LONG,
    );

    it(
      'never opens the page for a save that arrives after going back to the draft',
      async () => {
        const user = userEvent.setup();
        const hold = gate();
        serveApp({ holds: [hold.opened] });
        openApp();
        await typeImpression('Late line.');
        await goToCases(user);
        await screen.findByText(TITLE, undefined, { timeout: 8000 });

        await user.click(screen.getByRole('button', { name: STAY }));
        hold.open();
        await settle();

        expect(onCases()).not.toBeInTheDocument();
        expect(screen.getByLabelText('Impression')).toHaveValue('Late line.');
      },
      LONG,
    );

    it('leaves anyway, tries the save once more, and says nothing when that fails', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ otherwise: 500 });
      openApp();
      await typeImpression('Dropped.');
      await goToCases(user);
      await screen.findByText(TITLE);

      await user.click(screen.getByRole('button', { name: LEAVE_PAGE }));

      expect(await screen.findByText('The cases page')).toBeInTheDocument();
      await waitFor(() => expect(seen.puts).toHaveLength(2));
      await settle();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(document.querySelector('.ant-message-notice-error')).toBeNull();
    });
  });

  describe('the later choice wins', () => {
    const versions = () => ({
      initial: report({ version: 2 }),
      others: [finalReport({ id: 'rep-0', version: 1 })],
    });
    const chooseVersion = async (user: ReturnType<typeof userEvent.setup>) =>
      user.click(await screen.findByRole('button', { name: /Version 1|Signed/ }));

    it('opens the link when it follows a chosen version while the save runs', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ ...versions(), holds: [hold.opened] });
      openApp();
      await typeImpression('Version, then link.');

      await chooseVersion(user);
      await waitFor(() => expect(seen.puts).toHaveLength(1));
      await goToCases(user);
      hold.open();

      expect(await screen.findByText('The cases page')).toBeInTheDocument();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });

    it('opens the version when it follows a link, and releases the held link', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ ...versions(), otherwise: 500 });
      const { router } = openApp();
      await typeImpression('Link, then version.');

      await goToCases(user);
      await screen.findByText(TITLE);
      await chooseVersion(user);
      await user.click(screen.getByRole('button', { name: LEAVE_PAGE }));

      expect(await screen.findByText('Signed report, version 1')).toBeInTheDocument();
      expect(onCases()).not.toBeInTheDocument();
      expect(router.state.location.pathname).toMatch(/\/report$/);
      expect(seen.events[0]).toBe('PUT');
    });

    it('releases the held link when going back to the draft after a version was chosen', async () => {
      const user = userEvent.setup();
      serveApp({ ...versions(), otherwise: 500 });
      const { router } = openApp();
      await typeImpression('Held, then released.');

      await goToCases(user);
      await screen.findByText(TITLE);
      await chooseVersion(user);
      await user.click(screen.getByRole('button', { name: STAY }));
      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());

      await act(() => router.navigate('/cases'));
      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(onCases()).not.toBeInTheDocument();
    });
  });

  describe('a caption still being typed', () => {
    const image = { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/k1.png' };

    it('asks on the browser Back when its save is refused', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ initial: report({ keyImages: [image] }), otherwise: 500 });
      const { router } = openApp({ earlierPage: true });
      const caption = await screen.findByLabelText('Caption of key image 1');
      await user.clear(caption);
      await user.type(caption, 'Half a capt');

      const readsBefore = seen.reads;
      await act(() => router.navigate(-1));

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      // The refused change is put back by reading the report again; the field keeps its text.
      await waitFor(() => expect(seen.reads).toBeGreaterThan(readsBefore));
      await settle();
      expect(router.state.location.pathname).toMatch(/\/report$/);
      expect(screen.getByLabelText('Caption of key image 1')).toHaveValue('Half a capt');
    });

    it('is saved before the browser Back opens the earlier page', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ initial: report({ keyImages: [image] }) });
      const { router } = openApp({ earlierPage: true });
      const caption = await screen.findByLabelText('Caption of key image 1');
      await user.clear(caption);
      await user.type(caption, 'Typed, not left');

      await act(() => router.navigate(-1));

      expect(await screen.findByText('The cases page')).toBeInTheDocument();
      expect(seen.puts[0]?.body.keyImages).toEqual([{ id: 'k1', caption: 'Typed, not left' }]);
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });
  });

  describe('the browser Back and Forward', () => {
    it('goes on to the earlier page after "Leave anyway", and Forward returns', async () => {
      const user = userEvent.setup();
      serveApp({ otherwise: 500 });
      const { router } = openApp({ earlierPage: true });
      await typeImpression('Back, leave anyway.');

      await act(() => router.navigate(-1));
      await screen.findByText(TITLE);
      await user.click(screen.getByRole('button', { name: LEAVE_PAGE }));

      expect(await screen.findByText('The cases page')).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/cases');
      await act(() => router.navigate(1));
      await waitFor(() => expect(router.state.location.pathname).toMatch(/\/report$/));
    });

    it('goes on to the earlier page after a save that works, with no question', async () => {
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      const { router } = openApp({ earlierPage: true });
      await typeImpression('Back, saved.');

      await act(() => router.navigate(-1));
      await waitFor(() => expect(seen.puts).toHaveLength(1));
      expect(router.state.location.pathname).toMatch(/\/report$/);
      hold.open();

      expect(await screen.findByText('The cases page')).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/cases');
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });
  });

  describe('discarding and signing', () => {
    describe('after a draft is discarded', () => {
      /** A draft with text the server refused, discarded; the delete is answered. */
      async function discardWithUnsavedText(user: ReturnType<typeof userEvent.setup>) {
        const seen = serveApp({ otherwise: 500 });
        server.use(
          mock.delete(`${API}/reports/:id`, () => {
            seen.events.push('DELETE');
            return new HttpResponse(null, { status: 204 });
          }),
        );
        openApp();
        await typeImpression('Text that is thrown away.');
        await waitFor(() => expect(seen.puts.length).toBeGreaterThan(0), SAVE_WAIT);

        await user.click(screen.getByRole('button', { name: /Discard draft/ }));
        const confirm = await screen.findAllByRole('button', { name: 'Discard draft' });
        await user.click(confirm[confirm.length - 1] as HTMLElement);
        await waitFor(() => expect(screen.queryByLabelText('Impression')).not.toBeInTheDocument());
        return seen;
      }

      it('asks nothing, holds nothing, and lets a link open at once', async () => {
        const user = userEvent.setup();
        await discardWithUnsavedText(user);

        expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
        expect(hasBlockingWork()).toBe(false);
        await goToCases(user);
        expect(await screen.findByText('The cases page')).toBeInTheDocument();
        expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      });

      it('sends no save of the thrown away text to the deleted report', async () => {
        const user = userEvent.setup();
        const seen = await discardWithUnsavedText(user);
        const puts = seen.events.filter((e) => e === 'PUT').length;

        await settle();

        expect(seen.events.at(-1)).toBe('DELETE');
        expect(seen.events.filter((e) => e === 'PUT')).toHaveLength(puts);
      });

      it('lets a log-out right after go out without waiting for a save', async () => {
        const user = userEvent.setup();
        const seen = await discardWithUnsavedText(user);

        await user.click(logoutButton());

        await waitFor(() => expect(seen.events).toContain('logout'));
        expect(seen.events.slice(seen.events.indexOf('DELETE'))).toEqual(['DELETE', 'logout']);
      });
    });

    // The autosave can fire before the confirm under load, so only what follows the DELETE is checked.
    const afterDelete = (events: string[]) => events.slice(events.indexOf('DELETE'));

    describe('a discard that is still being answered', () => {
      async function confirmDiscard(user: ReturnType<typeof userEvent.setup>) {
        await user.click(screen.getByRole('button', { name: /Discard draft/ }));
        const confirm = await screen.findAllByRole('button', { name: 'Discard draft' });
        await user.click(confirm[confirm.length - 1] as HTMLElement);
      }

      it('sends no autosave that falls due while the delete is held', async () => {
        const user = userEvent.setup();
        const hold = gate();
        const seen = serveApp();
        server.use(
          mock.delete(`${API}/reports/:id`, async () => {
            seen.events.push('DELETE');
            await hold.opened;
            return new HttpResponse(null, { status: 204 });
          }),
        );
        openApp();
        try {
          await typeImpression('Typed just before the discard.');
          await confirmDiscard(user);
          await waitFor(() => expect(seen.events).toContain('DELETE'));
          // Longer than the pause before an autosave.
          await new Promise((resolve) => setTimeout(resolve, 1300));
          hold.open();

          await waitFor(() =>
            expect(screen.queryByLabelText('Impression')).not.toBeInTheDocument(),
          );
          await settle();
          expect(afterDelete(seen.events)).toEqual(['DELETE']);
        } finally {
          hold.open();
        }
      });

      for (const status of [500, 409] as const) {
        it(`keeps the draft, its text and the question when the delete is refused with ${status}`, async () => {
          const user = userEvent.setup();
          const seen = serveApp({ otherwise: 500 });
          server.use(
            mock.delete(`${API}/reports/:id`, () => {
              seen.events.push('DELETE');
              return HttpResponse.json({ status }, { status });
            }),
          );
          openApp();
          const impression = await typeImpression('Kept after a refused discard.');
          await confirmDiscard(user);
          await waitFor(() => expect(seen.events).toContain('DELETE'));

          // The kept text is saved again, once, after the refusal.
          await waitFor(
            () => expect(afterDelete(seen.events)).toEqual(['DELETE', 'PUT']),
            SAVE_WAIT,
          );
          expect(screen.getByLabelText('Impression')).toBe(impression);
          expect(impression).toHaveValue('Kept after a refused discard.');
          await settle();
          expect(afterDelete(seen.events)).toEqual(['DELETE', 'PUT']);
          expect(hasBlockingWork()).toBe(true);
          await goToCases(user);
          expect(await screen.findByText(TITLE)).toBeInTheDocument();
          expect(onCases()).not.toBeInTheDocument();
        });
      }
    });

    it('signs a draft with typed text, saving it as part of signing, and asks nothing', async () => {
      const user = userEvent.setup();
      const seen = serveApp();
      server.use(
        mock.post(`${API}/reports/:id/finalize`, () => {
          seen.events.push('finalize');
          return HttpResponse.json(
            report({
              status: 'FINAL',
              rowVersion: 2,
              impression: 'Typed, then signed.',
              signedBy: { id: 'u1', fullName: 'Dr. Demo' },
              signedAt: '2026-11-25T11:00:00Z',
            }),
          );
        }),
      );
      openApp();
      await typeImpression('Typed, then signed.');

      await user.click(screen.getByRole('button', { name: /Sign and finalize/ }));
      const dialog = await findModal('Sign and finalize this report?');
      await user.click(within(dialog).getByRole('button', { name: 'Sign' }));

      expect(await screen.findByText('Signed report, version 1')).toBeInTheDocument();
      expect(seen.puts.at(-1)?.body.impression).toBe('Typed, then signed.');
      // The text reached the server before the signature did.
      expect(seen.events.indexOf('finalize')).toBeGreaterThan(seen.events.lastIndexOf('PUT'));
      expect(seen.events).toContain('finalize');
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(hasBlockingWork()).toBe(false);
    });
  });

  describe('with a log-out', () => {
    it('lets a log-out take over a held page change, with one question', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ otherwise: 500, holds: [hold.opened] });
      openApp();
      await typeImpression('Both.');
      await goToCases(user);
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      await user.click(logoutButton());
      hold.open();

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(screen.queryByText(LEAVE_PAGE)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Log out anyway' })).toBeInTheDocument();
      expect(onCases()).not.toBeInTheDocument();
    });

    it('ignores a link while the log-out question is open', async () => {
      const user = userEvent.setup();
      serveApp({ otherwise: 500 });
      openApp();
      await typeImpression('Question first.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await goToCases(user);
      await settle();

      expect(onCases()).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Log out anyway' })).toBeInTheDocument();
    });

    it('ends on the sign-in page after "Log out anyway", with no second question', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ otherwise: 500 });
      openApp();
      await typeImpression('Out.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await user.click(screen.getByRole('button', { name: 'Log out anyway' }));

      await signedOut(seen);
      expect(screen.queryByRole('button', { name: LEAVE_PAGE })).not.toBeInTheDocument();
    });
  });

  describe('when another user takes over the tab', () => {
    it('drops the page change with no question while the save runs', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      openApp();
      await typeImpression('Mine.');
      await goToCases(user);
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
      hold.open();
      await settle();

      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(onCases()).not.toBeInTheDocument();
      expect(seen.events).toEqual(['PUT']);
    });

    it('closes the question with no message and sends nothing for the new user', async () => {
      const user = userEvent.setup();
      const seen = serveApp({ otherwise: 500 });
      openApp();
      await typeImpression('Mine too.');
      await goToCases(user);
      await screen.findByText(TITLE);

      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));

      await waitFor(() => expect(screen.queryByText(TITLE)).not.toBeInTheDocument());
      await settle();
      expect(seen.events).toEqual(['PUT']);
      expect(document.querySelector('.ant-message-notice-error')).toBeNull();
    });
  });

  describe('when the tab goes on to another user after a sign-out', () => {
    it('shows no sign and asks nothing of the next user after a log-out that waited for its save', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      const { router } = openApp();
      await typeImpression('Mine.');
      await user.click(logoutButton());
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      hold.open();
      await signedOut(seen);
      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
      await act(() => router.navigate('/cases'));
      await settle();

      expect(messageShown()).toBeNull();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      await user.click(logoutButton());
      await signedOut(seen, 2);
      expect(seen.events).toEqual(['PUT', 'logout', 'logout']);
    });

    it('opens no page and sends nothing when the server ends the session during a held page change', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const seen = serveApp({ holds: [hold.opened] });
      openApp();
      await typeImpression('Mine.');
      await goToCases(user);
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      act(() => {
        const { refreshToken, user: signedIn } = useAuthStore.getState();
        useAuthStore.getState().expire({ refreshToken, userId: signedIn?.id ?? null });
      });
      hold.open();
      await settle();
      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
      await settle();

      expect(onCases()).not.toBeInTheDocument();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(seen.events).toEqual(['PUT']);
    });
  });

  it('asks nothing when a forced password change replaces the layout', async () => {
    const seen = serveApp({ otherwise: 500 });
    openApp();
    await typeImpression('Before the change.');

    act(() => useAuthStore.getState().requirePasswordChange());

    expect(await screen.findByText('The password page')).toBeInTheDocument();
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    expect(seen.events.filter((e) => e === 'logout')).toEqual([]);
  });
});
