import { PictureOutlined } from '@ant-design/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { hasText } from '@/features/viewer/lib/hasText';

/** What shows where there is no picture: a case without studies, or a study's modality. */
export type ThumbnailPlaceholder = 'noStudy' | { modality: string | null; bodyPart: string | null };

interface PresignedThumbnailProps {
  /** Presigned GET URL; a refetch of its owner returns a fresh one. */
  url: string | null | undefined;
  alt: string;
  /** Base class; the placeholder also gets `${className}--empty`. */
  className: string;
  /** Called once per URL that fails, so the owner can refetch fresh URLs. */
  onError: () => void;
  /** Width and height of the picture in px, so the layout does not move while it loads. */
  size?: number;
  /** A named tile in place of the picture; without it the placeholder is an icon named `alt`. */
  placeholder?: ThumbnailPlaceholder;
}

/**
 * Thumbnail behind a presigned URL. Presigned URLs expire after 15 minutes: a failed URL shows a
 * placeholder and asks the owner to refetch, once per URL, so an expired page heals itself while a
 * thumbnail that is really missing does not loop.
 */
export function PresignedThumbnail({
  url,
  alt,
  className,
  onError,
  size,
  placeholder,
}: PresignedThumbnailProps) {
  const { t } = useTranslation();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (!url || failedUrl === url) {
    if (placeholder === 'noStudy') {
      const label = t('cases.noStudies');
      return (
        <div
          className={`${className} ${className}--empty ${className}--no-study`}
          role="img"
          aria-label={label}
        >
          <PictureOutlined aria-hidden aria-label={undefined} />
          <span aria-hidden="true">{label}</span>
        </div>
      );
    }
    if (placeholder) {
      const label = [placeholder.modality, placeholder.bodyPart].filter(hasText).join(' ');
      if (!label) {
        return (
          <div className={`${className} ${className}--empty`} aria-hidden="true">
            <PictureOutlined />
          </div>
        );
      }
      return (
        <div
          className={`${className} ${className}--empty ${className}--modality`}
          role="img"
          aria-label={label}
        >
          <span aria-hidden="true">{placeholder.modality}</span>
          {placeholder.bodyPart && (
            <span aria-hidden="true" className={`${className}__part`}>
              {placeholder.bodyPart}
            </span>
          )}
        </div>
      );
    }
    return (
      <div className={`${className} ${className}--empty`} role="img" aria-label={alt}>
        <PictureOutlined />
      </div>
    );
  }
  return (
    <img
      className={className}
      src={url}
      alt={alt}
      loading="lazy"
      width={size}
      height={size}
      onError={() => {
        setFailedUrl(url);
        onError();
      }}
    />
  );
}
