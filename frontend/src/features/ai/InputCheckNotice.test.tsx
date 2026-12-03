import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { InputCheckCode, InputCheckDto } from '@/api/types';
import i18n from '@/i18n';
import { InputCheckNotice } from './InputCheckNotice';

function warned(codes: InputCheckCode[], size?: [number, number]): InputCheckDto {
  return {
    status: 'WARNING',
    version: '1',
    reasons: codes.map((code) => ({
      code,
      width: code === 'LOW_RESOLUTION' && size ? size[0] : null,
      height: code === 'LOW_RESOLUTION' && size ? size[1] : null,
    })),
  };
}

function bullets(): string[] {
  return within(screen.getByTestId('input-check-notice'))
    .getAllByRole('listitem')
    .map((li) => li.textContent ?? '');
}

describe('InputCheckNotice', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('warns that the image may not be a chest X-ray, with its reasons in a fixed order', () => {
    render(<InputCheckNotice check={warned(['TOO_DARK', 'NOT_CHEST_XRAY'])} />);
    const box = screen.getByTestId('input-check-notice');
    expect(box).toHaveTextContent('This image may not be a chest X-ray');
    expect(box).toHaveTextContent(
      'The model was trained on frontal chest X-rays. On other images (photos, CT slices, other body parts) its findings and heatmaps are not meaningful. Check the image before you rely on them.',
    );
    expect(bullets()).toEqual([
      'It does not look like a chest X-ray.',
      'It is very dark, so details may be lost.',
    ]);
  });

  it('uses the quality title when the image is only small or badly exposed', () => {
    render(<InputCheckNotice check={warned(['TOO_BRIGHT', 'LOW_RESOLUTION'], [200, 180])} />);
    const box = screen.getByTestId('input-check-notice');
    expect(box).toHaveTextContent('Image quality may affect these results');
    expect(box).toHaveTextContent('Check the points below before you rely on the findings.');
    expect(box).not.toHaveTextContent('may not be a chest X-ray');
    expect(bullets()).toEqual([
      'It is small (200 × 180 px); chest X-rays are usually at least 256 px on each side.',
      'It is very bright, so details may be lost.',
    ]);
  });

  it('is announced as an alert and cannot be closed', () => {
    render(<InputCheckNotice check={warned(['NOT_CHEST_XRAY'])} />);
    const box = screen.getByRole('alert');
    expect(box).toBe(screen.getByTestId('input-check-notice'));
    expect(within(box).queryByRole('button')).toBeNull();
  });

  it('skips unknown codes and shows no empty list', () => {
    const odd = {
      status: 'WARNING',
      version: '2',
      reasons: [{ code: 'SOMETHING_NEW', width: null, height: null }],
    } as unknown as InputCheckDto;
    render(<InputCheckNotice check={odd} />);
    expect(screen.getByTestId('input-check-notice')).toHaveTextContent(
      'Image quality may affect these results',
    );
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('says the image was not checked when the check was unavailable', () => {
    render(<InputCheckNotice check={{ status: 'UNAVAILABLE', reasons: [], version: '1' }} />);
    const note = screen.getByRole('status');
    expect(note).toHaveTextContent(
      'The image check could not run for this result, so it is not known whether this is a chest X-ray.',
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(note).queryByRole('button')).toBeNull();
  });

  it('renders nothing for OK, unchecked and unknown outcomes', () => {
    const { container, rerender } = render(
      <InputCheckNotice check={{ status: 'OK', reasons: [], version: '1' }} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(<InputCheckNotice check={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<InputCheckNotice check={undefined} />);
    expect(container).toBeEmptyDOMElement();
    rerender(
      <InputCheckNotice check={{ status: 'NEW', reasons: [] } as unknown as InputCheckDto} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('speaks Vietnamese only in the Vietnamese UI', async () => {
    await i18n.changeLanguage('vi');
    render(<InputCheckNotice check={warned(['NOT_CHEST_XRAY', 'LOW_RESOLUTION'], [200, 180])} />);
    const box = screen.getByTestId('input-check-notice');
    expect(box).toHaveTextContent('Ảnh này có thể không phải X-quang ngực');
    expect(bullets()).toEqual([
      'Ảnh trông không giống phim X-quang ngực.',
      'Ảnh nhỏ (200 × 180 px); ảnh X-quang ngực thường có mỗi cạnh từ 256 px trở lên.',
    ]);
    expect(box.querySelector('[aria-label]')).toBeNull();
    expect(box).not.toHaveTextContent('chest X-ray');
  });

  it('shows the Vietnamese note and quality title', async () => {
    await i18n.changeLanguage('vi');
    const { rerender } = render(
      <InputCheckNotice check={{ status: 'UNAVAILABLE', reasons: [], version: '1' }} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'Bước kiểm tra ảnh không chạy được cho kết quả này, nên chưa biết đây có phải ảnh X-quang ngực hay không.',
    );
    rerender(<InputCheckNotice check={warned(['TOO_DARK'])} />);
    expect(screen.getByTestId('input-check-notice')).toHaveTextContent(
      'Chất lượng ảnh có thể ảnh hưởng đến kết quả này',
    );
  });
});
