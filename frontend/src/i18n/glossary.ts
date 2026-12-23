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
  /** Where the Korean term comes from, in the same words as `source`. */
  koSource?: string;
  /**
   * The public list or society the term was checked against, where one was; otherwise where the
   * term comes from, or "kept international: <reason>".
   */
  source: string;
}

const OPENED = 'opened 2026-12-21';
const J1 = `Japan Society of Ningen Dock, 胸部X線 所見, https://www.ningen-dock.jp/ningendock/pdf/syoken-kyobuXsen.pdf, ${OPENED}`;
const J2 = `Tokyo Medical and Dental University, 研修医用 胸部X線読影の基礎2 (2017), https://www.tmd.ac.jp/gradh/bi/doc/cxp2.pdf, ${OPENED}`;
const J3 = `MSD Manual Professional (ja), 胸部画像検査, https://www.msdmanuals.com/ja-jp/professional/05-肺疾患/肺疾患の診断および治療手技/胸部画像検査, ${OPENED}`;
const J4 = `PMDA, package insert 30400BZX00285000 (X-ray detection software), https://www.pmda.go.jp/PmdaSearch/kikiDetail/ResultDataSetPDF/171955_30400BZX00285000_B_01_02, ${OPENED}`;
const J5 = `MSD Manual Home (ja), 胸部X線検査, https://www.msdmanuals.com/ja-jp/home/06-心臓と血管の病気/心臓と血管の病気の診断/胸部x線検査, ${OPENED}`;
const J6 = `横浜医学 75, 565-570 (2024), case report, Yokohama City University, https://ycu.repo.nii.ac.jp/record/2003375/files/06%20Nakamura.pdf, ${OPENED}`;
const K1 = `J Korean Soc Radiol 2017;77(3):166-176, https://synapse.koreamed.org/articles/1087838, ${OPENED}`;
const K2 = `J Korean Soc Radiol 2020;81(4):756-769, https://pmc.ncbi.nlm.nih.gov/articles/PMC9432207, ${OPENED}`;
const K3 = `J Korean Soc Radiol 2021;82(4):770-790, https://pmc.ncbi.nlm.nih.gov/articles/PMC9514410, ${OPENED}`;
const K4 = `Korean J Med 2023;98(6):294-299, https://ekjm.org/journal/view.php?number=25867, ${OPENED}`;
const K5 = `MSD Manual Home (ko), 횡격막 탈장, https://www.msdmanuals.com/ko/home/아동의-건강-문제/소화관의-선천적-결함/횡격막-탈장, ${OPENED}`;
const K6 = `Korean Wikipedia, 해부학 용어, https://ko.wikipedia.org/wiki/해부학_용어, ${OPENED}`;
const PLANE = 'standard Japanese name of the imaging plane; not checked against a published list';
const STANDARD = 'standard Japanese clinical term; not checked against a published list';
const ANATOMICAL = 'Japanese Association of Anatomists, 解剖学用語; not checked entry by entry';
const KO_LABEL_DESCRIPTIVE =
  'a descriptive rendering of this chest X-ray finding label, not an established single term; not checked against a published list';
const KO_AXIAL =
  '축상면: fixed by the label table; 횡단면 is the other common Korean name; not checked against a published list';
const KO_TERM = 'standard Korean clinical term; not checked against a published list';
const KO_ANATOMICAL =
  'Korean anatomical and medical terminology as used in clinical practice; not checked entry by entry against a published list';

