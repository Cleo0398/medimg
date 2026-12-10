import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { FindingDto } from '@/api/types';
import { displayLabel } from '@/features/review/reviewModel';

/** A label as the user sees it, and the model's own name when the two differ. */
export interface LabelDisplay {
  text: string;
  /** The label as the model writes it, only when `text` is not already that name. */
  model: string | null;
}

export interface LabelMaps {
  /** Chest X-ray labels as stored, to the display name of the current language. */
  findingLabels: Readonly<Record<string, string>>;
  /** Segmented structures (`kidney_left`), to their name. */
  structures: Readonly<Record<string, string>>;
}

const has = (map: Readonly<Record<string, string>>, key: string) =>
  Object.prototype.hasOwnProperty.call(map, key);

/** The label as stored with underscores turned into spaces: the fallback for any other label. */
export function plainLabel(label: string): string {
  return label.replaceAll('_', ' ');
}

/** Display name of a model label; an unknown label is shown as stored, underscores as spaces. */
export function labelDisplay(label: string, maps: LabelMaps): LabelDisplay {
  if (has(maps.findingLabels, label)) {
    const text = maps.findingLabels[label] ?? label;
    return { text, model: text === label ? null : label };
  }
  if (has(maps.structures, label)) return { text: maps.structures[label] ?? label, model: null };
  return { text: plainLabel(label), model: null };
}

/** `labelDisplay` bound to the current language. */
export function useLabelName(): (label: string) => LabelDisplay {
  const { t } = useTranslation();
  return useCallback(
    (label: string) =>
      labelDisplay(label, {
        findingLabels: t('findingLabels', { returnObjects: true }),
        structures: t('structures', { returnObjects: true }),
      }),
    [t],
  );
}

/**
 * Name of a finding. Only the model's own label is mapped; a label a doctor wrote (an edited
 * finding, or one the doctor added) is shown as written.
 */
export function findingDisplay(
  finding: Pick<FindingDto, 'label' | 'review' | 'source'>,
  nameOf: (label: string) => LabelDisplay,
): LabelDisplay {
  const doctors = finding.source !== 'AI' || displayLabel(finding) !== finding.label;
  if (doctors) return { text: plainLabel(displayLabel(finding)), model: null };
  return nameOf(finding.label);
}
