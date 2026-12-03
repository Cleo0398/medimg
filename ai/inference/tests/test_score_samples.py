"""Pure parts of scripts/score_samples.py (no torch, no weights)."""

from __future__ import annotations

import json

import numpy as np
import pytest

from scripts import score_samples
from scripts.score_samples import (
    SampleError,
    decide,
    expected_labels,
    heat_peak,
    input_check_cell,
    input_check_failed,
    main,
    read_nih_label,
    table_header,
    table_row,
    top_findings,
)
from worker.pipelines.base import Finding, PipelineOutput
from worker.pipelines.input_check import InputCheck, Stats
from worker.pipelines.input_check import decide as check_decide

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


# ------------------------------------------------------------------ the input check column
GOOD = Stats(p01=0.05, p05=0.10, p95=0.80, p99=0.90)
OK_CHECK = check_decide(512, 512, GOOD, 1.0, 1.09)
WARNED = check_decide(512, 512, GOOD, 3.0, 3.2)


def test_the_row_shows_the_outcome_reasons_and_score():
    assert input_check_cell(OK_CHECK) == "OK (1.09)"
    assert input_check_cell(WARNED) == "WARNING NOT_CHEST_XRAY (3.20)"
    assert input_check_cell(InputCheck.unavailable(OSError("/secret"))) == "UNAVAILABLE (OSError)"
    assert input_check_cell(None) == "none"
    verdict = decide([], FINDINGS, 0.5)
    row = table_row("id1", "No Finding", [], verdict, FINDINGS, {}, WARNED)
    assert row.endswith("| WARNING NOT_CHEST_XRAY (3.20) |")
    assert row.count("|") == table_header(0.5)[3].count("|")


def test_anything_but_ok_fails():
    assert not input_check_failed(OK_CHECK)
    assert input_check_failed(WARNED)
    assert input_check_failed(InputCheck.unavailable(OSError()))
    assert input_check_failed(None)


class FixedPipeline:
    def __init__(self, check):
        self.check = check

    def run(self, data, params, progress):
        return PipelineOutput("v", FINDINGS, {}, input_check=self.check)


def run_main(tmp_path, monkeypatch, capsys, check):
    import worker.pipelines.cxr_multilabel as module

    folder = tmp_path / "cxr-00000045_000"
    folder.mkdir()
    (folder / "xray.png").write_bytes(b"png")
    (folder / "meta.json").write_text(
        json.dumps({"image_id": "00000045_000", "label": "No Finding"}), encoding="utf-8"
    )
    monkeypatch.setattr(module, "CxrMultilabelPipeline", lambda: FixedPipeline(check))
    code = score_samples.main([str(folder / "xray.png"), "--out", str(tmp_path / "out")])
    return code, capsys.readouterr()


def test_a_warned_sample_makes_the_run_fail_and_names_it(tmp_path, monkeypatch, capsys):
    code, out = run_main(tmp_path, monkeypatch, capsys, WARNED)
    assert code == 1
    assert "00000045_000" in out.err and "WARNING NOT_CHEST_XRAY" in out.err
    assert "Input check" in out.out


def test_an_ok_sample_passes(tmp_path, monkeypatch, capsys):
    code, out = run_main(tmp_path, monkeypatch, capsys, OK_CHECK)
    assert code == 0
    assert "OK (1.09)" in out.out
