import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { selectIsAuthenticated, useAuthStore } from '@/features/auth/authStore';
import { LanguageSwitch } from '@/features/layout/LanguageSwitch';
import cards from './modelCards.json';

/** Scrolls to the element the address hash names and moves focus to it (router does neither). */
function useHashFocus(hash: string) {
  useEffect(() => {
    const id = decodeURIComponent(hash.slice(1));
    const target = id ? document.getElementById(id) : null;
    if (!target) return;
    target.scrollIntoView();
    target.focus();
  }, [hash]);
}

/**
 * `/about`: public, text only, no API call. What the models are, what data they and the samples
 * come from. Outside the sign-in guard, so it opens for everyone.
 */
export default function AboutPage() {
  const { t } = useTranslation();
  const { hash } = useLocation();
  const signedIn = useAuthStore(selectIsAuthenticated);
  useHashFocus(hash);

  return (
    <div className="about-page">
      <div className="demo-banner demo-banner--static" role="note">
        {t('banner.demo')}
      </div>
      <header className="about-page__header">
        <span className="about-page__brand">{t('common.appName')}</span>
        <span className="about-page__actions">
          <LanguageSwitch />
          {signedIn ? (
            <Link to="/dashboard">{t('about.backToApp')}</Link>
          ) : (
            <Link to="/login">{t('about.backToSignIn')}</Link>
          )}
        </span>
      </header>
      <main className="about-page__body">
        <h1>{t('about.title')}</h1>

        <section aria-labelledby="what">
          <h2 id="what" tabIndex={-1}>
            {t('about.sections.what')}
          </h2>
          <p>{t('about.whatIntro')}</p>
        </section>

        <section aria-labelledby="models">
          <h2 id="models" tabIndex={-1}>
            {t('about.sections.models')}
          </h2>
          {cards.cards.map((card) => (
            <section key={card.code} aria-labelledby={card.code}>
              <h3 id={card.code} tabIndex={-1}>
                {t(`about.models.${card.code}` as 'about.models.cxr-multilabel')}
              </h3>
              <p>{t('about.versionLine', { version: card.version })}</p>
            </section>
          ))}
        </section>

        <section aria-labelledby="data">
          <h2 id="data" tabIndex={-1}>
            {t('about.sections.data')}
          </h2>
          <p>{t('about.dataIntro')}</p>
        </section>
      </main>
    </div>
  );
}
