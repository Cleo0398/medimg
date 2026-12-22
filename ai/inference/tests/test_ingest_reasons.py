"""Every refusal of the ingest code names its reason (or is deliberately without one)."""

from __future__ import annotations

import ast
from collections import Counter
from pathlib import Path

from worker.errors import REASON_NUMBERS, UploadReason

INGEST = Path(__file__).resolve().parents[1] / "worker" / "ingest"

# (module, reason) -> number of places that refuse a file with it
REFUSALS = {
    ("archive", "UNREADABLE_FILE"): 3,
    ("archive", "ZIP_NOT_ACCEPTED"): 5,
    ("archive", "SCAN_TOO_LARGE"): 2,
    ("dicom", "NO_IMAGES"): 1,
    ("dicom", "UNSUPPORTED_SCAN"): 2,
    ("dicom", "TOO_FEW_SLICES"): 1,
    ("dicom", "UNREADABLE_FILE"): 2,
    ("image_stack", "UNREADABLE_FILE"): 3,
    ("image_stack", "SCAN_TOO_LARGE"): 2,
    ("image_stack", "SLICES_DIFFER"): 2,
    ("image_stack", "IMAGE_TOO_LARGE"): 1,
    ("image_stack", "TOO_FEW_SLICES"): 1,
    ("nifti", "UNREADABLE_FILE"): 7,
    ("nifti", "UNSUPPORTED_SCAN"): 1,
    ("nifti", "TOO_FEW_SLICES"): 1,
    ("nifti", "SCAN_TOO_LARGE"): 1,
    ("radiograph", "UNREADABLE_FILE"): 3,
    ("radiograph", "NOT_AN_XRAY"): 2,
    ("radiograph", "NO_IMAGES"): 1,
    ("radiograph", "UNSUPPORTED_SCAN"): 1,
    ("radiograph", "IMAGE_TOO_SMALL"): 1,
    ("radiograph", "IMAGE_TOO_LARGE"): 1,
    ("workload", "SCAN_TOO_LARGE"): 1,
    ("workload", "NO_IMAGES"): 1,
    ("workload", "TOO_FEW_SLICES"): 1,
}


def raises() -> list[tuple[str, ast.Raise]]:
    found = []
    for path in sorted(INGEST.glob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Raise):
                found.append((path.stem, node))
    return found


def called(node: ast.Raise) -> str | None:
    """The name of the raised class, with or without a call; None for a bare re-raise."""
    exc = node.exc
    if isinstance(exc, ast.Call):
        exc = exc.func
    return exc.id if isinstance(exc, ast.Name) else None


def test_the_ingest_code_refuses_only_through_rejected_upload():
    names = {called(node) for _, node in raises()}
    assert "BadInputError" not in names
    assert "RejectedUpload" in names


def test_every_refusal_has_a_known_reason_and_exactly_its_numbers():
    for module, node in raises():
        if called(node) != "RejectedUpload":
            continue
        call = node.exc
        assert isinstance(call, ast.Call)
        first = call.args[0]
        assert isinstance(first, ast.Attribute)
        assert isinstance(first.value, ast.Name) and first.value.id == "UploadReason"
        reason = UploadReason[first.attr]
        assert len(call.args) == 2, f"{module}:{node.lineno} needs the sentence as 2nd argument"
        assert tuple(k.arg for k in call.keywords) == REASON_NUMBERS[reason], (
            f"{module}:{node.lineno}"
        )


def test_the_refusals_of_each_module_and_reason():
    counted = Counter(
        (module, UploadReason[node.exc.args[0].attr].value)
        for module, node in raises()
        if called(node) == "RejectedUpload"
    )
    assert dict(counted) == REFUSALS


def test_there_are_forty_seven_places_and_every_code_but_one_is_used():
    assert sum(REFUSALS.values()) == 47
    used = {reason for _, reason in REFUSALS}
    assert used == {r.value for r in UploadReason} - {"WRONG_CONTENT"}  # core's own check


def test_the_places_that_refuse_without_a_reason_are_the_ones_of_the_system():
    other = [
        (module, node.lineno)
        for module, node in raises()
        if called(node) not in (None, "RejectedUpload")
    ]
    assert other == []


def test_a_raise_without_a_call_is_seen_too():
    for source, name in (
        ("raise SomeError", "SomeError"),
        ("raise SomeError('x')", "SomeError"),
        ("raise SomeError from exc", "SomeError"),
        ("raise", None),
    ):
        node = ast.parse(source).body[0]
        assert isinstance(node, ast.Raise)
        assert called(node) == name
