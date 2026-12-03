"""The reference-statistics fit script, with fake features (no torch)."""

from __future__ import annotations

import csv
import json
from pathlib import Path

import numpy as np

from scripts import fit_cxr_feature_stats as fit
from scripts import synthetic_inputs as si
from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
from worker.pipelines.input_check import (
    feature_distance_v1,
    feature_distance_v2,
    load_feature_stats_set,
)


def fake_normalize(pixels, maxval):
    return (2.0 * (pixels / maxval) - 1.0) * 1024.0


def fake_taps(square):
    seed = int(abs(float(square.sum()))) % (2**32)
    rng = np.random.default_rng(seed)
    return {
        "final": rng.normal(size=1024),
        "block3": rng.normal(size=1024),
        "block2": rng.normal(size=512),
    }


def make_folder(folder: Path, ids: list[str], first_seed: int) -> None:
    folder.mkdir(parents=True)
    for offset, image_id in enumerate(ids):
        (folder / f"nih-{image_id}.png").write_bytes(si.noise_png(256, seed=first_seed + offset))


def run(tmp_path: Path, out: str = "out") -> Path:
    if not (tmp_path / "fit").exists():
        make_folder(tmp_path / "fit", [f"{i:08d}_000" for i in range(1, 21)], 100)
        make_folder(tmp_path / "thr", [f"{i:08d}_000" for i in range(101, 131)], 500)
        make_folder(tmp_path / "test", [f"{i:08d}_000" for i in range(201, 231)], 900)
        sample = tmp_path / "samples" / "cxr-00000025_000"
        sample.mkdir(parents=True)
        (sample / "xray.png").write_bytes(si.noise_png(256, seed=7))
        (tmp_path / "manifest.json").write_text(
            json.dumps({"revision": "rev123", "ids_sha256": "ab" * 32}), encoding="utf-8"
        )
    code = fit.main(
        [
            "--fit", str(tmp_path / "fit"),
            "--threshold-split", str(tmp_path / "thr"),
            "--test-split", str(tmp_path / "test"),
            "--samples", str(tmp_path / "samples"),
            "--out", str(tmp_path / out),
            "--manifest", str(tmp_path / "manifest.json"),
            "--k", "8",
        ],
        features_fn=fake_taps,
        normalize=fake_normalize,
    )  # fmt: skip
    assert code == 0
    return tmp_path / out


def test_the_fit_writes_stats_scores_and_a_report(tmp_path: Path):
    out = run(tmp_path)
    stats = load_feature_stats_set(
        out / "cxr_feature_stats.npz", weights=CxrMultilabelPipeline.weights, k=8
    )
    assert stats.meta["weights"] == "densenet121-res224-all"
    assert stats.meta["n_fit"] == 20 and stats.meta["mirror_revision"] == "rev123"
    with (out / "reference_scores.csv").open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    assert [r["split"] for r in rows].count("threshold") == 30
    assert [r["split"] for r in rows].count("test") == 30
    first = rows[0]
    assert first["id"] == "00000101_000" and float(first["featDist"]) > 0
    assert float(first["featDist2"]) > 0
    report = (out / "fit.md").read_text(encoding="utf-8")
    for needle in ("20", "30", "k = 8", "p99.5", "threshold split", "test split", "explained"):
        assert needle in report


def test_the_thresholds_and_false_warnings_follow_the_scores(tmp_path: Path):
    from scripts.calibrate_input_check import ceil_to, percentile, read_reference_scores

    out = run(tmp_path)
    ref = read_reference_scores(out / "reference_scores.csv")
    feat = ceil_to(percentile([r.feat for r in ref if r.split == "threshold"], 99.5), 2)
    feat2 = ceil_to(percentile([r.feat2 for r in ref if r.split == "threshold"], 99.5), 2)
    over = sum(r.feat > feat for r in ref if r.split == "test")
    report = (out / "fit.md").read_text(encoding="utf-8")
    assert f"V1 threshold {feat}" in report and f"V2 threshold {feat2}" in report
    assert f"test-split false warnings: V1 {over} of 30" in report


def test_the_samples_percentile_is_reported_for_each_variant(tmp_path: Path):
    out = run(tmp_path)
    report = (out / "fit.md").read_text(encoding="utf-8")
    assert "00000025_000" in report
    assert "percentile on the threshold split" in report
    assert "V1" in report and "V2" in report


def test_the_scores_use_the_stored_statistics(tmp_path: Path):
    out = run(tmp_path)
    stats = load_feature_stats_set(
        out / "cxr_feature_stats.npz", weights="densenet121-res224-all", k=8
    )
    path = tmp_path / "thr" / "nih-00000101_000.png"
    square = fit.preprocess(path.read_bytes(), fake_normalize)[0]
    taps = fake_taps(square)
    rows = list(csv.DictReader((out / "reference_scores.csv").open(encoding="utf-8")))
    assert float(rows[0]["featDist"]) == round(feature_distance_v1(taps["final"], stats), 6)
    assert float(rows[0]["featDist2"]) == round(feature_distance_v2(taps, stats), 6)


def test_the_same_inputs_give_the_same_files(tmp_path: Path):
    first = run(tmp_path, "one")
    second = run(tmp_path, "two")
    for name in ("cxr_feature_stats.npz", "reference_scores.csv", "fit.md"):
        assert (first / name).read_bytes() == (second / name).read_bytes(), name


def test_an_empty_folder_is_an_error(tmp_path: Path, capsys):
    (tmp_path / "e").mkdir()
    code = fit.main(
        ["--fit", str(tmp_path / "e"), "--threshold-split", str(tmp_path / "e"),
         "--test-split", str(tmp_path / "e"), "--out", str(tmp_path / "o")],
        features_fn=fake_taps,
        normalize=fake_normalize,
    )  # fmt: skip
    assert code == 1
    assert "must" in capsys.readouterr().err
