import type { TFunction } from 'i18next';
import type { FindingDto, ModelDto, PredictionDto } from '@/api/types';
import { formatScore, formatVolumeMl } from '@/shared/lib/format';
import { findingDisplay, type LabelDisplay } from './labelNames';

/** Decision threshold used when a run was started without one (the worker default). */
export const DEFAULT_THRESHOLD = 0.5;

/**
 * Sorts by score, then by volume, highest first (the server already sorts, but do not rely
 * on it). Findings without a value sort last.
 */
export function sortFindings(findings: readonly FindingDto[]): FindingDto[] {
  const score = (f: FindingDto) => f.confidence ?? f.volumeMl ?? Number.NEGATIVE_INFINITY;
  return [...findings].sort((a, b) => score(b) - score(a));
}

/** Threshold the run was started with. */
export function runThreshold(prediction: Pick<PredictionDto, 'params'>): number {
  return prediction.params.threshold ?? DEFAULT_THRESHOLD;
}

/** A segmentation run reports structures with a volume instead of a score. */
export function isSegmentationResult(prediction: Pick<PredictionDto, 'findings' | 'artifacts'>) {
  return (
    (prediction.artifacts?.meshes.length ?? 0) > 0 ||
    prediction.artifacts?.segmentation != null ||
    prediction.findings.some((f) => f.volumeMl != null)
  );
}

export function isSegmentationModel(model: Pick<ModelDto, 'task'> | null | undefined): boolean {
  return model?.task === 'SEGMENTATION_3D';
}

/** "0.87" for a classification score, "1,520 ml" for a segmented structure, "" when neither is known. */
export function findingValue(finding: FindingDto, language: string): string {
  if (finding.confidence != null) return formatScore(finding.confidence, language);
  if (finding.volumeMl != null) return formatVolumeMl(finding.volumeMl, language);
  return '';
}

/**
 * "Cardiomegaly · score 0.87" for a scored finding; the name and its volume for a structure. The
 * model's own name comes back too, when the shown name is not it.
 */
export function topFinding(
  finding: FindingDto,
  language: string,
  t: TFunction,
  nameOf: (label: string) => LabelDisplay,
): { text: string; model: string | null } {
  const { text: name, model } = findingDisplay(finding, nameOf);
  if (finding.confidence != null) {
    return {
      text: t('ai.topScore', { label: name, score: formatScore(finding.confidence, language) }),
      model,
    };
  }
  return { text: `${name} · ${findingValue(finding, language)}`, model };
}

export function topFindingText(
  finding: FindingDto,
  language: string,
  t: TFunction,
  nameOf: (label: string) => LabelDisplay,
): string {
  return topFinding(finding, language, t, nameOf).text;
}
