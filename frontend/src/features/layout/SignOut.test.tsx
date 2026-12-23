import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStoredSession, setUserChangedHandler, useAuthStore } from '@/features/auth/authStore';
import { setLanguage } from '@/i18n';
import { doctor, report, tokens } from '@/test/fixtures';
import {
  gate,
  LEAVE,
  logoutButton,
  logoutFromMenu,
  LONG,
  openApp,
  otherDoctor,
  SAVE_WAIT,
  serveApp,
  settle,
  signedOut,
  STAY,
  storeOtherUsersSession,
  TITLE,
  typeImpression,
} from '@/test/leavingApp';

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

      await signedOut(seen);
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

      await signedOut(seen);
      expect(seen.events).toEqual(['PUT', 'logout']);
      expect(seen.puts[0]?.body.impression).toBe('From the menu.');
    });

    it('keeps no report text in browser storage', async () => {
      const user = userEvent.setup();
      const seen = serveApp();
      openApp();
      await typeImpression('Private words.');

      await user.click(logoutButton());
      await signedOut(seen);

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

      await signedOut(seen);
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

      await signedOut(seen);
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

      await signedOut(seen);
      await settle();
      expect(seen.events).toEqual(['PUT', 'logout']);
    });
  });

  describe('when the draft cannot be saved', () => {
    it('asks, and stays signed in, after a server error', async () => {
      const seen = serveApp({ otherwise: 500 });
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
      const seen = serveApp({ otherwise: 500 });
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
      serveApp({ otherwise: 500 });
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
      const seen = serveApp({ otherwise: 500 });
      openApp();
      await typeImpression('Dropped.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await user.click(screen.getByRole('button', { name: LEAVE }));

      await signedOut(seen);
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

    describe('a caption save that fails', () => {
      const image = { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/k1.png' };
      const everyPutCarriesTheCaption = (seen: { puts: Array<{ body: unknown }> }) => {
        for (const put of seen.puts) {
          expect(put.body).toMatchObject({ keyImages: [{ id: 'k1', caption: 'New caption' }] });
        }
      };

      it('asks when the log-out comes while the refused caption save is in flight', async () => {
        const user = userEvent.setup();
        const hold = gate();
        const seen = serveApp({
          initial: report({ keyImages: [image] }),
          otherwise: 500,
          holds: [hold.opened],
        });
        openApp();
        try {
          const caption = await screen.findByLabelText('Caption of key image 1');
          await user.clear(caption);
          await user.type(caption, 'New caption{Enter}');
          await waitFor(() => expect(seen.puts).toHaveLength(1));

          await user.click(logoutButton());
          await settle();
          hold.open();

          expect(await screen.findByText(TITLE)).toBeInTheDocument();
          expect(seen.events).toEqual(['PUT']);
          await settle();
          expect(seen.events).toEqual(['PUT']);
          everyPutCarriesTheCaption(seen);
          expect(useAuthStore.getState().user).not.toBeNull();
        } finally {
          hold.open();
        }
      });

      it('asks when the log-out comes after the caption save was refused', async () => {
        const user = userEvent.setup();
        const seen = serveApp({ initial: report({ keyImages: [image] }), otherwise: 500 });
        openApp();
        const caption = await screen.findByLabelText('Caption of key image 1');
        await user.clear(caption);
        await user.type(caption, 'New caption{Enter}');
        await waitFor(() => expect(seen.puts).toHaveLength(1));
        await settle();

        await user.click(logoutButton());

        expect(await screen.findByText(TITLE)).toBeInTheDocument();
        expect(seen.events).toEqual(['PUT', 'PUT']);
        await settle();
        expect(seen.events).toEqual(['PUT', 'PUT']);
        everyPutCarriesTheCaption(seen);
        expect(useAuthStore.getState().user).not.toBeNull();
      });
    });

    it('does not spin on the button once the dialog is open', async () => {
      serveApp({ otherwise: 500 });
      openApp();
      await typeImpression('Fails quickly.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await settle();

      expect(logoutButton()).not.toHaveClass('ant-btn-loading');
    });

    it('is an alert dialog, named by its title and described by its text', async () => {
      serveApp({ otherwise: 500 });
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
      serveApp({ otherwise: 500 });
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
      const seen = serveApp({ otherwise: 500 });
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

    it('ignores a link followed while the save runs, and asks after the failure', async () => {
      const hold = gate();
      const seen = serveApp({ otherwise: 500, holds: [hold.opened] });
      const { router } = openApp();
      await typeImpression('Link meanwhile.');
      fireEvent.click(logoutButton());
      await waitFor(() => expect(seen.puts).toHaveLength(1));

      await act(() => router.navigate('/cases'));
      hold.open();

      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      expect(screen.queryByText('The cases page')).not.toBeInTheDocument();
      expect(useAuthStore.getState().user).not.toBeNull();
      expect(seen.events).toEqual(['PUT']);
    });

    it('keeps the question open when another page is opened', async () => {
      const seen = serveApp({ otherwise: 500 });
      const { router } = openApp();
      await typeImpression('Question open.');
      fireEvent.click(logoutButton());
      await screen.findByText(TITLE);

      await act(() => router.navigate('/cases'));
      await settle();

      expect(screen.getByText(TITLE)).toBeInTheDocument();
      expect(screen.queryByText('The cases page')).not.toBeInTheDocument();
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

        await signedOut(seen);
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
    /** The page change is refused once, the doctor leaves anyway: the page's last save is the second one. */
    async function leaveWithLastSave(options: Parameters<typeof serveApp>[0]) {
      const user = userEvent.setup();
      const seen = serveApp(options);
      const view = openApp();
      await typeImpression('Left behind.');
      await act(() => view.router.navigate('/cases'));
      await screen.findByText('Your latest changes to the draft are not saved yet');
      await user.click(screen.getByRole('button', { name: 'Leave anyway' }));
      await screen.findByText('The cases page');
      await waitFor(() => expect(seen.puts).toHaveLength(2));
      return { user, seen };
    }

    it('waits for its last save, and then signs out with no dialog', async () => {
      const hold = gate();
      const { user, seen } = await leaveWithLastSave({
        otherwise: 500,
        holds: [undefined, hold.opened],
      });

      await user.click(logoutButton());
      await settle();
      expect(seen.events).toEqual(['PUT', 'PUT']);
      hold.open();

      await signedOut(seen);
      expect(seen.events).toEqual(['PUT', 'PUT', 'logout']);
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    });

    it('does not make the next user wait for the last save of a page that was left', async () => {
      const hold = gate();
      const { user, seen } = await leaveWithLastSave({
        otherwise: 500,
        holds: [undefined, hold.opened],
      });

      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
      await user.click(logoutButton());

      await signedOut(seen);
      expect(seen.events).toEqual(['PUT', 'PUT', 'logout']);
    });

    it('signs out with no dialog when that last save fails', async () => {
      const { user, seen } = await leaveWithLastSave({ otherwise: 500 });

      await user.click(logoutButton());

      await signedOut(seen);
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
      const seen = serveApp({ otherwise: 500 });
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
