import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18n from '@/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/features/auth/authStore';
import { admin, doctor, researcher, technician, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { server } from '@/test/server';
import AboutPage from './AboutPage';
import cards from './modelCards.json';

const scrollIntoView = vi.fn();

beforeEach(() => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(async () => {
  await i18n.changeLanguage('en');
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

function renderAbout(route = '/about') {
  return renderWithProviders(<AboutPage />, { route, path: '/about' });
}

describe('AboutPage', () => {
  it('makes no request when signed out', () => {
    const started: string[] = [];
    const record = ({ request }: { request: Request }) => started.push(request.url);
    server.events.on('request:start', record);
    try {
      renderAbout();
    } finally {
      server.events.removeListener('request:start', record);
    }

    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(started).toEqual([]);
  });

  it('has one h1, the demo banner and three sections in order', () => {
    renderAbout();

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByText('Research demo only – not for diagnostic use')).toBeInTheDocument();
    const sections = screen.getAllByRole('heading', { level: 2 });
    expect(sections.map((h) => h.id)).toEqual(['what', 'models', 'data']);
  });

  it('gives each model its own h3 id and shows the version from the facts file', () => {
    renderAbout();

    const models = screen.getAllByRole('heading', { level: 3 });
    expect(models.map((h) => h.id)).toEqual(cards.cards.map((c) => c.code));
    for (const card of cards.cards) {
      const heading = document.getElementById(card.code);
      expect(heading?.closest('section')).toHaveTextContent(card.version);
    }
  });

  it('switches language while open', async () => {
    const user = userEvent.setup();
    renderAbout();

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('About MedImg');
    await user.click(screen.getByText('VI'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Giới thiệu MedImg');
  });

  it('offers the sign-in page as the way back when signed out', () => {
    renderAbout();

    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(screen.queryByRole('link', { name: 'Back to MedImg' })).not.toBeInTheDocument();
  });

  it.each([
    ['a doctor', doctor],
    ['an admin', admin],
    ['a technician', technician],
    ['a researcher', researcher],
  ])('shows the same page and a way back to the app for %s', (_who, user) => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', user));
    renderAbout();

    expect(screen.getByRole('link', { name: 'Back to MedImg' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(3);
  });

  it('scrolls to and focuses the heading the address names', () => {
    renderAbout('/about#ct-totalseg');

    const heading = document.getElementById('ct-totalseg');
    expect(heading).toHaveFocus();
    expect(scrollIntoView).toHaveBeenCalled();
    expect(within(heading as HTMLElement).queryByRole('link')).toBeNull();
  });

  it('does not fail on an address naming nothing', () => {
    renderAbout('/about#nothing-here');

    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
