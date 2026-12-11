/**
 * The fixed wording of the Japanese and Korean copy: the terms that must read the same on every
 * screen, and the safety texts. Only `glossary.test.ts` imports it, so it never reaches the app; it checks that
 * the message files keep to it.
 */
export interface GlossaryEntry {
  /** The dotted key of the message that carries the term. */
  key: string;
  ja: string;
  ko: string;
  /** The public list or society the term was checked against, or "kept international: <reason>". */
  source: string;
}

/** The 18 labels of the X-ray model. */
export const FINDING_LABELS: readonly GlossaryEntry[] = [];

/** Organ names and the three viewing planes. */
export const ANATOMY: readonly GlossaryEntry[] = [];

/** Terms the screens repeat, such as "Series". */
export const TERMS: readonly GlossaryEntry[] = [];

/** The demo banner and the sign-in notice, short and long, word for word. */
export const SAFETY_TEXTS: readonly GlossaryEntry[] = [];

export const GLOSSARY: readonly GlossaryEntry[] = [
  ...FINDING_LABELS,
  ...ANATOMY,
  ...TERMS,
  ...SAFETY_TEXTS,
];
