import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import { RefreshDeferredError, SessionExpiredError } from '@/api/http';
import { StorageUploadError } from '@/api/problem';
import i18n from '@/i18n';
import { describeProblem, PROBLEM_TYPES, type ProblemText } from './problemText';

const LANGUAGES = ['en', 'vi', 'ja', 'ko'] as const;

function replyOf(status: number, data: unknown, headers: Record<string, string> = {}) {
  const response = {
    status,
    statusText: '',
    headers,
    config: { headers: new AxiosHeaders() },
    data,
  } as AxiosResponse;
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, response);
}

const problem = (status: number, extra: Record<string, unknown> = {}) =>
  replyOf(status, {
    title: 'Server title',
    status,
    detail: 'A sentence from the server',
    ...extra,
  });

async function describeIn(
  language: string,
  error: unknown,
  byStatus?: Parameters<typeof describeProblem>[3],
): Promise<ProblemText> {
  await i18n.changeLanguage(language);
  return describeProblem(error, i18n.t, language, byStatus);
}

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('describeProblem: the line by problem type', () => {
  const cases: Array<[string, number, Record<string, unknown>, string]> = [
    ['too-many-attempts', 429, { retryAfterSeconds: 90 }, 'errors.tooManyRequests'],
    ['wrong-current-password', 422, {}, 'account.wrongCurrent'],
    ['session-revoked', 401, {}, 'auth.sessionRevoked'],
    ['password-change-required', 403, {}, 'account.forcedBody'],
    ['username-taken', 409, {}, 'admin.users.form.usernameTaken'],
    ['last-admin', 409, {}, 'errors.lastAdmin'],
    ['self-demote', 422, {}, 'admin.users.blocked.selfDemote'],
    ['self-lock', 422, {}, 'admin.users.blocked.selfLock'],
    ['self-reset', 422, {}, 'admin.users.blocked.selfReset'],
    ['model-disabled', 422, {}, 'errors.modelDisabled'],
    ['model-status', 409, {}, 'errors.modelStatus'],
  ];

  it.each(cases)(
    '%s has its own text in every language, and hides the sentence',
    async (slug, status, extra, key) => {
      const error = problem(status, { type: `/problems/${slug}`, ...extra });
      for (const language of LANGUAGES) {
        const text = await describeIn(language, error);
        if (slug === 'too-many-attempts') {
          expect(text.lead).toContain('2');
        } else {
          expect(text.lead).toBe(i18n.t(key as 'errors.lastAdmin'));
        }
        expect(text.detail).toBeNull();
      }
    },
  );

  it('holds every type of core in its table', () => {
    expect([...PROBLEM_TYPES].sort()).toEqual(
      [
        'export-too-large',
        'invalid-date-range',
        'last-admin',
        'model-disabled',
        'model-status',
        'password-change-required',
        'password-policy',
        'self-demote',
        'self-lock',
        'self-reset',
        'session-revoked',
        'too-many-attempts',
        'username-taken',
        'wrong-current-password',
      ].sort(),
    );
  });

  it('writes both numbers of an export that is too large in the way of the language', async () => {
    const error = problem(422, {
      type: '/problems/export-too-large',
      rowCount: 1_234_567,
      maxRows: 100_000,
    });
    expect((await describeIn('en', error)).lead).toBe(
      'The export would have 1,234,567 rows, more than the maximum of 100,000. Choose a shorter period or add a filter.',
    );
    const vi = await describeIn('vi', error);
    expect(vi.lead).toContain('1.234.567');
    expect(vi.lead).toContain('100.000');
    expect((await describeIn('ja', error)).lead).toContain('1,234,567');
  });

  it('falls to the status line, with the sentence, when the export numbers are missing', async () => {
    const text = await describeIn('en', problem(422, { type: '/problems/export-too-large' }));
    expect(text.lead).toBe('The server did not accept this request (HTTP 422).');
    expect(text.detail).toBe('A sentence from the server');
  });

  it('keeps the sentence of an invalid date range, which holds the limit', async () => {
    const text = await describeIn(
      'en',
      problem(400, { type: '/problems/invalid-date-range', detail: 'At most 93 days' }),
    );
    expect(text.lead).toBe('The period is not valid or is too long. Choose another one.');
    expect(text.detail).toBe('At most 93 days');
  });

  it('shows a line and the sentence for a type from a newer core', async () => {
    const text = await describeIn('en', problem(409, { type: '/problems/something-new' }));
    expect(text.lead).toContain('Reload the page and try again');
    expect(text.detail).toBe('A sentence from the server');
  });
});

