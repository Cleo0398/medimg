#!/usr/bin/env python3
"""Find chest X-rays with a focal lesion that NIH marked with a box, and fetch them for scoring.

NIH published a box for 984 findings of ChestX-ray14 (BBox_List_2017.csv). This script reads that
list and the label file from the pinned mirror (both checked against a SHA-256), keeps the images
that qualify, and extracts their PNG files so the worker's scoring script can check whether the
model's heatmap peak falls inside NIH's box.

A search round looks for one label:

    round 1: Mass        round 2: Nodule

A candidate has that label alone, a PA view, a patient aged 18 or more, and exactly one box of the
label. More than 20 candidates is an error, never a silent cut. A candidate whose patient would
change the input check's reference images is blocked (it is listed and not fetched).

    python tools/lesion_candidates.py --round 1 --dest <dir>
    python tools/lesion_candidates.py --round-file <file> --dest <dir>

The round file holds one line with 1 or 2. Blank lines and lines that start with # are ignored.
Images are written to <dir>/cxr-<id>/xray.png with a meta.json, and <dir>/fetched.md lists them.
Nothing is committed: the images are only scored. Standard library only (Python 3.12+).
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import sys
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

import fetch_samples as fs

LESION_LABELS = ("Mass", "Nodule")  # round n looks for LESION_LABELS[n - 1]
MAX_CANDIDATES = 20
MIN_AGE = 18
VIEW = "PA"

# NIH's box list, from the same mirror and revision as the images. The file is 92,416 bytes.
BBOX_CSV_URL = f"{fs.XRAY_REPO_URL}/resolve/{fs.XRAY_REVISION}/data/BBox_List_2017.csv"
BBOX_CSV_SHA256 = "0bbfea9d4c4e9771481b3023b1bc9f0df9dea924453b12986beb29b0c4d0c95b"


class SearchError(Exception):
    """The search cannot go on: a bad round, a bad file, too many candidates."""


@dataclass(frozen=True)
class Box:
    """One NIH box, in pixels of the 1024 x 1024 image."""

    image_id: str
    label: str
    x: float
    y: float
    w: float
    h: float


@dataclass(frozen=True)
class Entry:
    """One row of NIH's label file."""

    image_id: str
    findings: tuple[str, ...]
    age: int
    sex: str
    view: str
    patient: int


@dataclass(frozen=True)
class Candidate:
    image_id: str
    label: str
    age: int
    sex: str
    view: str
    patient: int
    box: tuple[float, float, float, float]


def parse_boxes(text: str) -> list[Box]:
    """The box list. Its header is `Image Index,Finding Label,Bbox [x,y,w,h],,,`, so the box is
    split over four columns, and each row ends with empty cells."""
    boxes: list[Box] = []
    for row in csv.reader(io.StringIO(text)):
        if not row or not row[0].strip() or row[0].strip() == "Image Index":
            continue
        name = row[0].strip().removesuffix(".png")
        try:
            x, y, w, h = (float(cell) for cell in row[2:6])
        except ValueError as exc:
            raise SearchError(f"{name}: the box is not four numbers") from exc
        boxes.append(Box(name, row[1].strip(), x, y, w, h))
    return boxes


def parse_entries(text: str) -> dict[str, Entry]:
    """The label file by image id."""
    entries: dict[str, Entry] = {}
    for row in csv.DictReader(io.StringIO(text)):
        name = row["Image Index"].removesuffix(".png")
        entries[name] = Entry(
            image_id=name,
            findings=tuple(row["Finding Labels"].split("|")),
            age=int(row["Patient Age"]),
            sex=row["Patient Gender"],
            view=row["View Position"],
            patient=int(row["Patient ID"]),
        )
    return entries


def round_label(round_no: int) -> str:
    if round_no not in (1, 2):
        raise SearchError(f"round {round_no} does not exist: use 1 (Mass) or 2 (Nodule)")
    return LESION_LABELS[round_no - 1]


