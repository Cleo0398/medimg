import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { theme } from 'antd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppProviders } from '@/app/AppProviders';
import { createTestQueryClient } from '@/test/render';
import { createMemoryRouter, Link, RouterProvider, useLocation } from 'react-router';
import { useAuthStore } from '@/features/auth/authStore';
import { admin, doctor, researcher, technician, tokens } from '@/test/fixtures';
import { windowOf } from '@/test/viewport';
import { renderWithProviders } from '@/test/render';
import AppLayout from './AppLayout';
import { useWorkspaceStore } from './workspaceStore';

/** Records the path and the container colour of every render, to catch a frame in the wrong theme. */
function makeProbe(seen: Array<[string, string]>) {
  return function Probe({ to }: { to?: string }) {
    const { pathname } = useLocation();
    const { token } = theme.useToken();
    seen.push([pathname, token.colorBgContainer]);
    return (
      <div data-testid="probe" data-bg={token.colorBgContainer}>
        <span data-testid="path">{pathname}</span>
        {to && <Link to={to}>go</Link>}
      </div>
    );
  };
}

const DARK_BG = '#0d1620';
const LIGHT_BG = '#ffffff';

function renderRoutes(route: string, seen: Array<[string, string]> = []) {
  const Probe = makeProbe(seen);
  const router = createMemoryRouter(
    [
      {
        element: <AppLayout />,
        children: [
          { path: 'studies/:studyId', element: <Probe to="/cases" /> },
          { path: 'cases', element: <Probe to="/studies/s1" /> },
          { path: '*', element: <Probe /> },
        ],
      },
    ],
    { initialEntries: [route] },
  );
  const result = render(
    <AppProviders queryClient={createTestQueryClient()}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...result, router };
}

function sider() {
  const el = document.querySelector('.ant-layout-sider');
  if (!el) throw new Error('no sider');
  return el;
}