describe('describeProblem: the line by status', () => {
  const statuses: Array<[number, string]> = [
    [403, 'You do not have permission to do this.'],
    [404, 'This item was not found. It may have been deleted.'],
    [
      409,
      'This could not be done because the data has just changed or does not allow it. Reload the page and try again.',
    ],
    [429, 'Too many requests. Please wait a few minutes and try again.'],
    [400, 'The server did not accept this request (HTTP 400).'],
    [422, 'The server did not accept this request (HTTP 422).'],
    [500, 'The server ran into a problem (HTTP 500). Please try again in a moment.'],
    [503, 'The server ran into a problem (HTTP 503). Please try again in a moment.'],
  ];

  it.each(statuses)('%i: the line in English, then the sentence', async (status, lead) => {
    const text = await describeIn('en', problem(status));
    expect(text.lead).toBe(lead);
    expect(text.detail).toBe('A sentence from the server');
  });

  it.each(statuses)('%i: the line is not English in vi, ja and ko', async (status, english) => {
    for (const language of ['vi', 'ja', 'ko']) {
      const text = await describeIn(language, problem(status));
      expect(text.lead).not.toBe(english);
      expect(text.lead).not.toMatch(/^[\x20-\x7e]+$/);
      expect(text.detail).toBe('A sentence from the server');
    }
  });

  it.each(statuses)(
    '%i without a body names the status and has no detail',
    async (status, lead) => {
      const text = await describeIn('en', replyOf(status, '<html>Bad gateway</html>'));
      expect(text.lead).toBe(lead);
      expect(text.detail).toBeNull();
    },
  );

  it.each(LANGUAGES)('a reply with only a status has no detail in %s', async (language) => {
    const text = await describeIn(language, replyOf(404, { status: 404 }));
    expect(text.detail).toBeNull();
    expect(text.fields).toEqual([]);
  });

  it('never shows the title of the server', async () => {
    const text = await describeIn('en', replyOf(409, { title: 'Conflict', status: 409 }));
    expect(text.detail).toBeNull();
    expect(JSON.stringify(text)).not.toContain('Conflict');
  });

  it.each([
    'Request validation failed',
    'You do not have permission for this action',
    'The request conflicts with the current state of the data',
    'The resource was changed by another request, please try again',
    'Unexpected server error',
    'Too many attempts. Try again later.',
  ])('does not repeat the general sentence "%s"', async (sentence) => {
    const text = await describeIn(
      'en',
      replyOf(409, { title: 'T', status: 409, detail: sentence }),
    );
    expect(text.detail).toBeNull();
  });

  it('says a gateway timeout is a timeout, without a status number', async () => {
    const text = await describeIn('en', replyOf(504, 'gateway timeout'));
    expect(text.lead).toContain('took too long to answer');
    expect(text.lead).not.toContain('504');
  });

  it('lists the field messages of the server under a validation line', async () => {
    const text = await describeIn(
      'en',
      replyOf(400, {
        title: 'Bad Request',
        status: 400,
        detail: 'Request validation failed',
        errors: { email: 'must be a well-formed email address' },
      }),
    );
    expect(text.lead).toBe('Some values are not valid. Check the fields and try again.');
    expect(text.detail).toBeNull();
    expect(text.fields).toEqual([
      { field: 'email', message: 'must be a well-formed email address' },
    ]);
  });

  it('never repeats the line as the detail in English', async () => {
    const lead = 'Too many requests. Please wait a few minutes and try again.';
    const text = await describeIn('en', replyOf(429, { status: 429, detail: lead }));
    expect(text.detail).toBeNull();
  });
});

describe('describeProblem: what the call knows', () => {
  it('replaces the sentence with the text of the call for its status', async () => {
    const text = await describeIn('en', problem(409), { 409: 'The call text' });
    expect(text).toEqual({ lead: 'The call text', detail: null, fields: [] });
  });

  it('keeps the sentence under a text that says there is more to know', async () => {
    const text = await describeIn('en', problem(409), {
      409: { text: 'The call text', keepDetail: true },
    });
    expect(text.lead).toBe('The call text');
    expect(text.detail).toBe('A sentence from the server');
  });

  it('uses the general line for a status the call has no text for', async () => {
    const text = await describeIn('en', problem(404), { 409: 'The call text' });
    expect(text.lead).toBe('This item was not found. It may have been deleted.');
  });

  it('lets a problem type win over the text of the call', async () => {
    const error = problem(409, { type: '/problems/last-admin' });
    const text = await describeIn('en', error, { 409: 'The call text' });
    expect(text.lead).toContain('last active admin');
  });
});

describe('describeProblem: no answer, and errors of the client', () => {
  it.each(['ECONNABORTED', 'ETIMEDOUT'])(
    '%s is a timeout that does not say try again',
    async (code) => {
      const text = await describeIn('en', new AxiosError('timeout of 30000ms exceeded', code));
      expect(text.lead).toContain('took too long to answer');
      expect(text.lead).not.toMatch(/try again\.$/);
      expect(text.detail).toBeNull();
    },
  );

  it('says there is no connection, without the text of the library', async () => {
    for (const language of LANGUAGES) {
      const text = await describeIn(language, new AxiosError('Network Error', 'ERR_NETWORK'));
      expect(text.lead).toBe(i18n.t('errors.network'));
      expect(JSON.stringify(text)).not.toContain('Network Error');
    }
    expect((await describeIn('ja', new AxiosError('Network Error', 'ERR_NETWORK'))).lead).toContain(
      'サーバーに接続できません',
    );
  });

  it('keeps a refused file apart from a refused request', async () => {
    const refused = await describeIn('en', new StorageUploadError(403));
    expect(refused.lead).toBe('Storage refused the file (HTTP 403). Please try again.');
    expect(refused.lead).not.toContain('permission');
    expect((await describeIn('en', new StorageUploadError(null))).lead).toBe(
      'The file could not be sent to storage. Check your connection and try again.',
    );
  });

  it('writes a session that is over, and a held-back refresh, in the language of the page', async () => {
    const session = { refreshToken: null, userId: null };
    expect((await describeIn('en', new SessionExpiredError(session))).lead).toBe(
      i18n.t('auth.sessionExpired'),
    );
    expect((await describeIn('ja', new RefreshDeferredError())).lead).toBe(
      i18n.t('auth.refreshDeferred'),
    );
  });

  it('says something unexpected for anything else, with the text as the detail', async () => {
    const text = await describeIn('en', new Error('boom'));
    expect(text.lead).toBe(i18n.t('common.unexpectedError'));
    expect(text.detail).toBe('boom');
  });
});
