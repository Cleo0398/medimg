import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { StudyDto } from '@/api/types';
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

describe('SeriesSidebar links', () => {
  it('has no back link: that lives in the viewer bar', () => {
    render(
      sidebar(ctStudy, () => undefined),
      { wrapper: MemoryRouter },
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
