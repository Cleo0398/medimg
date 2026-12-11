import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { PresignedThumbnail } from './PresignedThumbnail';

const URL = 'https://files.test/thumb.png?sig=1';

describe('PresignedThumbnail placeholders', () => {
  it('draws a light tile named for a case with no study', () => {
    render(
      <PresignedThumbnail
        url={null}
        alt=""
        className="case-thumb"
        size={64}
        placeholder="noStudy"
        onError={vi.fn()}
      />,
    );

    const tile = screen.getByRole('img', { name: 'No studies yet' });
    expect(tile).toHaveClass('case-thumb--empty', 'case-thumb--no-study');
    expect(tile.querySelector('.anticon-picture')).toHaveAttribute('aria-hidden', 'true');
    expect(tile).toHaveTextContent('No studies yet');
  });

  it('names the light tile in Vietnamese', async () => {
    await i18n.changeLanguage('vi');
    try {
      render(
        <PresignedThumbnail
          url={null}
          alt=""
          className="case-thumb"
          placeholder="noStudy"
          onError={vi.fn()}
        />,
      );
      expect(screen.getByRole('img', { name: 'Chưa có ca chụp' })).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('draws a dark tile with the modality for a study without a thumbnail', () => {
    render(
      <PresignedThumbnail
        url={null}
        alt=""
        className="case-thumb"
        size={64}
        placeholder={{ modality: 'CT', bodyPart: 'ABDOMEN' }}
        onError={vi.fn()}
      />,
    );

    const tile = screen.getByRole('img', { name: 'CT ABDOMEN' });
    expect(tile).toHaveClass('case-thumb--empty', 'case-thumb--modality');
    expect(tile).toHaveTextContent('CT');
  });

  it('is a plain tile, not a nameless image, when the study says neither modality nor body part', () => {
    render(
      <PresignedThumbnail
        url={null}
        alt=""
        className="case-thumb"
        placeholder={{ modality: null, bodyPart: null }}
        onError={vi.fn()}
      />,
    );

    expect(screen.queryByRole('img')).toBeNull();
    expect(document.querySelector('.case-thumb--empty')).not.toBeNull();
  });

  it('leaves a missing body part out of the name', () => {
    render(
      <PresignedThumbnail
        url={null}
        alt=""
        className="case-thumb"
        placeholder={{ modality: 'CT', bodyPart: null }}
        onError={vi.fn()}
      />,
    );

    expect(screen.getByRole('img', { name: 'CT' })).toBeInTheDocument();
  });

  it('falls back to the dark tile when the picture fails to load, and asks once', () => {
    const onError = vi.fn();
    render(
      <PresignedThumbnail
        url={URL}
        alt=""
        className="case-thumb"
        size={64}
        placeholder={{ modality: 'DX', bodyPart: 'CHEST' }}
        onError={onError}
      />,
    );

    const image = document.querySelector('img')!;
    fireEvent.error(image);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('img', { name: 'DX CHEST' })).toHaveClass('case-thumb--modality');
  });
});

describe('PresignedThumbnail picture', () => {
  it('is decorative, lazy and sized when the list asks for a size', () => {
    render(
      <PresignedThumbnail
        url={URL}
        alt=""
        className="case-thumb"
        size={64}
        placeholder="noStudy"
        onError={vi.fn()}
      />,
    );

    const image = document.querySelector('img')!;
    expect(image).toHaveAttribute('alt', '');
    expect(image).toHaveAttribute('loading', 'lazy');
    expect(image).toHaveAttribute('width', '64');
    expect(image).toHaveAttribute('height', '64');
  });

  it('keeps the old placeholder for callers that give none', () => {
    render(<PresignedThumbnail url={null} alt="Chest" className="thumb" onError={vi.fn()} />);

    expect(screen.getByRole('img', { name: 'Chest' })).toHaveClass('thumb--empty');
  });
});
