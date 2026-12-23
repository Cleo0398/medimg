import { GlobalOutlined } from '@ant-design/icons';
import { App, Select } from 'antd';
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { setLanguage, SUPPORTED_LANGUAGES, type Language } from '@/i18n';

/** Each language written in itself, whatever language the page is in. */
const NAMES: Record<Language, string> = {
  vi: 'Tiếng Việt',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
};

function isSupported(language: string): language is Language {
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(language);
}

/**
 * Chooses the language of the page. The selected value draws its name and, for narrow screens,
 * its two-letter code; the stylesheet shows one of the two.
 */
export function LanguageSwitch() {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const nameId = useId();
  const latestChoice = useRef(0);
  const current: Language = isSupported(i18n.language) ? i18n.language : 'vi';

  const change = (language: Language) => {
    const choice = ++latestChoice.current;
    setLoading(true);
    setLanguage(language)
      .catch(() => {
        void message.error(t('header.languageLoadFailed'));
      })
      .finally(() => {
        if (choice === latestChoice.current) setLoading(false);
      });
  };

  return (
    <span className="lang-select">
      <GlobalOutlined aria-hidden className="lang-select__globe" />
      <Select<Language>
        size="small"
        className="lang-select__control"
        aria-label={t('header.language')}
        aria-describedby={nameId}
        value={current}
        loading={loading}
        popupMatchSelectWidth={false}
        classNames={{ popup: { root: 'lang-select__list' } }}
        options={SUPPORTED_LANGUAGES.map((language) => ({
          value: language,
          label: <span lang={language}>{NAMES[language]}</span>,
        }))}
        labelRender={({ value }) => {
          const language = value as Language;
          return (
            <>
              <span aria-hidden className="lang-select__code">
                {language.toUpperCase()}
              </span>
              <span id={nameId} lang={language} className="lang-select__name">
                {NAMES[language]}
              </span>
            </>
          );
        }}
        onChange={change}
      />
    </span>
  );
}
