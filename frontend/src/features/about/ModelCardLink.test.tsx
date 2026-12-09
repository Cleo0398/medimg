import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithProviders } from '@/test/render';
import cards from './modelCards.json';
import { ModelCardLink } from './ModelCardLink';

describe('ModelCardLink', () => {
  it.each(cards.cards.map((c) => c.code))(
    'links %s to its place on the About page, in a new tab',
    (code) => {
      renderWithProviders(<ModelCardLink code={code} />);

      const link = screen.getByRole('link', { name: 'Model card (opens in a new tab)' });
      expect(link).toHaveAttribute('href', `/about#${code}`);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    },
  );

  it('renders nothing for a model without a card', () => {
    const { container } = renderWithProviders(<ModelCardLink code="unknown-model" />);

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(container.querySelector('a')).toBeNull();
  });
});
