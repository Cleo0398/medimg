import cards from './modelCards.json';

/**
 * Source text the About page quotes or cites, kept once and untranslated: terms are shown in the
 * words of their source in both languages. Links into a library repository use the tag of the
 * version pinned in `modelCards.json`, so a pin and its links cannot drift apart.
 */

export interface SourceLink {
  /** Names the destination (shown as the link text). */
  label: string;
  href: string;
}

export interface SourceQuote {
  lines: readonly string[];
  source: SourceLink;
}

function pinnedVersion(name: string): string {
  for (const card of cards.cards) {
    for (const pin of card.pins) {
      const [pinName, version] = pin.split('==');
      if (pinName === name && version) return version;
    }
  }
  throw new Error(`no pin for ${name} in modelCards.json`);
}

const XRV = `https://github.com/mlmed/torchxrayvision/blob/${pinnedVersion('torchxrayvision')}`;
const TOTALSEG = `https://github.com/wasserth/TotalSegmentator/blob/v${pinnedVersion('TotalSegmentator')}`;

export const NIH_DOWNLOAD: SourceLink = {
  label: 'NIH ChestX-ray14 download page',
  href: 'https://nihcc.app.box.com/v/ChestXray-NIHCC',
};

/** The dataset mirror the sample X-rays come from, pinned at one revision. */
export const NIH_MIRROR_REVISION = '36778e3b0e4f4b4fad31d1728d6190f3eda5b543';
const NIH_MIRROR = 'https://huggingface.co/datasets/alkzar90/NIH-Chest-X-ray-dataset';

export const NIH_MIRROR_LINK: SourceLink = {
  label: 'alkzar90/NIH-Chest-X-ray-dataset (Hugging Face)',
  href: `${NIH_MIRROR}/tree/${NIH_MIRROR_REVISION}`,
};

const NIH_MIRROR_README: SourceLink = {
  label: 'Dataset card of the mirror (Hugging Face)',
  href: `${NIH_MIRROR}/blob/${NIH_MIRROR_REVISION}/README.md`,
};

export const NIH_TERMS: SourceQuote = {
  lines: [
    'There are no restrictions on the use of the NIH chest x-ray images. However, the dataset has the following attribution requirements:',
  ],
  source: NIH_MIRROR_README,
};

export const NIH_ACKNOWLEDGEMENT: SourceQuote = {
  lines: [
    'Provide a link to the NIH download site: https://nihcc.app.box.com/v/ChestXray-NIHCC',
    'Include a citation to the CVPR 2017 paper',
    'Acknowledge that the NIH Clinical Center is the data provider',
  ],
  source: NIH_MIRROR_README,
};

export const NIH_LABEL_ACCURACY: SourceQuote = {
  lines: ['The text-mined disease labels are expected to have accuracy >90%.'],
  source: NIH_MIRROR_README,
};

export const NIH_CITATION = {
  text: 'Wang X., Peng Y., Lu L., Lu Z., Bagheri M., Summers R. M., ChestX-ray8: Hospital-scale Chest X-ray Database and Benchmarks on Weakly-Supervised Classification and Localization of Common Thorax Diseases, IEEE CVPR 2017.',
  link: {
    label: 'arXiv:1705.02315',
    href: 'https://arxiv.org/abs/1705.02315',
  } satisfies SourceLink,
};

export const TS_SUBSET_RECORD: SourceLink = {
  label: 'Zenodo record 10047263',
  href: 'https://zenodo.org/records/10047263',
};

export const TS_SUBSET_TERMS: SourceQuote = {
  lines: ['Creative Commons Attribution 4.0 International'],
  source: TS_SUBSET_RECORD,
};

export const TS_CITATION = {
  text: 'Wasserthal J. et al., TotalSegmentator: Robust Segmentation of 104 Anatomic Structures in CT Images, Radiology: Artificial Intelligence, 2023.',
  link: {
    label: 'doi.org/10.1148/ryai.230024',
    href: 'https://doi.org/10.1148/ryai.230024',
  } satisfies SourceLink,
};

/** Path of the font licence in the repository, below the GitHub base of `modelCards.json`. */
export const FONT_LICENCE_PATH = 'backend/core-service/src/main/resources/report/fonts/OFL.txt';

export const FONT_TERMS = (githubBase: string): SourceQuote => ({
  lines: ['This Font Software is licensed under the SIL Open Font License, Version 1.1.'],
  source: { label: 'OFL.txt in the repository', href: `${githubBase}${FONT_LICENCE_PATH}` },
});

export const FONT_COPYRIGHT =
  'Copyright 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic)';

/** The upstream's licence statement for the `total` task, quoted on the CT model summary. */
export const TOTAL_TASK_LICENCE: SourceQuote = {
  lines: ['Openly available for any usage (Apache-2.0 license)'],
  source: { label: 'TotalSegmentator README (GitHub)', href: `${TOTALSEG}/README.md` },
};

/** Where to read about the training data and the licence of each model, by model code. */
export const MODEL_LINKS: Record<
  string,
  { training: readonly SourceLink[]; licence: readonly SourceLink[] }
> = {
  'cxr-multilabel': {
    training: [
      { label: 'TorchXRayVision models.py (GitHub)', href: `${XRV}/torchxrayvision/models.py` },
      {
        label: 'PadChest research use agreement',
        href: 'https://bimcv.cipf.es/bimcv-projects/padchest/padchest-dataset-research-use-agreement/',
      },
      {
        label: 'MIMIC-CXR-JPG licence (PhysioNet)',
        href: 'https://physionet.org/content/mimic-cxr-jpg/view-license/2.0.0/',
      },
    ],
    licence: [{ label: 'TorchXRayVision LICENSE (GitHub)', href: `${XRV}/LICENSE` }],
  },
  'ct-totalseg': {
    training: [
      { label: 'Zenodo record 6802614', href: 'https://zenodo.org/records/6802614' },
      {
        label: 'TotalSegmentator paper (arXiv:2208.05868)',
        href: 'https://arxiv.org/abs/2208.05868',
      },
    ],
    licence: [{ label: 'TotalSegmentator LICENSE (GitHub)', href: `${TOTALSEG}/LICENSE` }],
  },
};
