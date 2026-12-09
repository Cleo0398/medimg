import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from '@/shared/components/ExternalLink';
import cards from './modelCards.json';
import { SourceQuote } from './SourceQuote';
import {
  FONT_COPYRIGHT,
  FONT_TERMS,
  NIH_ACKNOWLEDGEMENT,
  NIH_CITATION,
  NIH_DOWNLOAD,
  NIH_LABEL_ACCURACY,
  NIH_MIRROR_LINK,
  NIH_MIRROR_REVISION,
  NIH_TERMS,
  TS_CITATION,
  TS_SUBSET_RECORD,
  TS_SUBSET_TERMS,
  FONT_LICENCE_PATH,
} from './sources';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function Citation({ text, link }: { text: string; link?: { label: string; href: string } }) {
  return (
    <p lang="en" className="about-citation">
      {text} {link && <ExternalLink href={link.href}>{link.label}</ExternalLink>}
    </p>
  );
}

/** The sample data and the other third-party material, each with its source, terms and credit. */
export function DataSources() {
  const { t } = useTranslation();
  const nih = NIH_DOWNLOAD;
  return (
    <>
      <section aria-labelledby="nih-chestxray14" className="about-card">
        <h3 id="nih-chestxray14" tabIndex={-1}>
          {t('about.data.nih.name')}
        </h3>
        <dl className="about-dl">
          <Row label={t('about.label.usedFor')}>{t('about.data.nih.usedFor')}</Row>
          <Row label={t('about.label.source')}>
            <ExternalLink href={nih.href}>{nih.label}</ExternalLink>
          </Row>
          <Row label={t('about.label.terms')}>
            <SourceQuote quote={NIH_TERMS} gloss={t('about.data.nih.termsGloss')} />
          </Row>
          <Row label={t('about.label.ack')}>
            <SourceQuote quote={NIH_ACKNOWLEDGEMENT} gloss={t('about.data.nih.ackGloss')} />
          </Row>
          <Row label={t('about.label.citation')}>
            <Citation text={NIH_CITATION.text} link={NIH_CITATION.link} />
          </Row>
          <Row label={t('about.label.labels')}>
            <SourceQuote quote={NIH_LABEL_ACCURACY} gloss={t('about.data.nih.labelsGloss')} />
          </Row>
          <Row label={t('about.label.mirror')}>
            <ExternalLink href={NIH_MIRROR_LINK.href}>{NIH_MIRROR_LINK.label}</ExternalLink>
            <div lang="en" className="about-citation">
              {NIH_MIRROR_REVISION}
            </div>
          </Row>
          <Row label={t('about.label.note')}>
            <p>{t('about.data.nih.note')}</p>
          </Row>
        </dl>
      </section>

      <section aria-labelledby="totalsegmentator-subset" className="about-card">
        <h3 id="totalsegmentator-subset" tabIndex={-1}>
          {t('about.data.ts.name')}
        </h3>
        <dl className="about-dl">
          <Row label={t('about.label.usedFor')}>{t('about.data.ts.usedFor')}</Row>
          <Row label={t('about.label.source')}>
            <ExternalLink href={TS_SUBSET_RECORD.href}>{TS_SUBSET_RECORD.label}</ExternalLink>
          </Row>
          <Row label={t('about.label.terms')}>
            <SourceQuote quote={TS_SUBSET_TERMS} gloss={t('about.data.ts.termsGloss')} />
          </Row>
          <Row label={t('about.label.citation')}>
            <Citation text={TS_CITATION.text} link={TS_CITATION.link} />
          </Row>
          <Row label={t('about.label.ack')}>{t('about.data.ts.ack')}</Row>
        </dl>
      </section>

      <section aria-labelledby="input-check-statistics" className="about-card">
        <h3 id="input-check-statistics" tabIndex={-1}>
          {t('about.data.stats.name')}
        </h3>
        <dl className="about-dl">
          <Row label={t('about.label.usedFor')}>{t('about.data.stats.usedFor')}</Row>
          <Row label={t('about.label.source')}>
            <ExternalLink href={nih.href}>{nih.label}</ExternalLink>
          </Row>
          <Row label={t('about.label.terms')}>{t('about.data.stats.terms')}</Row>
          <Row label={t('about.label.citation')}>
            <Citation text={NIH_CITATION.text} link={NIH_CITATION.link} />
          </Row>
          <Row label={t('about.label.ack')}>{t('about.data.stats.ack')}</Row>
        </dl>
      </section>

      <section aria-labelledby="report-font" className="about-card">
        <h3 id="report-font" tabIndex={-1}>
          {t('about.data.font.name')}
        </h3>
        <dl className="about-dl">
          <Row label={t('about.label.usedFor')}>{t('about.data.font.usedFor')}</Row>
          <Row label={t('about.label.source')}>
            <ExternalLink href={`${cards.githubBase}${FONT_LICENCE_PATH}`}>
              {t('about.data.font.sourceLink')}
            </ExternalLink>
          </Row>
          <Row label={t('about.label.terms')}>
            <SourceQuote
              quote={FONT_TERMS(cards.githubBase)}
              gloss={t('about.data.font.termsGloss')}
            />
          </Row>
          <Row label={t('about.label.citation')}>
            <p lang="en" className="about-citation">
              {FONT_COPYRIGHT}
            </p>
          </Row>
        </dl>
      </section>
    </>
  );
}
