---
code: ct-totalseg
version: 2.18.0-fast
pins: TotalSegmentator==2.18.0, nnunetv2==2.8.1
upstream_class_count: 117
---

# Model card: ct-totalseg (CT organ segmentation, 21 structures)

Research and education demo - not for diagnosis, not a medical device.

How to read this card: text in quotation marks is copied from the source named next to it, with a link to a
pinned tag or commit where the host allows it, and the date it was read (2026-12-09). Where a source says nothing,
the card says "Not stated by the source." MedImg writes no licence reading of its own.

## Model

| | |
| --- | --- |
| MedImg code | `ct-totalseg` |
| MedImg version | `2.18.0-fast` (the TotalSegmentator version, then `-fast`) |
| Upstream model | TotalSegmentator, task `total`, run with `--fast` (the 3 mm model) |
| Upstream library | `TotalSegmentator==2.18.0` ([tag v2.18.0](https://github.com/wasserth/TotalSegmentator/tree/v2.18.0), commit `184fa4765456492b2ab81a981cc387465906b003`) on `nnunetv2==2.8.1` ([tag v2.8.1](https://github.com/MIC-DKFZ/nnUNet/tree/v2.8.1)) |
| Weights | nnU-Net `Dataset297_TotalSegmentator_total_3mm_1559subj_v204` ([`libs.py` at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/totalsegmentator/libs.py), read 2026-12-09) |
| Task | 3D segmentation of one CT volume |
| Code that runs it | [`ai/inference/worker/pipelines/ct_totalseg.py`](../inference/worker/pipelines/ct_totalseg.py) and [`totalseg_runner.py`](../inference/worker/pipelines/totalseg_runner.py) |

The upstream README describes the tool as: "Tool for segmentation of most major anatomical structures in any CT or MR
image." ([README at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/README.md), read 2026-12-09).
MedImg uses the CT task `total` only. It does not train or fine-tune anything. The weights are baked into the worker
image and the worker runs offline, with TotalSegmentator's usage statistics disabled.

## Intended use

- A research and education demo of automatic organ segmentation on a CT: look at the organs in 3D, see their
  volumes, and compare the meshes with the slices.
- A second look for a clinician who is reviewing images in this demo. The clinician decides.
- Matches the demo banner in the app: "Research demo only - not for diagnostic use".

**Not for diagnosis. Not a medical device.** Every result must be checked by a qualified clinician. The upstream
README says the same about its own tool: "Note: This is not a medical device and is not intended for clinical usage."
([README at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/README.md), read 2026-12-09).

## Out of scope uses

- Any diagnosis, treatment planning, radiotherapy planning or surgical planning for a real patient.
- Finding, outlining or measuring disease or lesions. The model segments organs only.
- MR images, and any CT that is not a whole-volume series (a single slice is refused).
- Reading the volumes as clinical measurements. See Known limits.
- Use of images with burned-in patient data.

## Inputs

- One CT volume: a NIfTI file (`.nii`, `.nii.gz`), or one ZIP of a DICOM series or of PNG/JPEG slices, at most 500 MB.
  It is converted to NIfTI and no DICOM tag is kept (only modality, spacing and orientation).
- At least 20 slices, and at most 300 million voxels. A stack of images without a slice spacing assumes 1 mm, and the
  viewer says so. Source: [`ai/inference/README.md`](../inference/README.md) (Ingest role, Refusals).
- The volume is reoriented to RAS+, stored as int16 (values below -1024 HU are clipped to air).
- Size guard: volumes whose 3 mm grid exceeds `SEG_MAX_GRID_VOXELS` (default 6.5 million voxels, about
  500 x 500 x 700 mm) are refused with a clear error, so the worker is not killed for lack of memory.
- Preprocessing and resampling to the 3 mm grid are done by TotalSegmentator.
- Run time: a CT job has a deadline of `SEG_TIMEOUT_SECONDS` (default 10 minutes).

## Outputs

- **21 structures**, merged from TotalSegmentator's 117 `total` classes. The upstream README says: "**total**: default
  task containing 117 main classes" ([README at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/README.md),
  read 2026-12-09). The 21 are, in labelmap order: liver, spleen, kidney_left, kidney_right, pancreas, stomach,
  gallbladder, urinary_bladder, lung_left, lung_right, heart, aorta, esophagus, trachea, colon, small_bowel, spine,
  ribs, hip, femur, adrenal_glands. The merge table is
  [`ct_labels.py`](../inference/worker/pipelines/ct_labels.py) and the list is the seed row of the model in the
  database ([`V5__volumes_segmentation.sql`](../../backend/core-service/src/main/resources/db/migration/V5__volumes_segmentation.sql)).
  The lungs merge their lobes, `small_bowel` includes the duodenum, `spine` all vertebrae and the sacrum, `ribs` the 24
  ribs and the sternum.
- **A labelmap** (`segmentation.nii.gz`, uint8, same shape and affine as the input; voxel value = position in the list
  above, 0 = background).
- **One GLB mesh per structure** (at most 50,000 triangles), in patient LPS millimetres.
- **One finding per structure** with its volume in ml (`volumeMl` = voxel count x voxel volume) and its centroid.
  There is no confidence score (`confidence: null`) and no bounding box.
- **Threshold:** a structure under 1 ml is removed from the labelmap, the findings and the meshes alike
  (`MIN_VOLUME_ML = 1.0`).
- Details of the file formats and coordinates: [`ai/inference/README.md`](../inference/README.md#ct-totalseg).

## Training data

What the upstream says about the data behind the `total` task:

> "It was trained on a wide range of different CT and MR images (different scanners, institutions, protocols,...) and
> therefore works well on most images. A large part of the training dataset can be downloaded here: [CT dataset]
> (1228 subjects) and [MR dataset] (616 subjects)."

Source: [README at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/README.md), read 2026-12-09. The
CT dataset link is [doi.org/10.5281/zenodo.6802613](https://doi.org/10.5281/zenodo.6802613).

- The public CT dataset record is titled "Dataset with segmentations of 104 important anatomical structures in 1204 CT
  images", version 1.0, published 2022-07-06, licence "Creative Commons Attribution 4.0 International"
  ([Zenodo 6802614](https://zenodo.org/records/6802614), read 2026-12-09).
- The weights MedImg runs are named `Dataset297_TotalSegmentator_total_3mm_1559subj_v204`
  ([`libs.py` at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/totalsegmentator/libs.py), read
  2026-12-09), so its name says 1559 subjects. The README says 1228 CT subjects can be
  downloaded. The source does not explain the different counts. **Not stated by the source.**
- The paper describes its data as: "1204 CT examinations (from the years 2012, 2016, and 2020) were used to segment
  104 anatomical structures ... The CT images were randomly sampled from routine clinical studies and thus represent
  a real-world dataset (different ages, pathologies, scanners, body parts, sequences, and sites)"
  ([arXiv:2208.05868](https://arxiv.org/abs/2208.05868), read 2026-12-09). This describes the paper's first model,
  not the 117-class `total` task of version 2.18.0.
- **Sample CT scans in MedImg.** The demo's CT samples come from the "Small subset of TotalSegmentator Dataset"
  ([Zenodo 10047263](https://zenodo.org/records/10047263), read 2026-12-09): "This is a small subset (only 102
  subjects) of the TotalSegmentator dataset." Licence on the record: "Creative Commons Attribution 4.0 International".
  Author on the record: Jakob Wasserthal. Citation: Wasserthal J. et al., *TotalSegmentator: Robust Segmentation of 104
  Anatomic Structures in CT Images*, Radiology: Artificial Intelligence, 2023.

## Licences

- **Library code.** The repository licence file at tag v2.18.0 is the Apache License, Version 2.0
  ([`LICENSE`](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/LICENSE), read 2026-12-09: "Apache License
  Version 2.0, January 2004").
- **Weights of the `total` task.** The upstream README, under "subtasks":

  > "Openly available for any usage (Apache-2.0 license):"
  > "**total**: default task containing 117 main classes"

  and, for other tasks: "Available with a license (free licenses available for non-commercial usage [here]. For a
  commercial license contact ...)". Source: [README at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/README.md),
  read 2026-12-09. `--fast` is an option of the same task: "`--fast`: For faster runtime and less memory requirements
  use this option. It will run a lower resolution model (3mm instead of 1.5mm)." The source does not name the 3 mm model
  separately in the licence list. **Not stated by the source** beyond the sentence about the `total` task above.
- MedImg uses no task from the "Available with a license" list.
- **nnU-Net.** The nnU-Net repository licence at tag v2.8.1 is the Apache License, Version 2.0
  ([`LICENSE`](https://github.com/MIC-DKFZ/nnUNet/blob/v2.8.1/LICENSE), read 2026-12-09). The TotalSegmentator README
  asks: "Please also cite nnUNet since TotalSegmentator is heavily based on it."
- **Training data.** CC BY 4.0 on the public CT dataset and the sample subset (see Training data). The licence of the
  other data behind the weights (the "1559subj" set, the MR data): **Not stated by the source.**

## Performance

Upstream figures, quoted with their source:

- The paper's abstract says: "The proposed model showed a high Dice score (0.943) on the test set, which included a
  wide range of clinical data with major pathologies. The model significantly outperformed another publicly
  available segmentation model on a separate dataset (Dice score, 0.932 versus 0.871, respectively)."
  ([arXiv:2208.05868](https://arxiv.org/abs/2208.05868), read 2026-12-09). These figures belong to the paper's model
  (104 structures). The source gives no Dice figure for the 3 mm `--fast` model, for the 117-class `total` task
  of version 2.18.0, or for the 21 merged structures. **Not stated by the source.**
- The README gives run times and memory use on a GPU ([Resource Requirements](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/README.md#resource-requirements),
  as a picture). They do not describe MedImg's CPU worker.

MedImg's own measured numbers are only the CT time and memory figures, measured end to end on a laptop CPU in the
compose stack and in CI: [`ai/inference/README.md`](../inference/README.md#ct-totalseg). For example, the largest
accepted field of view peaks at 5.40 to 5.42 GiB and takes 51 to 82 s in CI.

MedImg has not evaluated the diagnostic accuracy of this model.

## Known limits

- **`--fast` is the 3 mm mode, less precise than the full model.** The upstream calls it "a lower resolution model
  (3mm instead of 1.5mm)". Small structures lose detail, and the mesh is smoothed and decimated afterwards.
- **117 classes are merged into 21, and structures under 1 ml are removed.** Individual vertebrae, ribs, lung lobes
  and both sides of the hip, femur and adrenal glands are merged. A small or damaged structure can vanish from the
  labelmap, the meshes and the volume list.
- **Organs only, no disease or lesion detection.** There is no confidence score. A segmented organ is not a normal
  organ.
- **Known upstream mix-ups.** The upstream says: "`colon` and `small_bowel` are sometimes mixed up by the model." and
  "In case of pleural the effusion the lung lobe segmentations often contain part of the pleural effusion."
  ([`resources/class_details.md` at v2.18.0](https://github.com/wasserth/TotalSegmentator/blob/v2.18.0/resources/class_details.md),
  read 2026-12-09).
- **CPU run time is measured in minutes.** About 35 to 170 s on a laptop CPU for the two sample CTs measured, with a
  10-minute deadline. With very few threads a large CT can pass the deadline and the job fails.
- **Volumes depend on the scan's field of view.** A cropped scan gives partial organs and partial volumes, and the
  volume of a cut organ is not the organ's volume. Volumes whose 3 mm grid is over `SEG_MAX_GRID_VOXELS` are refused.
- **A volume in ml is a voxel count times a voxel volume.** It carries no error bar, and MedImg has not measured its
  accuracy.
- **Memory.** A CT job needs about 4 to 5 GB of memory in the worker, which blocks X-ray jobs on the same worker while
  it runs.
- **Text burned into the pixels is not removed** from uploaded images.

## Versioning

- The MedImg version (`2.18.0-fast`) is the `model_version` of the worker, built from the TotalSegmentator version
  and `-fast`, and the version of the model's row in the database. Each AI run records `code@version`. The consistency
  check in `tools/` compares this card with both, and with the library pins in `ai/inference/pyproject.toml`.
- A card changes in the same pull request as its model: a new TotalSegmentator or nnU-Net pin, a switch away from
  `--fast`, or a change of the 21-structure merge changes the version and this card together.

## References

- Library: [TotalSegmentator 2.18.0](https://github.com/wasserth/TotalSegmentator/tree/v2.18.0), Apache-2.0 (see
  Licences). Wasserthal J., Breit H.-C., Meyer M. T., et al., *TotalSegmentator: Robust Segmentation of 104 Anatomic
  Structures in CT Images*, Radiology: Artificial Intelligence, 2023,
  [doi.org/10.1148/ryai.230024](https://doi.org/10.1148/ryai.230024)
  ([preprint arXiv:2208.05868](https://arxiv.org/abs/2208.05868)).
- Isensee F., Jaeger P. F., Kohl S. A., Petersen J., Maier-Hein K. H., *nnU-Net: a self-configuring method for deep
  learning-based biomedical image segmentation*, Nature Methods, 18(2), 203-211, 2021
  ([nnU-Net 2.8.1](https://github.com/MIC-DKFZ/nnUNet/tree/v2.8.1), Apache-2.0).
- Sample CT scans: [Small subset of TotalSegmentator Dataset, Zenodo 10047263](https://zenodo.org/records/10047263),
  CC BY 4.0.
- Training CT dataset: [Zenodo 6802614](https://zenodo.org/records/6802614), CC BY 4.0.
- Worker documentation: [`ai/inference/README.md`](../inference/README.md).
