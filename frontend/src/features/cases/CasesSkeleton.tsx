import { Card, Skeleton } from 'antd';
import { useTranslation } from 'react-i18next';

const ROWS = [0, 1, 2, 3, 4];

/** Placeholder rows with the shape of the list while the first page loads. */
export function CasesSkeleton() {
  const { t } = useTranslation();
  return (
    <Card className="cases-skeleton" aria-busy="true">
      <span role="status" className="sr-only">
        {t('common.loading')}
      </span>
      {ROWS.map((row) => (
        <div key={row} className="cases-skeleton__row" aria-hidden="true">
          <Skeleton.Image active className="cases-skeleton__thumb" />
          <Skeleton.Input active block />
        </div>
      ))}
    </Card>
  );
}
