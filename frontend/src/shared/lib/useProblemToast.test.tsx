import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionExpiredError } from '@/api/http';
import { AUTH_STORAGE_KEY, useAuthStore } from '@/features/auth/authStore';
import i18n from '@/i18n';
import { admin, doctor, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { useProblemToast } from './useProblemToast';

function Trigger({ error, prefix }: { error: unknown; prefix?: string }) {
  const showProblem = useProblemToast();
  return (
    <button type="button" onClick={() => showProblem(error, { prefix })}>
      fail
    </button>
  );
}

function replyOf(status: number, data: unknown, userId?: string): AxiosError {
  const config = { headers: new AxiosHeaders(), _userId: userId } as InternalAxiosRequestConfig;
  const response = { status, statusText: '', headers: {}, config, data } as AxiosResponse;
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, undefined, response);
}

const forbidden = (userId?: string) =>
  replyOf(403, { title: 'Forbidden', status: 403, detail: 'Access denied' }, userId);

async function fail(error: unknown, prefix?: string) {
  renderWithProviders(<Trigger error={error} prefix={prefix} />);
  await userEvent.click(screen.getByRole('button', { name: 'fail' }));
}

beforeEach(async () => {
  await i18n.changeLanguage('vi');
  useAuthStore.setState({ accessToken: 'a', refreshToken: 'r', user: doctor });
});

afterEach(async () => {
  await i18n.changeLanguage('en');
  localStorage.removeItem(AUTH_STORAGE_KEY);
  useAuthStore.setState({ accessToken: null, refreshToken: null, user: null });
});

describe('useProblemToast', () => {
  it('leads with the line of the page and marks the sentence as English', async () => {
    await fail(forbidden(doctor.id));

    expect(await screen.findByText(i18n.t('errors.forbidden'))).toBeInTheDocument();
    expect(screen.getByText('Access denied')).toHaveAttribute('lang', 'en');
  });

  it('puts the caller prefix before the line', async () => {
    await fail(forbidden(doctor.id), 'Xuất thất bại');

    expect(
      await screen.findByText(`Xuất thất bại: ${i18n.t('errors.forbidden')}`),
    ).toBeInTheDocument();
  });

  it('shows nothing for a request made by a user who has signed out', async () => {
    useAuthStore.setState({ accessToken: null, refreshToken: null, user: null });
    await fail(forbidden(doctor.id));

    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(i18n.t('errors.forbidden'))).not.toBeInTheDocument();
  });

  it('shows nothing for a request made by another user than the one signed in', async () => {
    useAuthStore.setState({ ...tokens('x', 'y'), user: admin });
    await fail(forbidden(doctor.id));

    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(i18n.t('errors.forbidden'))).not.toBeInTheDocument();
  });

  it('shows nothing when the session is over', async () => {
    useAuthStore.setState({ accessToken: null, refreshToken: null, user: null });
    await fail(new SessionExpiredError({ refreshToken: 'r', userId: doctor.id }));

    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(i18n.t('auth.sessionExpired'))).not.toBeInTheDocument();
    expect(document.querySelector('.ant-message-notice')).toBeNull();
  });

  it('shows the line when the same user is signed in again after the session ended', async () => {
    await fail(new SessionExpiredError({ refreshToken: 'old', userId: doctor.id }));

    expect(await screen.findByText(i18n.t('auth.sessionExpired'))).toBeInTheDocument();
  });

  it('stays for 6 seconds and is announced', async () => {
    vi.useFakeTimers();
    try {
      renderWithProviders(<Trigger error={forbidden(doctor.id)} />);
      fireEvent.click(screen.getByRole('button', { name: 'fail' }));
      await act(() => vi.advanceTimersByTimeAsync(100));

      // Announced as an alert, which is what antd gives a notice.
      const notice = screen.getByText(i18n.t('errors.forbidden')).closest('.ant-message-notice');
      expect(notice).toHaveAttribute('role', 'alert');
      expect(notice).not.toHaveClass('ant-message-fade-leave');

      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(screen.getByText(i18n.t('errors.forbidden'))).toBeInTheDocument();
      expect(notice).not.toHaveClass('ant-message-fade-leave');

      // After the sixth second it starts to leave; the DOM has no animation end to remove it.
      await act(() => vi.advanceTimersByTimeAsync(1100));
      expect(notice).toHaveClass('ant-message-fade-leave');
    } finally {
      vi.useRealTimers();
    }
  });
});
