import { Alert, Button } from 'antd';
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toAppError } from '@/api/problem';

interface ProblemAlertProps {
  error: unknown;
  /** Optional heading; defaults to the ProblemDetail `title`. */
  title?: string;
  /** Replaces the server's `detail` (and field errors), e.g. with a translated text. */
  description?: ReactNode;
  onRetry?: () => void;
  style?: CSSProperties;
}

/** Renders an RFC 7807 ProblemDetail (or any error) as an Ant Design alert. */
export function ProblemAlert({ error, title, description, onRetry, style }: ProblemAlertProps) {
  const { t } = useTranslation();
  const e = toAppError(error, t('common.unexpectedError'));
  const detail = (
    <>
      <div>{e.detail}</div>
      {e.fieldErrors.length > 0 && (
        <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
          {e.fieldErrors.map((f, i) => (
            <li key={`${f.field ?? ''}-${i}`}>
              {f.field ? <strong>{f.field}: </strong> : null}
              {f.message}
            </li>
          ))}
        </ul>
      )}
    </>
  );
  return (
    <Alert
      type="error"
      showIcon
      style={style}
      title={title ?? e.title ?? e.detail}
      description={description ?? (title || e.title ? detail : undefined)}
      action={
        onRetry ? (
          <Button type="link" size="small" onClick={onRetry}>
            {t('common.retry')}
          </Button>
        ) : undefined
      }
    />
  );
}
