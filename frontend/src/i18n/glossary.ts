/**
 * The fixed wording of the Japanese and Korean copy: the terms that must read the same on every
 * screen, and the safety texts. Only `glossary.test.ts` imports it, so it never reaches the app;
 * it checks that the message files keep to it.
 */
export interface GlossaryEntry {
  /** The dotted key of the message that carries the term. */
  key: string;
  ja: string;
  /** Written when the Korean copy is. */
  ko?: string;
  /** The public list or society the term was checked against, or "kept international: <reason>". */
  source: string;
}

const RADIOLOGY = 'Japan Radiological Society, radiological terminology list';
const RESPIRATORY = 'Japanese Respiratory Society, respiratory medicine terminology list';
const CIRCULATORY = 'Japanese Circulation Society, cardiovascular terminology list';
const ORTHOPAEDIC = 'Japanese Orthopaedic Association, orthopaedic terminology list';
const ANATOMICAL =
  'Japanese Association of Anatomists, anatomical terminology (Terminologia Anatomica, Japanese edition)';
const LOANWORD = 'kept as the katakana loanword that Japanese chest radiology uses for it';

/** The 18 labels of the X-ray model. */
export const FINDING_LABELS: readonly GlossaryEntry[] = [
  { key: 'findingLabels.Atelectasis', ja: '無気肺', source: RESPIRATORY },
  {
    key: 'findingLabels.Consolidation',
    ja: 'コンソリデーション',
    source: `${RADIOLOGY}; ${LOANWORD}`,
  },
  { key: 'findingLabels.Infiltration', ja: '浸潤影', source: RADIOLOGY },
  { key: 'findingLabels.Pneumothorax', ja: '気胸', source: RESPIRATORY },
  { key: 'findingLabels.Edema', ja: '肺水腫', source: RESPIRATORY },
  { key: 'findingLabels.Emphysema', ja: '肺気腫', source: RESPIRATORY },
  { key: 'findingLabels.Fibrosis', ja: '肺線維症', source: RESPIRATORY },
  { key: 'findingLabels.Effusion', ja: '胸水', source: RESPIRATORY },
  { key: 'findingLabels.Pneumonia', ja: '肺炎', source: RESPIRATORY },
  { key: 'findingLabels.Pleural_Thickening', ja: '胸膜肥厚', source: RESPIRATORY },
  { key: 'findingLabels.Cardiomegaly', ja: '心拡大', source: CIRCULATORY },
  { key: 'findingLabels.Nodule', ja: '結節影', source: RADIOLOGY },
  { key: 'findingLabels.Mass', ja: '腫瘤影', source: RADIOLOGY },
  { key: 'findingLabels.Hernia', ja: '横隔膜ヘルニア', source: RADIOLOGY },
  { key: 'findingLabels.Lung Lesion', ja: '肺病変', source: RADIOLOGY },
  { key: 'findingLabels.Fracture', ja: '骨折', source: ORTHOPAEDIC },
  { key: 'findingLabels.Lung Opacity', ja: '肺野陰影', source: RADIOLOGY },
  { key: 'findingLabels.Enlarged Cardiomediastinum', ja: '心縦隔陰影拡大', source: RADIOLOGY },
];

/** Organ names and the three viewing planes. */
export const ANATOMY: readonly GlossaryEntry[] = [
  { key: 'structures.liver', ja: '肝臓', source: ANATOMICAL },
  { key: 'structures.spleen', ja: '脾臓', source: ANATOMICAL },
  { key: 'structures.kidney_left', ja: '左腎', source: ANATOMICAL },
  { key: 'structures.kidney_right', ja: '右腎', source: ANATOMICAL },
  { key: 'structures.pancreas', ja: '膵臓', source: ANATOMICAL },
  { key: 'structures.stomach', ja: '胃', source: ANATOMICAL },
  { key: 'structures.gallbladder', ja: '胆嚢', source: ANATOMICAL },
  { key: 'structures.urinary_bladder', ja: '膀胱', source: ANATOMICAL },
  { key: 'structures.lung_left', ja: '左肺', source: ANATOMICAL },
  { key: 'structures.lung_right', ja: '右肺', source: ANATOMICAL },
  { key: 'structures.heart', ja: '心臓', source: ANATOMICAL },
  { key: 'structures.aorta', ja: '大動脈', source: ANATOMICAL },
  { key: 'structures.esophagus', ja: '食道', source: ANATOMICAL },
  { key: 'structures.trachea', ja: '気管', source: ANATOMICAL },
  { key: 'structures.colon', ja: '結腸', source: ANATOMICAL },
  { key: 'structures.small_bowel', ja: '小腸', source: ANATOMICAL },
  { key: 'structures.spine', ja: '脊椎', source: ANATOMICAL },
  { key: 'structures.ribs', ja: '肋骨', source: ANATOMICAL },
  { key: 'structures.hip', ja: '寛骨', source: ANATOMICAL },
  { key: 'structures.femur', ja: '大腿骨', source: ANATOMICAL },
  { key: 'structures.adrenal_glands', ja: '副腎', source: ANATOMICAL },
  { key: 'viewer.mpr.views.axial', ja: '横断像 (Axial)', source: RADIOLOGY },
  { key: 'viewer.mpr.views.coronal', ja: '冠状断像 (Coronal)', source: RADIOLOGY },
  { key: 'viewer.mpr.views.sagittal', ja: '矢状断像 (Sagittal)', source: RADIOLOGY },
  { key: 'viewer.mpr.viewsShort.axial', ja: '横断像', source: RADIOLOGY },
  { key: 'viewer.mpr.viewsShort.coronal', ja: '冠状断像', source: RADIOLOGY },
  { key: 'viewer.mpr.viewsShort.sagittal', ja: '矢状断像', source: RADIOLOGY },
];

/** Terms the screens repeat, such as "Series". */
export const TERMS: readonly GlossaryEntry[] = [
  {
    key: 'viewer.series',
    ja: 'シリーズ',
    source: 'DICOM viewers in Japanese use the katakana word for a series of images',
  },
  { key: 'nav.cases', ja: '症例', source: RADIOLOGY },
  { key: 'nav.samples', ja: 'サンプル症例', source: RADIOLOGY },
  { key: 'ai.findings', ja: '所見', source: RADIOLOGY },
  {
    key: 'ai.threshold',
    ja: 'しきい値',
    source: 'Japanese Industrial Standards, JIS Z 8103 (measurement terms)',
  },
  {
    key: 'ai.score',
    ja: 'スコア',
    source: 'kept as the katakana loanword that medical scoring systems use',
  },
];

/** The demo banner and the sign-in notice, short and long, word for word. */
export const SAFETY_TEXTS: readonly GlossaryEntry[] = [
  {
    key: 'banner.demo',
    ja: '研究用デモです。診断には使用できません',
    source: 'the wording agreed for the demo banner and the sign-in notice',
  },
  {
    key: 'about.footer',
    ja: '研究用デモです。診断目的には使用しないでください。結果は必ず資格のある医療従事者が確認してください。',
    source: 'the wording agreed for the long form of the demo notice',
  },
];

export const GLOSSARY: readonly GlossaryEntry[] = [
  ...FINDING_LABELS,
  ...ANATOMY,
  ...TERMS,
  ...SAFETY_TEXTS,
];
