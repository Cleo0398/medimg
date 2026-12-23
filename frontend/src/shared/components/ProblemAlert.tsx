import { Alert, Button } from 'antd';
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { describeProblem, type StatusTexts } from '@/shared/lib/problemText';
import { ProblemBody } from './ProblemBody';

interface ProblemAlertProps {
  error: unknown;
  /** Optional heading in the language of the page; without it the line about the error is the heading. */
  title?: string;
  /** Replaces what follows the heading (the server's sentence and field errors). */
  description?: ReactNode;
  /** What a status means at this call, in place of the general line. */
  byStatus?: StatusTexts;
  onRetry?: () => void;
  style?: CSSProperties;
}

/** Renders an RFC 7807 ProblemDetail (or any error) as an Ant Design alert. */
export function ProblemAlert({
  error,
  title,
  description,
  byStatus,
  onRetry,
  style,
}: ProblemAlertProps) {
  const { t, i18n } = useTranslation();
  const text = describeProblem(error, t, i18n.language, byStatus);
  const hasMore = text.detail !== null || text.fields.length > 0;
  const body =
    description ??
    (title || hasMore ? (
      <>
        {title ? <div>{text.lead}</div> : null}
        <ProblemBody detail={text.detail} fields={text.fields} />
      </>
    ) : undefined);
  return (
    <Alert
      type="error"
      showIcon
      className="problem-alert"
      style={style}
      title={title ?? text.lead}
      description={body}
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
