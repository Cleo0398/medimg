import { describe, expect, it } from 'vitest';
import type { FindingDto, FindingReview, ReviewDecision } from '@/api/types';
import { FINDING_LABELS } from '@/i18n/glossary';
import { en } from '@/i18n/locales/en';
import { ja } from '@/i18n/locales/ja';
import { ko } from '@/i18n/locales/ko';
import { vi as viMessages } from '@/i18n/locales/vi';
import { findingDisplay, labelDisplay, type LabelMaps } from './labelNames';

const ROWS: [label: string, en: string, vi: string][] = [
  ['Atelectasis', 'Atelectasis', 'Xẹp phổi'],
  ['Consolidation', 'Consolidation', 'Đông đặc phổi'],
  ['Infiltration', 'Infiltration', 'Thâm nhiễm phổi'],
  ['Pneumothorax', 'Pneumothorax', 'Tràn khí màng phổi'],
  ['Edema', 'Edema', 'Phù phổi'],
  ['Emphysema', 'Emphysema', 'Khí phế thũng'],
  ['Fibrosis', 'Fibrosis', 'Xơ hoá phổi'],
  ['Effusion', 'Pleural effusion', 'Tràn dịch màng phổi'],
  ['Pneumonia', 'Pneumonia', 'Viêm phổi'],
  ['Pleural_Thickening', 'Pleural thickening', 'Dày màng phổi'],
  ['Cardiomegaly', 'Cardiomegaly', 'Bóng tim to'],
  ['Nodule', 'Nodule', 'Nốt mờ phổi'],
  ['Mass', 'Mass', 'Khối mờ phổi'],
  ['Hernia', 'Hernia', 'Thoát vị hoành'],
  ['Lung Lesion', 'Lung lesion', 'Tổn thương phổi'],
  ['Fracture', 'Fracture', 'Gãy xương'],
  ['Lung Opacity', 'Lung opacity', 'Vùng mờ phổi'],
  ['Enlarged Cardiomediastinum', 'Enlarged cardiomediastinum', 'Trung thất giãn rộng'],
];

const MAPS: Record<'vi' | 'en', LabelMaps> = {
  vi: { findingLabels: viMessages.findingLabels, structures: viMessages.structures },
  en: { findingLabels: en.findingLabels, structures: en.structures },
};

function finding(over: Partial<FindingDto>): FindingDto {
  return {
    id: 'f1',
    label: 'Cardiomegaly',
    confidence: 0.8,
    volumeMl: null,
    bbox: null,
    reviewStatus: 'PENDING',
    review: null,
    source: 'AI',
    seriesId: 's1',
    annotationId: null,
    version: 0,
    ...over,
  };
}

describe('label display names', () => {
  it('has the 18 chest X-ray rows in both languages', () => {
    expect(Object.keys(viMessages.findingLabels)).toHaveLength(18);
    expect(Object.keys(en.findingLabels).sort()).toEqual(ROWS.map((r) => r[0]).sort());
  });

  it.each(ROWS)('names %s in vi and en', (label, enName, viName) => {
    expect(labelDisplay(label, MAPS.vi)).toEqual({ text: viName, model: label });
    const english = labelDisplay(label, MAPS.en);
    expect(english.text).toBe(enName);
    expect(english.model).toBe(enName === label ? null : label);
  });

  it('keeps an unknown label as stored, with underscores turned into spaces', () => {
    for (const language of ['vi', 'en'] as const) {
      expect(labelDisplay('Foo_Bar', MAPS[language])).toEqual({ text: 'Foo Bar', model: null });
    }
  });

  it('names a segmented structure without a model line', () => {
    expect(labelDisplay('liver', MAPS.vi)).toEqual({
      text: viMessages.structures.liver,
      model: null,
    });
    expect(labelDisplay('liver', MAPS.en)).toEqual({ text: 'Liver', model: null });
  });
});

describe('finding display names', () => {
  const nameOf = (label: string) => labelDisplay(label, MAPS.vi);
  const review = (status: ReviewDecision, label: string | null): FindingReview => ({
    status,
    label,
    note: null,
    reviewedBy: { id: 'u1', fullName: 'Dr. Demo' },
    reviewedAt: '2026-12-10T08:00:00Z',
  });

  it('maps an AI finding', () => {
    expect(findingDisplay(finding({}), nameOf)).toEqual({
      text: 'Bóng tim to',
      model: 'Cardiomegaly',
    });
  });

  it('maps an AI finding that a doctor accepted', () => {
    const accepted = finding({ reviewStatus: 'ACCEPTED', review: review('ACCEPTED', null) });
    expect(findingDisplay(accepted, nameOf).text).toBe('Bóng tim to');
  });

  it("keeps a doctor's corrected label as written", () => {
    const edited = finding({ reviewStatus: 'EDITED', review: review('EDITED', 'Nodule_x') });
    expect(findingDisplay(edited, nameOf)).toEqual({ text: 'Nodule x', model: null });
  });

  it('keeps a label the doctor added as written', () => {
    expect(findingDisplay(finding({ source: 'MANUAL', label: 'Nodule' }), nameOf)).toEqual({
      text: 'Nodule',
      model: null,
    });
  });
});

describe.each([
  ['ja', ja],
  ['ko', ko],
] as const)('the 18 chest X-ray labels in %s', (language, messages) => {
  const maps: LabelMaps = {
    findingLabels: messages.findingLabels,
    structures: messages.structures,
  };

  it('resolve to the names of the glossary and keep the model name for the tooltip', () => {
    expect(FINDING_LABELS).toHaveLength(ROWS.length);
    for (const [label] of ROWS) {
      const entry = FINDING_LABELS.find((candidate) => candidate.key === `findingLabels.${label}`);
      expect(entry, label).toBeDefined();
      expect(labelDisplay(label, maps)).toEqual({ text: entry?.[language], model: label });
    }
  });
});
