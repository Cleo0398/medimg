"""Score a set of images with the chest X-ray input check and print the calibration table.

Runs inside the AI worker test image (torch, TorchXRayVision, scikit-image), with the images fetched
by `tools/fetch_samples.py` mounted read-only:

    python -m scripts.calibrate_input_check --out /out --samples /samples \\
        --calibration /samples/calibration --ct /samples --info /samples/info \\
        --web /samples/web --feature-stats /out/cxr_feature_stats.npz \\
        --reference-scores /out/reference_scores.csv --report-only

Two variants of the feature distance are judged by rules declared before any run:
- V1: the distance of the final pooled DenseNet features (`featDist`);
- V2: the mean over three layers of each layer's distance divided by its fit median (`featDist2`).
The threshold of a variant is the 99.5th percentile of its scores on the threshold split of fresh
NIH images, rounded up to 2 decimals. A variant passes when all hold:
- the 3 samples show no reason;
- at most 1 of the 12 calibration NIH images and at most 1 of the 10 non-NIH chest X-rays are
  flagged;
- the false warnings on the separate test split are at most 1 % (6 of 600);
- every non-chest row, old and fresh, is flagged NOT_CHEST_XRAY;
- the lowest fresh non-chest score is at least 1.1 times the threshold.
The decision is mechanical: V1 if it passes, else V2, else fallback F, else no rule. F takes the
variant with fewer test false warnings at T = max(p99.5, 1.05 x the highest sample score) rounded up
to 2 decimals; it passes when test false warnings are at most 1 %, at most 1 of the 10 non-NIH chest
X-rays is flagged and every headline row is flagged (the other non-chest rows that pass are listed
as known misses). Information rows never count.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from scripts import synthetic_inputs as si
from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
from worker.pipelines.imaging import decode_grayscale, letterbox
from worker.pipelines.input_check import (
    BRIGHT_P05_MIN,
    DARK_P95_MAX,
    FLAT_RANGE_MIN,
    MIN_SIDE,
    CxrInputChecker,
    InputCheck,
    load_feature_stats_set,
)

Normalize = Callable[[np.ndarray, float], np.ndarray]
FeaturesFn = Callable[[np.ndarray], dict[str, np.ndarray]]
ExtraImages = Callable[[], list[tuple[str, str, str, bytes]]]  # (name, block, kind, png)

BLOCKS = ("sample", "nih", "nonnih", "old", "fresh", "other", "info")
HEADINGS = {
    "sample": "Real chest X-rays: the three samples",
    "nih": "Real chest X-rays: the 12 calibration NIH images",
    "nonnih": "Real chest X-rays: 10 non-NIH images (Wikimedia Commons)",
    "old": "Not chest X-rays: rows already scored in earlier runs",
    "fresh": "Not chest X-rays: fresh rows, never scored before the rules were fixed",
    "other": "Radiographs of other body parts (information, not judged)",
    "info": "Information rows (not part of the rule)",
}
EXPECTED = {
    "sample": "OK",
    "nih": "OK",
    "nonnih": "OK",
    "old": "NOT_CHEST_XRAY",
    "fresh": "NOT_CHEST_XRAY",
    "other": "-",
    "info": "-",
}
NON_CHEST = ("old", "fresh")
MIN_NIH_ROWS = 10
MIN_NONNIH_ROWS = 10
MAX_NIH_FLAGGED = 1
MAX_NONNIH_FLAGGED = 1
MIN_TEST_ROWS = 100
TEST_FALSE_WARNING_SHARE = 0.01
FRESH_MARGIN = 1.1
F_SAMPLE_MARGIN = 1.05
THRESHOLD_PERCENTILE = 99.5
CT_WINDOW = (-160.0, 240.0)  # soft-tissue window, HU
OLD_CTS = {"s0011", "s0965"}

# Commons kinds -> the block of the table; the photo kinds that are part of the headline set
WEB_BLOCKS = {
    "chest": "nonnih",
    "other-body": "other",
    "animal": "fresh",
    "people": "fresh",
    "place": "fresh",
    "object": "fresh",
    "screenshot": "fresh",
}
WEB_HEADLINE = {"animal", "people", "screenshot"}
# the other headline rows: both cat photos, astronaut, the synthetic CT-like slice and text
# screenshot, and every CT slice (see build_rows)
HEADLINE_NAMES = {
    "chelsea (cat photo)",
    "chelsea (rgb2gray)",
    "astronaut",
    "synthetic CT-like slice",
    "synthetic text screenshot",
}

# scikit-image bundled images: scored in earlier runs ("old") and not scored yet ("fresh"). A name
# that cannot be loaded is skipped with a note.
OLD_SKIMAGE = ("camera", "text", "coffee", "rocket", "moon", "page", "coins", "horse", "clock")
FRESH_SKIMAGE = (
    "brick",
    "grass",
    "gravel",
    "cell",
    "immunohistochemistry",
    "logo",
    "colorwheel",
    "hubble_deep_field",
)


@dataclass(frozen=True)
class Row:
    image: str
    block: str
    kind: str
    expected: str
    status: str
    reasons: tuple[str, ...]
    feat_dist: float | None
    feat_dist2: float | None
    width: int | None
    height: int | None
    p01: float | None
    p05: float | None
    p95: float | None
    p99: float | None
    ms: float
    headline: bool = field(default=False)


def row_from_check(
    image: str, block: str, check: InputCheck, ms: float, kind: str = "", headline: bool = False
) -> Row:
    signals = check.signals or {}
    return Row(
        image=image,
        block=block,
        kind=kind,
        expected=EXPECTED[block],
        status=check.status,
        reasons=tuple(r.code for r in check.reasons),
        feat_dist=signals.get("featDist"),
        feat_dist2=signals.get("featDist2"),
        width=signals.get("width"),
        height=signals.get("height"),
        p01=signals.get("p01"),
        p05=signals.get("p05"),
        p95=signals.get("p95"),
        p99=signals.get("p99"),
        ms=ms,
        headline=headline,
    )


# ---------------------------------------------------------------------- thresholds
@dataclass(frozen=True)
class Variants:
    v1: float
    v2: float


@dataclass(frozen=True)
class ReferenceScore:
    """One fresh NIH image of the threshold or test split, scored by the fit script."""

    image: str
    split: str
    feat: float
    feat2: float


def ceil_to(value: float, digits: int) -> float:
    scale = 10**digits
    return math.ceil(round(value * scale, 9)) / scale


def percentile(values: list[float], q: float) -> float:
    return float(np.percentile(values, q, method="linear"))


def _scores(ref: list[ReferenceScore], split: str, variant: str) -> list[float]:
    return [r.feat if variant == "V1" else r.feat2 for r in ref if r.split == split]


def thresholds(ref: list[ReferenceScore]) -> Variants:
    """p99.5 of each variant on the threshold split, rounded up to 2 decimals."""
    return Variants(
        v1=ceil_to(percentile(_scores(ref, "threshold", "V1"), THRESHOLD_PERCENTILE), 2),
        v2=ceil_to(percentile(_scores(ref, "threshold", "V2"), THRESHOLD_PERCENTILE), 2),
    )


def read_reference_scores(path: Path | None) -> list[ReferenceScore]:
    """`id,split,featDist,featDist2` rows from the fit script (none if the file is missing)."""
    if path is None or not path.is_file():
        return []
    with path.open(encoding="utf-8", newline="") as handle:
        return [
            ReferenceScore(r["id"], r["split"], float(r["featDist"]), float(r["featDist2"]))
            for r in csv.DictReader(handle)
        ]


# ---------------------------------------------------------------------- table
def _num(value: float | None, digits: int) -> str:
    return "-" if value is None else f"{value:.{digits}f}"


def score_of(row: Row, variant: str) -> float | None:
    return row.feat_dist if variant == "V1" else row.feat_dist2


def reasons_under(row: Row, variant: str, threshold: float) -> list[str]:
    """The reasons a row would get under a variant at a threshold, with the flat, resolution and
    exposure rules as in the worker."""
    reasons: list[str] = []
    score = score_of(row, variant)
    flat = row.p01 is not None and row.p99 is not None and row.p99 - row.p01 < FLAT_RANGE_MIN
    if flat or (score is not None and score > threshold):
        reasons.append("NOT_CHEST_XRAY")
    if row.width is not None and row.height is not None and min(row.width, row.height) < MIN_SIDE:
        reasons.append("LOW_RESOLUTION")
    if row.p95 is not None and row.p95 < DARK_P95_MAX:
        reasons.append("TOO_DARK")
    if row.p05 is not None and row.p05 > BRIGHT_P05_MIN:
        reasons.append("TOO_BRIGHT")
    return reasons


def _flag(row: Row, variant: str, t: Variants | None) -> str:
    if t is None or row.status == "UNAVAILABLE" or score_of(row, variant) is None:
        return "-"
    threshold = t.v1 if variant == "V1" else t.v2
    return "warn" if "NOT_CHEST_XRAY" in reasons_under(row, variant, threshold) else "ok"


def format_row(row: Row, t: Variants | None) -> str:
    cells = [
        row.image,
        row.kind or "-",
        row.expected,
        _num(row.feat_dist, 3),
        _num(row.feat_dist2, 3),
        _flag(row, "V1", t),
        _flag(row, "V2", t),
        _num(row.p01, 3),
        _num(row.p05, 3),
        _num(row.p95, 3),
        _num(row.p99, 3),
        f"{row.ms:.1f}",
    ]
    return "| " + " | ".join(cells) + " |"


_HEADER = (
    "| image | kind | expected | featDist | featDist2 | V1 | V2 | p01 | p05 | p95 | p99 | ms |\n"
    "| --- | --- | --- | ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |"
)


def format_table(rows: list[Row], t: Variants | None) -> str:
    parts: list[str] = []
    for block in BLOCKS:
        block_rows = [r for r in rows if r.block == block]
        if not block_rows:
            continue
        body = "\n".join(format_row(r, t) for r in block_rows)
        parts.append(f"#### {HEADINGS[block]}\n\n{_HEADER}\n{body}")
    return "\n\n".join(parts) + "\n"


# ---------------------------------------------------------------------- the declared rules
@dataclass(frozen=True)
class Verdict:
    variant: str  # "V1", "V2" or "F (V1)" / "F (V2)"
    threshold: float
    passed: bool
    problems: list[str]
    test_false_warnings: int
    n_test: int
    margin: float | None  # lowest fresh non-chest score / threshold
    nonnih_flagged: int
    n_nonnih: int
    misses: list[str]  # non-chest rows that are not flagged


def _common(
    rows: list[Row], ref: list[ReferenceScore], variant: str, threshold: float
) -> tuple[list[str], int, int, int, int, list[str]]:
    """Checks shared by the variants and F: unavailable rows, samples, the non-NIH guard, the test
    split. Returns problems, test false warnings, test count, flagged non-NIH, non-NIH count and the
    misses (non-chest rows not flagged)."""
    found: list[str] = []
    counted = [r for r in rows if r.block in ("sample", "nih", "nonnih", "old", "fresh")]
    for row in counted:
        if row.status == "UNAVAILABLE" or score_of(row, variant) is None:
            found.append(f"{row.image}: no score (the check was unavailable)")
    scored = [r for r in counted if r.status != "UNAVAILABLE" and score_of(r, variant) is not None]
    samples = [r for r in counted if r.block == "sample"]
    if len(samples) < 3:
        found.append(f"only {len(samples)} of the 3 sample X-rays were scored")
    for r in scored:
        if r.block == "sample" and reasons_under(r, variant, threshold):
            found.append(
                f"sample {r.image} is flagged ({', '.join(reasons_under(r, variant, threshold))})"
            )
    nonnih = [r for r in counted if r.block == "nonnih"]
    flagged_nonnih = [r.image for r in nonnih if reasons_under(r, variant, threshold)]
    if len(nonnih) < MIN_NONNIH_ROWS:
        found.append(f"only {len(nonnih)} of the 10 non-NIH chest X-rays were scored")
    if len(flagged_nonnih) > MAX_NONNIH_FLAGGED:
        found.append(
            f"{len(flagged_nonnih)} of the non-NIH chest X-rays are flagged (at most "
            f"{MAX_NONNIH_FLAGGED}): " + ", ".join(flagged_nonnih)
        )
    test = _scores(ref, "test", variant)
    false_warnings = sum(v > threshold for v in test)
    if len(test) < MIN_TEST_ROWS:
        found.append(f"only {len(test)} test-split images were scored (at least {MIN_TEST_ROWS})")
    elif false_warnings > math.floor(TEST_FALSE_WARNING_SHARE * len(test)):
        found.append(
            f"{false_warnings} of {len(test)} test-split images are flagged "
            f"(at most {math.floor(TEST_FALSE_WARNING_SHARE * len(test))}, 1 %)"
        )
    misses = [
        f"{r.image} ({variant} {score_of(r, variant):.3f}, {r.block})"
        for r in scored
        if r.block in NON_CHEST and "NOT_CHEST_XRAY" not in reasons_under(r, variant, threshold)
    ]
    return found, false_warnings, len(test), len(flagged_nonnih), len(nonnih), misses


def evaluate(rows: list[Row], ref: list[ReferenceScore], variant: str, threshold: float) -> Verdict:
    """Judge one variant (V1 or V2) at its threshold with the declared pass conditions."""
    found, fw, n_test, nn_flagged, n_nonnih, misses = _common(rows, ref, variant, threshold)
    nih = [
        r
        for r in rows
        if r.block == "nih" and r.status != "UNAVAILABLE" and score_of(r, variant) is not None
    ]
    if len(nih) < MIN_NIH_ROWS:
        found.append(
            f"only {len(nih)} calibration NIH images were scored (at least {MIN_NIH_ROWS})"
        )
    flagged = [r.image for r in nih if reasons_under(r, variant, threshold)]
    if len(flagged) > MAX_NIH_FLAGGED:
        found.append(
            f"{len(flagged)} calibration NIH images are flagged (at most {MAX_NIH_FLAGGED}): "
            + ", ".join(flagged)
        )
    found += [f"non-chest row not flagged: {m}" for m in misses]
    fresh = [
        score_of(r, variant)
        for r in rows
        if r.block == "fresh" and r.status != "UNAVAILABLE" and score_of(r, variant) is not None
    ]
    margin = min(fresh) / threshold if fresh else None
    if margin is None:
        found.append("no fresh non-chest rows were scored")
    elif margin < FRESH_MARGIN:
        found.append(
            f"the lowest fresh non-chest score is {margin:.2f} times the threshold, "
            f"below the required {FRESH_MARGIN}"
        )
    return Verdict(
        variant, threshold, not found, found, fw, n_test, margin, nn_flagged, n_nonnih, misses
    )


def fallback(rows: list[Row], ref: list[ReferenceScore]) -> Verdict:
    """Fallback F: the variant with fewer test false warnings at T = max(p99.5, 1.05 x the highest
    sample score) rounded up to 2 decimals (a tie goes to V1). Passes when the samples are clear,
    test false warnings are at most 1 %, at most 1 of the 10 non-NIH chest X-rays is flagged and the
    whole headline set is flagged. Other non-chest rows that pass are known misses."""
    base = thresholds(ref)
    options: list[tuple[int, int, str, float]] = []
    for order, variant in enumerate(("V1", "V2")):
        p995 = base.v1 if variant == "V1" else base.v2
        top = max(
            (s for r in rows if r.block == "sample" and (s := score_of(r, variant)) is not None),
            default=0.0,
        )
        threshold = ceil_to(max(p995, F_SAMPLE_MARGIN * top), 2)
        warnings = sum(v > threshold for v in _scores(ref, "test", variant))
        options.append((warnings, order, variant, threshold))
    _, _, variant, threshold = min(options)
    found, fw, n_test, nn_flagged, n_nonnih, misses = _common(rows, ref, variant, threshold)
    missed_headlines = [
        r.image
        for r in rows
        if r.headline
        and r.status != "UNAVAILABLE"
        and score_of(r, variant) is not None
        and "NOT_CHEST_XRAY" not in reasons_under(r, variant, threshold)
    ]
    if missed_headlines:
        found.append("headline rows not flagged: " + ", ".join(missed_headlines))
    headline_names = set(missed_headlines)
    known = [m for m in misses if m.split(" ")[0] not in headline_names]
    return Verdict(
        f"F ({variant})", threshold, not found, found, fw, n_test, None, nn_flagged, n_nonnih, known
    )


@dataclass(frozen=True)
class Decision:
    kind: str  # "V1", "V2", "F" or "none"
    thresholds: Variants
    verdicts: dict[str, Verdict]
    fallback: Verdict | None
    adopted: Verdict | None


def decide(rows: list[Row], ref: list[ReferenceScore]) -> Decision:
    """The declared chain: V1 if it passes, else V2, else F, else no NOT_CHEST_XRAY rule."""
    t = thresholds(ref)
    verdicts = {
        "V1": evaluate(rows, ref, "V1", t.v1),
        "V2": evaluate(rows, ref, "V2", t.v2),
    }
    for kind in ("V1", "V2"):
        if verdicts[kind].passed:
            return Decision(kind, t, verdicts, None, verdicts[kind])
    f = fallback(rows, ref)
    return Decision("F" if f.passed else "none", t, verdicts, f, f if f.passed else None)


def format_verdict(v: Verdict) -> str:
    margin = "-" if v.margin is None else f"{v.margin:.2f}"
    lines = [
        f"- {v.variant}: **{'PASSED' if v.passed else 'FAILED'}**; threshold {v.threshold}; "
        f"test-split false warnings {v.test_false_warnings} of {v.n_test}; "
        f"margin on fresh rows {margin}; non-NIH chest X-rays flagged "
        f"{v.nonnih_flagged} of {v.n_nonnih}"
    ]
    lines += [f"  - {p}" for p in v.problems]
    return "\n".join(lines)


def format_decision(d: Decision, t: Variants | None = None) -> str:
    t = t or d.thresholds
    head = {
        "V1": f"adopt V1 (threshold {t.v1})",
        "V2": f"adopt V2 (threshold {t.v2})",
        "F": f"adopt fallback {d.fallback.variant if d.fallback else ''} "
        f"(threshold {d.fallback.threshold if d.fallback else ''}; criterion 3 narrowed)",
        "none": "no NOT_CHEST_XRAY rule (the variants and the fallback all failed)",
    }[d.kind]
    lines = [f"### G1c verdict: {head}", ""]
    lines += [format_verdict(v) for v in d.verdicts.values()]
    if d.fallback is not None:
        lines.append(format_verdict(d.fallback))
    if d.adopted is not None:
        lines += [
            "",
            "Known misses (non-chest rows that are not flagged), listed with their scores:",
        ]
        lines += [f"- {m}" for m in d.adopted.misses] or ["- none"]
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------- images
def window_ct_slice(hu: np.ndarray, window: tuple[float, float] = CT_WINDOW) -> np.ndarray:
    """Soft-tissue window of a slice in Hounsfield units to 8 bits."""
    lo, hi = window
    scaled = (np.asarray(hu, dtype=np.float64) - lo) / (hi - lo)
    return np.round(np.clip(scaled, 0.0, 1.0) * 255.0).astype(np.uint8)


def _grey(png: bytes) -> Image.Image:
    return Image.open(io.BytesIO(png)).convert("L")


def _png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def information_images(sample_png: bytes) -> dict[str, bytes]:
    """A sample inverted, rotated by 90 degrees, cropped to 3:4 and downscaled to 512 px."""
    img = _grey(sample_png)
    w, h = img.size
    crop_w = min(w, round(h * 3 / 4))
    left = (w - crop_w) // 2
    scale = 512 / max(w, h)
    small = img.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.Resampling.BOX)
    return {
        "inverted": _png(ImageOps.invert(img)),
        "rotated 90 degrees": _png(img.rotate(90, expand=True)),
        "cropped to 3:4": _png(img.crop((left, 0, left + crop_w, h))),
        "downscaled to 512": _png(small),
    }


def find_samples(folder: Path) -> list[tuple[str, Path]]:
    """`<folder>/cxr-<id>/xray.png` -> (id, path), sorted by id."""
    return sorted((p.parent.name.removeprefix("cxr-"), p) for p in folder.glob("cxr-*/xray.png"))


def find_calibration(folder: Path) -> list[tuple[str, Path]]:
    """`<folder>/nih-<id>.png` -> (id, path), sorted by id."""
    return sorted((p.stem.removeprefix("nih-"), p) for p in folder.glob("nih-*.png"))


def find_cts(folder: Path) -> list[tuple[str, Path]]:
    return sorted((p.parent.name, p) for p in folder.glob("*/ct.nii.gz"))


def ct_slice_png(path: Path) -> bytes:
    """The middle axial slice of a CT, soft-tissue window, as an 8-bit PNG (anterior up)."""
    import nibabel as nib

    img = nib.as_closest_canonical(nib.load(path))
    hu = np.asarray(img.dataobj[:, :, img.shape[2] // 2], dtype=np.float32)
    return _png(Image.fromarray(window_ct_slice(hu).T[::-1], mode="L"))


def skimage_images() -> list[tuple[str, str, str, bytes]]:
    """Photos bundled with scikit-image, as (name, block, kind, png): the ones scored in earlier
    runs (`old`) and the ones not scored yet (`fresh`). An image that cannot be loaded is skipped
    with a note on stderr."""
    from skimage import color, data

    def to_png(arr: np.ndarray) -> bytes:
        arr = np.asarray(arr)
        if arr.dtype == bool:
            arr = arr.astype(np.uint8) * 255
        elif arr.dtype.kind == "f":
            arr = np.round(np.clip(arr, 0.0, 1.0) * 255).astype(np.uint8)
        elif arr.dtype != np.uint8:
            arr = np.round(arr / max(float(arr.max()), 1.0) * 255).astype(np.uint8)
        return _png(Image.fromarray(arr).convert("L"))

    out: list[tuple[str, str, str, bytes]] = []
    try:
        cat = data.chelsea()
        out.append(("chelsea (cat photo)", "old", "photo, colour decoded to grey", to_png(cat)))
        grey = np.round(color.rgb2gray(cat) * 255).astype(np.uint8)
        out.append(("chelsea (rgb2gray)", "old", "photo, greyscale", to_png(grey)))
        out.append(("astronaut", "old", "photo, colour decoded to grey", to_png(data.astronaut())))
    except Exception as exc:  # a missing bundled file or a blocked download
        print(f"note: skimage photos not available ({type(exc).__name__})", file=sys.stderr)
    for block, names in (("old", OLD_SKIMAGE), ("fresh", FRESH_SKIMAGE)):
        for name in names:
            try:
                png = to_png(getattr(data, name)())
            except Exception as exc:
                print(f"note: skimage {name} not available ({type(exc).__name__})", file=sys.stderr)
                continue
            out.append((f"skimage {name}", block, "skimage image", png))
    return out


# ---------------------------------------------------------------------- Commons images
def find_web(
    folder: Path | None, default_kind: str | None = None
) -> tuple[list[tuple[dict[str, str], Path]], list[str]]:
    """Images listed in `<folder>/sources.json` (`file` is relative to the folder): (found, with
    their entry; skipped file names). A listed file that is not there is skipped, never an error.
    Entries without a `kind` get `default_kind`."""
    if folder is None or not (folder / "sources.json").is_file():
        return [], []
    entries = json.loads((folder / "sources.json").read_text(encoding="utf-8"))
    found: list[tuple[dict[str, str], Path]] = []
    skipped: list[str] = []
    for entry in entries:
        entry = {"kind": default_kind or "chest", **entry}
        path = folder / entry["file"]
        if path.is_file():
            found.append((entry, path))
        else:
            skipped.append(entry["file"])
    return found, skipped


def format_attribution(entries: list[dict[str, str]], skipped: list[str]) -> str:
    if not entries and not skipped:
        return ""
    lines = [
        "#### Wikimedia Commons images (information and fresh rows, not committed)",
        "",
        "| file | page | author | licence |",
        "| --- | --- | --- | --- |",
    ]
    for e in entries:
        lines.append(
            f"| {e['title']} | {e['page']} | {e['author']} | [{e['licence']}]({e['licence_url']}) |"
        )
    lines += [""] + [f"Skipped (file not available): {name}" for name in skipped]
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------- scoring
def preprocess(png: bytes, normalize: Normalize):
    """The pipeline's own preprocessing: decode, normalise, letterbox. Returns the square, its
    letterbox and the original width and height."""
    pixels, maxval = decode_grayscale(png)
    square, box = letterbox(normalize(pixels, maxval), CxrMultilabelPipeline.input_size, -1024.0)
    height, width = pixels.shape
    return square, box, width, height


def analyse(
    png: bytes,
    checker: CxrInputChecker,
    normalize: Normalize,
    features_fn: FeaturesFn | None = None,
) -> tuple[InputCheck, float]:
    """Preprocess like the pipeline, then check. Returns the outcome and the check's ms."""
    square, box, width, height = preprocess(png, normalize)
    start = time.perf_counter()
    features = features_fn(square) if features_fn else None
    check = checker.run_safely(square, box, width, height, features)
    return check, (time.perf_counter() - start) * 1000.0