describe('AppLayout viewer workspace', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });

  it('is dark on the viewer route and light elsewhere', async () => {
    const user = userEvent.setup();
    renderRoutes('/studies/s1');

    expect(screen.getByTestId('probe')).toHaveAttribute('data-bg', DARK_BG);
    expect(document.querySelector('.app-main--viewer')).toBeInTheDocument();
    // The header sits inside the dark layout.
    expect(document.querySelector('.app-header')?.closest('.app-main--viewer')).not.toBeNull();

    await user.click(screen.getByRole('link', { name: 'go' }));
    expect(screen.getByTestId('probe')).toHaveAttribute('data-bg', LIGHT_BG);
    expect(document.querySelector('.app-main--viewer')).not.toBeInTheDocument();
  });

  it('never renders the cases page in the dark theme when leaving the viewer', async () => {
    const user = userEvent.setup();
    const seen: Array<[string, string]> = [];
    renderRoutes('/studies/s1', seen);

    await user.click(screen.getByRole('link', { name: 'go' }));

    expect(seen.some(([path]) => path === '/cases')).toBe(true);
    expect(seen.filter(([path, bg]) => path === '/cases' && bg === DARK_BG)).toEqual([]);
  });

  it('folds the navigation on the viewer, opens it from its trigger and folds it again after a visit elsewhere', async () => {
    const user = userEvent.setup();
    renderRoutes('/studies/s1');

    expect(sider()).toHaveClass('ant-layout-sider-collapsed');
    const expand = screen.getByRole('button', { name: 'Expand menu' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');

    await user.click(expand);
    expect(sider()).not.toHaveClass('ant-layout-sider-collapsed');
    const collapse = screen.getByRole('button', { name: 'Collapse menu' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');

    // Outside the viewer the navigation is open and has no trigger.
    await user.click(screen.getByRole('link', { name: 'go' }));
    expect(sider()).not.toHaveClass('ant-layout-sider-collapsed');
    expect(
      screen.queryByRole('button', { name: /(Expand|Collapse) menu/ }),
    ).not.toBeInTheDocument();

    // Back on the viewer it is folded again: the open state was reset.
    await user.click(screen.getByRole('link', { name: 'go' }));
    expect(sider()).toHaveClass('ant-layout-sider-collapsed');
    expect(screen.getByRole('button', { name: 'Expand menu' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('keeps the navigation open on a page that is not the viewer', () => {
    renderRoutes('/cases');

    expect(sider()).not.toHaveClass('ant-layout-sider-collapsed');
    expect(
      screen.queryByRole('button', { name: /(Expand|Collapse) menu/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('probe')).toHaveAttribute('data-bg', LIGHT_BG);
  });

  it('names a folded item in a tooltip', async () => {
    const user = userEvent.setup();
    renderRoutes('/studies/s1');

    const [, cases] = screen.getAllByRole('menuitem');
    if (!cases) throw new Error('no menu item');
    await user.hover(cases);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Cases');
  });
});

describe('AppLayout', () => {
  it("keeps the user's name in the account button", () => {
    // A guard: narrow screens cut the name with an ellipsis, they never hide it.
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    renderWithProviders(<AppLayout />, { route: '/cases' });

    const account = screen.getByRole('button', { name: 'Account menu' });
    const name = within(account).getByText('Dr. Demo');
    expect(name).toHaveClass('app-header__user');
    // The narrow rules that let the name shrink hang on this class.
    expect(account.closest('.app-header__actions')).toBeInTheDocument();
  });

  it('publishes the header height on the document while the layout is shown', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const root = document.documentElement;
    const { unmount } = renderWithProviders(<AppLayout />, { route: '/cases' });
    // jsdom has no layout, so the measured height is 0.
    expect(root.style.getPropertyValue('--header-h')).toBe('0px');

    unmount();
    expect(root.style.getPropertyValue('--header-h')).toBe('');
  });

  it('shows every section to a doctor, with the dashboard first', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    renderWithProviders(<AppLayout />, { route: '/cases' });

    const items = screen.getAllByRole('menuitem').map((i) => i.textContent);
    expect(items).toEqual(['Dashboard', 'Cases', 'Sample cases', 'Upload']);
    expect(screen.getByRole('link', { name: 'MedImg' })).toHaveAttribute('href', '/dashboard');
  });

  it('marks the current page for a screen reader, and only that page', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    renderWithProviders(<AppLayout />, { route: '/cases' });

    const current = screen
      .getAllByRole('menuitem')
      .filter((item) => item.getAttribute('aria-current') === 'page');
    expect(current.map((item) => item.textContent)).toEqual(['Cases']);
  });

  it('marks no page as current outside the navigation', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    renderWithProviders(<AppLayout />, { route: '/about' });

    for (const item of screen.getAllByRole('menuitem')) {
      expect(item).not.toHaveAttribute('aria-current');
    }
  });

  it('hides upload from a read-only researcher but keeps the sample cases', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));
    renderWithProviders(<AppLayout />, { route: '/cases' });

    expect(screen.getByRole('menuitem', { name: /Cases/ })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Upload/ })).not.toBeInTheDocument();
    // Sample cases are for every role.
    expect(screen.getByRole('menuitem', { name: /Sample cases/ })).toBeInTheDocument();
    expect(screen.getByText('Researcher')).toBeInTheDocument();
  });

  it('shows the Administration group to admins only', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', admin));
    renderWithProviders(<AppLayout />, { route: '/admin/audit' });

    expect(screen.getByText('Administration')).toBeInTheDocument();
    for (const name of [/Users/, /AI models/, /Audit log/]) {
      expect(screen.getByRole('menuitem', { name })).toBeInTheDocument();
    }
    // The current section is selected.
    expect(screen.getByRole('menuitem', { name: /Audit log/ }).className).toContain('selected');
  });

  it.each([doctor, technician, researcher])('hides Administration from $username', (user) => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', user));
    renderWithProviders(<AppLayout />, { route: '/dashboard' });

    expect(screen.queryByText('Administration')).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Users/ })).not.toBeInTheDocument();
  });

  it('offers no navigation while a temporary password must be changed', () => {
    useAuthStore
      .getState()
      .setSession(tokens('acc', 'ref', { ...admin, passwordChangeRequired: true }));
    renderWithProviders(<AppLayout />, { route: '/account/password' });

    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
    // Logging out stays possible.
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
  });

  it('shows the full name as the first, unselectable line of the account menu', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const user = userEvent.setup();
    renderWithProviders(<AppLayout />, { route: '/cases' });

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await screen.findByText('Change password');
    const menu = within(document.querySelector('.ant-dropdown') as HTMLElement);
    const items = menu.getAllByRole('menuitem');
    expect(items[0]).toHaveTextContent('Dr. Demo');
    expect(items[0]).toHaveAttribute('aria-disabled', 'true');
    expect(items.slice(1).map((i) => i.getAttribute('aria-disabled'))).not.toContain('true');
  });

  it('describes the account button with the full name, which stays its own name', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    renderWithProviders(<AppLayout />, { route: '/cases' });

    const account = screen.getByRole('button', { name: 'Account menu' });
    expect(account).toHaveAccessibleDescription('Dr. Demo');
  });

  it('opens the password page from the account menu', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    renderWithProviders(<AppLayout />, { route: '/cases' });

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await user.click(await screen.findByText('Change password'));
    expect(await screen.findByTestId('location')).toHaveTextContent('/account/password');
  });

  it('lists About between Change password and Log out, and opens it in the same tab', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    renderWithProviders(<AppLayout />, { route: '/cases' });

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await screen.findByText('Log out', { selector: '.ant-dropdown *' });
    const menu = within(document.querySelector('.ant-dropdown') as HTMLElement);
    const items = menu.getAllByRole('menuitem').map((i) => i.textContent);
    expect(items).toEqual(['Dr. Demo', 'Change password', 'About', 'Log out']);

    await user.click(menu.getByText('About'));
    expect(await screen.findByTestId('location')).toHaveTextContent('/about');
  });
});