/** The 18 labels of the X-ray model. */
export const FINDING_LABELS: readonly GlossaryEntry[] = [
  {
    key: 'findingLabels.Atelectasis',
    ja: '無気肺',
    ko: '무기폐',
    koSource: `found on ${K2}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Consolidation',
    ja: 'コンソリデーション',
    ko: '경화',
    koSource: `found on ${K4} as 경화(consolidation)`,
    source: `kept international: the word Japanese chest radiology uses, found on ${J2}`,
  },
  {
    key: 'findingLabels.Infiltration',
    ja: '浸潤影',
    ko: '침윤',
    koSource: `found on ${K2}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Pneumothorax',
    ja: '気胸',
    ko: '기흉',
    koSource: `found on ${K2}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Edema',
    ja: '肺水腫',
    ko: '폐부종',
    koSource: `found on ${K2}`,
    source: `found on ${J3}`,
  },
  {
    key: 'findingLabels.Emphysema',
    ja: '肺気腫',
    ko: '폐기종',
    koSource: `found on ${K1}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Fibrosis',
    ja: '肺線維症',
    ko: '폐섬유증',
    koSource: `found only inside 특발폐섬유증 on ${K3}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Effusion',
    ja: '胸水',
    ko: '흉수',
    koSource: `found on ${K2}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Pneumonia',
    ja: '肺炎',
    ko: '폐렴',
    koSource: `found on ${K2}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Pleural_Thickening',
    ja: '胸膜肥厚',
    ko: '흉막비후',
    koSource: `found on ${K1}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Cardiomegaly',
    ja: '心拡大',
    ko: '심비대',
    koSource: `found on ${K1}`,
    source: `found on ${J5}`,
  },
  {
    key: 'findingLabels.Nodule',
    ja: '結節影',
    ko: '결절',
    koSource: `found on ${K1}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Mass',
    ja: '腫瘤影',
    ko: '종괴',
    koSource: `found on ${K1}`,
    source: `found on ${J2}; ${J1} has it only inside 横隔膜の腫瘤影`,
  },
  {
    key: 'findingLabels.Hernia',
    ja: '横隔膜ヘルニア',
    ko: '횡격막 탈장',
    koSource: `found on ${K5}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Lung Lesion',
    ja: '肺病変',
    ko: '폐 병변',
    koSource: `found on ${K2} as 폐병변, written without the space`,
    source: `found only inside 陳旧性肺病変 on ${J1}`,
  },
  {
    key: 'findingLabels.Fracture',
    ja: '骨折',
    ko: '골절',
    koSource: `found on ${K1}`,
    source: `found on ${J1}`,
  },
  {
    key: 'findingLabels.Lung Opacity',
    ja: '肺野陰影',
    ko: '폐 음영',
    koSource: `found on ${K1}`,
    source: `found on ${J4}`,
  },
  {
    key: 'findingLabels.Enlarged Cardiomediastinum',
    ja: '心縦隔陰影拡大',
    ko: '심종격동 확대',
    koSource: KO_LABEL_DESCRIPTIVE,
    source:
      'a descriptive rendering of this chest X-ray finding label; not an established single term; not checked against a published list',
  },
];