def _default_normalize(pixels: np.ndarray, maxval: float) -> np.ndarray:
    import torchxrayvision as xrv

    return xrv.datasets.normalize(pixels, maxval)


def build_rows(
    args: argparse.Namespace,
    checker: CxrInputChecker,
    normalize: Normalize,
    extra: ExtraImages,
    features_fn: FeaturesFn | None = None,
) -> list[Row]:
    rows: list[Row] = []

    def add(name: str, block: str, kind: str, png: bytes, headline: bool = False) -> None:
        check, ms = analyse(png, checker, normalize, features_fn)
        rows.append(row_from_check(name, block, check, ms, kind, headline))

    samples = find_samples(args.samples)
    for image_id, path in samples:
        add(image_id, "sample", "NIH sample", path.read_bytes())
    if args.calibration:
        for image_id, path in find_calibration(args.calibration):
            add(image_id, "nih", "NIH", path.read_bytes())
    for folder, default in ((args.info, "chest"), (args.web, None)):
        for entry, path in find_web(folder, default)[0]:
            kind = entry["kind"]
            block = WEB_BLOCKS[kind]
            add(
                entry["title"],
                block,
                f"Commons {kind}",
                path.read_bytes(),
                kind in WEB_HEADLINE,
            )
    for name, make in si.NON_CHEST.items():
        add(name, "old", "synthetic", make(), name in HEADLINE_NAMES)
    if args.ct:
        for subject, path in find_cts(args.ct):
            block = "old" if subject in OLD_CTS else "fresh"
            add(f"{subject} middle axial slice", block, "CT slice", ct_slice_png(path), True)
    for name, block, kind, png in extra():
        add(name, block, kind, png, name in HEADLINE_NAMES)
    add("stack E2E synthetic X-ray", "info", "synthetic chest X-ray", si.e2e_chest_xray_png())
    add("slow test synthetic_cxr()", "info", "synthetic chest X-ray", si.synthetic_cxr())
    for sample_id, sample_path in samples:
        data = sample_path.read_bytes()
        info = information_images(data)
        wanted = info if sample_id == samples[0][0] else {"cropped to 3:4": info["cropped to 3:4"]}
        for label, png in wanted.items():
            add(f"{sample_id} {label}", "info", "sample, altered", png)
    return rows


