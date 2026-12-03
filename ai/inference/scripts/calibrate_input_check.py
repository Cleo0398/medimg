"""Score a set of images with the chest X-ray input check and print the calibration table.

Runs inside the AI worker test image (it has torch, TorchXRayVision, the autoencoder weights and
scikit-image), with the images fetched by `tools/fetch_samples.py` mounted read-only:

    python -m scripts.calibrate_input_check --out /out --samples /samples \\
        --calibration /samples/calibration --ct /samples --report-only

Blocks of the table:
- the three NIH samples (must be OK) and the extra NIH images (at most one may be flagged);
- non-chest images used to set the threshold: synthetic images, real photos, one axial slice of
  each sample CT (must be flagged NOT_CHEST_XRAY);
- held-out non-chest images that are NOT used to set the threshold (must be flagged too);
- information rows (an inverted, rotated, cropped and downscaled sample, the two synthetic chest
  X-rays): printed, never part of the rule.

The same preprocessing as the `cxr-multilabel` pipeline is used. Without `--report-only` the
script exits 1 when the pass rule fails and names what failed.
"""

from __future__ import annotations

import argparse
import io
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
    AeScorer,
    CxrInputChecker,
    InputCheck,
)

Normalize = Callable[[np.ndarray, float], np.ndarray]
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

# scikit-image bundled images used as held-out non-chest images, in order of preference
HELD_OUT_CANDIDATES = ("camera", "text", "coffee", "rocket", "moon", "page", "coins", "horse")
HELD_OUT_WANTED = 4


@dataclass(frozen=True)
class Row:
    image: str
    block: str
    kind: str
    expected: str
    status: str
    reasons: tuple[str, ...]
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
        _num(row.ae_error, 4),
        _num(row.p01, 3),
        _num(row.p05, 3),
        _num(row.p95, 3),
        _num(row.p99, 3),
        f"{row.ms:.1f}",
    ]
    return "| " + " | ".join(cells) + " |"


_HEADER = (
    "| image | kind | expected | status | reasons | aeError | p01 | p05 | p95 | p99 | ms |\n"
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |"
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
    """Photos bundled with scikit-image: some set the threshold (`fit`), some are held out. An
    image that cannot be loaded is skipped with a note on stderr."""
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
    held = 0
    for name in HELD_OUT_CANDIDATES:
        if held >= HELD_OUT_WANTED:
            break
        try:
            out.append(
                (f"skimage {name}", "held-out", "photo or scan", to_png(getattr(data, name)()))
            )
            held += 1
        except Exception as exc:
            print(f"note: skimage {name} not available ({type(exc).__name__})", file=sys.stderr)
    return out


# ---------------------------------------------------------------------- scoring
def analyse(png: bytes, checker: CxrInputChecker, normalize: Normalize) -> tuple[InputCheck, float]:
    """The pipeline's own preprocessing, then the check. Returns the outcome and the check's ms."""
    pixels, maxval = decode_grayscale(png)
    square, box = letterbox(normalize(pixels, maxval), CxrMultilabelPipeline.input_size, -1024.0)
    height, width = pixels.shape
    start = time.perf_counter()
    check = checker.run_safely(square, box, width, height)
    return check, (time.perf_counter() - start) * 1000.0


def _default_normalize(pixels: np.ndarray, maxval: float) -> np.ndarray:
    import torchxrayvision as xrv

    return xrv.datasets.normalize(pixels, maxval)


def build_rows(
    args: argparse.Namespace, checker: CxrInputChecker, normalize: Normalize, extra: ExtraImages
) -> list[Row]:
    rows: list[Row] = []

    def add(name: str, block: str, kind: str, png: bytes) -> None:
        check, ms = analyse(png, checker, normalize)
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
    return rows


def summary(rows: list[Row]) -> str:
    verdict = problems(rows)
    lines = [
        "### Chest X-ray input check: calibration",
        "",
        format_margins(margins(rows), AE_ERROR_MAX),
    ]
    lines.append(format_table(rows))
    if verdict:
        lines += ["Pass rule: **FAILED**", ""] + [f"- {p}" for p in verdict]
    else:
        lines.append("Pass rule: **passed**")
    return "\n".join(lines) + "\n"


def main(
    argv: list[str] | None = None,
    checker: CxrInputChecker | None = None,
    normalize: Normalize | None = None,
    skimage_images: ExtraImages = skimage_images,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--samples", type=Path, required=True, help="folder with cxr-<id>/xray.png")
    parser.add_argument("--calibration", type=Path, help="folder with nih-<id>.png")
    parser.add_argument("--ct", type=Path, help="folder with <subject>/ct.nii.gz")
    parser.add_argument("--out", type=Path, default=Path("out"))
    parser.add_argument("--report-only", action="store_true", help="never exit 1")
    args = parser.parse_args(argv)

    checker = checker or CxrInputChecker(AeScorer("cpu"))
    checker.warmup()
    rows = build_rows(args, checker, normalize or _default_normalize, skimage_images)
    text = summary(rows)
    print(text)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "summary.md").write_text(text, encoding="utf-8")

    verdict = problems(rows)
    if verdict and not args.report_only:
        print(
            "calibration pass rule failed:\n" + "\n".join(f"  {p}" for p in verdict),
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
