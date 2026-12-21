import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StudyDto } from '@/api/types';
import i18n, { setLanguage } from '@/i18n';
import { ctStudy } from '@/test/fixtures';
import { SeriesSidebar } from './SeriesSidebar';

function withThumbnail(url: string): StudyDto {
  const [series] = ctStudy.series;
  if (!series) throw new Error('fixture without a series');
  return { ...ctStudy, series: [{ ...series, thumbnailUrl: url }] };
}

function sidebar(study: StudyDto, onThumbnailError: () => void) {
  return (
    <SeriesSidebar
      study={study}
      loading={false}
      selectedId={study.series[0]?.id}
      onSelect={() => undefined}
      onThumbnailError={onThumbnailError}
    />
  );
}

describe('SeriesSidebar thumbnails', () => {
  it('shows a placeholder, not a broken image, when the thumbnail fails to load', () => {
    const onError = vi.fn();
    const { rerender } = render(sidebar(withThumbnail('https://files.test/a.png?sig=1'), onError), {
      wrapper: MemoryRouter,
    });

    fireEvent.error(screen.getByRole('img', { name: 'CT' }));

    const placeholder = screen.getByRole('img', { name: 'CT' });
    expect(placeholder.tagName).not.toBe('IMG');
    expect(placeholder).toHaveClass('series-thumb__img--empty');
    expect(onError).toHaveBeenCalledTimes(1);

    // A fresh URL brings the image back.
    rerender(sidebar(withThumbnail('https://files.test/a.png?sig=2'), onError));
    const image = screen.getByRole('img', { name: 'CT' });
    expect(image.tagName).toBe('IMG');
    expect(image).toHaveAttribute('src', 'https://files.test/a.png?sig=2');
  });
});

describe('SeriesSidebar title', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each([
    ['ja', 'シリーズ'],
    ['ko', '시리즈'],
  ] as const)('is %s: %s', async (language, title) => {
    await setLanguage(language);
    render(
      sidebar(ctStudy, () => undefined),
      { wrapper: MemoryRouter },
    );

    expect(screen.getByText(title)).toHaveClass('viewer-page__series-title');
  });
});

describe('SeriesSidebar links', () => {
  it('has no back link: that lives in the viewer bar', () => {
    render(
      sidebar(ctStudy, () => undefined),
      { wrapper: MemoryRouter },
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('SeriesSidebar selection', () => {
  const [first] = ctStudy.series;
  if (!first) throw new Error('fixture without a series');
  const two: StudyDto = {
    ...ctStudy,
    series: [first, { ...first, id: 'second-series', modality: 'MR' }],
  };

  it('marks the selected series with a badge as well as the pressed state', () => {
    render(
      <SeriesSidebar
        study={two}
        loading={false}
        selectedId={first.id}
        onSelect={() => undefined}
        onThumbnailError={() => undefined}
      />,
      { wrapper: MemoryRouter },
    );

    const [selected, other] = screen.getAllByRole('button');
    expect(selected).toHaveAttribute('aria-pressed', 'true');
    expect(other).toHaveAttribute('aria-pressed', 'false');
    const badge = within(selected!).getByTestId('series-active-badge');
    expect(badge).toHaveAttribute('aria-hidden', 'true');
    expect(within(other!).queryByTestId('series-active-badge')).not.toBeInTheDocument();
  });

  it('shows the full caption in a tooltip, because the column cuts it', async () => {
    const user = userEvent.setup();
    render(
      sidebar(ctStudy, () => undefined),
      { wrapper: MemoryRouter },
    );

    const caption = screen.getByText(/^CT · /);
    await user.hover(caption);

    expect(await screen.findByRole('tooltip')).toHaveTextContent(caption.textContent ?? '');
  });

  it('reaches every series with the keyboard', async () => {
    const user = userEvent.setup();
    const picked: string[] = [];
    render(
      <SeriesSidebar
        study={two}
        loading={false}
        selectedId={first.id}
        onSelect={(id) => picked.push(id)}
        onThumbnailError={() => undefined}
      />,
      { wrapper: MemoryRouter },
    );

    await user.tab();
    await user.tab();
    await user.keyboard('{Enter}');

    expect(picked).toEqual(['second-series']);
  });
});
