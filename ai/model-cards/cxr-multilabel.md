---
code: cxr-multilabel
version: 0.1.0-xrv
pins: torchxrayvision==1.5.7
input_check_version: "1"
feat_dist_max: 2.5
---

# Model card: cxr-multilabel (chest X-ray, 18 findings)

Research and education demo - not for diagnosis, not a medical device.

How to read this card: text in quotation marks is copied from the source named next to it, with a link to a
pinned tag or commit where the host allows it, and the date it was read (2026-12-09). Where a source says nothing,
the card says "Not stated by the source." MedImg writes no licence reading of its own.

## Model

| | |
| --- | --- |
| MedImg code | `cxr-multilabel` |
| MedImg version | `0.1.0-xrv` |
| Upstream model | TorchXRayVision DenseNet-121, weights `densenet121-res224-all` |
| Upstream library | `torchxrayvision==1.5.7` ([tag 1.5.7](https://github.com/mlmed/torchxrayvision/tree/1.5.7), commit `ca6de710eb52c552e3c169373250f66f1d06fef8`) |
| Task | multi-label classification of one 2D chest X-ray, plus Grad-CAM heatmaps |
| Code that runs it | [`ai/inference/worker/pipelines/cxr_multilabel.py`](../inference/worker/pipelines/cxr_multilabel.py) |

The library describes this model as a "Pre-trained DenseNet-121 pathology classifier" that is "trained on all
datasets" ([`torchxrayvision/models.py` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/torchxrayvision/models.py),
read 2026-12-09). MedImg uses the weights as they are. It does not train or fine-tune anything.

## Intended use

- A research and education demo of an AI model that reads one chest X-ray.
- A second look for a clinician who is reviewing images in this demo. The clinician decides.
- Matches the demo banner in the app: "Research demo only - not for diagnostic use".

**Not for diagnosis. Not a medical device.** Every result must be checked by a qualified clinician.

## Out of scope uses

- Any diagnosis, triage, screening or treatment decision about a real patient.
- Any clinical or commercial use. See Licences: the terms of the training data are not settled by the source.
- Children, lateral views, and any image that is not a frontal chest X-ray (see Known limits).
- Use as a measurement of disease size or extent: the heatmap is not an outline.
- Re-identification of anyone in the sample images, or use of images with burned-in patient data.

## Inputs

- One 2D image: PNG, JPEG, or a DICOM file (`.dcm`, CR/DX), at most 50 MB and 50 megapixels. It is re-encoded to PNG,
  which drops all embedded metadata and every DICOM tag. Each side must be at least 256 px.
  Source: [`ai/inference/README.md`](../inference/README.md) (ingest role and Refusals) and the repository
  [`README.md`](../../README.md#data-and-licences).
- Intended view: a frontal (PA or AP) chest X-ray of an adult. The model does not check the view.
- Preprocessing, in the worker: the whole image is converted to greyscale, scaled to the range [-1024, 1024] with
  `xrv.datasets.normalize`, and letterboxed to 224 x 224 with no centre crop, so the heatmaps map back onto the whole
  original image.
- The model input resolution is 224 x 224. The library states `"input_resolution": 224` for these weights
  ([`models.py` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/torchxrayvision/models.py), read
  2026-12-09).

## Outputs

- **18 scores**, one per label, highest first: Atelectasis, Consolidation, Infiltration, Pneumothorax, Edema,
  Emphysema, Fibrosis, Effusion, Pneumonia, Pleural_Thickening, Cardiomegaly, Nodule, Mass, Hernia, Lung Lesion,
  Fracture, Lung Opacity, Enlarged Cardiomediastinum. The list is the seed row of the model in the database
  ([`V2__prediction.sql`](../../backend/core-service/src/main/resources/db/migration/V2__prediction.sql)).
- The library says: "Each pretrained model has 18 outputs. The `all` model has every output trained."
  ([README at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/README.md), read 2026-12-09).
- **What a score means.** The worker applies the library's operating-point normalisation (`xrv.models.op_norm`), so
  0.5 is about the model's operating threshold for that label. It is not a probability that the finding is present,
  and it is not calibrated to any local population. The library's docstring says: "Normalize outputs according to
  operating points for a given model."
  ([`models.py` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/torchxrayvision/models.py), read
  2026-12-09).
- **Findings** carry no bounding box (`bbox: null`).
- **Heatmaps.** For at most 5 labels whose score is at least `params.threshold` (default 0.5), the worker returns a
  Grad-CAM heatmap (RGBA PNG at the original size). A heatmap shows where the model looked for that label. It is not
  an outline of a lesion.
- **Input check result** (`inputCheck`): see the next section.

## Input check

The same job says whether the image looks like a usable chest X-ray. It **warns and never refuses**: the findings and
heatmaps are still returned, and the doctor decides. The code is
[`input_check.py`](../inference/worker/pipelines/input_check.py). Its signals, threshold, calibration, measured
results, known limits, cost and attribution are written in
[`ai/inference/README.md`, section "Input check"](../inference/README.md#input-check). This section gives the
summary and the same numbers. It does not copy the tables.

- `INPUT_CHECK_VERSION = "1"`. A change to a threshold, a signal or the reference statistics bumps it.
- **Reason codes:**
  - `NOT_CHEST_XRAY`: the image is flat (1st to 99th percentile range under `FLAT_RANGE_MIN = 0.05`), or the
    three-layer feature distance (V2) is over `FEAT_DIST_MAX`.
  - `TOO_DARK`: the 95th percentile of the 224 x 224 input, scaled to [0, 1], is under `DARK_P95_MAX = 0.25`.
  - `TOO_BRIGHT`: the 5th percentile is over `BRIGHT_P05_MIN = 0.75`.
  - `LOW_RESOLUTION`: the shorter original side is under `MIN_SIDE = 256` px.
- **Status:** `OK`, `WARNING` or `UNAVAILABLE`. If the check itself fails, the status is `UNAVAILABLE` and the job still
  succeeds. Results from runs made before the check return `null`.
- **Threshold:** `FEAT_DIST_MAX = 2.5`, set at the 99.5th percentile of the V2 distance over a 600-image NIH
  threshold split and rounded up to two decimals.
- **How it was calibrated.** The statistics are fitted on 1,200 NIH ChestX-ray14 images from the pinned mirror
  revision `36778e3b0e4f4b4fad31d1728d6190f3eda5b543`. A separate 600-image NIH threshold split sets
  `FEAT_DIST_MAX`. A separate 600-image NIH test split measures the false warnings. The rules were declared before the
  run, and `scripts/calibrate_input_check.py` fails when a result differs from the recorded one.
- **Measured results** (the same numbers as `ai/inference/README.md`):
  - test split: 1 of 600 NIH images warned;
  - the three samples: 1.878, 1.093 and 0.827, all OK; the fourth sample (00018101_012, with an NIH box) is not
    part of that record and scores 1.27, OK;
  - calibration NIH images: 12 of 12 OK;
  - non-NIH chest X-rays from Wikimedia Commons: 0 of 10 warned, scores 1.203 to 2.080;
  - non-chest images: every one warned. The lowest fresh non-chest score is 3.060, a margin of 1.22 over the
    threshold.
- **Known limits of the check:**
  - inverted X-rays are warned (score 3.320);
  - a tight crop can be warned (sample 25 cropped to 3:4 scores 2.633);
  - rotated 90 degrees (2.169) and downscaled (1.847) X-rays pass;
  - radiographs of other body parts may pass or be warned (a skull radiograph scored 2.454 and passed);
  - a photo within about 10% of the threshold may pass;
  - colour is not a signal, and the DICOM `BodyPartExamined` tag is not used;
  - 16-bit PNGs that hold 12-bit data may read as `TOO_DARK`.
- **Attribution.** The committed statistics file
  [`cxr_feature_stats.npz`](../inference/worker/pipelines/cxr_feature_stats.npz) holds numbers only and derives from
  NIH ChestX-ray14. Data provided by the NIH Clinical Center. NIH download site:
  [nihcc.app.box.com/v/ChestXray-NIHCC](https://nihcc.app.box.com/v/ChestXray-NIHCC). Citation: Wang X., Peng Y.,
  Lu L., Lu Z., Bagheri M., Summers R. M., *ChestX-ray8: Hospital-scale Chest X-ray Database and Benchmarks on
  Weakly-Supervised Classification and Localization of Common Thorax Diseases*, IEEE CVPR 2017.

## Training data

The upstream library describes the `all` weights in its code:

> "This model was trained on the datasets: nih-pc-chex-mimic_ch-google-openi-rsna and is described here:
> https://arxiv.org/abs/2002.02497"

Source: [`models.py` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/torchxrayvision/models.py), read
2026-12-09. The weights file the same source names is
`nih-pc-chex-mimic_ch-google-openi-kaggle-densenet121-d121-tw-lr001-rot45-tr15-sc15-seed0-best.pt`, published as an
asset of the release named "model weights"
([release v1](https://github.com/mlmed/torchxrayvision/releases/tag/v1), read 2026-12-09; the release has no
description text). The source does not say how many images were used, how they were split, or which images were
held out. **Not stated by the source.**

The datasets, as the library's own documentation names them
([`datasets.py` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/torchxrayvision/datasets.py), read
2026-12-09):

| Name in the weights | Dataset, as the library describes it | Labels |
| --- | --- | --- |
| `nih` | "NIH ChestX-ray14 dataset ... 112,120 frontal-view chest X-ray images from 30,805 unique patients" | "automatically mined from accompanying radiological reports using natural language processing" |
| `pc` | PadChest: "collected at the Hospital San Juan de Alicante (Spain) ... over 160,000 images from more than 67,000 patients" | "a combination of manual annotation and NLP applied to Spanish-language radiology reports" |
| `chex` | CheXpert: "224,316 images from 65,240 patients" (Stanford) | "generated automatically using the CheXpert labeler applied to free-text radiology reports" |
| `mimic_ch` | MIMIC-CXR: "227,835 images from 64,588 patients" (Beth Israel Deaconess Medical Center) | "extracted from free-text radiology reports using the CheXpert labeler" |
| `google` | "NIH ChestX-ray14 with Google radiologist re-labels": a subset of NIH images "re-annotated by radiologists at Google" | four findings |
| `openi` | OpenI / Indiana University collection: "7,470 chest X-ray images from 3,955 radiology reports" | "derived automatically from MeSH terms embedded in the XML report files" |
| `rsna` (the file name says `kaggle`) | RSNA Pneumonia Detection Challenge: "A subset of the NIH ChestX-ray14 images re-annotated by board-certified radiologists" | pneumonia / lung opacity boxes |

Terms of each dataset, as its own source states them (read 2026-12-09):

- **NIH ChestX-ray14.** NIH's attribution text, as reproduced in the dataset card of the Hugging Face mirror used by
  MedImg, pinned at revision `36778e3b0e4f4b4fad31d1728d6190f3eda5b543`
  ([README](https://huggingface.co/datasets/alkzar90/NIH-Chest-X-ray-dataset/blob/36778e3b0e4f4b4fad31d1728d6190f3eda5b543/README.md)):
  "There are no restrictions on the use of the NIH chest x-ray images. However, the dataset has the following
  attribution requirements:" "Provide a link to the NIH download site: https://nihcc.app.box.com/v/ChestXray-NIHCC",
  "Include a citation to the CVPR 2017 paper", "Acknowledge that the NIH Clinical Center is the data provider".
  The same card says: "The text-mined disease labels are expected to have accuracy >90%." The metadata block of that
  mirror card says `license: unknown`. NIH's own download site could not be read here (it needs JavaScript), so the
  wording above is the mirror's copy.
- **PadChest.** The PadChest "Dataset Research Use Agreement"
  ([BIMCV](https://bimcv.cipf.es/bimcv-projects/padchest/padchest-dataset-research-use-agreement/)):
  "Permission is granted to view and use the PadChest Dataset without charge for research purposes only. Its sale is
  prohibited. Any non-academic research use need to be evaluated case by case by BIMCV- PadChest." Also: "In no event
  shall data or images generated through the use of the PadChest Dataset be used or relied upon in the diagnosis or
  provision of patient care." Whether the agreement reaches model weights trained on the data:
  **Not stated by the source.**
- **MIMIC-CXR(-JPG).** The data licence is the "PhysioNet Credentialed Health Data License 1.5.0"
  ([MIMIC-CXR-JPG 2.0.0](https://physionet.org/content/mimic-cxr-jpg/2.0.0/)), which says: "The LICENSEE will use the
  data for the sole purpose of lawful use in scientific research and no other."
  ([licence text](https://physionet.org/content/mimic-cxr-jpg/view-license/2.0.0/)). The library says access "requires a
  credentialed PhysioNet account". Whether the licence reaches model weights trained on the data:
  **Not stated by the source.**
- **CheXpert.** The Stanford AIMI page lists "Terms & Conditions" and "License" headings, but the text behind them
  could not be read here ([AIMI page](https://aimi.stanford.edu/datasets/chexpert-chest-x-rays)). **Not read.**
- **OpenI.** The NLM site was "currently under maintenance" when read ([openi.nlm.nih.gov](https://openi.nlm.nih.gov/)).
  **Not read.**
- **RSNA Pneumonia Detection Challenge.** The challenge terms ([Kaggle](https://www.kaggle.com/c/rsna-pneumonia-detection-challenge))
  were not read here. **Not read.**

## Licences

- **Library code.** The repository licence file at tag 1.5.7 says: "Licenses vary by subpackage" and lists under
  "# Main library (https://www.apache.org/licenses/LICENSE-2.0)": "xrv.models", "xrv.autoencoders", "xrv.datasets",
  "xrv.utils", "testing code", "sample notebooks". Under "# Baseline models (check each model's license)" it lists
  "xrv.baseline_models". Source: [`LICENSE` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/LICENSE),
  read 2026-12-09. The package metadata says "License :: OSI Approved :: Apache Software License"
  ([`setup.py` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/setup.py), read 2026-12-09).
- **The `densenet121-res224-all` weights.** The licence file does not mention the weights files, which are release
  assets, not files of the repository. The release has no description. **Not stated by the source.**
- **The data the weights were trained on.** See Training data: the sources quoted there include research-use terms
  (PadChest, MIMIC-CXR-JPG), and the terms of CheXpert, OpenI and the RSNA challenge were not read. Whether those terms
  apply to the weights: **Not stated by the source.**
- **MedImg's own code** is not covered by this card. See the repository
  [`README.md`](../../README.md#data-and-licences).

Because of the points above, the use of this model in MedImg is limited to a research and education demo. This is a
statement of how MedImg is used, not a reading of any licence.

## Performance

Upstream figures, quoted with their source:

- The benchmark file says: "This file contains benchmark AUC performance for predicting each pathlogy on 20% of each
  dataset." It also says "Results updated: 07/23/2023". For `XRV-DenseNet121-densenet121-res224-all` on NIH ChestX-ray14
  it lists, per label: Atelectasis 0.76, Cardiomegaly 0.88, Consolidation 0.77, Edema 0.85, Effusion 0.85,
  Emphysema 0.73, Fibrosis 0.72, Hernia 0.91, Infiltration 0.68, Mass 0.80, Nodule 0.69, Pleural_Thickening 0.74,
  Pneumonia 0.71, Pneumothorax 0.75. Other datasets (RSNA, SIIM, PadChest, VinDr-CXR, CheXpert and more) are in the same
  file. Source: [`BENCHMARKS.md` at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/BENCHMARKS.md), read
  2026-12-09.
- Whether any of the benchmark images were also training images for these weights: **Not stated by the source.**
- The paper the library names for this model ([arXiv:2002.02497](https://arxiv.org/abs/2002.02497), read 2026-12-09)
  reports in its abstract: "We present evidence that the issue of generalization is not due to a shift in the images
  but instead a shift in the labels." It reports no single accuracy figure for these weights in its abstract.

MedImg's own measured numbers are only the input-check results (above) and the run time and memory of the X-ray job,
which are in [`ai/inference/README.md`](../inference/README.md#cost).

MedImg has not evaluated the diagnostic accuracy of this model.

## Known limits

- **Frontal adult chest X-rays only.** Lateral views, children and other body parts are outside what the model was
  built for. The model does not check the view, and the input check does not read the DICOM `BodyPartExamined` tag.
- **The training labels were mined from report text by programs.** They are not confirmed diagnoses. NIH says its
  labels are "expected to have accuracy >90%" (quoted above), so some labels are wrong by design. CheXpert and
  MIMIC-CXR labels come from the CheXpert labeler (table above).
- **Grad-CAM shows where the model looked, not a lesion outline.** A heatmap can sit on a region that is not
  abnormal, and it can miss one that is.
- **Scores are not calibrated to any local population.** The operating-point normalisation maps each label's
  threshold to 0.5. It does not turn a score into a probability for the person in the image.
- **A score for a label can be unreliable.** The library's own note: "for the other weights some targets are not
  trained and will predict randomly". This is said about the single-dataset weights. For the `all` weights it says
  every output is trained ([README at 1.5.7](https://github.com/mlmed/torchxrayvision/blob/1.5.7/README.md), read
  2026-12-09).
- **Sample images only.** MedImg is demonstrated on NIH ChestX-ray14 samples. The model's behaviour on images from
  other scanners, hospitals or countries has not been measured by MedImg.
- **The input check is not a safeguard.** Its limits are listed above: inverted images, tight crops, other body
  parts that pass, and 12-bit data in 16-bit PNGs. A result without a warning does not mean the image is suitable.
- **Text burned into the pixels is not removed** from uploaded images.

## Versioning

- The MedImg version (`0.1.0-xrv`) is the `model_version` of the worker and the version of the model's row in the
  database. Each AI run records `code@version`. The consistency check in `tools/` compares this card with both, with
  the library pin in `ai/inference/pyproject.toml`, and with `INPUT_CHECK_VERSION` and `FEAT_DIST_MAX` in
  `input_check.py`.
- A card changes in the same pull request as its model: a new weights name, a new library pin, a new preprocessing
  step, or a new label list changes the version and this card together.
- `INPUT_CHECK_VERSION` is separate. It changes when a threshold, a signal or the reference statistics change, and it
  is recorded in each result as `inputCheck.version`.

## References

- Library: [TorchXRayVision 1.5.7](https://github.com/mlmed/torchxrayvision/tree/1.5.7), Apache-2.0 for the main
  library (see Licences). Cohen J. P., Viviano J. D., Bertin P., et al., *TorchXRayVision: A library of chest X-ray
  datasets and models*, Medical Imaging with Deep Learning, 2022
  ([arXiv:2111.00595](https://arxiv.org/abs/2111.00595)).
- Cohen J. P., Hashir M., Brooks R., Bertrand H., *On the limits of cross-domain generalization in automated X-ray
  prediction*, Medical Imaging with Deep Learning, 2020 ([arXiv:2002.02497](https://arxiv.org/abs/2002.02497)).
- Wang X., Peng Y., Lu L., Lu Z., Bagheri M., Summers R. M., *ChestX-ray8: Hospital-scale Chest X-ray Database and
  Benchmarks on Weakly-Supervised Classification and Localization of Common Thorax Diseases*, IEEE CVPR 2017
  ([arXiv:1705.02315](https://arxiv.org/abs/1705.02315)). NIH download site:
  [nihcc.app.box.com/v/ChestXray-NIHCC](https://nihcc.app.box.com/v/ChestXray-NIHCC).
- NIH ChestX-ray14 mirror used for the input-check statistics:
  [`alkzar90/NIH-Chest-X-ray-dataset`](https://huggingface.co/datasets/alkzar90/NIH-Chest-X-ray-dataset/tree/36778e3b0e4f4b4fad31d1728d6190f3eda5b543),
  revision `36778e3b0e4f4b4fad31d1728d6190f3eda5b543`.
- Selvaraju R. R., et al., *Grad-CAM: Visual Explanations from Deep Networks via Gradient-based Localization*, ICCV
  2017 ([arXiv:1610.02391](https://arxiv.org/abs/1610.02391)).
- Other dataset pages read for this card: [PadChest research use agreement](https://bimcv.cipf.es/bimcv-projects/padchest/padchest-dataset-research-use-agreement/),
  [MIMIC-CXR-JPG 2.0.0](https://physionet.org/content/mimic-cxr-jpg/2.0.0/),
  [CheXpert (Stanford AIMI)](https://aimi.stanford.edu/datasets/chexpert-chest-x-rays).
- Worker documentation: [`ai/inference/README.md`](../inference/README.md).
