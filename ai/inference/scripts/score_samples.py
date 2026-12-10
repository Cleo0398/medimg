"""Score chest X-ray samples with the worker's own `cxr-multilabel` pipeline.

Runs inside the AI worker test image (it has torch, TorchXRayVision and the weights):

    python -m scripts.score_samples --out /out /samples/cxr-*/xray.png

For every image the NIH label is read from the `meta.json` that `tools/fetch_samples.py` saves
next to it. The script prints a table of the top findings, writes the Grad-CAM overlay of each
expected label (the image with the heatmap on top) and `summary.md`, and exits 1 when an
abnormal image's NIH label is not among the findings at or above the display threshold.
The model, the threshold default and the heatmaps all come from `worker.pipelines`; nothing is
re-implemented here.

A sample whose `meta.json` carries an NIH box (`"box": [x, y, w, h]` in pixels) is also held to
the lesion rule: the score of its label is at least 0.60, the label is among the top 3 findings,
the centre of the heatmap's hot area lies inside the box, and the input check is OK. The box is
drawn on that sample's overlay.

With `--candidates` the script scores images that were never shipped (a search for a new sample):
it writes `candidates.md` with one row per image and the ids that pass the lesion rule, and
returns 0 even when every candidate fails. It writes no `summary.md`.

    python -m scripts.score_samples --candidates --out /out /candidates/cxr-*/xray.png
"""

from __future__ import annotations

import argparse
import io
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from worker.pipelines.base import Finding, PipelineOutput
from worker.pipelines.cxr_multilabel import DEFAULT_THRESHOLD, MAX_HEATMAPS, parse_threshold
from worker.pipelines.input_check import OK, InputCheck

NO_FINDING = "No Finding"
TOP_N = 3
HOT_FRACTION = 0.8  # the "peak" of a heatmap = pixels with at least this share of its max alpha
LESION_MIN_SCORE = 0.60  # a boxed sample's label must score at least this ...
LESION_MAX_RANK = 3  # ... be among this many top findings ...
EDGE_TOLERANCE_PX = 1e-6  # ... and have its peak inside the box (edges count; float rounding too)
BOX_COLOUR = (0, 255, 0, 255)
BOX_WIDTH = 3

Box = tuple[float, float, float, float]  # x, y, w, h in pixels of the image

# NIH ChestX-ray14 label -> the model's label name (`densenet121-res224-all` pathologies).
# NIH writes "Pleural_Thickening" and "Infiltration" the way the model does; the table is kept
# explicit so a label the model cannot score fails loudly instead of passing by accident.
NIH_TO_MODEL = {
    "Atelectasis": "Atelectasis",
    "Cardiomegaly": "Cardiomegaly",
    "Consolidation": "Consolidation",
    "Edema": "Edema",
    "Effusion": "Effusion",
    "Emphysema": "Emphysema",
    "Fibrosis": "Fibrosis",
    "Hernia": "Hernia",
    "Infiltration": "Infiltration",
    "Mass": "Mass",
    "Nodule": "Nodule",
    "Pleural_Thickening": "Pleural_Thickening",
    "Pneumonia": "Pneumonia",
    "Pneumothorax": "Pneumothorax",
}


class SampleError(Exception):
    """A sample cannot be scored (no meta.json, a label the model does not know)."""


def expected_labels(nih_label: str) -> list[str]:
    """Model labels for an NIH label string ("Effusion|Mass" -> two). "No Finding" -> []."""
    names = [part.strip() for part in nih_label.split("|") if part.strip()]
    if not names:
        raise SampleError("empty NIH label")
    if names == [NO_FINDING]:
        return []
    out = []
    for name in names:
        if name not in NIH_TO_MODEL:
            raise SampleError(f"NIH label {name!r} has no model label")
        out.append(NIH_TO_MODEL[name])
    return out


@dataclass(frozen=True)
class Verdict:
    ok: bool
    matched: list[tuple[str, float]]
    """Expected labels at or above the threshold, with their scores."""
    missed: list[tuple[str, float | None]]
    """Expected labels below the threshold (or not scored at all: None)."""


def decide(expected: list[str], findings: list[Finding], threshold: float) -> Verdict:
    """Pass when there is nothing to match, or at least one expected label is >= threshold.
    The threshold test is the pipeline's own (`confidence >= threshold`)."""
    if not expected:
        return Verdict(True, [], [])
    scores = {f.label: f.confidence for f in findings if f.confidence is not None}
    matched = [(n, scores[n]) for n in expected if n in scores and scores[n] >= threshold]
    missed = [(n, scores.get(n)) for n in expected if n not in dict(matched)]
    return Verdict(bool(matched), matched, missed)


