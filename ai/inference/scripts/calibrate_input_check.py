"""Score a set of images with the chest X-ray input check and print the calibration table.

Runs inside the AI worker test image (it has torch, TorchXRayVision, the autoencoder weights and
scikit-image), with the images fetched by `tools/fetch_samples.py` mounted read-only:

    python -m scripts.calibrate_input_check --out /out --samples /samples \\
        --calibration /samples/calibration --ct /samples --info /samples/info \\
        --feature-stats /out/cxr_feature_stats.npz --held-out-scores /out/held_out_scores.csv \\
        --report-only

Blocks of the table:
- the three NIH samples (must be OK) and the extra NIH images (at most one may be flagged);
- non-chest images used to set the threshold: synthetic images, real photos, one axial slice of
  each sample CT (must be flagged NOT_CHEST_XRAY);
- held-out non-chest images that are NOT used to set the threshold (must be flagged too);
- information rows (an inverted, rotated, cropped and downscaled sample, the two synthetic chest
  X-rays, and non-NIH chest X-rays from Wikimedia Commons when `--info` is given): printed, never
  part of the rule.

Besides the table it prints the held-out NIH block (the scores written by
`scripts.fit_cxr_feature_stats`) and the verdicts of rule A (feature distance alone) and rule B
(feature distance or autoencoder error), whose thresholds are the 99th percentiles of the held-out
NIH images, so no threshold is picked by hand.

The same preprocessing as the `cxr-multilabel` pipeline is used. Without `--report-only` the
script exits 1 when the pass rule fails and names what failed.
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
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from scripts import synthetic_inputs as si
from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
from worker.pipelines.imaging import decode_grayscale, letterbox
from worker.pipelines.input_check import (
    AE_ERROR_MAX,
    BRIGHT_P05_MIN,
    DARK_P95_MAX,
    FLAT_RANGE_MIN,
    MIN_SIDE,
    AeScorer,
    CxrInputChecker,
    InputCheck,
    load_feature_stats,
)

Normalize = Callable[[np.ndarray, float], np.ndarray]
FeaturesFn = Callable[[np.ndarray], np.ndarray]
ExtraImages = Callable[[], list[tuple[str, str, str, bytes]]]  # (name, block, kind, png)

BLOCKS = ("sample", "nih", "fit", "held-out", "info")
HEADINGS = {
    "sample": "Real chest X-rays: the three samples",
    "nih": "Real chest X-rays: extra NIH images",
    "fit": "Not chest X-rays: used to set the threshold",
    "held-out": "Not chest X-rays: held out (not used to set the threshold)",
    "info": "Information rows (not part of the rule)",
}
EXPECTED = {
    "sample": "OK",
    "nih": "OK",
    "fit": "NOT_CHEST_XRAY",
    "held-out": "NOT_CHEST_XRAY",
    "info": "-",
}
MIN_NIH_ROWS = 10
MIN_HELD_OUT_ROWS = 3
MAX_NIH_FLAGGED = 1
MIN_MARGIN_SHARE = 0.10
CT_WINDOW = (-160.0, 240.0)  # soft-tissue window, HU

# every bundled scikit-image image that can be loaded is used as a held-out non-chest image
HELD_OUT_CANDIDATES = (
    "camera",
    "text",
    "coffee",
    "rocket",
    "moon",
    "page",
    "coins",
    "horse",
    "clock",
)
MIN_REFERENCE_ROWS = 100  # held-out NIH images needed for the thresholds to mean anything
MIN_FEAT_MARGIN = 1.2  # lowest non-chest featDist / FEAT_DIST_MAX
MAX_RULE_B_FALSE_WARNINGS = 0.02
PO_LIMIT = {"A": 3, "B": 6}  # false warnings over 300 held-out images; above it goes to the PO


@dataclass(frozen=True)
class Row:
    image: str
    block: str
    kind: str
    expected: str
    status: str
    reasons: tuple[str, ...]
    feat_dist: float | None
    width: int | None
    height: int | None
    ae_error: float | None
    p01: float | None
    p05: float | None
    p95: float | None
    p99: float | None
    ms: float


def row_from_check(image: str, block: str, check: InputCheck, ms: float, kind: str = "") -> Row:
    signals = check.signals or {}
    return Row(
        image=image,
        block=block,
        kind=kind,
        expected=EXPECTED[block],
        status=check.status,
        reasons=tuple(r.code for r in check.reasons),
        feat_dist=signals.get("featDist"),
        width=signals.get("width"),
        height=signals.get("height"),
        ae_error=check.score,
        p01=signals.get("p01"),
        p05=signals.get("p05"),
        p95=signals.get("p95"),
        p99=signals.get("p99"),
        ms=ms,
    )


# ---------------------------------------------------------------------- table
def _num(value: float | None, digits: int) -> str:
    return "-" if value is None else f"{value:.{digits}f}"


def format_row(row: Row) -> str:
    cells = [
        row.image,
        row.kind or "-",
        row.expected,
        row.status,
        ", ".join(row.reasons) or "-",
        _num(row.feat_dist, 3),
        _num(row.ae_error, 4),
        _num(row.p01, 3),
        _num(row.p05, 3),
        _num(row.p95, 3),
        _num(row.p99, 3),
        f"{row.ms:.1f}",
    ]
    return "| " + " | ".join(cells) + " |"


_HEADER = (
    "| image | kind | expected | status | reasons | featDist | aeError | p01 | p05 | p95 | p99 "
    "| ms |\n"
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
)


def format_table(rows: list[Row]) -> str:
    parts: list[str] = []
    for block in BLOCKS:
        block_rows = [r for r in rows if r.block == block]
        if not block_rows:
            continue
        parts.append(
            f"#### {HEADINGS[block]}\n\n{_HEADER}\n" + "\n".join(map(format_row, block_rows))
        )
    return "\n\n".join(parts) + "\n"


# ---------------------------------------------------------------------- pass rule
def problems(rows: list[Row]) -> list[str]:
    """What fails the pass rule (empty = passes). Information rows never count."""
    found: list[str] = []
    for row in rows:
        if row.block != "info" and row.status == "UNAVAILABLE":
            found.append(f"{row.image}: the check was unavailable")
    samples = [r for r in rows if r.block == "sample"]
    nih = [r for r in rows if r.block == "nih"]
    held_out = [r for r in rows if r.block == "held-out"]
    if len(samples) < 3:
        found.append(f"only {len(samples)} of the 3 sample X-rays were scored")
    found += [
        f"sample {r.image} is {r.status} ({', '.join(r.reasons) or 'no reason'}), expected OK"
        for r in samples
        if r.status != "OK" and r.status != "UNAVAILABLE"
    ]
    if len(nih) < MIN_NIH_ROWS:
        found.append(f"only {len(nih)} extra NIH images were scored (at least {MIN_NIH_ROWS})")
    flagged = [r.image for r in nih if r.status == "WARNING"]
    if len(flagged) > MAX_NIH_FLAGGED:
        found.append(
            f"{len(flagged)} extra NIH images are flagged (at most {MAX_NIH_FLAGGED}): "
            + ", ".join(flagged)
        )
    if len(held_out) < MIN_HELD_OUT_ROWS:
        found.append(
            f"only {len(held_out)} held-out images were scored (at least {MIN_HELD_OUT_ROWS})"
        )
    for r in rows:
        not_chest = r.status == "WARNING" and "NOT_CHEST_XRAY" in r.reasons
        if r.block in ("fit", "held-out") and r.status != "UNAVAILABLE" and not not_chest:
            found.append(
                f"{r.block} image {r.image} is {r.status} "
                f"({', '.join(r.reasons) or 'no reason'}), expected NOT_CHEST_XRAY"
            )
    return found


# ---------------------------------------------------------------------- margins (gate G1)
@dataclass(frozen=True)
class Margins:
    chest_ref: float | None
    non_chest_min: float | None
    midpoint: float | None
    margin_below: float | None
    margin_above: float | None
    share_below: float | None
    share_above: float | None
    held_out_min: float | None
    separated: bool


def margins(rows: list[Row]) -> Margins:
    """The numbers gate G1 needs. The reference chest score is the highest of the samples and the
    extra NIH images, allowing at most one extra NIH image above it; the lowest non-chest score
    is taken over the threshold-fit images only."""
    samples = [r.ae_error for r in rows if r.block == "sample" and r.ae_error is not None]
    extras = sorted(r.ae_error for r in rows if r.block == "nih" and r.ae_error is not None)
    fit = [r.ae_error for r in rows if r.block == "fit" and r.ae_error is not None]
    held = [r.ae_error for r in rows if r.block == "held-out" and r.ae_error is not None]
    chest = samples + extras
    if extras and (not samples or extras[-1] > max(samples)):
        chest = samples + extras[:-1]  # the one extra image allowed above the threshold
    if not chest or not fit:
        return Margins(None, None, None, None, None, None, None, min(held, default=None), False)
    ref, low = max(chest), min(fit)
    mid = round((ref + low) / 2, 3)
    below, above = mid - ref, low - mid
    return Margins(
        chest_ref=ref,
        non_chest_min=low,
        midpoint=mid,
        margin_below=below,
        margin_above=above,
        share_below=below / mid if mid else None,
        share_above=above / mid if mid else None,
        held_out_min=min(held, default=None),
        separated=ref < mid < low,
    )


def format_margins(m: Margins, threshold: float) -> str:
    lines = [f"Threshold in the code now (provisional until the gate): AE_ERROR_MAX = {threshold}"]
    if m.chest_ref is None or m.non_chest_min is None:
        lines.append("Not enough scored rows to compute the margins.")
        return "\n".join(f"- {line}" for line in lines) + "\n"
    lines += [
        "Highest real chest X-ray score (samples and extra NIH images; at most one extra NIH "
        f"image above it): {m.chest_ref:.4f}",
        f"Lowest non-chest score (threshold-fit images only): {m.non_chest_min:.4f}",
    ]
    if not m.separated:
        lines.append(
            "no threshold separates the real chest X-rays from the non-chest images: "
            "the design goes back to the Tech Lead and the PO (Plan B)"
        )
    else:
        assert m.midpoint is not None and m.margin_below is not None
        assert m.margin_above is not None and m.share_below is not None
        assert m.share_above is not None
        lines.append(
            f"Midpoint (3 decimals): {m.midpoint:.3f}; margin below {m.margin_below:.4f} "
            f"({m.share_below:.0%} of the midpoint), margin above {m.margin_above:.4f} "
            f"({m.share_above:.0%})"
        )
        if min(m.share_below, m.share_above) < MIN_MARGIN_SHARE:
            lines.append("a margin under 10 % of the threshold: back to the design by default")
    if m.held_out_min is not None:
        text = f"Lowest held-out score (not used in the fit): {m.held_out_min:.4f}"
        if m.midpoint is not None:
            verdict = "above" if m.held_out_min > m.midpoint else "NOT above"
            text += f", {verdict} the midpoint"
        lines.append(text)
    return "\n".join(f"- {line}" for line in lines) + "\n"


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
    """Photos bundled with scikit-image: some set the threshold (`fit`), the rest are held out
    (every candidate that loads). An image that cannot be loaded is skipped with a note."""
    from skimage import color, data

    def to_png(arr: np.ndarray) -> bytes:
        if arr.dtype == bool:
            arr = arr.astype(np.uint8) * 255
        pil = Image.fromarray(np.asarray(arr))
        return _png(pil.convert("L"))

    out: list[tuple[str, str, str, bytes]] = []
    try:
        cat = data.chelsea()
        out.append(("chelsea (cat photo)", "fit", "photo, colour decoded to grey", to_png(cat)))
        grey = np.round(color.rgb2gray(cat) * 255).astype(np.uint8)
        out.append(("chelsea (rgb2gray)", "fit", "photo, greyscale", to_png(grey)))
        out.append(("astronaut", "fit", "photo, colour decoded to grey", to_png(data.astronaut())))
    except Exception as exc:  # a missing bundled file or a blocked download
        print(f"note: skimage fit photos not available ({type(exc).__name__})", file=sys.stderr)
    for name in HELD_OUT_CANDIDATES:
        try:
            png = to_png(getattr(data, name)())
        except Exception as exc:
            print(f"note: skimage {name} not available ({type(exc).__name__})", file=sys.stderr)
            continue
        out.append((f"skimage {name}", "held-out", "photo or scan", png))
    return out


# ---------------------------------------------------------------------- held-out NIH, thresholds
@dataclass(frozen=True)
class HeldOut:
    """One held-out NIH reference image, scored by `scripts.fit_cxr_feature_stats`."""

    image: str
    feat_dist: float
    ae_error: float


@dataclass(frozen=True)
class Thresholds:
    feat_max: float  # FEAT_DIST_MAX: held-out p99 of featDist, rounded up to 2 decimals
    ae_max: float  # AE_ERROR_MAX (rule B only): held-out p99 of aeError, rounded up to 3 decimals


def ceil_to(value: float, digits: int) -> float:
    scale = 10**digits
    return math.ceil(round(value * scale, 9)) / scale


def percentile(values: list[float], q: float) -> float:
    return float(np.percentile(values, q, method="linear"))


def thresholds(held: list[HeldOut]) -> Thresholds:
    """The pre-declared thresholds: no value is picked by hand, and no non-chest row is used."""
    return Thresholds(
        feat_max=ceil_to(percentile([h.feat_dist for h in held], 99), 2),
        ae_max=ceil_to(percentile([h.ae_error for h in held], 99), 3),
    )


def read_held_out_scores(path: Path | None) -> list[HeldOut]:
    """`id,featDist,aeError` rows written by the fit script (none if the file is missing)."""
    if path is None or not path.is_file():
        return []
    with path.open(encoding="utf-8", newline="") as handle:
        return [
            HeldOut(r["id"], float(r["featDist"]), float(r["aeError"]))
            for r in csv.DictReader(handle)
        ]


def format_held_out(held: list[HeldOut], t: Thresholds) -> str:
    feats = [h.feat_dist for h in held]
    aes = [h.ae_error for h in held]
    cells = [50, 90, 95, 99]

    def line(name: str, values: list[float], limit: float, digits: int) -> str:
        spread = " | ".join(f"{percentile(values, q):.{digits}f}" for q in cells)
        above = sum(v > limit for v in values)
        return f"| {name} | {spread} | {max(values):.{digits}f} | {above} above {limit} |"

    combined = sum(h.feat_dist > t.feat_max or h.ae_error > t.ae_max for h in held)
    top = sorted(held, key=lambda h: h.feat_dist, reverse=True)[:5]
    rows = "\n".join(f"| {h.image} | {h.feat_dist:.3f} | {h.ae_error:.4f} |" for h in top)
    return (
        f"#### Held-out NIH reference images ({len(held)}, not used to fit the statistics)\n\n"
        "| score | p50 | p90 | p95 | p99 | max | above the threshold |\n"
        "| --- | ---: | ---: | ---: | ---: | ---: | --- |\n"
        f"{line('featDist', feats, t.feat_max, 3)}\n"
        f"{line('aeError', aes, t.ae_max, 4)}\n\n"
        f"Flagged by featDist alone: {sum(v > t.feat_max for v in feats)} of {len(held)}. "
        f"Flagged by featDist or aeError: {combined} of {len(held)}.\n\n"
        "The five highest featDist:\n\n"
        "| image | featDist | aeError |\n| --- | ---: | ---: |\n"
        f"{rows}\n"
    )


# ---------------------------------------------------------------------- rules A and B
def reasons_under(row: Row, rule: str, t: Thresholds) -> list[str]:
    """The reasons a row would get under rule A (featDist) or rule B (featDist or aeError),
    with the flat, resolution and exposure rules as in the worker."""
    reasons: list[str] = []
    flat = row.p01 is not None and row.p99 is not None and row.p99 - row.p01 < FLAT_RANGE_MIN
    far = row.feat_dist is not None and row.feat_dist > t.feat_max
    blurry = rule == "B" and row.ae_error is not None and row.ae_error > t.ae_max
    if flat or far or blurry:
        reasons.append("NOT_CHEST_XRAY")
    if row.width is not None and row.height is not None and min(row.width, row.height) < MIN_SIDE:
        reasons.append("LOW_RESOLUTION")
    if row.p95 is not None and row.p95 < DARK_P95_MAX:
        reasons.append("TOO_DARK")
    if row.p05 is not None and row.p05 > BRIGHT_P05_MIN:
        reasons.append("TOO_BRIGHT")
    return reasons


@dataclass(frozen=True)
class Verdict:
    rule: str
    thresholds: Thresholds
    passed: bool
    problems: list[str]
    margin: float | None  # lowest non-chest score / threshold, required >= MIN_FEAT_MARGIN
    false_warnings: int  # held-out NIH images flagged
    n_held_out: int


def _margin_of(row: Row, rule: str, t: Thresholds) -> float | None:
    if row.feat_dist is None:
        return None
    ratio = row.feat_dist / t.feat_max
    if rule == "B" and row.ae_error is not None:
        ratio = max(ratio, row.ae_error / t.ae_max)
    return ratio


def verdict(rows: list[Row], held: list[HeldOut], rule: str, t: Thresholds) -> Verdict:
    """Apply rule A or B as declared before the run. Information rows never count."""
    found: list[str] = []
    counted = [r for r in rows if r.block != "info"]
    for row in counted:
        if row.status == "UNAVAILABLE":
            found.append(f"{row.image}: the check was unavailable")
        elif row.feat_dist is None:
            found.append(f"{row.image}: no featDist (the feature statistics were not used)")
    ok_rows = [r for r in counted if r.status != "UNAVAILABLE" and r.feat_dist is not None]

    samples = [r for r in ok_rows if r.block == "sample"]
    nih = [r for r in ok_rows if r.block == "nih"]
    non_chest = [r for r in ok_rows if r.block in ("fit", "held-out")]
    if len([r for r in counted if r.block == "sample"]) < 3:
        found.append("fewer than the 3 sample X-rays were scored")
    for r in samples:
        if reasons_under(r, rule, t):
            found.append(f"sample {r.image} is flagged ({', '.join(reasons_under(r, rule, t))})")
    if len(nih) < MIN_NIH_ROWS:
        found.append(f"only {len(nih)} extra NIH images were scored (at least {MIN_NIH_ROWS})")
    flagged = [r.image for r in nih if reasons_under(r, rule, t)]
    if len(flagged) > MAX_NIH_FLAGGED:
        found.append(
            f"{len(flagged)} extra NIH images are flagged (at most {MAX_NIH_FLAGGED}): "
            + ", ".join(flagged)
        )
    if len([r for r in counted if r.block == "held-out"]) < MIN_HELD_OUT_ROWS:
        found.append(f"fewer than {MIN_HELD_OUT_ROWS} held-out non-chest images were scored")
    for r in non_chest:
        if "NOT_CHEST_XRAY" not in reasons_under(r, rule, t):
            found.append(
                f"{r.block} image {r.image} is not flagged NOT_CHEST_XRAY (featDist "
                f"{r.feat_dist:.3f}, aeError {_num(r.ae_error, 4)}), expected NOT_CHEST_XRAY"
            )

    margins_ = [m for m in (_margin_of(r, rule, t) for r in non_chest) if m is not None]
    margin = min(margins_) if margins_ else None
    if margin is not None and margin < MIN_FEAT_MARGIN:
        found.append(
            f"the lowest non-chest score is {margin:.2f} times the threshold, "
            f"below the required {MIN_FEAT_MARGIN}"
        )
    if len(held) < MIN_REFERENCE_ROWS:
        found.append(
            f"only {len(held)} held-out NIH images were scored (at least {MIN_REFERENCE_ROWS})"
        )
    if rule == "B":
        flags = sum(h.feat_dist > t.feat_max or h.ae_error > t.ae_max for h in held)
    else:
        flags = sum(h.feat_dist > t.feat_max for h in held)
    if rule == "B" and held and flags / len(held) > MAX_RULE_B_FALSE_WARNINGS:
        found.append(
            f"the combined false-warning rate is {flags} of {len(held)}, over the 2 % limit"
        )
    return Verdict(rule, t, not found, found, margin, flags, len(held))


def format_verdict(v: Verdict) -> str:
    what = "feature distance alone" if v.rule == "A" else "feature distance or autoencoder error"
    thresholds_text = f"FEAT_DIST_MAX = {v.thresholds.feat_max}"
    if v.rule == "B":
        thresholds_text += f", AE_ERROR_MAX = {v.thresholds.ae_max}"
    lines = [
        f"#### Rule {v.rule} ({what}): **{'PASSED' if v.passed else 'FAILED'}**",
        "",
        f"- Thresholds (held-out NIH 99th percentiles): {thresholds_text}",
        "- Margin (lowest non-chest score / threshold, at least "
        f"{MIN_FEAT_MARGIN} required): " + ("-" if v.margin is None else f"{v.margin:.2f}"),
        f"- Held-out NIH false warnings: {v.false_warnings} of {v.n_held_out}",
    ]
    if v.false_warnings > PO_LIMIT[v.rule] * v.n_held_out / 300:
        lines.append(
            f"- More than {PO_LIMIT[v.rule]} false warnings per 300 held-out images "
            f"under rule {v.rule}: back to the PO before A3"
        )
    lines += [f"- {p}" for p in v.problems]
    return "\n".join(lines) + "\n"


def wikimedia_line(rows: list[Row], t: Thresholds) -> str:
    info = [r for r in rows if r.block == "info" and r.kind.startswith("Wikimedia")]
    if not info:
        return "No Wikimedia chest X-rays were scored."
    a = sum(bool(reasons_under(r, "A", t)) for r in info)
    b = sum(bool(reasons_under(r, "B", t)) for r in info)
    line = (
        f"Wikimedia non-NIH chest X-rays flagged: {a} of {len(info)} under rule A, "
        f"{b} of {len(info)} under rule B."
    )
    if max(a, b) >= 2:
        line += " Two or more flagged: back to the PO before A3."
    return line


# ---------------------------------------------------------------------- information images
def find_info(folder: Path | None) -> tuple[list[tuple[dict[str, str], Path]], list[str]]:
    """Wikimedia images listed in `<folder>/sources.json`: (found with their entry, skipped file
    names). A listed file that is not there is skipped, never an error."""
    if folder is None or not (folder / "sources.json").is_file():
        return [], []
    entries = json.loads((folder / "sources.json").read_text(encoding="utf-8"))
    found, skipped = [], []
    for entry in entries:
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
        "#### Wikimedia Commons chest X-rays (information rows, not committed)",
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

    def add(name: str, block: str, kind: str, png: bytes) -> None:
        check, ms = analyse(png, checker, normalize, features_fn)
        rows.append(row_from_check(name, block, check, ms, kind))

    samples = find_samples(args.samples)
    for image_id, path in samples:
        add(image_id, "sample", "NIH sample", path.read_bytes())
    if args.calibration:
        for image_id, path in find_calibration(args.calibration):
            add(image_id, "nih", "NIH", path.read_bytes())
    for name, make in si.NON_CHEST.items():
        add(name, "fit", "synthetic", make())
    if args.ct:
        for subject, path in find_cts(args.ct):
            add(f"{subject} middle axial slice", "fit", "CT slice", ct_slice_png(path))
    for name, block, kind, png in extra():
        add(name, block, kind, png)
    add("stack E2E synthetic X-ray", "info", "synthetic chest X-ray", si.e2e_chest_xray_png())
    add("slow test synthetic_cxr()", "info", "synthetic chest X-ray", si.synthetic_cxr())
    if samples:
        first_id, first_path = samples[0]
        for label, png in information_images(first_path.read_bytes()).items():
            add(f"{first_id} {label}", "info", "sample, altered", png)
    found, _ = find_info(getattr(args, "info", None))
    for entry, path in found:
        add(entry["title"], "info", "Wikimedia chest X-ray (non-NIH)", path.read_bytes())
    return rows


def summary(rows: list[Row], held: list[HeldOut] | None = None, args=None) -> str:
    held = held or []
    lines = ["### Chest X-ray input check: calibration", ""]
    if held:
        t = thresholds(held)
        lines += [
            format_verdict(verdict(rows, held, "A", t)),
            format_verdict(verdict(rows, held, "B", t)),
            wikimedia_line(rows, t),
            "",
            format_held_out(held, t),
        ]
    else:
        lines += ["No held-out NIH scores were given: rules A and B are not evaluated.", ""]
    lines += [
        "#### Current provisional rule (autoencoder error alone)",
        "",
        format_margins(margins(rows), AE_ERROR_MAX),
        format_table(rows),
    ]
    found, skipped = find_info(getattr(args, "info", None))
    attribution = format_attribution([e for e, _ in found], skipped)
    if attribution:
        lines.append(attribution)
    verdict_ = problems(rows)
    if verdict_:
        lines += ["Current provisional rule: **FAILED**", ""] + [f"- {p}" for p in verdict_]
    else:
        lines.append("Current provisional rule: **passed**")
    return "\n".join(lines) + "\n"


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
    parser.add_argument("--info", type=Path, help="folder with sources.json and information images")
    parser.add_argument("--feature-stats", type=Path, help="cxr_feature_stats.npz from the fit")
    parser.add_argument("--held-out-scores", type=Path, help="held_out_scores.csv from the fit")
    parser.add_argument("--out", type=Path, default=Path("out"))
    parser.add_argument("--report-only", action="store_true", help="never exit 1")
    args = parser.parse_args(argv)

    if checker is None:
        stats_path = args.feature_stats
        weights = CxrMultilabelPipeline.weights
        loader = (lambda: load_feature_stats(stats_path, weights)) if stats_path else None
        checker = CxrInputChecker(AeScorer("cpu"), loader)
    if features_fn is None and args.feature_stats:
        pipeline = CxrMultilabelPipeline("cpu")
        pipeline.warmup()
        features_fn = pipeline.features
    checker.warmup()
    rows = build_rows(args, checker, normalize or _default_normalize, skimage_images, features_fn)
    text = summary(rows, read_held_out_scores(args.held_out_scores), args)
    print(text)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "summary.md").write_text(text, encoding="utf-8")

    found = problems(rows)
    if found and not args.report_only:
        print(
            "calibration pass rule failed:\n" + "\n".join(f"  {p}" for p in found),
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
