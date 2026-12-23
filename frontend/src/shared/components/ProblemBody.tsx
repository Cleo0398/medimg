import { useTranslation } from 'react-i18next';
import type { ProblemText } from '@/shared/lib/problemText';

/**
 * What the server said beyond the line of the page: its English sentence after a label that says
 * so, and its messages per field. Both are in English and marked with `lang="en"`.
 */
export function ProblemBody({ detail, fields }: Pick<ProblemText, 'detail' | 'fields'>) {
  const { t } = useTranslation();
  if (!detail && fields.length === 0) return null;
  return (
    <div className="problem-body">
      {detail && (
        <div className="problem-body__detail">
          <span className="problem-body__label">{t('errors.detail')}</span>{' '}
          <span lang="en" className="problem-body__sentence">
            {detail}
          </span>
        </div>
      )}
      {fields.length > 0 && (
        <ul className="problem-body__fields">
          {fields.map((f, i) => (
            <li key={`${f.field ?? ''}-${i}`}>
              {f.field ? (
                <strong lang="en" className="problem-body__field">
                  {f.field}:{' '}
                </strong>
              ) : null}
              <span lang="en" className="problem-body__sentence">
                {f.message}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
