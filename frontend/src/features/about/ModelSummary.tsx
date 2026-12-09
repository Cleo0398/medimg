import { Tag } from 'antd';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from '@/shared/components/ExternalLink';
import { formatNumber } from '@/shared/lib/format';
import { SourceQuote } from './SourceQuote';
import cards from './modelCards.json';
import { MODEL_LINKS, TOTAL_TASK_LICENCE, type SourceLink } from './sources';

type Card = (typeof cards.cards)[number];
const LIMITS = [1, 2, 3, 4, 5] as const;

function Links({ links }: { links: readonly SourceLink[] }) {
  return (
    <ul className="about-links">
      {links.map((l) => (
        <li key={l.href}>
          <ExternalLink href={l.href}>{l.label}</ExternalLink>
        </li>
      ))}
    </ul>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** Reads a figure of the facts file; a card without it is a mistake in the file, not in prose. */
function figure(card: Card, name: string): number {
  const value = (card as Record<string, unknown>)[name];
  if (typeof value !== 'number') throw new Error(`${card.code}: no ${name} in modelCards.json`);
  return value;
}

/**
 * One model on the About page: name, code and version (from the facts file), then the short
 * summary. Every number is interpolated from the facts file and formatted for the language.
 */
export function ModelSummary({ card, name }: { card: Card; name: 'cxr' | 'ct' }) {
  const { t, i18n } = useTranslation();
  const links = MODEL_LINKS[card.code];
  const n = (value: number) => formatNumber(value, i18n.language, 2);
  const common = { version: card.version };
  const xray = name === 'cxr';
  const figures = xray
    ? {
        labelCount: n(figure(card, 'labelCount')),
        maxHeatmaps: n(figure(card, 'maxHeatmaps')),
        threshold: n(figure(card, 'threshold')),
      }
    : {
        minSlices: n(figure(card, 'minSlices')),
        structureCount: n(figure(card, 'structureCount')),
        minVolumeMl: n(figure(card, 'minVolumeMl')),
        upstreamClassCount: n(figure(card, 'upstreamClassCount')),
      };
  const p = { ...common, ...figures };

  return (
    <section aria-labelledby={card.code} className="about-card">
      <h3 id={card.code} tabIndex={-1}>
        {t(`about.${name}.name`)}
      </h3>
      <div className="about-card__tags">
        <Tag variant="filled" className="about-code">
          {card.code}
        </Tag>
        <Tag variant="filled" className="about-code">
          {card.version}
        </Tag>
      </div>
      <dl className="about-dl">
        <Row label={t('about.label.use')}>{t(`about.${name}.use`, p)}</Row>
        <Row label={t('about.label.inputs')}>{t(`about.${name}.inputs`, p)}</Row>
        <Row label={t('about.label.outputs')}>{t(`about.${name}.outputs`, p)}</Row>
        {xray && <Row label={t('about.label.inputCheck')}>{t('about.cxr.inputCheck')}</Row>}
        <Row label={t('about.label.training')}>
          <p>{t(`about.${name}.training`)}</p>
          {links && <Links links={links.training} />}
        </Row>
        <Row label={t('about.label.licence')}>
          {xray ? (
            <p>{t('about.cxr.licence')}</p>
          ) : (
            <>
              <p>{t('about.ct.licence')}</p>
              <SourceQuote quote={TOTAL_TASK_LICENCE} gloss={t('about.ct.licenceGloss')} />
            </>
          )}
          {links && <Links links={links.licence} />}
        </Row>
        <Row label={t('about.label.limits')}>
          <ul>
            {LIMITS.map((i) => (
              <li key={i}>{t(`about.${name}.limit${i}`, p)}</li>
            ))}
          </ul>
        </Row>
      </dl>
      <p>
        <ExternalLink href={`${cards.githubBase}${card.card}`}>{t('about.cardLink')}</ExternalLink>
      </p>
    </section>
  );
}