def _ranked(findings: list[Finding]) -> list[tuple[str, float]]:
    """Scored findings, highest confidence first (equal scores keep the pipeline's order)."""
    return sorted(
        ((f.label, f.confidence) for f in findings if f.confidence is not None),
        key=lambda item: item[1],
        reverse=True,
    )


def top_findings(findings: list[Finding], n: int = TOP_N) -> list[tuple[str, float]]:
    return _ranked(findings)[:n]


def label_rank(findings: list[Finding], label: str) -> int | None:
    """1-based rank of the label among the scored findings, as `top_findings` orders them;
    None when the label is not scored."""
    for rank, (name, _score) in enumerate(_ranked(findings), start=1):
        if name == label:
            return rank
    return None


def heat_peak(alpha: np.ndarray) -> tuple[float, float] | None:
    """Centre (x, y) of the hottest part of a heatmap, as fractions of its width and height
    (0,0 = top-left). None when the heatmap is empty."""
    peak = float(alpha.max(initial=0))
    if peak <= 0:
        return None
    ys, xs = np.nonzero(alpha >= HOT_FRACTION * peak)
    h, w = alpha.shape
    return (float((xs.mean() + 0.5) / w), float((ys.mean() + 0.5) / h))


def peak_in_box(peak: tuple[float, float] | None, box: Box, size: tuple[int, int]) -> bool:
    """True when the heatmap peak (fractions of the heatmap) lies inside the box, edges included.
    `size` is the heatmap's (width, height), which is the original image's."""
    if peak is None:
        return False
    cx, cy = peak[0] * size[0], peak[1] * size[1]
    x, y, w, h = box
    tol = EDGE_TOLERANCE_PX
    return x - tol <= cx <= x + w + tol and y - tol <= cy <= y + h + tol


@dataclass(frozen=True)
class LesionVerdict:
    ok: bool
    reasons: list[str] = field(default_factory=list)


def lesion_verdict(
    label: str,
    findings: list[Finding],
    peak: tuple[float, float] | None,
    box: Box,
    size: tuple[int, int],
    check: InputCheck | None,
) -> LesionVerdict:
    """The rule for a sample with an NIH box: the label's score, its rank, the peak inside the
    box and the input check. `reasons` names each part that fails."""
    reasons: list[str] = []
    scores = {f.label: f.confidence for f in findings if f.confidence is not None}
    score = scores.get(label)
    if score is None or score < LESION_MIN_SCORE:
        reasons.append(f"score < {LESION_MIN_SCORE:.2f}")
    rank = label_rank(findings, label)
    if rank is None or rank > LESION_MAX_RANK:
        reasons.append(f"rank > {LESION_MAX_RANK}")
    if peak is None:
        reasons.append("no heatmap")
    elif not peak_in_box(peak, box, size):
        reasons.append("peak outside box")
    if input_check_failed(check):
        reasons.append("input check not OK")
    return LesionVerdict(not reasons, reasons)


def in_box_cell(peak: tuple[float, float] | None, box: Box | None, size: tuple[int, int]) -> str:
    """The "Peak in NIH box" cell: "yes (612, 398 px) in 600,380 120x90", "NO (...) in ...", or
    "-" for a sample without a box."""
    if box is None:
        return "-"
    x, y, w, h = box
    where = (
        "no heatmap" if peak is None else f"({peak[0] * size[0]:.0f}, {peak[1] * size[1]:.0f} px)"
    )
    answer = "yes" if peak_in_box(peak, box, size) else "NO"
    return f"{answer} {where} in {x:.0f},{y:.0f} {w:.0f}x{h:.0f}"


def input_check_cell(check: InputCheck | None) -> str:
    """ "OK (1.09)", "WARNING NOT_CHEST_XRAY (3.2)" or "UNAVAILABLE (FeatureStatsError)"."""
    if check is None:
        return "none"
    if check.error is not None:
        return f"{check.status} ({check.error})"
    parts = [check.status, *(r.code for r in check.reasons)]
    score = "" if check.score is None else f" ({check.score:.2f})"
    return " ".join(parts) + score


def input_check_failed(check: InputCheck | None) -> bool:
    return check is None or check.status != OK


def table_row(
    image_id: str,
    nih_label: str,
    expected: list[str],
    verdict: Verdict,
    findings: list[Finding],
    peaks: dict[str, tuple[float, float] | None],
    check: InputCheck | None = None,
    in_box: str = "-",
) -> str:
    top = ", ".join(f"{n} {s:.2f}" for n, s in top_findings(findings))
    exp = ", ".join(f"{n} {s:.2f}" for n, s in verdict.matched) or (
        ", ".join(f"{n} {'n/a' if s is None else format(s, '.2f')}" for n, s in verdict.missed)
        or "-"
    )
    heat = (
        ", ".join(f"{n} ({p[0]:.2f}, {p[1]:.2f})" for n, p in peaks.items() if p) if peaks else "-"
    )
    status = "PASS" if verdict.ok else "FAIL"
    if not expected:
        status = "n/a (no finding)"
    return (
        f"| {image_id} | {nih_label} | {exp} | {top} | {heat} | {in_box} | {status} |"
        f" {input_check_cell(check)} |"
    )


