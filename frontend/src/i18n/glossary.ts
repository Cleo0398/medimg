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
  /**
   * The public list or society the term was checked against, where one was; otherwise where the
   * term comes from, or "kept international: <reason>".
   */
  source: string;
}

const LABEL =
  'the term usually used for this chest X-ray finding label in Japanese chest radiology; not checked against a published list';
const PLANE = 'standard Japanese name of the imaging plane; not checked against a published list';
const STANDARD = 'standard Japanese clinical term; not checked against a published list';
const ANATOMICAL = 'Japanese Association of Anatomists, 解剖学用語; not checked entry by entry';

/** The 18 labels of the X-ray model. */
export const FINDING_LABELS: readonly GlossaryEntry[] = [
  { key: 'findingLabels.Atelectasis', ja: '無気肺', source: LABEL },
  {
    key: 'findingLabels.Consolidation',
    ja: 'コンソリデーション',
    source:
      'kept international: the word Japanese chest radiology uses; 浸潤影 is already the name of Infiltration, so it cannot be reused',
  },
  { key: 'findingLabels.Infiltration', ja: '浸潤影', source: LABEL },
  { key: 'findingLabels.Pneumothorax', ja: '気胸', source: LABEL },
  { key: 'findingLabels.Edema', ja: '肺水腫', source: LABEL },
  { key: 'findingLabels.Emphysema', ja: '肺気腫', source: LABEL },
  { key: 'findingLabels.Fibrosis', ja: '肺線維症', source: LABEL },
  { key: 'findingLabels.Effusion', ja: '胸水', source: LABEL },
  { key: 'findingLabels.Pneumonia', ja: '肺炎', source: LABEL },
  { key: 'findingLabels.Pleural_Thickening', ja: '胸膜肥厚', source: LABEL },
  { key: 'findingLabels.Cardiomegaly', ja: '心拡大', source: LABEL },
  { key: 'findingLabels.Nodule', ja: '結節影', source: LABEL },
  { key: 'findingLabels.Mass', ja: '腫瘤影', source: LABEL },
  { key: 'findingLabels.Hernia', ja: '横隔膜ヘルニア', source: LABEL },
  { key: 'findingLabels.Lung Lesion', ja: '肺病変', source: LABEL },
  { key: 'findingLabels.Fracture', ja: '骨折', source: LABEL },
  { key: 'findingLabels.Lung Opacity', ja: '肺野陰影', source: LABEL },
  {
    key: 'findingLabels.Enlarged Cardiomediastinum',
    ja: '心縦隔陰影拡大',
    source:
      'a descriptive rendering of this chest X-ray finding label; not an established single term',
  },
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
  { key: 'viewer.mpr.views.axial', ja: '横断像 (Axial)', source: PLANE },
  { key: 'viewer.mpr.views.coronal', ja: '冠状断像 (Coronal)', source: PLANE },
  { key: 'viewer.mpr.views.sagittal', ja: '矢状断像 (Sagittal)', source: PLANE },
  { key: 'viewer.mpr.viewsShort.axial', ja: '横断像', source: PLANE },
  { key: 'viewer.mpr.viewsShort.coronal', ja: '冠状断像', source: PLANE },
  { key: 'viewer.mpr.viewsShort.sagittal', ja: '矢状断像', source: PLANE },
];

/** Terms the screens repeat, such as "Series". */
export const TERMS: readonly GlossaryEntry[] = [
  {
    key: 'viewer.series',
    ja: 'シリーズ',
    source: 'kept international: the word Japanese DICOM viewers use',
  },
  { key: 'nav.cases', ja: '症例', source: 'standard clinical term' },
  { key: 'nav.samples', ja: 'サンプル症例', source: STANDARD },
  { key: 'ai.findings', ja: '所見', source: 'standard clinical term' },
  {
    key: 'ai.threshold',
    ja: 'しきい値',
    source:
      'kept in kana: the character 閾 is outside the 常用漢字表, so public and technical Japanese writes しきい値',
  },
  {
    key: 'ai.score',
    ja: 'スコア',
    source: 'kept international: the ordinary word for a model score',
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
