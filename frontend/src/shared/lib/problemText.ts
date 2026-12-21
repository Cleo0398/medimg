import { isAxiosError } from 'axios';
import type { TFunction } from 'i18next';
import { RefreshDeferredError, SessionExpiredError } from '@/api/http';
import {
  hasProblemBody,
  retryAfterMinutes,
  StorageUploadError,
  toAppError,
  type AppError,
} from '@/api/problem';
import { formatNumber } from '@/shared/lib/format';

export interface ProblemText {
  /** In the language of the page. */
  lead: string;
  /** English sentence that says more than the lead; null when there is none. */
  detail: string | null;
  /** Server messages per field, in English. */
  fields: ReadonlyArray<{ field: string | null; message: string }>;
}

/** What a status means at one call. A plain string replaces the server's sentence. */
export type StatusTexts = Partial<Record<number, string | { text: string; keepDetail: true }>>;

/** The server's own general sentences: they say what the lead says, so they are not repeated. */
const GENERAL_SENTENCES: ReadonlySet<string> = new Set([
  'Request validation failed',
  'You do not have permission for this action',
  'The request conflicts with the current state of the data',
  'The resource was changed by another request, please try again',
  'Unexpected server error',
  'Too many attempts. Try again later.',
]);

interface TypeContext {
  t: TFunction;
  language: string;
  error: unknown;
  app: AppError;
}

type TypeText = (context: TypeContext) => string | { text: string; keepDetail: true } | null;

function lastSegment(type: string): string {
  return type.slice(type.lastIndexOf('/') + 1);
}

function numberProperty(app: AppError, name: string): number | null {
  const value = app.properties[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** One text per problem type of core; a type missing here falls to the status of the call. */
const TYPE_TEXTS: Record<string, TypeText> = {
  'too-many-attempts': ({ t, error }) => {
    const minutes = retryAfterMinutes(error);
    return minutes === null
      ? t('auth.tooManyAttemptsNoTime')
      : t('auth.tooManyAttempts', { minutes });
  },
  'wrong-current-password': ({ t }) => t('account.wrongCurrent'),
  'password-policy': ({ t }) => ({ text: t('errors.validation'), keepDetail: true }),
  'session-revoked': ({ t }) => t('auth.sessionRevoked'),
  'password-change-required': ({ t }) => t('account.forcedBody'),
  'username-taken': ({ t }) => t('admin.users.form.usernameTaken'),
  'last-admin': ({ t }) => t('errors.lastAdmin'),
  'self-demote': ({ t }) => t('admin.users.blocked.selfDemote'),
  'self-lock': ({ t }) => t('admin.users.blocked.selfLock'),
  'self-reset': ({ t }) => t('admin.users.blocked.selfReset'),
  'model-disabled': ({ t }) => t('errors.modelDisabled'),
  'model-status': ({ t }) => t('errors.modelStatus'),
  'export-too-large': ({ t, language, app }) => {
    const rows = numberProperty(app, 'rowCount');
    const max = numberProperty(app, 'maxRows');
    if (rows === null || max === null) return null;
    return t('errors.exportTooLarge', {
      rows: formatNumber(rows, language),
      max: formatNumber(max, language),
    });
  },
  'invalid-date-range': ({ t }) => ({ text: t('errors.dateRange'), keepDetail: true }),
};

/** Every problem type with its own text, for the test that holds the list of core's types. */
export const PROBLEM_TYPES = Object.keys(TYPE_TEXTS);

function plain(lead: string): ProblemText {
  return { lead, detail: null, fields: [] };
}

/** The server's sentence as a detail, unless it only repeats the lead or a general sentence. */
function detailOf(app: AppError, lead: string): string | null {
  const sentence = app.detail.trim();
  if (!sentence || sentence === app.title) return null;
  if (GENERAL_SENTENCES.has(sentence)) return null;
  if (sentence.toLowerCase() === lead.trim().toLowerCase()) return null;
  return sentence;
}

function byStatusText(
  texts: StatusTexts | undefined,
  status: number | null,
  app: AppError,
): ProblemText | null {
  const own = status === null ? undefined : texts?.[status];
  if (own === undefined) return null;
  if (typeof own === 'string') return plain(own);
  return { lead: own.text, detail: detailOf(app, own.text), fields: app.fieldErrors };
}

function generalStatus(error: unknown, app: AppError, status: number, t: TFunction): ProblemText {
  const withBody = hasProblemBody(error);
  const lead =
    app.fieldErrors.length > 0
      ? t('errors.validation')
      : status === 401
        ? t('auth.sessionExpired')
        : status === 403
          ? t('errors.forbidden')
          : status === 404
            ? t('errors.notFound')
            : status === 409
              ? t('errors.conflict')
              : status === 429
                ? t('errors.tooManyRequests')
                : status === 504
                  ? t('errors.timeout')
                  : status >= 500
                    ? t('errors.server', { status })
                    : t('errors.rejected', { status });
  return {
    lead,
    detail: withBody ? detailOf(app, lead) : null,
    fields: app.fieldErrors,
  };
}

/**
 * Turns anything thrown by the API layer into a line in the language of the page, an English
 * sentence from the server when that says more, and the server's field messages. It decides what
 * to say; the caller draws it.
 */
export function describeProblem(
  error: unknown,
  t: TFunction,
  language: string,
  byStatus?: StatusTexts,
): ProblemText {
  if (error instanceof RefreshDeferredError) return plain(t('auth.refreshDeferred'));
  if (error instanceof SessionExpiredError) return plain(t('auth.sessionExpired'));
  if (error instanceof StorageUploadError) {
    return plain(
      error.status === null
        ? t('errors.storageNetwork')
        : t('errors.storage', { status: error.status }),
    );
  }
  if (!isAxiosError(error)) {
    const text = error instanceof Error ? error.message.trim() : '';
    const lead = t('common.unexpectedError');
    return { lead, detail: text && text !== lead ? text : null, fields: [] };
  }

  const status = error.response?.status ?? null;
  if (status === null) {
    const slow = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
    return plain(slow ? t('errors.timeout') : t('errors.network'));
  }

  const app = toAppError(error, '');
  if (app.type !== null) {
    const text = TYPE_TEXTS[lastSegment(app.type)]?.({ t, language, error, app });
    if (text) {
      if (typeof text === 'string') return plain(text);
      return { lead: text.text, detail: detailOf(app, text.text), fields: app.fieldErrors };
    }
  }
  const own = byStatusText(byStatus, status, app);
  if (own) return own;
  return generalStatus(error, app, status, t);
}
