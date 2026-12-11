import { Skeleton, Typography } from 'antd';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PatientDto } from '@/api/types';
import { formatDateTime } from '@/shared/lib/format';
import { LastAiRunCell } from './LastAiRunCell';

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="case-summary__fact">
      <dt className="case-summary__label">{label}</dt>
      <dd className="case-summary__value">{children}</dd>
    </div>
  );
}

/** The facts of a case at the top of its page; the case code is the page title. */
export function CaseSummary({ patient }: { patient: PatientDto | undefined }) {
  const { t, i18n } = useTranslation();
  return (
    <section className="case-summary" aria-label={t('caseDetail.info')}>
      {patient ? (
        <>
          <dl className="case-summary__facts">
            <Fact label={t('cases.columns.birthYear')}>
              {patient.birthYear ?? t('common.none')}
            </Fact>
            <Fact label={t('cases.columns.sex')}>
              {patient.sex ? t(`cases.sex.${patient.sex}`) : t('common.none')}
            </Fact>
            <Fact label={t('cases.columns.studies')}>{patient.studyCount}</Fact>
            <Fact label={t('cases.columns.lastAi')}>
              <LastAiRunCell run={patient.lastAiRun} />
            </Fact>
            <Fact label={t('cases.columns.createdAt')}>
              {formatDateTime(patient.createdAt, i18n.language)}
            </Fact>
          </dl>
          <dl className="case-summary__note">
            <Fact label={t('cases.columns.note')}>
              <Typography.Text>{patient.note || t('common.none')}</Typography.Text>
            </Fact>
          </dl>
        </>
      ) : (
        <Skeleton active paragraph={{ rows: 2 }} />
      )}
    </section>
  );
}