def summary(
    rows: list[Row], ref: list[ReferenceScore] | None = None, args: argparse.Namespace | None = None
) -> tuple[str, Decision | None]:
    ref = ref or []
    decision = decide(rows, ref) if ref else None
    lines = ["### Chest X-ray input check: calibration", ""]
    if decision is not None:
        lines += [format_decision(decision)]
        t: Variants | None = decision.thresholds
    else:
        lines += ["No reference scores were given (no reference scores, no verdict).", ""]
        t = None
    lines.append(format_table(rows, t))
    attributions: list[str] = []
    for folder, default in (
        (getattr(args, "info", None), "chest"),
        (getattr(args, "web", None), None),
    ):
        found, skipped = find_web(folder, default)
        text = format_attribution([e for e, _ in found], skipped)
        if text:
            attributions.append(text)
    lines += attributions
    return "\n".join(lines) + "\n", decision


def main(
    argv: list[str] | None = None,
    checker: CxrInputChecker | None = None,
    normalize: Normalize | None = None,
    skimage_images: ExtraImages = skimage_images,
    features_fn: FeaturesFn | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--samples", type=Path, required=True, help="folder with cxr-<id>/xray.png")
    parser.add_argument("--calibration", type=Path, help="folder with nih-<id>.png")
    parser.add_argument("--ct", type=Path, help="folder with <subject>/ct.nii.gz")
    parser.add_argument("--info", type=Path, help="folder with sources.json (4 chest X-rays)")
    parser.add_argument("--web", type=Path, help="folder with sources.json (the Commons list)")
    parser.add_argument("--feature-stats", type=Path, help="cxr_feature_stats.npz from the fit")
    parser.add_argument("--reference-scores", type=Path, help="reference_scores.csv from the fit")
    parser.add_argument("--out", type=Path, default=Path("out"))
    parser.add_argument("--report-only", action="store_true", help="never exit 1")
    args = parser.parse_args(argv)

    if checker is None:
        stats_path = args.feature_stats
        weights = CxrMultilabelPipeline.weights
        loader = (lambda: load_feature_stats_set(stats_path, weights)) if stats_path else None
        checker = CxrInputChecker(None, loader)
    if features_fn is None and args.feature_stats:
        pipeline = CxrMultilabelPipeline("cpu")
        pipeline.warmup()
        features_fn = pipeline.features
    checker.warmup()
    rows = build_rows(args, checker, normalize or _default_normalize, skimage_images, features_fn)
    text, decision = summary(rows, read_reference_scores(args.reference_scores), args)
    print(text)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "summary.md").write_text(text, encoding="utf-8")
    if (decision is None or decision.kind == "none") and not args.report_only:
        print("calibration: no variant and no fallback passed the declared rules", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
