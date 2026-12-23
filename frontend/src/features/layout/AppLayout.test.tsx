import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { theme } from 'antd';
import { beforeEach, describe, expect, it } from 'vitest';
import { AppProviders } from '@/app/AppProviders';
import { createTestQueryClient } from '@/test/render';
import { createMemoryRouter, Link, RouterProvider, useLocation } from 'react-router';
import { useAuthStore } from '@/features/auth/authStore';
import { admin, doctor, researcher, technician, tokens } from '@/test/fixtures';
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
