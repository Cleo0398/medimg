import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { renderWithProviders } from '@/test/render';
import { ProblemAlert } from './ProblemAlert';

function replyOf(status: number, data: unknown) {
  const response = {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  } as AxiosResponse;
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, response);
}

const conflict = replyOf(409, {
  title: 'Conflict',
  status: 409,
  detail: 'Case code CASE-1 already exists',
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('ProblemAlert', () => {
  it('leads with the line of the page and marks the server sentence as English', () => {
    renderWithProviders(<ProblemAlert error={conflict} />);

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(/Reload the page and try again/)).toBeInTheDocument();
    expect(within(alert).getByText('Details:')).toBeInTheDocument();
    const sentence = within(alert).getByText('Case code CASE-1 already exists');
    expect(sentence).toHaveAttribute('lang', 'en');
    expect(within(alert).queryByText('Conflict')).not.toBeInTheDocument();
  });

  it('writes the line and the label in Vietnamese on a Vietnamese page', async () => {
    await i18n.changeLanguage('vi');
    renderWithProviders(<ProblemAlert error={conflict} />);

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(/Hãy tải lại trang rồi thử lại/)).toBeInTheDocument();
    expect(within(alert).getByText('Chi tiết (tiếng Anh):')).toBeInTheDocument();
    expect(within(alert).getByText('Case code CASE-1 already exists')).toHaveAttribute(
      'lang',
      'en',
    );
  });

  it('shows one line and no label when there is nothing more to say', () => {
    renderWithProviders(<ProblemAlert error={new AxiosError('Network Error', 'ERR_NETWORK')} />);

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(/Cannot reach the server/)).toBeInTheDocument();
    expect(within(alert).queryByText('Details:')).not.toBeInTheDocument();
    expect(alert).not.toHaveTextContent('Network Error');
  });

  it('puts the line under a heading of the page, then the sentence', () => {
    renderWithProviders(<ProblemAlert error={conflict} title="Could not save" />);

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Could not save')).toBeInTheDocument();
    expect(within(alert).getByText(/Reload the page and try again/)).toBeInTheDocument();
    expect(within(alert).getByText('Case code CASE-1 already exists')).toHaveAttribute(
      'lang',
      'en',
    );
  });

  it('lists the field messages of the server, each marked as English', () => {
    const invalid = replyOf(400, {
      title: 'Bad Request',
      status: 400,
      detail: 'Request validation failed',
      errors: { email: 'must be a well-formed email address' },
    });
    renderWithProviders(<ProblemAlert error={invalid} />);

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(/Some values are not valid/)).toBeInTheDocument();
    expect(within(alert).getByText('email:')).toBeInTheDocument();
    expect(within(alert).getByText('must be a well-formed email address')).toHaveAttribute(
      'lang',
      'en',
    );
  });

  it('keeps a description given by the page in place of the sentence', () => {
    renderWithProviders(
      <ProblemAlert error={conflict} title="Sign-in failed" description="Try again later" />,
    );

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Try again later')).toBeInTheDocument();
    expect(within(alert).queryByText('Case code CASE-1 already exists')).not.toBeInTheDocument();
  });

  it('uses the text a call has for its status', () => {
    renderWithProviders(<ProblemAlert error={conflict} byStatus={{ 409: 'The call text' }} />);

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('The call text')).toBeInTheDocument();
    expect(within(alert).queryByText('Details:')).not.toBeInTheDocument();
  });

  it('keeps its Retry button', async () => {
    const onRetry = vi.fn();
    renderWithProviders(<ProblemAlert error={conflict} onRetry={onRetry} />);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