describe('AppLayout on a narrow window', () => {
  let win: ReturnType<typeof windowOf>;
  const open = () => screen.getByRole('button', { name: 'Open menu' });
  const drawer = () => screen.getByRole('dialog', { name: 'Main menu' });
  const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    useWorkspaceStore.getState().resetWorkspace();
  });
  afterEach(() => win.restore());

  describe('the button', () => {
    it.each([375, 991])('has no side column and one closed menu button at %i px', (width) => {
      win = windowOf(width);
      renderRoutes('/cases');

      expect(document.querySelector('.ant-layout-sider')).not.toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Open menu' })).toHaveLength(1);
      expect(open()).toHaveAttribute('aria-expanded', 'false');
      expect(open()).not.toHaveAttribute('aria-controls');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('is the first control of the header', () => {
      win = windowOf(375);
      renderRoutes('/cases');

      const header = document.querySelector('.app-header');
      expect(header?.querySelector('button')).toBe(open());
    });

    it.each([992, 1280])('gives a side column and no menu button at %i px', (width) => {
      win = windowOf(width);
      renderRoutes('/cases');

      expect(sider()).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Open menu' })).not.toBeInTheDocument();
      for (const text of ['Open menu', 'Close menu', 'Main menu']) {
        expect(document.body.innerHTML).not.toContain(text);
      }
    });

    it('is not offered while a temporary password must be changed', () => {
      win = windowOf(375);
      useAuthStore
        .getState()
        .setSession(tokens('acc', 'ref', { ...admin, passwordChangeRequired: true }));
      renderRoutes('/account/password');

      expect(screen.queryByRole('button', { name: 'Open menu' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
    });

    it('never paints the side column on a phone', () => {
      win = windowOf(375);
      const added: string[] = [];
      const collect = (records: MutationRecord[]) => {
        for (const record of records) {
          record.addedNodes.forEach((node) => {
            if (!(node instanceof Element)) return;
            if (node.matches('.ant-layout-sider') || node.querySelector('.ant-layout-sider')) {
              added.push(node.className);
            }
          });
        }
      };
      const observer = new MutationObserver(collect);
      observer.observe(document.body, { childList: true, subtree: true });
      renderRoutes('/cases');
      // Records still queued when the render returns would otherwise be dropped.
      collect(observer.takeRecords());
      observer.disconnect();

      expect(added).toEqual([]);
    });

    it('leaves the viewer without its fold button', () => {
      win = windowOf(375);
      renderRoutes('/studies/s1');

      expect(
        screen.queryByRole('button', { name: /(Expand|Collapse) menu/ }),
      ).not.toBeInTheDocument();
      expect(open()).toBeInTheDocument();
    });
  });

  describe('the menu', () => {
    it('opens as a modal dialog that the button controls', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/cases');
      await user.click(open());

      expect(drawer()).toHaveAttribute('aria-modal', 'true');
      expect(open()).toHaveAttribute('aria-expanded', 'true');
      expect(open()).toHaveAttribute('aria-controls', drawer().id);
      expect(within(drawer()).getByRole('link', { name: 'MedImg' })).toHaveAttribute(
        'href',
        '/dashboard',
      );
    });

    it.each([doctor, technician, admin, researcher])(
      'lists what the side column lists for $username',
      async (who) => {
        useAuthStore.getState().setSession(tokens('acc', 'ref', who));
        const describeEntries = (root: HTMLElement) => ({
          entries: within(root)
            .getAllByRole('menuitem')
            .map((item) => [
              item.textContent,
              item.querySelector('.anticon')?.getAttribute('aria-label'),
            ]),
          admin: within(root).queryByText('Administration') !== null,
        });

        win = windowOf(1280);
        const wide = renderRoutes('/cases');
        const sideColumn = describeEntries(sider() as HTMLElement);
        wide.unmount();

        win.resize(375);
        const user = userEvent.setup();
        renderRoutes('/cases');
        await user.click(open());

        expect(describeEntries(drawer())).toEqual(sideColumn);
        expect(sideColumn.admin).toBe(who === admin);
      },
    );

    it('puts the focus on the entry of the current page', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/cases');
      await user.click(open());

      const current = within(drawer()).getByRole('menuitem', { name: /Cases/ });
      expect(current).toHaveAttribute('aria-current', 'page');
      expect(current).toHaveFocus();
    });

    it('puts the focus on the first entry when no entry is current', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/about');
      await user.click(open());

      expect(within(drawer()).getByRole('menuitem', { name: /Dashboard/ })).toHaveFocus();
    });

    it('keeps Tab and Shift+Tab over the brand, the close button and the entries', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/cases');
      await user.click(open());
      const dialog = drawer();
      const brand = within(dialog).getByRole('link', { name: 'MedImg' });
      const close = within(dialog).getByRole('button', { name: 'Close menu' });
      const onEntry = () => document.activeElement?.getAttribute('role') === 'menuitem';

      expect(onEntry()).toBe(true);
      await user.tab();
      expect(brand).toHaveFocus();
      await user.tab();
      expect(close).toHaveFocus();
      await user.tab();
      expect(onEntry()).toBe(true);
      expect(document.activeElement).toHaveAttribute('aria-current', 'page');
      await user.tab();
      expect(brand).toHaveFocus();

      await user.tab({ shift: true });
      expect(onEntry()).toBe(true);
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
      await user.tab({ shift: true });
      expect(close).toHaveFocus();
      await user.tab({ shift: true });
      expect(brand).toHaveFocus();
    });

    it.each([
      ['Escape', async (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
      [
        'the close button',
        async (user: ReturnType<typeof userEvent.setup>) =>
          user.click(within(drawer()).getByRole('button', { name: 'Close menu' })),
      ],
      [
        'a tap outside',
        async (user: ReturnType<typeof userEvent.setup>) =>
          user.click(document.querySelector('.ant-drawer-mask') as HTMLElement),
      ],
    ])('closes with %s and gives the focus back to the button', async (_way, close) => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/cases');
      await user.click(open());
      await close(user);
      await closed();

      expect(open()).toHaveFocus();
      expect(open()).toHaveAttribute('aria-expanded', 'false');
    });

    it.each([
      ['a click', null],
      ['Enter', '{Enter}'],
      ['Space', ' '],
    ])('chooses an entry with %s: goes there, closes, focus on the button', async (_way, key) => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/cases');
      await user.click(open());
      const entry = within(drawer()).getByRole('menuitem', { name: /Sample cases/ });
      if (key === null) {
        await user.click(entry);
      } else if (key === '{Enter}') {
        // user-event's Enter does not reach rc-menu's handler in jsdom, which reads `which`.
        entry.focus();
        fireEvent.keyDown(entry, { key: 'Enter', keyCode: 13, which: 13 });
      } else {
        entry.focus();
        await user.keyboard(key);
      }

      expect(await screen.findByTestId('path')).toHaveTextContent('/samples');
      await closed();
      expect(open()).toHaveFocus();
    });

    it('closes when the current entry or the brand link is chosen', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/dashboard');
      await user.click(open());
      await user.click(within(drawer()).getByRole('menuitem', { name: /Dashboard/ }));
      await closed();
      expect(open()).toHaveFocus();

      await user.click(open());
      await user.click(within(drawer()).getByRole('link', { name: 'MedImg' }));
      await closed();
      expect(open()).toHaveFocus();
    });

    it('closes on Back and on a link in the page, and Forward does not open it again', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      const { router } = renderRoutes('/cases');
      await user.click(open());
      await router.navigate('/studies/s1');
      await closed();
      expect(open()).toHaveFocus();

      await user.click(open());
      await router.navigate(-1);
      await closed();
      expect(screen.getByTestId('path')).toHaveTextContent('/cases');

      await router.navigate(1);
      await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/studies/s1'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(open()).toHaveAttribute('aria-expanded', 'false');
    });

    it('gives way to the side column when widened, and comes back closed', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/cases');
      await user.click(open());
      expect(drawer()).toBeInTheDocument();

      win.resize(1280);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Open menu' })).not.toBeInTheDocument();
      expect(sider()).not.toHaveClass('ant-layout-sider-collapsed');

      win.resize(375);
      expect(open()).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  describe('on the viewer', () => {
    it('opens over the viewer and leaves it as it was', async () => {
      win = windowOf(375);
      const user = userEvent.setup();
      renderRoutes('/studies/s1');
      const probe = screen.getByTestId('probe');
      const before = useWorkspaceStore.getState();
      await user.click(open());

      const dialog = drawer();
      expect(dialog.closest('.app-main--viewer')).toBeNull();
      expect(dialog).toHaveStyle({ background: 'rgb(11, 35, 51)' });
      await user.keyboard('{Escape}');
      await closed();

      expect(screen.getByTestId('probe')).toBe(probe);
      expect(probe).toHaveAttribute('data-bg', DARK_BG);
      expect(useWorkspaceStore.getState()).toBe(before);
    });

    it('keeps the viewer mounted when the window is widened, with the navigation folded', () => {
      win = windowOf(375);
      renderRoutes('/studies/s1');
      const probe = screen.getByTestId('probe');

      win.resize(1280);
      expect(screen.getByTestId('probe')).toBe(probe);
      expect(sider()).toHaveClass('ant-layout-sider-collapsed');
      expect(screen.getByRole('button', { name: 'Expand menu' })).toBeInTheDocument();
    });
  });
});
