import { App } from 'antd';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { isFromFormerUser } from '@/api/http';
import { ProblemBody } from '@/shared/components/ProblemBody';
import { describeProblem, type StatusTexts } from './problemText';

interface ProblemToastOptions {
  /** Said before the line about the error, e.g. what was being done. */
  prefix?: string;
  /** What a status means at this call, in place of the general line. */
  byStatus?: StatusTexts;
}

const TOAST_SECONDS = 6;

/**
 * Shows an error as a toast: the line in the language of the page, then the server's English
 * sentence marked as such.
 */
export function useProblemToast() {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  return useCallback(
    (error: unknown, options: ProblemToastOptions = {}) => {
      if (isFromFormerUser(error)) return;
      const text = describeProblem(error, t, i18n.language, options.byStatus);
      void message.error({
        className: 'problem-toast',
        duration: TOAST_SECONDS,
        content: (
          <>
            <span>{options.prefix ? `${options.prefix}: ${text.lead}` : text.lead}</span>
            <ProblemBody detail={text.detail} fields={text.fields} />
          </>
        ),
      });
    },
    [t, i18n.language, message],
  );
}
