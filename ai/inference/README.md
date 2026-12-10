# Workers (`ai/inference`)

Python 3.12 workers that consume jobs from Redis Streams and write results back to Redis and
S3-compatible object storage (SeaweedFS locally). One Docker image, two roles chosen by
`WORKER_ROLE`, each run as its own process (compose services `ai-worker` and `ingest-worker`):

| Role | Consumes (group) | Produces | Does |
| --- | --- | --- | --- |
| `ai` (default) | `ai.jobs.{WORKER_KIND}` (`ai-workers`) | `ai.results` | runs a model pipeline on a study |
| `ingest` | `imaging.jobs` (`ingest-workers`) | `imaging.results` | turns an upload (NIfTI, ZIP of DICOM or of PNG/JPEG slices, one DICOM radiograph) into a normalised NIfTI volume or 8-bit PNG + thumbnail |

The contract (stream names, fields, payload JSON, object keys) is described in the
[root README](../../README.md#contracts) and implemented in `worker/messages.py`. Do not change it
here without changing core-service too.

## Stream mechanics (both roles)

`worker/stream_consumer.py` holds the consumer machinery; a role only provides a `Workload`
(parse a message, process it, describe it in logs).

1. Owns its consumer group: creates it at id `0` with `MKSTREAM` if missing, so jobs queued
   before the first worker starts are not lost. Consumer name = `WORKER_ID`. Re-processes its
   own pending entries first, then `XREADGROUP ... BLOCK 5000 COUNT 1`. Before each read of new
   work it checks its queue's control (`control:ai` or `control:ingest`, see `worker/control.py`).
   While the queue is paused it reads no new job and checks again every 2 s; a job already running
   finishes, and its own pending entries are still processed.
2. Per job: `STARTED`, `PROGRESS`..., then `DONE` (with `payload`) or `FAILED` (`error`,
   `retryable`), and only then `XACK`. A crash in between leaves the job pending; it is
   reprocessed on restart and core ignores duplicates and stale attempts.
3. Heartbeat every 5 s with a 30 s TTL: `ai:worker:{kind}:{workerId}` or
   `imaging:worker:{workerId}` (key deleted on shutdown). Its value is the worker's JSON status:
   state (`idle`, `busy`, `paused` or `stopping`), current job and progress, the version of the
   queue control it last read, and CPU and memory used against the container's limits, read
   from cgroup v2 (`worker/resources.py`; unknown outside a container).
4. `GET /health` on `HEALTH_PORT` (used by the image's `HEALTHCHECK`): `{status, workerId, kind,
   modelLoaded, models}` for `ai`, `{status, workerId, role}` for `ingest`.
5. SIGTERM: finishes the current job, then exits.
6. Job deadline (`worker/watchdog.py`): a job still running at its deadline is failed and the worker
   restarts. The deadline is `SEG_TIMEOUT_SECONDS` (default 10 min) for `ct-totalseg` and 5 min for
   X-ray. At the deadline the worker asks every process that handles SIGUSR1 (itself and every
   Python helper; `sitecustomize.py` installs the handler in each interpreter of the image) to
   dump its threads' stacks to the log, writes a
   retryable `FAILED` (`CT segmentation did not finish within 10 min`), ACKs the entry, removes the
   job's temporary folders and exits with status 75. Docker's restart policy starts the worker
   again; the next job runs within about a minute.
7. Job running long (`worker/diagnostics.py`): a CT job that runs past `SEG_RUNNING_LONG_SECONDS`
   (300 s) is logged once with the `/proc` state of every process and the stacks of the worker's threads and
   of every Python helper. `python -m worker.dump_stacks` (or `kill -USR1 <pid>` for one Python
   process) dumps the stacks on demand; never send SIGUSR1 to a process that does not handle it
   (a shell, a non-Python program), it ends it.
8. A pending entry whose job already started twice (it keeps killing the worker before it can
   finish) is failed as retryable instead of run a third time, so it cannot restart the worker in a
   loop. Starts are counted in Redis (`ai:job-starts:<stream>:<group>:<entryId>`, 1 day TTL,
   incremented right before `STARTED`), not Redis deliveries: an entry that was only read again
   (drain, reconnect, held or paused) is never failed by this rule. The result and the ACK are
   written in one Redis transaction. If the watchdog cannot take the result lock within 30 s it
   writes nothing and restarts the worker; the entry stays pending and is replayed.
9. The startup sweep removes every `job-*` folder in the temp directory, so it assumes one worker
   per `/tmp` (one container). Two AI workers sharing a `/tmp` (for example CPU and GPU workers
   run outside Docker) would delete each other's live job folders.
10. A watchdog that cannot run (a C extension holds the GIL) is covered by a C-level timer 60 s
    after the deadline: the worker exits without a `FAILED`, the entry is replayed once, and core's
    generic job timeout answers if the replay hangs again.

`retryable=false` for bad input (malformed message, unknown `modelCode`, undecodable or invalid
image/volume, missing input object); `true` for storage, Redis, network and unexpected errors
(core caps attempts). A message whose `attempt` is missing or not a positive integer is reported
with `attempt=0` and `retryable=false`. Entries without an id (`jobId` / `uploadId`) are ACKed
and dropped. AI jobs flagged `ai:job:{jobId}:{attempt}:cancelled` (per attempt) are ACKed without a result.

## Ingest role

Job fields: `uploadId`, `attempt`, `inputType`, `inputUri`, `outputPrefix`, `modalityHint`,
`bodyPartHint`, `sliceSpacingMm`. Core sets `inputType` from the upload's magic bytes:

| `inputType` | Upload | Becomes (`inputType` of the `DONE` payload) |
| --- | --- | --- |
| `DICOM_2D` | one DICOM file (`DICM` at byte 128) | `DICOM_2D`: `image.png` + `thumb.png` |
| `NIFTI` | `.nii` / `.nii.gz` | `NIFTI`: `volume.nii.gz` + `thumb.png` |
| `ZIP` | a ZIP; the worker looks inside | `DICOM_SERIES` or `IMAGE_STACK`: `volume.nii.gz` + `thumb.png` |

(`DICOM_SERIES` is still accepted as a job `inputType` and treated as `ZIP`, for jobs queued
before the slice 2b upgrade.) `sliceSpacingMm` is `""` or a JSON array `[x, y, z]` of numbers in
0.01-20 mm; anything else fails the job as an invalid message (`retryable=false`). It only
matters for an image stack and is ignored, with a log line, for a DICOM series.

Progress 10 (downloaded), 40 (validated/parsed), 70 (image or volume built), 90 (encoded), 95
(uploaded). Every output is written under `outputPrefix`.

### Volumes (`NIFTI`, `DICOM_SERIES`, `IMAGE_STACK`)

- `volume.nii.gz`: reoriented to the closest canonical RAS+ orientation with nibabel (axis
  permutations/flips only, no interpolation), qform = sform (code 1), units mm, empty `descrip`,
  no extensions: nothing from the DICOM header survives except modality, spacing and
  orientation. int16 (HU for CT; values below -1024 clipped to air); an image stack whose 16-bit
  values exceed 32767 stays uint16.
- `thumb.png`: middle axial slice in radiological orientation (patient's right on the left,
  anterior at the top), longest side 256 px with the true aspect ratio; window 400/40 for CT,
  the slice's own value range otherwise.

```json
{"inputType": "DICOM_SERIES",
 "volumeUri": "s3://medimg/studies/{studyId}/series/{seriesId}/volume.nii.gz",
 "thumbnailUri": "s3://medimg/studies/{studyId}/series/{seriesId}/thumb.png",
 "modality": "CT", "dims": [512, 512, 301], "spacing": [0.78, 0.78, 1.25],
 "spacingAssumed": false, "numSlices": 301, "huRange": [-1024, 3071],
 "sourceSeries": {"slices": 301, "seriesCount": 2}}
```

`dims`/`spacing` are those of the canonical volume (`numSlices` = `dims[2]`, axial);
`sourceSeries.slices` is the number of DICOM images, NIfTI slices or plain images used.
`huRange` is the voxel value range (Hounsfield units only for CT). `spacingAssumed` is `true`
only for an image stack uploaded without `sliceSpacingMm`. NIfTI carries no modality:
`modalityHint` wins, else `CT` when air-like values (< -500) are present, else `OT`.

### What a ZIP holds

Every regular file is classified by its content, never by its name: a DICOM image slice
(readable by pydicom, with position, orientation and pixel spacing), a PNG or JPEG image (magic
bytes), or something else (DICOMDIR, reports, text), which is ignored. `__MACOSX/` and hidden
files or folders (`.DS_Store`, `._img1.png`) are not even extracted. The more numerous of the
two usable kinds wins (a tie goes to DICOM); the other kind is ignored with a log line. Fewer
than 20 slices of the winning kind is an error.

**DICOM series.** The series with the most slices is used (`seriesCount` reports how many there
were); multi-frame (enhanced) objects and gantry tilt (> 0.5°) are refused. Slices are ordered by
`ImagePositionPatient` along the slice normal, duplicates are dropped, and uneven spacing or
missing slices are resampled linearly onto a uniform grid (warning in the log). Pixel data is
decoded by SimpleITK/GDCM, so compressed transfer syntaxes work.

**Image stack.** Plain images have no geometry, so the volume is built by convention:

- **Slice order**: natural sort of the paths inside the ZIP, case-insensitive (`img2.png` before
  `img10.png`). **The first file is the most inferior slice** (k = 0, lowest z) and the last the
  most superior: name the files from the feet towards the head.
- **In-plane**: each image is an axial slice in radiological convention, so the axial view shows
  it exactly as stored (image left = patient's right, image top = anterior). Voxel (i, j, k) is
  pixel (row H-1-j, column W-1-i) of image k.
- **Spacing**: `sliceSpacingMm` `[x, y, z]` (x between columns, y between rows, z between
  slices), else 1 x 1 x 1 mm with `spacingAssumed: true`. Affine `diag(x, y, z)`, origin at
  voxel (0, 0, 0). Modality `OT`.
- **Values**: colour (RGB, RGBA, palette, CMYK) becomes luminance (ITU-R BT.601); 8- and 16-bit
  values keep their range, nothing is rescaled. EXIF orientation is ignored.
- All images must have the same size and bit depth; sizes and the voxel budget are read from the
  image headers before any pixel is decoded.

### 2D DICOM (`DICOM_2D`)

- `image.png`: 8-bit grayscale, original pixel grid, no metadata (only `IHDR`, `IDAT`, `IEND`).
  Rendering follows the DICOM grayscale pipeline: Modality LUT (Modality LUT Sequence, else
  Rescale Slope/Intercept) -> VOI (first VOI LUT Sequence item, else the first Window
  Center/Width with its VOI LUT Function `LINEAR`, `LINEAR_EXACT` or `SIGMOID`, else the image's
  min-max) -> inversion for `MONOCHROME1` (or Presentation LUT Shape `INVERSE`), so the PNG is
  always "high = white". A VOI LUT is normalised by its largest entry (some writers overstate
  its bits per entry). Colour secondary captures become luminance without the LUT steps.
- `thumb.png`: the same rendering, longest side 256 px, aspect ratio from the pixel spacing.

```json
{"inputType": "DICOM_2D",
 "imageUri": "s3://medimg/studies/{studyId}/series/{seriesId}/image.png",
 "thumbnailUri": "s3://medimg/studies/{studyId}/series/{seriesId}/thumb.png",
 "modality": "DX", "dims": [2500, 3000, 1], "spacing": [0.14, 0.14, null]}
```

`dims` is `[width, height, 1]`. `spacing` is `[x, y, null]` mm (x between columns, y between
rows) from `PixelSpacing`, else `ImagerPixelSpacing` (at the detector, not corrected for
magnification), else `null`.

Pixel data is decoded by pydicom with the GDCM plugin (`python-gdcm`, pinned in
`pyproject.toml`): JPEG Baseline/Extended, JPEG Lossless, JPEG-LS and JPEG 2000; Pillow is
pydicom's fallback for JPEG Baseline and JPEG 2000, and RLE is built in. GDCM was chosen over
the pylibjpeg family because one BSD-licensed library covers every syntax above (the pylibjpeg
JPEG plugin, `pylibjpeg-libjpeg`, is GPL-3.0) and it was already in the image through
TotalSegmentator's `dicom2nifti`; wheels exist for linux/amd64 and linux/arm64.

### Refusals

Rejected with `retryable=false` and a readable `error`:

- ZIP: more than 2 000 entries, more than 2 GiB once inflated, an entry with `..` or an absolute
  path (zip slip), a symbolic link, encryption, a nested ZIP (by name or by content). Members are
  written under generated names, never under their archive path.
- ZIP content: no DICOM slice and no image; fewer than 20 slices of the winning kind; images of
  different sizes or bit depths (the message names two offending files); an undecodable image;
  more than 300 million voxels or 50 million pixels per image.
- 2D DICOM: a CT, MR, PT or US file ("this DICOM file is a single CT slice; upload the whole
  series as a ZIP of its DICOM files"); another modality than CR, DX, RG, MG, PX or OT;
  multi-frame; no pixel data; palette colour; fewer than 256 pixels on a side or more than
  50 million pixels (checked on the header, before decoding); undecodable pixel data (the
  message names the transfer syntax).
- NIfTI: must be 3D (4D only with a single volume), at least 20 slices and at most 300 million
  voxels, all checked on the header before any voxel is read; a `.nii.gz` is never inflated past
  the size its header announces.

### Memory and time

Measured with the fast-test image, one job per container capped at 2 GB like the compose
`ingest-worker` (laptop CPU, 2 cores; S3 transfer not included):

| Input | Time | Peak RSS |
| --- | --- | --- |
| 300 PNG slices of 512 x 512 (66 MB ZIP) -> 79 MB `volume.nii.gz` | 4.2 s | 0.25 GB |
| 280 PNG slices of 1024 x 1024 (293 M voxels, near the limit; 245 MB ZIP) | 14.1 s | 0.67 GB |
| DICOM 5000 x 5000, 16-bit uncompressed (50 MB, the upload limit) | 4.5 s | 0.24 GB |
| DICOM 7000 x 7000, JPEG Lossless (43 MB, 49 MP) | 10.5 s | 0.53 GB |

## AI role: pipelines

| modelCode | Model | Output |
| --- | --- | --- |
| `cxr-multilabel` (`0.1.0-xrv`) | TorchXRayVision `densenet121-res224-all` | 18 labels with a score from 0 to 1, highest first (the library's operating-point normalisation: 0.5 is about the model's operating threshold; it is not the chance that the finding is present), `bbox: null`; Grad-CAM heatmaps (RGBA PNG, original size) for at most 5 labels with confidence >= `params.threshold` (default 0.5) |
| `ct-totalseg` (`2.18.0-fast`) | TotalSegmentator 2.18.0, task `total`, `--fast` (3 mm) | `segmentation.nii.gz` + one GLB mesh and one finding per organ of at least 1 ml |

Progress: 10 (input downloaded) -> pipeline steps (`cxr`: 40/80; `ct-totalseg`: 20 preprocessed,
70 segmented, 90 meshes) -> 95 (uploading) -> `DONE`.

### `ct-totalseg`

Input: the `volume.nii.gz` written by the ingest role. TotalSegmentator's 117 classes are merged
into 21 labels; voxel value = position in this list (0 = background):

`liver, spleen, kidney_left, kidney_right, pancreas, stomach, gallbladder, urinary_bladder,
lung_left, lung_right, heart, aorta, esophagus, trachea, colon, small_bowel, spine, ribs, hip,
femur, adrenal_glands`

(lungs merge their lobes, `small_bowel` includes the duodenum, `spine` all vertebrae and the
sacrum, `ribs` the 24 ribs and the sternum, `hip`/`femur`/`adrenal_glands` both sides). Colours
are fixed in `worker/pipelines/ct_labels.py`. Labels under 1 ml are removed from the labelmap,
the findings and the meshes alike.

```json
{"modelVersion": "2.18.0-fast", "inferenceMs": 80038,
 "findings": [{"label": "liver", "confidence": null, "volumeMl": 1258.39, "bbox": null}],
 "artifacts": {"heatmaps": {},
   "segmentation": "s3://medimg/predictions/{jobId}/{attempt}/segmentation.nii.gz",
   "meshes": [{"label": "liver", "color": "#C0573E",
               "uri": "s3://medimg/predictions/{jobId}/{attempt}/meshes/liver.glb",
               "triangles": 50000, "volumeMl": 1258.39, "centroid": [-37.65, -109.5, -586.11]}]}}
```

`cxr-multilabel` payloads are unchanged: findings have no `volumeMl` and `artifacts` only has
`heatmaps`.

**Coordinates.** `segmentation.nii.gz` is uint8 with exactly the shape, affine, qform and sform
of `volume.nii.gz`. Mesh vertices and `centroid` are patient **LPS millimetres**, the DICOM
world space Cornerstone3D uses: `LPS = diag(-1, -1, 1) @ affine_RAS @ [i, j, k, 1]`. The GLB
stores them as they are (no glTF Y-up conversion, no node transform): +x = patient's left,
+y = posterior, +z = superior. `centroid` is the centre of mass of the label's voxels, so
jumping the MPR to it lands inside the organ. `volumeMl` = voxel count x voxel volume.

Meshes: marching cubes at 0.5 on the label's bounding box (padded so surfaces close at the
volume border) -> Taubin smoothing (100 passes, volume within ~3 %) -> quadric decimation
(fast-simplification) to at most 50 000 triangles -> GLB with normals and a matte material in
the label colour. Faces are wound outwards.

TotalSegmentator runs through its Python API behind a small seam
(`worker/pipelines/totalseg_runner.py`), so tests use a fake segmenter. The weights (nnU-Net
Dataset 297, 3 mm) are baked into the image and its usage statistics are disabled: the worker
runs offline. A `gpu` worker uses CUDA when PyTorch sees a device (the provided image ships the
CPU build of PyTorch). nnU-Net sizes its thread pool from the host CPU count; the runner caps it
at the container's CPU quota.

How a job's thread count is chosen (`worker/threads.py`), right before each job starts:

1. the admin's value for the AI queue (`threads` in `control:ai`), else
2. `SEG_THREADS` (CT segmentation only), else
3. all the container's cores (CT) or PyTorch's default (X-ray).

The result is clamped to the container's CPU quota. X-ray jobs set PyTorch's thread count before each job; CT jobs
pass the count to TotalSegmentator. nnU-Net's helper processes keep the container's `OMP_NUM_THREADS`. With very few
threads a large CT can pass the 10-minute deadline (`SEG_TIMEOUT_SECONDS`), which then fails the job retryably. The
heartbeat's `threads` shows the count of the running job, or of the next one when idle.

Measured end to end in the compose stack (laptop CPU, 3-4 cores, Docker Desktop; ingest of the
same files takes 1.5 s and 5.5 s with a peak of 0.2 GB):

| Case (TotalSegmentator small subset) | 3 mm grid | Segmentation job | ai-worker peak | Meshes / GLB |
| --- | --- | --- | --- | --- |
| s0965, 215 x 215 x 309 at 1.5 mm | 1.8 M voxels | 35-80 s | 4.1 GB | 20 / 15.0 MB |
| s0011, 311 x 311 x 431 at 1.5 mm | 5.3 M voxels | 170 s | 5.1 GB | 21 / 18.1 MB |

Memory is dominated by the 3D U-Net (~3.6 GB of activations per patch) plus ~0.2 KB per voxel of
the 3 mm grid; volumes whose grid exceeds `SEG_MAX_GRID_VOXELS` (default 6.5 M, about
500 x 500 x 700 mm) are refused with a clear error instead of getting the worker OOM-killed.
TotalSegmentator's `force_split` (three z-chunks) was measured worse (5.9 GB, slower), and
cropping to the body only shrinks the grid by ~25 %, so neither is used.

CI measures the same path with the compose limits (6 GB, 3 CPUs): the largest accepted field of
view peaks at 5.40-5.42 GiB in 51-82 s (with the forkserver start method: 5.42 GiB); a small
CT takes 12-18 s depending on the runner. In the CI restart test the queued
X-ray started about 6 s after the worker exited at the deadline, and the CT job ran again as
attempt 2 about 30 s after the exit.

### Memory guard (CT jobs)

Before a CT job (a file pipeline such as `ct-totalseg`) starts, the worker reads `MemAvailable` from
`/proc/meminfo` (`worker/memory.py`) and compares it with `minFreeMemoryBytes` from `control:ai`. The
minimum is set by an admin on the Resources page; `null` means the guard is off. While the machine has
less free memory than the minimum, the worker holds the job (`worker/stream_consumer.py`):

- The entry stays un-ACKed and no `STARTED` is sent, so the job stays queued and core's 30-minute
  queued timeout still applies.
- Held jobs keep their order, and a newer CT job waits behind them. The worker re-checks every 5 s and
  starts the oldest held job when memory allows.
- X-ray jobs are not held. The check runs between jobs, so a running X-ray job delays the start of a
  held CT job by up to its own run time (seconds).
- A paused queue starts nothing, held jobs included.
- A held job that core has cancelled is dropped and ACKed without a result.
- While a job is held, the heartbeat refreshes `ai:job:{jobId}:{attempt}:held` (TTL 30 s), so core can
  show that the job is waiting for memory. The marker is deleted when the job starts or is dropped.
- A memory value that cannot be read does not hold a job (the guard fails open).
- A held job has not started: it is not counted by the start limit (item 8 above) and the job
  deadline does not run for it. Both begin when the held job really starts.

The guard is best effort and per worker: each worker checks only the memory it sees (in Docker, the
Docker VM's), so two workers can each see enough free memory and start CT jobs at the same time. A CT
job that has already started still blocks X-ray jobs on that worker, as before.

## Input check

The `cxr-multilabel` job also says whether the image looks like a usable chest X-ray. The check warns and never
refuses: the findings and heatmaps are still returned, and the doctor decides. The code is
`worker/pipelines/input_check.py`.

### Signals

- **Flat image:** the 1st to 99th percentile range of the model input is under `FLAT_RANGE_MIN = 0.05`. This
  gives `NOT_CHEST_XRAY`.
- **Exposure:** measured on the content of the 224 x 224 model input, scaled to [0, 1]. If the 95th percentile is
  under `DARK_P95_MAX = 0.25` the reason is `TOO_DARK`. If the 5th percentile is over `BRIGHT_P05_MIN = 0.75` the
  reason is `TOO_BRIGHT`.
- **`LOW_RESOLUTION`:** the shorter original side is under `MIN_SIDE = 256` px. This is a backstop behind the
  256 px upload limit.
- **`NOT_CHEST_XRAY` (V2):** the mean of three DenseNet layers (the final pooled features, and the pooled outputs of
  denseblock3 and denseblock2). For each layer it is the Mahalanobis distance from real chest X-rays (probabilistic
  PCA, k = 64), divided by that layer's median over the fit images. The features are read through read-only hooks, so
  findings and heatmaps are unchanged. CI proves this byte for byte.

### Threshold

`FEAT_DIST_MAX = 2.5`, set at the 99.5th percentile of V2 over a 600-image NIH threshold split and rounded up to two
decimals. A change to a threshold, a signal or the statistics bumps `INPUT_CHECK_VERSION`.

### How it was calibrated

- The statistics are fitted on 1,200 NIH ChestX-ray14 images from the pinned mirror revision
  `36778e3b0e4f4b4fad31d1728d6190f3eda5b543` (`scripts/fit_cxr_feature_stats.py`).
- A separate 600-image NIH threshold split sets `FEAT_DIST_MAX`. A separate 600-image NIH test split measures
  the false warnings.
- The rules were declared before the run. `scripts/calibrate_input_check.py` fails when a result differs from the
  recorded one.
- The manual CI job `input-check-refit` reproduces the fit.

### Measured results

- Test split: 1 of 600 NIH images warned.
- The three samples: sample 25 scores 1.878 (98.3rd percentile on the threshold split), sample 45 scores 1.093,
  sample 190 scores 0.827. All OK. The fourth sample, 00018101_012 (a Mass image with an NIH box), is not part of
  that record; the scoring job gives it 1.27, OK.
- Calibration NIH images: 12 of 12 OK.
- Non-NIH chest X-rays from Wikimedia Commons: 0 of 10 warned, scores 1.203 to 2.080.
- Non-chest images: every one was warned. These are photos, CT slices, screenshots, scikit-image images and synthetic
  images. The lowest fresh non-chest score is 3.060, a margin of 1.22 over the threshold (3.060 / 2.5).
- On the original files, the two Wikimedia screenshots score 9.111 (TECOC) and 5.669 (Emacs).

### Known limits

- Inverted X-rays are warned (score 3.320).
- A tight crop can be warned. Sample 25 cropped to 3:4 scores 2.633 and is warned. Samples 45 and 190 cropped pass.
- Rotated 90 degrees (2.169) and downscaled (1.847) X-rays pass.
- Radiographs of other body parts may pass or be warned. A knee (3.122) and a hand (3.501) were warned, but a skull
  radiograph scored 2.454 and passed.
- A photo within about 10% of the threshold may pass.
- Colour is not a signal, because uploads are converted to greyscale.
- The DICOM `BodyPartExamined` tag is not used.
- 16-bit PNGs that hold 12-bit data may read as `TOO_DARK`.

### Cost

The check adds no model and no new weights. It adds one committed statistics file, `worker/pipelines/cxr_feature_stats.npz`
(0.67 MB), which holds numbers only.

Measured on the X-ray job, from the final CI run on the Commons originals (run 47053955113):

- Time: +0.00 s per X-ray job. The job takes 0.30 s with and without the check (median of 5 runs, 3 CPUs).
- Memory: +0 MB anonymous and +1 MB file-backed.
- Image: the ai-worker image is 939.2 MB on `dev` and 939.8 MB with the check (+0.6 MB).
- No download at run time.
- No extra model and no new weights.

### Attribution

- The statistics derive from NIH ChestX-ray14. Data provided by the NIH Clinical Center. The NIH download site is
  [nihcc.app.box.com/v/ChestXray-NIHCC](https://nihcc.app.box.com/v/ChestXray-NIHCC). NIH states that "there are no
  restrictions on the use of the NIH chest x-ray images", and asks for a link to that site, a citation of the paper
  and an acknowledgement of the NIH Clinical Center. Citation: Wang X., Peng Y., Lu L., Lu Z., Bagheri M., Summers R. M.,
  *ChestX-ray8: Hospital-scale Chest X-ray Database and Benchmarks on Weakly-Supervised Classification and Localization
  of Common Thorax Diseases*, IEEE CVPR 2017.
- The calibration images from Wikimedia Commons are used only in CI and are never committed. Their authors and
  licences are listed in [`tools/fetch_samples.py`](../../tools/fetch_samples.py).

### What the API returns

The result carries `inputCheck` with `status` (`OK`, `WARNING` or `UNAVAILABLE`), `reasons` and `version`. Results
from runs made before the check return `null`. If the check itself fails, its status is `UNAVAILABLE` and the job
still succeeds.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `WORKER_ROLE` | `ai` | `ai` or `ingest` |
| `REDIS_URL` | `redis://localhost:6379/0` | |
| `S3_ENDPOINT` | `http://localhost:8333` | path-style addressing |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | empty | |
| `S3_REGION` | `us-east-1` | |
| `WORKER_KIND` | `cpu` | `ai` role: `cpu` or `gpu`, selects `ai.jobs.{kind}` |
| `WORKER_ID` | hostname | consumer name and heartbeat key |
| `HEALTH_PORT` | `8090` | |
| `LOG_LEVEL` | `INFO` | JSON logs on stdout, with `jobId` / `uploadId` |
| `SEG_THREADS` | CPU quota | threads for TotalSegmentator when the admin sets none |
| `SEG_MAX_GRID_VOXELS` | `6500000` | largest 3 mm grid `ct-totalseg` accepts |
| `SEG_TIMEOUT_SECONDS` | `600` | deadline of a `ct-totalseg` job (60-1080 s); past it the worker fails the job and restarts. Keep it at least 3x the slowest accepted CT in CI (3 x 82 s = 246 s) and at least 2 min below core's 20-min 3D timeout |
| `SEG_RUNNING_LONG_SECONDS` | `300` | a `ct-totalseg` job running longer is logged with every stack (below the deadline) |

Helper processes start with the `forkserver` method (`worker/processes.py`), so the threaded worker
never forks a child that inherits a lock another thread holds.

Temporary files (downloaded inputs, extracted ZIPs, meshes) live in a per-job directory under
`TMPDIR` and are removed when the job ends.

## Build, test, run

Everything runs in Docker (Python 3.12, CPU PyTorch). Model weights are downloaded at build
time, so the image works offline; the first build downloads PyTorch, TotalSegmentator/nnU-Net
and the weights (image ~4 GB). Run from `ai/inference`:

```bash
docker build -t medimg-ai-worker:dev .                      # runtime image
docker build --target test -t medimg-ai-worker:test .       # + test deps and tests

docker run --rm medimg-ai-worker:test sh -c "ruff check . && ruff format --check . && python -m pytest -q"
docker run --rm medimg-ai-worker:test python -m pytest -q -m "not slow"   # fast tests only

# the real segmentation on a downloaded sample (python tools/fetch_samples.py at the repo root)
docker run --rm -v "$PWD/../../data/samples:/samples:ro" -e MEDIMG_SAMPLE_CT=/samples/s0965/ct.nii.gz \
  medimg-ai-worker:test python -m pytest -q -m slow -s

# standalone workers on the network of the compose stack (deploy/docker-compose.yml)
docker run --rm --network medimg_default -e REDIS_URL=redis://redis:6379/0 \
  -e S3_ENDPOINT=http://seaweedfs:8333 -e S3_ACCESS_KEY=medimg -e S3_SECRET_KEY=medimg-dev-secret \
  -p 8090:8090 medimg-ai-worker:dev                          # add -e WORKER_ROLE=ingest for ingest
```

Tests use fakeredis, moto (S3), synthetic DICOM series, radiographs (uncompressed, JPEG,
JPEG 2000, JPEG Lossless and JPEG-LS written by Pillow or GDCM), PNG/JPEG stacks and NIfTI
files, and a fake segmenter. Radiograph tests pin the grayscale pipeline to exact pixel values
(rescale + window, VOI LUT, MONOCHROME1 = inverse of MONOCHROME2); stack tests check the slice
order and that a marker pixel lands on the expected voxel.
Coordinate tests check that a marker voxel keeps its patient position through ingest for axial,
sagittal, coronal, oblique and flipped acquisitions (cross-checked against ITK's series reader),
and that a cube in a labelmap yields a mesh and centroid at the Cornerstone3D world position.
Tests marked `slow` run the real models (TorchXRayVision on a synthetic X-ray, TotalSegmentator
on a synthetic torso or on `MEDIMG_SAMPLE_CT`); they are skipped when the weights are missing.
CI runs the fast tests on pull requests and all tests on `main`.
