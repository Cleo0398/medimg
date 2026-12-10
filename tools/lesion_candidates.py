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

import csv
import io
from dataclasses import dataclass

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
