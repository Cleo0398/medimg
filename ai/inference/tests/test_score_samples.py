"""Pure parts of scripts/score_samples.py (no torch, no weights)."""

from __future__ import annotations

import json

import numpy as np
import pytest

from scripts.score_samples import (
    SampleError,
    decide,
    expected_labels,
    heat_peak,
    main,
    read_nih_label,
    top_findings,
)
from worker.pipelines.base import Finding

FINDINGS = [
    Finding("Cardiomegaly", 0.91),
    Finding("Effusion", 0.49),
    Finding("Mass", 0.50),
    Finding("Nodule", 0.10),
]


def test_expected_labels_maps_nih_to_model_names():
    assert expected_labels("Cardiomegaly") == ["Cardiomegaly"]
    assert expected_labels("Effusion|Mass") == ["Effusion", "Mass"]
    assert expected_labels("No Finding") == []


def test_expected_labels_rejects_unknown_label():
    with pytest.raises(SampleError):
        expected_labels("Moon")
    with pytest.raises(SampleError):
        expected_labels("")


def test_decide_passes_when_expected_label_is_above_threshold():
    verdict = decide(["Cardiomegaly"], FINDINGS, 0.5)
    assert verdict.ok
    assert verdict.matched == [("Cardiomegaly", 0.91)]


def test_decide_threshold_is_inclusive_like_the_pipeline():
    assert decide(["Mass"], FINDINGS, 0.5).ok


def test_decide_fails_below_threshold_or_unscored():
    verdict = decide(["Effusion", "Hernia"], FINDINGS, 0.5)
    assert not verdict.ok
    assert verdict.missed == [("Effusion", 0.49), ("Hernia", None)]


def test_decide_one_of_several_is_enough():
    assert decide(["Effusion", "Cardiomegaly"], FINDINGS, 0.5).ok


def test_decide_no_finding_always_passes():
    assert decide([], FINDINGS, 0.99).ok


def test_top_findings_sorted_and_limited():
    assert top_findings(FINDINGS, 2) == [("Cardiomegaly", 0.91), ("Mass", 0.50)]


def test_heat_peak_locates_hot_area():
    alpha = np.zeros((100, 200), dtype=np.uint8)
    alpha[10:20, 150:170] = 150
    alpha[60:70, 20:30] = 40  # cooler, below 80 % of the max
    x, y = heat_peak(alpha)
    assert x == pytest.approx(0.80, abs=0.01)
    assert y == pytest.approx(0.15, abs=0.01)


def test_heat_peak_empty_is_none():
    assert heat_peak(np.zeros((4, 4), dtype=np.uint8)) is None


def test_read_nih_label(tmp_path):
    (tmp_path / "meta.json").write_text(
        json.dumps({"image_id": "00000045_000", "label": "Cardiomegaly"}), encoding="utf-8"
    )
    assert read_nih_label(tmp_path / "xray.png") == ("00000045_000", "Cardiomegaly")
    with pytest.raises(SampleError):
        read_nih_label(tmp_path / "missing" / "xray.png")


def test_main_reports_missing_meta_with_exit_2(tmp_path, capsys):
    png = tmp_path / "xray.png"
    png.write_bytes(b"x")
    assert main([str(png), "--out", str(tmp_path / "out")]) == 2
    assert "meta.json" in capsys.readouterr().err
