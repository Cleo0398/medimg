import { ExportOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

interface ExternalLinkProps {
  href: string;
  /** Text that names the destination. */
  children: ReactNode;
  className?: string;
}

/**
 * A link that opens in a new tab. The icon carries the accessible "opens in a new tab" note, so
 * the meaning does not rest on the icon's look alone.
 */
export function ExternalLink({ href, children, className }: ExternalLinkProps) {
  const { t } = useTranslation();
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
      {children}{' '}
      <ExportOutlined
        role="img"
        aria-label={t('common.opensInNewTab')}
        style={{ fontSize: '0.85em' }}
      />
    </a>
  );
}