/** Organ names and the three viewing planes. */
export const ANATOMY: readonly GlossaryEntry[] = [
  { key: 'structures.liver', ja: '肝臓', ko: '간', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  { key: 'structures.spleen', ja: '脾臓', ko: '비장', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  {
    key: 'structures.kidney_left',
    ja: '左腎',
    ko: '좌측 신장',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.kidney_right',
    ja: '右腎',
    ko: '우측 신장',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.pancreas',
    ja: '膵臓',
    ko: '췌장',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  { key: 'structures.stomach', ja: '胃', ko: '위', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  {
    key: 'structures.gallbladder',
    ja: '胆嚢',
    ko: '담낭',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.urinary_bladder',
    ja: '膀胱',
    ko: '방광',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.lung_left',
    ja: '左肺',
    ko: '좌측 폐',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.lung_right',
    ja: '右肺',
    ko: '우측 폐',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  { key: 'structures.heart', ja: '心臓', ko: '심장', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  {
    key: 'structures.aorta',
    ja: '大動脈',
    ko: '대동맥',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.esophagus',
    ja: '食道',
    ko: '식도',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.trachea',
    ja: '気管',
    ko: '기관',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  { key: 'structures.colon', ja: '結腸', ko: '결장', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  {
    key: 'structures.small_bowel',
    ja: '小腸',
    ko: '소장',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  { key: 'structures.spine', ja: '脊椎', ko: '척추', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  { key: 'structures.ribs', ja: '肋骨', ko: '늑골', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  { key: 'structures.hip', ja: '寛骨', ko: '골반뼈', koSource: KO_ANATOMICAL, source: ANATOMICAL },
  {
    key: 'structures.femur',
    ja: '大腿骨',
    ko: '대퇴골',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'structures.adrenal_glands',
    ja: '副腎',
    ko: '부신',
    koSource: KO_ANATOMICAL,
    source: ANATOMICAL,
  },
  {
    key: 'viewer.mpr.views.axial',
    ja: '横断像 (Axial)',
    ko: '축상면 (Axial)',
    koSource: KO_AXIAL,
    source: PLANE,
  },
  {
    key: 'viewer.mpr.views.coronal',
    ja: '冠状断像 (Coronal)',
    ko: '관상면 (Coronal)',
    koSource: `found on ${K3}`,
    source: `found on ${J6}`,
  },
  {
    key: 'viewer.mpr.views.sagittal',
    ja: '矢状断像 (Sagittal)',
    ko: '시상면 (Sagittal)',
    koSource: `found on ${K6}, the Korean Wikipedia page for anatomical terms; no society page was found for this name`,
    source: `found on ${J6}`,
  },
  {
    key: 'viewer.mpr.viewsShort.axial',
    ja: '横断像',
    ko: '축상면',
    koSource: KO_AXIAL,
    source: PLANE,
  },
  {
    key: 'viewer.mpr.viewsShort.coronal',
    ja: '冠状断像',
    ko: '관상면',
    koSource: `found on ${K3}`,
    source: `found on ${J6}`,
  },
  {
    key: 'viewer.mpr.viewsShort.sagittal',
    ja: '矢状断像',
    ko: '시상면',
    koSource: `found on ${K6}, the Korean Wikipedia page for anatomical terms; no society page was found for this name`,
    source: `found on ${J6}`,
  },
];

/** Terms the screens repeat, such as "Series". */
export const TERMS: readonly GlossaryEntry[] = [
  {
    key: 'viewer.series',
    ja: 'シリーズ',
    ko: '시리즈',
    koSource:
      'kept in Korean transliteration: the word Korean DICOM viewers are expected to use; not checked against a published list',
    source:
      'kept international: the word Japanese DICOM viewers use; not checked against a published list',
  },
  {
    key: 'nav.cases',
    ja: '症例',
    ko: '증례',
    koSource: KO_TERM,
    source: 'standard clinical term; not checked against a published list',
  },
  { key: 'nav.samples', ja: 'サンプル症例', ko: '샘플 증례', koSource: KO_TERM, source: STANDARD },
  {
    key: 'ai.findings',
    ja: '所見',
    ko: '소견',
    koSource: KO_TERM,
    source: 'standard clinical term; not checked against a published list',
  },
  {
    key: 'ai.threshold',
    ja: 'しきい値',
    ko: '임계값',
    koSource: KO_TERM,
    source:
      'kept in kana: the character 閾 is outside the 常用漢字表, so public and technical Japanese writes しきい値; not checked against a published list',
  },
  {
    key: 'ai.score',
    ja: 'スコア',
    ko: '점수',
    koSource: 'the ordinary Korean word for a model score; not checked against a published list',
    source:
      'kept international: the ordinary word for a model score; not checked against a published list',
  },
];

/** The demo banner and the sign-in notice, short and long, word for word. */
export const SAFETY_TEXTS: readonly GlossaryEntry[] = [
  {
    key: 'banner.demo',
    ja: '研究用デモです。診断には使用できません',
    ko: '연구용 데모입니다. 진단용으로 사용할 수 없습니다',
    koSource: 'the wording agreed for the demo banner and the sign-in notice',
    source: 'the wording agreed for the demo banner and the sign-in notice',
  },
  {
    key: 'about.footer',
    ja: '研究用デモです。診断目的には使用しないでください。結果は必ず資格のある医療従事者が確認してください。',
    ko: '연구용 데모입니다. 진단 목적으로 사용하지 마십시오. 결과는 반드시 자격을 갖춘 의료인이 확인해야 합니다.',
    koSource: 'the wording agreed for the long form of the demo notice',
    source: 'the wording agreed for the long form of the demo notice',
  },
];

export const GLOSSARY: readonly GlossaryEntry[] = [
  ...FINDING_LABELS,
  ...ANATOMY,
  ...TERMS,
  ...SAFETY_TEXTS,
];