def table_header(threshold: float) -> list[str]:
    return [
        f"Display threshold: {threshold:g} (worker default {DEFAULT_THRESHOLD:g}, "
        f"at most {MAX_HEATMAPS} heatmaps per image).",
        "",
        "| Image | NIH label | Expected label score | Top findings | Heatmap peak (x, y) |"
        " Peak in NIH box | Result | Input check |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]


@dataclass(frozen=True)
class SampleMeta:
    image_id: str
    label: str
    box: Box | None = None
    raw: dict[str, object] = field(default_factory=dict, compare=False)
    """Every field of the meta.json (the candidates table reads age, sex, archive, size ...)."""


def read_sample_meta(png: Path) -> SampleMeta:
    """The image id, the NIH label and the NIH box (None when there is none) from the
    `meta.json` beside the image."""
    meta_path = png.with_name("meta.json")
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        raw_box = meta.get("box")
        box = None
        if raw_box is not None:
            x, y, w, h = (float(v) for v in raw_box)
            box = (x, y, w, h)
        return SampleMeta(str(meta["image_id"]), str(meta["label"]), box, dict(meta))
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise SampleError(f"{png}: cannot read the NIH label from {meta_path.name}: {exc}") from exc


def read_nih_label(png: Path) -> tuple[str, str]:
    meta = read_sample_meta(png)
    return meta.image_id, meta.label


def overlay(
    original: bytes, heatmap_png: bytes, box: Box | None = None
) -> tuple[bytes, np.ndarray]:
    """The original image with the heatmap on top (PNG bytes), and the heatmap's alpha. With a
    box, its outline is drawn on the overlay (only there; the heatmap is not touched)."""
    from PIL import Image, ImageDraw

    with Image.open(io.BytesIO(original)) as img:
        base = img.convert("L").convert("RGBA")
    with Image.open(io.BytesIO(heatmap_png)) as img:
        heat = img.convert("RGBA")
    composite = Image.alpha_composite(base, heat)
    if box is not None:
        x, y, w, h = box
        ImageDraw.Draw(composite).rectangle(
            [x, y, x + w, y + h], outline=BOX_COLOUR, width=BOX_WIDTH
        )
    out = io.BytesIO()
    composite.save(out, format="PNG")
    return out.getvalue(), np.asarray(heat)[..., 3]


@dataclass
class Scored:
    """One image through the pipeline."""

    meta: SampleMeta
    expected: list[str]
    output: PipelineOutput
    verdict: Verdict
    peaks: dict[str, tuple[float, float] | None]
    sizes: dict[str, tuple[int, int]]
    label: str
    """The model label of a boxed sample ("" when it has none, or more than one)."""

    @property
    def peak(self) -> tuple[float, float] | None:
        return self.peaks.get(self.label)

    @property
    def size(self) -> tuple[int, int]:
        return self.sizes.get(self.label, (0, 0))

    def lesion(self) -> LesionVerdict | None:
        if self.meta.box is None:
            return None
        return lesion_verdict(
            self.label,
            self.output.findings,
            self.peak,
            self.meta.box,
            self.size,
            self.output.input_check,
        )


def score_image(pipeline, png: Path, threshold: float, out: Path) -> Scored:
    """Run the pipeline on one image and write the overlay of each expected label (with the NIH
    box drawn on it, when the sample has one)."""
    meta = read_sample_meta(png)
    expected = expected_labels(meta.label)
    data = png.read_bytes()
    output = pipeline.run(data, {"threshold": threshold}, lambda _percent: None)
    verdict = decide(expected, output.findings, threshold)
    peaks: dict[str, tuple[float, float] | None] = {}
    sizes: dict[str, tuple[int, int]] = {}
    for label, heatmap in output.heatmaps.items():
        if label not in expected:
            continue
        composite, alpha = overlay(data, heatmap, meta.box)
        (out / f"{meta.image_id}-{label}.png").write_bytes(composite)
        peaks[label] = heat_peak(alpha)
        sizes[label] = (alpha.shape[1], alpha.shape[0])
    label = expected[0] if len(expected) == 1 else ""
    return Scored(meta, expected, output, verdict, peaks, sizes, label)


def score_of(findings: list[Finding], label: str) -> float | None:
    return next((f.confidence for f in findings if f.label == label), None)


CANDIDATE_COLUMNS = (
    "Image",
    "NIH label",
    "Age",
    "Sex",
    "Archive",
    "NIH box (x, y, w, h px)",
    "Score",
    "Rank",
    "Top 3",
    "Peak (px)",
    "In box",
    "Input check",
    "Result",
    "SHA-256",
    "Size",
)


def candidate_row(item: Scored) -> tuple[str, bool]:
    """The candidates table row of one image, and whether it passes the lesion rule."""
    meta, raw = item.meta, item.meta.raw
    if meta.box is None:
        raise SampleError(f"{meta.image_id}: a candidate needs an NIH box in its meta.json")
    lesion = item.lesion()
    assert lesion is not None
    score = score_of(item.output.findings, item.label)
    rank = label_rank(item.output.findings, item.label)
    peak, (width, height) = item.peak, item.size
    x, y, w, h = meta.box
    cells = [
        meta.image_id,
        meta.label,
        str(raw.get("age", "-")),
        str(raw.get("sex", "-")),
        str(raw.get("archive", "-")),
        f"{x:.1f},{y:.1f} {w:.1f}x{h:.1f}",
        "n/a" if score is None else f"{score:.3f}",
        "-" if rank is None else str(rank),
        ", ".join(f"{n} {s:.3f}" for n, s in top_findings(item.output.findings)),
        "-" if peak is None else f"({peak[0] * width:.0f}, {peak[1] * height:.0f})",
        "yes" if peak_in_box(peak, meta.box, item.size) else "NO",
        input_check_cell(item.output.input_check),
        "PASS" if lesion.ok else "FAIL: " + ", ".join(lesion.reasons),
        str(raw.get("sha256", "-")),
        str(raw.get("size", "-")),
    ]
    return "| " + " | ".join(cells) + " |", lesion.ok


def run_candidates(args: argparse.Namespace, pipeline, threshold: float) -> int:
    """Score every image, write `candidates.md` and return 0 whatever the results are."""
    lines = [
        "| " + " | ".join(CANDIDATE_COLUMNS) + " |",
        "| " + " | ".join("---" for _ in CANDIDATE_COLUMNS) + " |",
    ]
    passing: list[str] = []
    for png in args.images:
        item = score_image(pipeline, png, threshold, args.out)
        row, ok = candidate_row(item)
        lines.append(row)
        if ok:
            passing.append(item.meta.image_id)
    lines += ["", f"Passing: {', '.join(passing) if passing else 'none'}"]
    text = "\n".join(lines) + "\n"
    (args.out / "candidates.md").write_text(text, encoding="utf-8")
    print(text)
    return 0


def run(args: argparse.Namespace) -> int:
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    threshold = parse_threshold({"threshold": args.threshold})
    args.out.mkdir(parents=True, exist_ok=True)
    pipeline = CxrMultilabelPipeline()
    if args.candidates:
        return run_candidates(args, pipeline, threshold)
    lines = table_header(threshold)
    failed = 0
    unchecked: list[str] = []
    lesion_failed: list[str] = []
    for png in args.images:
        item = score_image(pipeline, png, threshold, args.out)
        image_id, output = item.meta.image_id, item.output
        in_box = "-"
        lesion = item.lesion()
        if lesion is not None and item.meta.box is not None:
            in_box = in_box_cell(item.peak, item.meta.box, item.size)
            if not lesion.ok:
                lesion_failed.append(f"{image_id} ({', '.join(lesion.reasons)})")
        lines.append(
            table_row(
                image_id,
                item.meta.label,
                item.expected,
                item.verdict,
                output.findings,
                item.peaks,
                output.input_check,
                in_box,
            )
        )
        if not item.verdict.ok:
            failed += 1
        if input_check_failed(output.input_check):
            unchecked.append(f"{image_id} ({input_check_cell(output.input_check)})")
    text = "\n".join(lines) + "\n"
    (args.out / "summary.md").write_text(text, encoding="utf-8")
    print(text)
    if failed:
        print(f"{failed} abnormal sample(s) without a matching finding", file=sys.stderr)
    if unchecked:
        print(
            "input check is not OK on a real chest X-ray sample: " + ", ".join(unchecked),
            file=sys.stderr,
        )
    if lesion_failed:
        print(
            "a sample with an NIH box fails the lesion rule: " + ", ".join(lesion_failed),
            file=sys.stderr,
        )
    return 1 if failed or unchecked or lesion_failed else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("images", nargs="+", type=Path, help="xray.png files (meta.json beside)")
    parser.add_argument("--out", type=Path, required=True, help="folder for overlays and summary")
    parser.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    parser.add_argument(
        "--candidates",
        action="store_true",
        help="score images of a search (each needs an NIH box): write candidates.md, exit 0",
    )
    args = parser.parse_args(argv)
    try:
        return run(args)
    except SampleError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
