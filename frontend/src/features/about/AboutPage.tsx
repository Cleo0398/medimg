import { ArrowLeftOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { selectIsAuthenticated, useAuthStore } from '@/features/auth/authStore';
import { LanguageSwitch } from '@/features/layout/LanguageSwitch';
import { DataSources } from './DataSources';
import { ModelSummary } from './ModelSummary';
import cards from './modelCards.json';

/** Scrolls to the element the address hash names and moves focus to it (router does neither). */
function useHashFocus(hash: string) {
  useEffect(() => {
    let id: string;
    try {
      id = decodeURIComponent(hash.slice(1));
    } catch {
      return; // a malformed escape such as "%E0": there is no target to go to
    }
    const target = id ? document.getElementById(id) : null;
    if (!target) return;
    target.scrollIntoView({ block: 'start' });
    target.focus({ preventScroll: true });
  }, [hash]);
}

/** Which locale texts describe which model, by model code. */
const MODEL_TEXTS = { 'cxr-multilabel': 'cxr', 'ct-totalseg': 'ct' } as const;

/**
 * `/about`: public, text only, no API call. What the models are, what data they and the samples
 * come from, under which terms. Outside the sign-in guard, so it opens for everyone.
 */
export default function AboutPage() {
  const { t } = useTranslation();
  const { hash } = useLocation();
  const signedIn = useAuthStore(selectIsAuthenticated);
  useHashFocus(hash);

  return (
    <div className="about-page">
      <a className="about-skip" href="#main">
        {t('about.skip')}
      </a>
      <div className="demo-banner demo-banner--static" role="note">
        {t('banner.demo')}
      </div>
      <header className="about-header">
        <span className="about-page__brand">
          <svg viewBox="0 0 32 32" width="22" height="22" aria-hidden>
            <path
              d="M6 16h5l2.5-7 5 14 2.5-7h5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {t('common.appName')}
        </span>
        <span className="about-page__actions">
          <LanguageSwitch />
          <Link to={signedIn ? '/dashboard' : '/login'} className="about-back">
            <ArrowLeftOutlined aria-hidden /> {signedIn ? t('about.backToApp') : t('auth.title')}
          </Link>
        </span>
      </header>

      <main id="main" tabIndex={-1} className="about-page__body">
        <h1>{t('about.title')}</h1>
        <nav aria-label={t('about.navLabel')} className="about-nav">
          <Link to={{ hash: '#what' }}>{t('about.nav.what')}</Link>
          <Link to={{ hash: '#models' }}>{t('about.nav.models')}</Link>
          <Link to={{ hash: '#data' }}>{t('about.nav.data')}</Link>
        </nav>

        <section aria-labelledby="what">
          <h2 id="what" tabIndex={-1}>
            {t('about.nav.what')}
          </h2>
          <div role="note" className="about-note">
            <InfoCircleOutlined aria-hidden />
            <p>
              <strong>{t('about.what.lead')}</strong> {t('about.what.body')}
            </p>
          </div>
        </section>

        <section aria-labelledby="models">
          <h2 id="models" tabIndex={-1}>
            {t('about.nav.models')}
          </h2>
          <p>{t('about.models.intro')}</p>
          {cards.cards.map((card) => (
            <ModelSummary
              key={card.code}
              card={card}
              name={MODEL_TEXTS[card.code as keyof typeof MODEL_TEXTS]}
            />
          ))}
        </section>

        <section aria-labelledby="data">
          <h2 id="data" tabIndex={-1}>
            {t('about.nav.data')}
          </h2>
          <p>{t('about.data.intro')}</p>
          <DataSources />
        </section>
      </main>

      <footer className="about-footer">{t('about.footer')}</footer>
    </div>
  );
}