def candidates(boxes: list[Box], entries: dict[str, Entry], round_no: int) -> list[Candidate]:
    """The images of the round's label, sorted by id, or SearchError when there are too many."""
    label = round_label(round_no)
    of_label = [b for b in boxes if b.label == label]
    found: list[Candidate] = []
    for box in of_label:
        entry = entries.get(box.image_id)
        if (
            entry is None
            or entry.findings != (label,)
            or entry.view != VIEW
            or entry.age < MIN_AGE
            or sum(b.image_id == box.image_id for b in of_label) != 1
        ):
            continue
        found.append(
            Candidate(
                box.image_id,
                label,
                entry.age,
                entry.sex,
                entry.view,
                entry.patient,
                (box.x, box.y, box.w, box.h),
            )
        )
    found.sort(key=lambda c: c.image_id)
    if len(found) > MAX_CANDIDATES:
        raise SearchError(
            f"{len(found)} candidates for {label}, at most {MAX_CANDIDATES} are allowed"
        )
    return found


def read_round(text: str) -> int:
    """The round number from a round file: one line, 1 or 2; blank and # lines are ignored."""
    lines = [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    if len(lines) != 1 or lines[0] not in ("1", "2"):
        raise SearchError("the round file must hold one line with 1 or 2 (lines with # are notes)")
    return int(lines[0])


@dataclass(frozen=True)
class Located:
    """A candidate with the archive that holds its image (None: not in the mirror)."""

    candidate: Candidate
    archive: str | None
    member: str | None = None

    @property
    def status(self) -> str:
        return "in the mirror" if self.archive else "not in the mirror"


def locate(found: list[Candidate], listings: Mapping[str, Iterable[str]]) -> list[Located]:
    """The archive of each candidate, found by file name whatever the folder. `listings` maps an
    archive name to its member names."""
    by_file: dict[str, tuple[str, str]] = {}
    for archive in sorted(listings):
        for member in listings[archive]:
            by_file.setdefault(member.rsplit("/", 1)[-1], (archive, member))
    located: list[Located] = []
    for item in found:
        hit = by_file.get(f"{item.image_id}.png")
        located.append(Located(item, *hit) if hit else Located(item, None))
    return located


def reference_blocked(
    item: Candidate,
    csv_text: str,
    names_1: set[str],
    names_2: set[str],
    exclude: set[int],
    select: Callable[..., tuple[list[str], list[str], list[str]]] = fs.select_reference_sets,
) -> bool:
    """True when leaving the candidate's patient out of the input check's reference images would
    change them. The sets are compared, as the selection is positional, not by membership."""
    caps = {
        "fit_cap": fs.REFERENCE_FIT,
        "held_out_cap": fs.REFERENCE_HELD_OUT,
        "extra_fit": fs.REFERENCE_EXTRA_FIT,
        "threshold_cap": fs.REFERENCE_THRESHOLD,
        "test_cap": fs.REFERENCE_TEST,
    }
    without = select(csv_text, names_1, names_2, set(exclude), **caps)
    with_patient = select(csv_text, names_1, names_2, {*exclude, item.patient}, **caps)
    return without != with_patient


def candidate_meta(item: Candidate, png: bytes, archive: str) -> dict[str, object]:
    return {
        "image_id": item.image_id,
        "label": item.label,
        "finding": item.label.lower(),
        "age": item.age,
        "sex": item.sex,
        "view": item.view,
        "archive": archive,
        "box": list(item.box),
        "sha256": hashlib.sha256(png).hexdigest(),
        "size": len(png),
    }


def write_candidate(dest: Path, item: Candidate, png: bytes, archive: str) -> Path:
    """Write `dest/cxr-<id>/xray.png` and `meta.json` through `.part` files; an error leaves
    neither of them. Returns the folder."""
    folder = dest / f"cxr-{item.image_id}"
    folder.mkdir(parents=True, exist_ok=True)
    meta = json.dumps(candidate_meta(item, png, archive), indent=2, sort_keys=True) + "\n"
    targets = {folder / "xray.png": png, folder / "meta.json": meta.encode("utf-8")}
    try:
        for path, data in targets.items():
            path.with_name(path.name + ".part").write_bytes(data)
        for path in targets:
            path.with_name(path.name + ".part").replace(path)
    except BaseException:
        for path in targets:
            path.unlink(missing_ok=True)
            path.with_name(path.name + ".part").unlink(missing_ok=True)
        raise
    return folder


def _box_csv(folder: Path, fetch: Callable[..., bytes]) -> str:
    """NIH's box list, checked against its pinned SHA-256 (kept next to the images)."""
    path = folder / "BBox_List_2017.csv"
    if path.is_file() and fs.sha256_file(path) == BBOX_CSV_SHA256:
        return path.read_text(encoding="utf-8")
    data = fetch(BBOX_CSV_URL, user_agent=fs.USER_AGENT)
    actual = hashlib.sha256(data).hexdigest()
    if actual != BBOX_CSV_SHA256:
        raise fs.XrayFetchError(f"{BBOX_CSV_URL}: checksum is {actual}, pinned {BBOX_CSV_SHA256}")
    folder.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".part")
    try:
        partial.write_bytes(data)
        partial.replace(path)
    finally:
        partial.unlink(missing_ok=True)
    return data.decode("utf-8")


