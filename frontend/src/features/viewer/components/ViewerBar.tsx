import { ArrowLeftOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import type { Uuid } from '@/api/types';

/** The way back to the case, then a divider and the study tags. */
export function ViewerBarLead({ patientId, tags }: { patientId: Uuid; tags: ReactNode }) {
  const { t } = useTranslation();
  return (
    <>
      <Link to={`/cases/${patientId}`} className="back-link back-link--dark viewer-bar__back">
        <ArrowLeftOutlined /> {t('viewer.backToCase')}
      </Link>
      <span className="viewer-bar__divider" aria-hidden />
      {tags}
    </>
  );
}

/**
 * Top of the image column: the back link, the study tags and, pushed right, the report actions.
 * A CT study has no such row of its own: its MPR | 3D tab bar plays this part.
 */
export function ViewerBar({
  patientId,
  tags,
  actions,
}: {
  patientId: Uuid;
  tags: ReactNode;
  actions: ReactNode;
}) {
  return (
    <div className="viewer-bar">
      <ViewerBarLead patientId={patientId} tags={tags} />
      <div className="viewer-bar__actions">{actions}</div>
    </div>
  );
}
