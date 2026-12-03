"""The reference-statistics fit script, with fake features and a fake scorer (no torch)."""

from __future__ import annotations

import csv
import json
from pathlib import Path

import numpy as np

from scripts import fit_cxr_feature_stats as fit
from scripts import synthetic_inputs as si
from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
from worker.pipelines.input_check import load_feature_stats


def fake_normalize(pixels, maxval):
    return (2.0 * (pixels / maxval) - 1.0) * 1024.0


def fake_features(square):
    seed = int(abs(float(square.sum()))) % (2**32)
    return np.random.default_rng(seed).normal(size=1024).astype(np.float32)


class FakeScorer:
    def warmup(self):
        pass

    def score(self, square, box):
        return 0.02 + (abs(float(square.sum())) % 1000) / 1e5


def make_folder(folder: Path, ids: list[str], first_seed: int) -> None:
    folder.mkdir(parents=True)
    for offset, image_id in enumerate(ids):
        (folder / f"nih-{image_id}.png").write_bytes(si.noise_png(256, seed=first_seed + offset))


def run(tmp_path: Path, out: str = "out") -> Path:
    make = not (tmp_path / "fit").exists()
    if make:
        make_folder(tmp_path / "fit", [f"{i:08d}_000" for i in range(1, 21)], 100)
        make_folder(tmp_path / "held", [f"{i:08d}_000" for i in range(101, 111)], 500)
        (tmp_path / "manifest.json").write_text(
            json.dumps({"revision": "rev123", "ids_sha256": "ab" * 32}), encoding="utf-8"
        )
    code = fit.main(
        [
            "--fit", str(tmp_path / "fit"),
            "--held-out", str(tmp_path / "held"),
            "--out", str(tmp_path / out),
            "--manifest", str(tmp_path / "manifest.json"),
            "--k", "8",
        ],
        features_fn=fake_features,
        scorer=FakeScorer(),
        normalize=fake_normalize,
    )  # fmt: skip
    assert code == 0
    return tmp_path / out


def test_the_fit_writes_stats_scores_and_a_report(tmp_path: Path):
    out = run(tmp_path)
    stats = load_feature_stats(
        out / "cxr_feature_stats.npz", weights=CxrMultilabelPipeline.weights, k=8
    )
    assert stats.meta["weights"] == "densenet121-res224-all"
    assert stats.meta["n_fit"] == 20 and stats.meta["mirror_revision"] == "rev123"
    assert stats.meta["ids_sha256"] == "ab" * 32
    with (out / "held_out_scores.csv").open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    assert [r["id"] for r in rows][:2] == ["00000101_000", "00000102_000"]
    assert len(rows) == 10 and all(float(r["featDist"]) > 0 for r in rows)
    report = (out / "fit.md").read_text(encoding="utf-8")
    for needle in ("20", "10", "k = 8", "FEAT_DIST_MAX", "AE_ERROR_MAX", "p99", "explained"):
        assert needle in report


def test_the_thresholds_in_the_report_follow_the_held_out_scores(tmp_path: Path):
    out = run(tmp_path)
    rows = list(csv.DictReader((out / "held_out_scores.csv").open(encoding="utf-8")))
    from scripts.calibrate_input_check import ceil_to, percentile

    feat = ceil_to(percentile([float(r["featDist"]) for r in rows], 99), 2)
    ae = ceil_to(percentile([float(r["aeError"]) for r in rows], 99), 3)
    report = (out / "fit.md").read_text(encoding="utf-8")
    assert f"FEAT_DIST_MAX = {feat}" in report
    assert f"AE_ERROR_MAX = {ae}" in report


def test_the_same_inputs_give_the_same_file(tmp_path: Path):
    first = run(tmp_path, "one")
    second = run(tmp_path, "two")
    assert (first / "cxr_feature_stats.npz").read_bytes() == (
        second / "cxr_feature_stats.npz"
    ).read_bytes()
    assert (first / "held_out_scores.csv").read_text() == (
        second / "held_out_scores.csv"
    ).read_text()