def fetched_table(round_no: int, rows: list[tuple[Located, str, bytes | None]]) -> str:
    """What the run did with each candidate: (candidate, status, image bytes or None)."""
    lines = [
        f"Round {round_no}: {round_label(round_no)}, {len(rows)} candidates",
        "",
        "| Image | Archive | Status | Size | SHA-256 |",
        "| --- | --- | --- | --- | --- |",
    ]
    for located, status, png in rows:
        size = str(len(png)) if png is not None else "-"
        digest = hashlib.sha256(png).hexdigest() if png is not None else "-"
        archive = located.archive or "-"
        lines.append(f"| {located.candidate.image_id} | {archive} | {status} | {size} | {digest} |")
    return "\n".join([*lines, ""])


def run(
    round_no: int,
    dest: Path,
    open_source: fs.OpenSource,
    fetch: Callable[..., bytes],
) -> list[tuple[Located, str, bytes | None]]:
    lists = dest / "lists"
    boxes = parse_boxes(_box_csv(lists, fetch))
    label_text = fs._reference_csv(lists, fetch)
    entries = parse_entries(label_text)
    found = candidates(boxes, entries, round_no)
    print(f"round {round_no} ({round_label(round_no)}): {len(found)} candidates")

    sources: dict[str, fs.RangeSource] = {}
    members: dict[str, dict[str, fs.ZipEntry]] = {}
    for name, expected in fs.XRAY_ARCHIVES.items():
        url = fs.archive_url(name)
        source = open_source(url)
        if source.size != expected:
            raise fs.XrayFetchError(
                f"the pinned revision is no longer served ({url} is {source.size} bytes, "
                f"expected {expected})"
            )
        print(f"reading the central directory of {url}")
        sources[name] = source
        members[name] = {e.name: e for e in fs.read_entries(source)}

    located = locate(found, members)
    names_1 = {m.rsplit("/", 1)[-1] for m in members["images_001"]}
    names_2 = {m.rsplit("/", 1)[-1] for m in members["images_002"]}
    exclude = {int(s.image_id[:8]) for s in (*fs.XRAY_SAMPLES, *fs.XRAY_CALIBRATION)}
    rows: list[tuple[Located, str, bytes | None]] = []
    for item in located:
        if item.archive is None or item.member is None:
            rows.append((item, item.status, None))
        elif reference_blocked(item.candidate, label_text, names_1, names_2, exclude):
            rows.append((item, "blocked", None))
        else:
            png = fs.read_member(sources[item.archive], members[item.archive][item.member])
            write_candidate(dest, item.candidate, png, item.archive)
            print(f"{item.candidate.image_id}: fetched {len(png)} bytes from {item.archive}")
            rows.append((item, "fetched", png))
    dest.mkdir(parents=True, exist_ok=True)
    (dest / "fetched.md").write_text(fetched_table(round_no, rows), encoding="utf-8")
    return rows


def main(
    argv: list[str] | None = None,
    open_source: fs.OpenSource = fs.HttpRangeSource,
    fetch_bytes: Callable[..., bytes] = fs.fetch_bytes,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument("--round", type=int, choices=(1, 2), help="1 looks for Mass, 2 for Nodule")
    which.add_argument(
        "--round-file",
        type=Path,
        help="a file with one line, 1 or 2 (blank lines and lines starting with # are ignored)",
    )
    parser.add_argument("--dest", type=Path, required=True, help="where cxr-<id>/ folders go")
    args = parser.parse_args(argv)
    try:
        round_no = args.round or read_round(args.round_file.read_text(encoding="utf-8"))
        run(round_no, args.dest, open_source, fetch_bytes)
    except (OSError, fs.ZipFormatError, fs.XrayFetchError, fs.DownloadError, SearchError) as exc:
        print(f"error: lesion candidates: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
