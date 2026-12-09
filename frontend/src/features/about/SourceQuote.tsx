import { useTranslation } from 'react-i18next';
import { ExternalLink } from '@/shared/components/ExternalLink';
import type { SourceQuote as Quote } from './sources';

interface SourceQuoteProps {
  quote: Quote;
  /** Vietnamese gloss, shown only in Vietnamese (the quote itself stays English). */
  gloss: string;
}

/**
 * A quote in the words of its source. It is always English and marked as English, so a screen
 * reader does not mispronounce it. In Vietnamese the label says so and a labelled gloss follows:
 * the Vietnamese is never passed off as the source's wording.
 */
export function SourceQuote({ quote, gloss }: SourceQuoteProps) {
  const { t, i18n } = useTranslation();
  const [first, ...rest] = quote.lines;
  return (
    <div className="source-quote">
      <div className="source-quote__label">{t('about.quote.label')}</div>
      <blockquote lang="en" className="source-quote__text">
        {rest.length === 0 ? (
          first
        ) : (
          <ul>
            {quote.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        <footer>
          <cite>
            <ExternalLink href={quote.source.href}>{quote.source.label}</ExternalLink>
          </cite>
        </footer>
      </blockquote>
      {i18n.language === 'vi' && (
        <p className="source-quote__gloss">{t('about.quote.gloss', { gloss })}</p>
      )}
    </div>
  );
}
