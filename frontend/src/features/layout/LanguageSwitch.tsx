import { GlobalOutlined } from '@ant-design/icons';
import { App, Segmented } from 'antd';
import { useTranslation } from 'react-i18next';
import { OFFERED_LANGUAGES, setLanguage } from '@/i18n';

type Offered = (typeof OFFERED_LANGUAGES)[number];

const LABELS: Record<Offered, string> = { vi: 'VI', en: 'EN' };

export function LanguageSwitch() {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const value: Offered = i18n.language === 'en' ? 'en' : 'vi';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <GlobalOutlined aria-label={t('header.language')} />
      <Segmented<Offered>
        size="small"
        value={value}
        options={OFFERED_LANGUAGES.map((l) => ({ label: LABELS[l], value: l }))}
        onChange={(lng) => {
          setLanguage(lng).catch(() => {
            void message.error(t('header.languageLoadFailed'));
          });
        }}
      />
    </span>
  );
}
