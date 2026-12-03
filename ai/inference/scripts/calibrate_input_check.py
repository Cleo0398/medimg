"""Check the chest X-ray input check against real images, with the statistics shipped in the worker.

Runs inside the AI worker test image (torch, TorchXRayVision, scikit-image), with the images fetched
by `tools/fetch_samples.py` mounted read-only:

    python -m scripts.calibrate_input_check --out /out --samples /samples \\
        --calibration /samples/calibration --ct /samples --info /samples/info \\
        --web /samples/web --test-split /samples/reference/test \\
        --manifest /samples/reference/manifest.json

There is no fit here and no threshold to choose: the check is the worker's own (`FEAT_DIST_MAX` and
the committed `cxr_feature_stats.npz`). The run enforces: it exits 1 when a result differs from the
recorded one (`input_check_expected.json`: the verdicts, and the scores of the images whose bytes
did not change, as recorded by the calibration run that adopted the rule) or when a floor is not
met.

Required in full (a missing file is a failure that names it): the 3 samples, the 12 calibration NIH
images, the 600 test-split images, the CT slices, the scikit-image images, the synthetic and
altered images. Wikimedia Commons files are judged with what could be fetched, above a floor:
- non-NIH chest X-rays: at least 9 of 10, and at most 1 of those present warned;
- photos (animals, people, places, objects): at least 10 of 12, each present one warned;
- screenshots: at least 1 of 2, each present one warned;
- radiographs of other body parts: information only.
A Commons file that is missing or whose checksum changed is listed as "skipped" in the summary.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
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
    FEAT_DIST_MAX,
    NOT_CHEST_XRAY,
    OK,
    UNAVAILABLE,
    CxrInputChecker,
    InputCheck,
    default_stats_path,
    load_feature_stats_set,
)

Normalize = Callable[[np.ndarray, float], np.ndarray]
FeaturesFn = Callable[[np.ndarray], dict[str, np.ndarray]]
ExtraImages = Callable[[], list[tuple[str, str, str, bytes]]]  # (name, block, kind, png)

EXPECTED_PATH = Path(__file__).with_name("input_check_expected.json")
BLOCKS = ("sample", "nih", "nonnih", "old", "fresh", "other", "info")
HEADINGS = {
    "sample": "Real chest X-rays: the three samples",
    "nih": "Real chest X-rays: the 12 calibration NIH images",
    "nonnih": "Real chest X-rays: 10 non-NIH images (Wikimedia Commons)",
    "old": "Not chest X-rays: rows scored before the rules were fixed",
    "fresh": "Not chest X-rays: rows added after the rules were fixed",
    "other": "Radiographs of other body parts (information, not judged)",
    "info": "Information rows (known limits, reproduced like the others)",
}
CT_WINDOW = (-160.0, 240.0)  # soft-tissue window, HU
OLD_CTS = {"s0011", "s0965"}

# Commons kinds -> the block of the table, and the group a floor is counted in
WEB_BLOCKS = {
    "chest": "nonnih",
    "other-body": "other",
    "animal": "fresh",
    "people": "fresh",
    "place": "fresh",
    "object": "fresh",
    "screenshot": "fresh",
}
GROUP_OF_KIND = {
    "chest": "chest",
    "animal": "photo",
    "people": "photo",
    "place": "photo",
    "object": "photo",
    "screenshot": "screenshot",
}
GROUP_TITLES = {
    "chest": "non-NIH chest X-rays",
    "photo": "photos",
    "screenshot": "screenshots",
}
FLOORS = {"chest": 9, "photo": 10, "screenshot": 1}  # at least this many present
MAX_CHEST_WARNED = 1
TEST_FALSE_WARNING_SHARE = 0.01
# a score may move a little: three decimals in the record, and float sums on another CPU
SCORE_TOLERANCE = (0.02, 0.01)  # absolute, and relative to the recorded score

# scikit-image bundled images; a name that cannot be loaded is a missing required row.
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

    @property
    def warned(self) -> bool:
        return NOT_CHEST_XRAY in self.reasons


def row_from_check(image: str, block: str, check: InputCheck, ms: float, kind: str = "") -> Row:
    signals = check.signals or {}
    return Row(
        image=image,
        block=block,
        kind=kind,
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
    )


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


def read_reference_scores(path: Path | None) -> list[ReferenceScore]:
    """`id,split,featDist,featDist2` rows of the fit script (none if the file is missing)."""
    if path is None or not path.is_file():
        return []
    with path.open(encoding="utf-8", newline="") as handle:
        return [
            ReferenceScore(r["id"], r["split"], float(r["featDist"]), float(r["featDist2"]))
            for r in csv.DictReader(handle)
        ]


# ---------------------------------------------------------------------- the recorded results
@dataclass(frozen=True)
class Expected:
    image: str
    block: str
    kind: str
    verdict: str  # "ok" or "warn" (NOT_CHEST_XRAY)
    score: float | None  # featDist2, only when the image's bytes did not change
    source: str  # "local" (required in full) or "commons" (judged above a floor)

    @property
    def group(self) -> str | None:
        """The floor group of a Commons row (`None`: local rows and other-body radiographs)."""
        if self.source != "commons":
            return None
        return GROUP_OF_KIND.get(self.kind.removeprefix("Commons "))


@dataclass(frozen=True)
class Record:
    rows: list[Expected]
    test_size: int
    test_warned: tuple[str, ...]
    stats_sha256: str
    ci_run: int


def load_expected(path: Path = EXPECTED_PATH) -> Record:
    data = json.loads(path.read_text(encoding="utf-8"))
    ref = data["reference"]
    return Record(
        [Expected(**r) for r in data["rows"]],
        int(data["test_split"]["size"]),
        tuple(data["test_split"]["warned"]),
        ref["stats_sha256"],
        int(ref["ci_run"]),
    )


# ---------------------------------------------------------------------- the test split
@dataclass(frozen=True)
class SplitScores:
    """The fresh NIH test split scored with the shipped check."""

    n: int
    warned: tuple[str, ...]  # ids with NOT_CHEST_XRAY
    any_warning: int  # images with any reason
    unavailable: int


def find_images(folder: Path) -> list[tuple[str, Path]]:
    """`<folder>/nih-<id>.png` -> (id, path), sorted by id."""
    return sorted((p.stem.removeprefix("nih-"), p) for p in folder.glob("nih-*.png"))


def score_test_split(
    folder: Path,
    checker: CxrInputChecker,
    normalize: Normalize,
    features_fn: FeaturesFn,
) -> SplitScores:
    warned: list[str] = []
    any_warning = unavailable = n = 0
    for image_id, path in find_images(folder):
        check, _ = analyse(path.read_bytes(), checker, normalize, features_fn)
        n += 1
        if check.status == UNAVAILABLE:
            unavailable += 1
        elif check.status != OK:
            any_warning += 1
        if any(r.code == NOT_CHEST_XRAY for r in check.reasons):
            warned.append(image_id)
    return SplitScores(n, tuple(warned), any_warning, unavailable)


# ---------------------------------------------------------------------- the judgement
@dataclass(frozen=True)
class Judgement:
    problems: list[str]
    skipped: list[str]  # Commons files not scored, with the reason
    notes: list[str]  # information: other-body radiographs that changed, and so on
    reproduced: dict[str, str]  # image -> "yes" or "NO"

    @property
    def passed(self) -> bool:
        return not self.problems


def _names(values: list[str], limit: int = 8) -> str:
    shown = ", ".join(values[:limit])
    return shown + (f" and {len(values) - limit} more" if len(values) > limit else "")


def _score_ok(expected: float, actual: float) -> bool:
    absolute, relative = SCORE_TOLERANCE
    return abs(actual - expected) <= absolute + relative * abs(expected)


def judge(
    rows: list[Row],
    record: Record,
    test: SplitScores | None,
    skipped_reasons: dict[str, str] | None = None,
    stats_sha256: str | None = None,
    manifest_ids_sha256: str | None = None,
    stats_ids_sha256: str | None = None,
) -> Judgement:
    """Compare every result with the record and apply the floors. Pure: no model, no files."""
    problems: list[str] = []
    notes: list[str] = []
    reproduced: dict[str, str] = {}
    skipped: list[str] = []
    reasons = skipped_reasons or {}
    by_name = {r.image: r for r in rows}
    present: dict[str, list[tuple[Expected, Row]]] = {g: [] for g in FLOORS}
    missing: dict[str, list[str]] = {g: [] for g in FLOORS}

    if stats_sha256 is not None and stats_sha256 != record.stats_sha256:
        problems.append(
            f"the shipped statistics are not the recorded ones (SHA-256 {stats_sha256}, "
            f"recorded {record.stats_sha256})"
        )
    if (
        manifest_ids_sha256 is not None
        and stats_ids_sha256 is not None
        and manifest_ids_sha256 != stats_ids_sha256
    ):
        problems.append(
            "the reference manifest lists other images than the statistics were fitted on "
            f"(SHA-256 of the id lists {manifest_ids_sha256}, statistics {stats_ids_sha256})"
        )

    for e in record.rows:
        row = by_name.get(e.image)
        if row is None:
            if e.source == "commons":
                skipped.append(f"{e.image} ({reasons.get(e.image, 'not available')})")
                if e.group is not None:
                    missing[e.group].append(e.image)
            else:
                problems.append(f"required image not scored: {e.image} ({e.block})")
            continue
        if row.status == UNAVAILABLE or row.feat_dist2 is None:
            reproduced[e.image] = "NO"
            text = f"{e.image}: no score (the check was unavailable)"
            if e.block == "other":
                notes.append(text)
            else:
                problems.append(text)
            continue
        verdict_same = row.warned == (e.verdict == "warn")
        if e.verdict == "ok" and e.block in ("sample", "nih") and row.status != OK:
            verdict_same = False  # a real chest X-ray shows no reason at all
        score_same = e.score is None or _score_ok(e.score, row.feat_dist2)
        reproduced[e.image] = "yes" if verdict_same and score_same else "NO"
        if e.group is not None:
            present[e.group].append((e, row))
        if verdict_same and score_same:
            continue
        want = "NOT_CHEST_XRAY" if e.verdict == "warn" else "OK"
        detail = f"{e.image} ({e.block}): recorded {want}"
        if e.score is not None:
            detail += f" at {e.score:.3f}"
        detail += f", now {', '.join(row.reasons) or 'OK'} at {row.feat_dist2:.3f}"
        if e.block == "other":
            notes.append(detail)
        elif e.block == "nonnih" and not verdict_same:
            pass  # a warned non-NIH chest X-ray counts against the allowance below
        else:
            problems.append(detail)

    for group, wanted in FLOORS.items():
        total = sum(1 for e in record.rows if e.group == group)
        floor = min(wanted, total)
        if len(present[group]) < floor:
            problems.append(
                f"{GROUP_TITLES[group]}: {len(present[group])} of {total} present, at least "
                f"{floor} are required; missing: {_names(missing[group]) or 'none'}"
            )
    flagged = [e.image for e, r in present["chest"] if r.warned]
    if len(flagged) > MAX_CHEST_WARNED:
        problems.append(
            f"{len(flagged)} of {len(present['chest'])} non-NIH chest X-rays are warned "
            f"(at most {MAX_CHEST_WARNED}): {_names(flagged)}"
        )
    for group in ("photo", "screenshot"):
        problems += [
            f"{e.image}: not flagged (score {r.feat_dist2:.3f})"
            for e, r in present[group]
            if not r.warned
        ]

    if test is None:
        problems.append("the test split was not scored")
        return Judgement(problems, skipped, notes, reproduced)
    if test.n < record.test_size:
        problems.append(
            f"test split: {test.n} of {record.test_size} images present (all are required)"
        )
    if test.unavailable:
        problems.append(f"test split: {test.unavailable} images have no score")
    limit = math.floor(TEST_FALSE_WARNING_SHARE * record.test_size)
    if test.any_warning > limit:
        problems.append(
            f"test split: {test.any_warning} of {test.n} images carry a warning (at most {limit}, "
            "1 %)"
        )
    newly = sorted(set(test.warned) - set(record.test_warned))
    if newly:
        problems.append(f"test split: newly warned: {_names(newly)}")
    gone = sorted(set(record.test_warned) - set(test.warned))
    if gone and test.n >= record.test_size:
        problems.append(f"test split: recorded as warned and now OK: {_names(gone)}")
    return Judgement(problems, skipped, notes, reproduced)


# ---------------------------------------------------------------------- table
def _num(value: float | None, digits: int) -> str:
    return "-" if value is None else f"{value:.{digits}f}"


def format_row(row: Row, expected: Expected | None, reproduced: str) -> str:
    verdict = "-" if row.status == UNAVAILABLE else ("warn" if row.warned else "ok")
    cells = [
        row.image,
        row.kind or "-",
        "-" if expected is None else expected.verdict,
        _num(row.feat_dist, 3),
        _num(row.feat_dist2, 3),
        verdict,
        reproduced,
        ", ".join(row.reasons) or "-",
        _num(row.p05, 3),
        _num(row.p95, 3),
        f"{row.ms:.1f}",
    ]
    return "| " + " | ".join(cells) + " |"


_HEADER = (
    "| image | kind | recorded | featDist | featDist2 | now | reproduced | reasons | p05 | p95 |"
    " ms |\n"
    "| --- | --- | --- | ---: | ---: | --- | --- | --- | ---: | ---: | ---: |"
)


def format_table(rows: list[Row], record: Record, judgement: Judgement) -> str:
    recorded = {e.image: e for e in record.rows}
    parts: list[str] = []
    for block in BLOCKS:
        block_rows = [r for r in rows if r.block == block]
        if not block_rows:
            continue
        body = "\n".join(
            format_row(r, recorded.get(r.image), judgement.reproduced.get(r.image, "-"))
            for r in block_rows
        )
        parts.append(f"#### {HEADINGS[block]}\n\n{_HEADER}\n{body}")
    return "\n\n".join(parts) + "\n"


def format_numbers(rows: list[Row], test: SplitScores | None) -> str:
    """The numbers the README quotes: the margin, the highest chest score, the test-split rate."""

    def scores(blocks: tuple[str, ...]) -> list[float]:
        return [r.feat_dist2 for r in rows if r.block in blocks and r.feat_dist2 is not None]

    lines = [f"- Threshold: featDist2 > {FEAT_DIST_MAX}"]
    chest = scores(("sample", "nih", "nonnih"))
    if chest:
        lines.append(f"- Highest real chest X-ray score: {max(chest):.3f}")
    non_chest = scores(("old", "fresh"))
    if non_chest:
        low = min(non_chest)
        lines.append(f"- Lowest non-chest score: {low:.3f} ({low / FEAT_DIST_MAX:.2f} x threshold)")
    fresh = scores(("fresh",))
    if fresh:
        low = min(fresh)
        lines.append(
            f"- Lowest score among the rows added after the rules were fixed: {low:.3f} "
            f"({low / FEAT_DIST_MAX:.2f} x threshold)"
        )
    if test is not None:
        lines.append(
            f"- Test split: {len(test.warned)} of {test.n} warned for NOT_CHEST_XRAY, "
            f"{test.any_warning} of {test.n} with any warning"
        )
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
    return find_images(folder)


def find_cts(folder: Path) -> list[tuple[str, Path]]:
    return sorted((p.parent.name, p) for p in folder.glob("*/ct.nii.gz"))


def ct_slice_png(path: Path) -> bytes:
    """The middle axial slice of a CT, soft-tissue window, as an 8-bit PNG (anterior up)."""
    import nibabel as nib

    img = nib.as_closest_canonical(nib.load(path))
    hu = np.asarray(img.dataobj[:, :, img.shape[2] // 2], dtype=np.float32)
    return _png(Image.fromarray(window_ct_slice(hu).T[::-1], mode="L"))


def skimage_images() -> list[tuple[str, str, str, bytes]]:
    """Photos bundled with scikit-image, as (name, block, kind, png). An image that cannot be
    loaded is skipped with a note on stderr; the judgement then names it as a missing row."""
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
) -> tuple[list[tuple[dict[str, str], Path]], dict[str, str]]:
    """Images listed in `<folder>/sources.json` (`file` is relative to the folder): (found, with
    their entry; the skipped files and why, from `<folder>/skipped.json`). A listed file that is not
    there is skipped, never an error. Entries without a `kind` get `default_kind`."""
    if folder is None:
        return [], {}
    skipped: dict[str, str] = {}
    if (folder / "skipped.json").is_file():
        for entry in json.loads((folder / "skipped.json").read_text(encoding="utf-8")):
            skipped[entry["title"]] = entry["reason"]
    if not (folder / "sources.json").is_file():
        return [], skipped
    entries = json.loads((folder / "sources.json").read_text(encoding="utf-8"))
    found: list[tuple[dict[str, str], Path]] = []
    for entry in entries:
        entry = {"kind": default_kind or "chest", **entry}
        path = folder / entry["file"]
        if path.is_file():
            found.append((entry, path))
        else:
            skipped.setdefault(entry["title"], "not available")
    return found, skipped


def format_attribution(entries: list[dict[str, str]]) -> str:
    if not entries:
        return ""
    lines = [
        "#### Wikimedia Commons images (not committed)",
        "",
        "| file | page | author | licence |",
        "| --- | --- | --- | --- |",
    ]
    for e in entries:
        lines.append(
            f"| {e['title']} | {e['page']} | {e['author']} | [{e['licence']}]({e['licence_url']}) |"
        )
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
    for folder, default in ((args.info, "chest"), (args.web, None)):
        for entry, path in find_web(folder, default)[0]:
            kind = entry["kind"]
            add(entry["title"], WEB_BLOCKS[kind], f"Commons {kind}", path.read_bytes())
    for name, make in si.NON_CHEST.items():
        add(name, "old", "synthetic", make())
    if args.ct:
        for subject, path in find_cts(args.ct):
            add(
                f"{subject} middle axial slice",
                "old" if subject in OLD_CTS else "fresh",
                "CT slice",
                ct_slice_png(path),
            )
    for name, block, kind, png in extra():
        add(name, block, kind, png)
    add("stack E2E synthetic X-ray", "info", "synthetic chest X-ray", si.e2e_chest_xray_png())
    add("slow test synthetic_cxr()", "info", "synthetic chest X-ray", si.synthetic_cxr())
    for sample_id, sample_path in samples:
        info = information_images(sample_path.read_bytes())
        wanted = info if sample_id == samples[0][0] else {"cropped to 3:4": info["cropped to 3:4"]}
        for label, png in wanted.items():
            add(f"{sample_id} {label}", "info", "sample, altered", png)
    return rows


def format_skipped(skipped: list[str]) -> str:
    if not skipped:
        return "Skipped files: none\n"
    lines = ["Skipped files (not scored; the floors decide):", ""]
    lines += [f"- skipped: {s}" for s in skipped]
    return "\n".join(lines) + "\n"


def summary(
    rows: list[Row],
    record: Record,
    judgement: Judgement,
    test: SplitScores | None,
    args: argparse.Namespace | None = None,
) -> str:
    head = "PASSED" if judgement.passed else "FAILED"
    lines = [
        "### Chest X-ray input check: calibration",
        "",
        f"**{head}** against the recorded results of CI run {record.ci_run} "
        f"(threshold {FEAT_DIST_MAX}, statistics SHA-256 {record.stats_sha256[:12]}...).",
        "",
    ]
    if judgement.problems:
        lines += ["Problems:", ""] + [f"- {p}" for p in judgement.problems] + [""]
    lines += [format_skipped(judgement.skipped)]
    if judgement.notes:
        lines += ["Information (not judged):", ""] + [f"- {n}" for n in judgement.notes] + [""]
    lines += [format_numbers(rows, test), format_table(rows, record, judgement)]
    for folder in (getattr(args, "info", None), getattr(args, "web", None)):
        found, _ = find_web(folder, "chest")
        text = format_attribution([e for e, _ in found])
        if text:
            lines.append(text)
    return "\n".join(lines) + "\n"


def _read_json(path: Path | None) -> dict:
    if path is None or not path.is_file():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def main(
    argv: list[str] | None = None,
    checker: CxrInputChecker | None = None,
    normalize: Normalize | None = None,
    skimage_images: ExtraImages = skimage_images,
    features_fn: FeaturesFn | None = None,
    expected_path: Path = EXPECTED_PATH,
    stats_path: Path | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--samples", type=Path, required=True, help="folder with cxr-<id>/xray.png")
    parser.add_argument("--calibration", type=Path, help="folder with nih-<id>.png")
    parser.add_argument("--ct", type=Path, help="folder with <subject>/ct.nii.gz")
    parser.add_argument("--info", type=Path, help="folder with sources.json (4 chest X-rays)")
    parser.add_argument("--web", type=Path, help="folder with sources.json (the Commons list)")
    parser.add_argument("--test-split", type=Path, help="folder with the 600 test nih-<id>.png")
    parser.add_argument("--manifest", type=Path, help="reference/manifest.json")
    parser.add_argument("--out", type=Path, default=Path("out"))
    args = parser.parse_args(argv)

    record = load_expected(expected_path)
    stats_file = stats_path or default_stats_path()
    if checker is None:
        weights = CxrMultilabelPipeline.weights
        checker = CxrInputChecker(lambda: load_feature_stats_set(stats_file, weights))
    if features_fn is None:
        pipeline = CxrMultilabelPipeline("cpu")
        pipeline.warmup()
        features_fn = pipeline.features
    checker.warmup()
    normalize = normalize or _default_normalize
    rows = build_rows(args, checker, normalize, skimage_images, features_fn)
    test = (
        score_test_split(args.test_split, checker, normalize, features_fn)
        if args.test_split
        else None
    )
    skipped_reasons: dict[str, str] = {}
    for folder in (args.info, args.web):
        skipped_reasons.update(find_web(folder, "chest")[1])
    stats_sha = (
        hashlib.sha256(stats_file.read_bytes()).hexdigest() if stats_file.is_file() else None
    )
    try:
        stats_ids = str(load_feature_stats_set(stats_file).meta.get("ids_sha256"))
    except Exception:  # the checker reports an unusable file as UNAVAILABLE rows
        stats_ids = None
    judgement = judge(
        rows,
        record,
        test,
        skipped_reasons,
        stats_sha256=stats_sha,
        manifest_ids_sha256=_read_json(args.manifest).get("ids_sha256"),
        stats_ids_sha256=stats_ids,
    )
    text = summary(rows, record, judgement, test, args)
    print(text)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "summary.md").write_text(text, encoding="utf-8")
    with (args.out / "scores.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["image", "block", "status", "reasons", "featDist", "featDist2"])
        for r in rows:
            writer.writerow(
                [r.image, r.block, r.status, " ".join(r.reasons), r.feat_dist, r.feat_dist2]
            )
    if not judgement.passed:
        print("calibration: " + "; ".join(judgement.problems), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
