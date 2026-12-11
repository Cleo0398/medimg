import {
  AppstoreOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { Button, Card, Typography } from 'antd';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

interface CasesEmptyProps {
  /** The search text, when the list is empty because nothing matched it. */
  search: string;
  canCreate: boolean;
  onCreate: () => void;
  onClearSearch: () => void;
}

/** The list card when there is nothing to show: no cases at all, or none that match a search. */
export function CasesEmpty({ search, canCreate, onCreate, onClearSearch }: CasesEmptyProps) {
  const { t } = useTranslation();
  const matching = search !== '';
  return (
    <Card className="cases-empty">
      <div className="cases-empty__body">
        <span className="cases-empty__icon" aria-hidden="true">
          {matching ? <SearchOutlined /> : <FolderOpenOutlined />}
        </span>
        <Typography.Title level={5} className="cases-empty__title">
          {t(matching ? 'cases.noMatch' : 'cases.empty')}
        </Typography.Title>
        {matching ? (
          <Button onClick={onClearSearch}>{t('cases.clearSearch')}</Button>
        ) : (
          <>
            <Typography.Text type="secondary">{t('cases.trySamplesHint')}</Typography.Text>
            <div className="cases-empty__actions">
              {canCreate && (
                <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>
                  {t('cases.newCase')}
                </Button>
              )}
              <Link to="/samples" className="cases-empty__samples">
                <AppstoreOutlined /> {t('cases.trySamples')}
              </Link>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
