import { CheckCircleFilled } from '@ant-design/icons';
import { Skeleton, Tooltip } from 'antd';
import { useTranslation } from 'react-i18next';
import type { SeriesDto, StudyDto } from '@/api/types';
import { PresignedThumbnail } from '@/shared/components/PresignedThumbnail';

interface SeriesSidebarProps {
  study: StudyDto | undefined;
  loading: boolean;
  selectedId: string | undefined;
  onSelect: (seriesId: string) => void;
  /** A thumbnail failed to load (its presigned URL may have expired). */
  onThumbnailError: () => void;
}

function seriesSize(s: SeriesDto): string {
  return s.dims ? s.dims.join('×') : `${s.cols}×${s.rows}`;
}

export function SeriesSidebar({
  study,
  loading,
  selectedId,
  onSelect,
  onThumbnailError,
}: SeriesSidebarProps) {
  const { t } = useTranslation();
  return (
    <aside className="viewer-page__series">
      <div className="viewer-page__series-title">{t('viewer.series')}</div>
      {loading && <Skeleton.Image active style={{ width: 112, height: 112 }} />}
      {study?.series.map((s) => (
        <button
          key={s.id}
          type="button"
          className={`series-thumb${s.id === selectedId ? ' series-thumb--active' : ''}`}
          onClick={() => onSelect(s.id)}
          aria-pressed={s.id === selectedId}
        >
          <PresignedThumbnail
            url={s.thumbnailUrl}
            alt={s.modality}
            className="series-thumb__img"
            onError={onThumbnailError}
          />
          {s.id === selectedId && (
            <CheckCircleFilled
              className="series-thumb__badge"
              data-testid="series-active-badge"
              aria-hidden
            />
          )}
          <Tooltip title={`${s.modality} · ${seriesSize(s)}`}>
            <span className="series-thumb__caption">
              {s.modality} · {seriesSize(s)}
            </span>
          </Tooltip>
        </button>
      ))}
    </aside>
  );
}
