import { useTranslation } from 'react-i18next';
import { ExternalLink } from '@/shared/components/ExternalLink';
import cards from './modelCards.json';

/**
 * "Model card" for a model code, pointing at its place on the About page. It opens in a new tab so
 * that a reader in the middle of a review keeps the viewer as it is. Renders nothing for a model
 * that has no card.
 */
export function ModelCardLink({ code }: { code: string }) {
  const { t } = useTranslation();
  if (!cards.cards.some((c) => c.code === code)) return null;
  return (
    <ExternalLink href={`/about#${code}`} className="model-card-link">
      {t('about.modelCard')}
    </ExternalLink>
  );
}
