"""Rules of the chest X-ray input check, with synthetic arrays and fake statistics (no torch)."""

from __future__ import annotations

import dataclasses

import numpy as np
import pytest

from worker.pipelines import input_check as ic
from worker.pipelines.imaging import letterbox
from worker.pipelines.input_check import (
    FEAT_DIST_MAX,
    CxrInputChecker,
    InputCheck,
    Stats,
    decide,
    exposure_stats,
)

GOOD = Stats(p01=0.05, p05=0.10, p95=0.80, p99=0.90)  # a plausible chest X-ray exposure
NEAR = FEAT_DIST_MAX / 2  # a distance like the reference images'


def codes(check: InputCheck) -> list[str]:
    return [r.code for r in check.reasons]


def verdict(width: int, height: int, stats: Stats, dist2: float, dist: float = 1.0) -> InputCheck:
    return decide(width, height, stats, dist, dist2)


def square_from_v(v: np.ndarray, size: int = 224):
    """A square the pipeline could have built from a content array `v` in [0, 1]."""
    arr = v.astype(np.float32) * 2048.0 - 1024.0
    return letterbox(arr, size, fill=-1024.0)


def test_the_threshold_is_the_adopted_one():
    assert FEAT_DIST_MAX == 2.5
    assert ic.INPUT_CHECK_VERSION == "1"


# ------------------------------------------------------------------ resolution
def test_resolution_boundary_carries_width_and_height():
    short = verdict(255, 300, GOOD, NEAR)
    assert codes(short) == ["LOW_RESOLUTION"]
    assert (short.reasons[0].width, short.reasons[0].height) == (255, 300)
    assert codes(verdict(256, 300, GOOD, NEAR)) == []
    wide = verdict(300, 255, GOOD, NEAR)
    assert codes(wide) == ["LOW_RESOLUTION"]
    assert (wide.reasons[0].width, wide.reasons[0].height) == (300, 255)


# ------------------------------------------------------------------ exposure
def test_too_dark_boundary():
    assert codes(verdict(512, 512, Stats(0.0, 0.05, 0.249, 0.30), NEAR)) == ["TOO_DARK"]
    assert codes(verdict(512, 512, Stats(0.0, 0.05, 0.251, 0.30), NEAR)) == []


def test_too_bright_boundary():
    assert codes(verdict(512, 512, Stats(0.70, 0.751, 0.95, 0.99), NEAR)) == ["TOO_BRIGHT"]
    assert codes(verdict(512, 512, Stats(0.70, 0.749, 0.95, 0.99), NEAR)) == []


def test_percentiles_land_on_the_value():
    # 101 sorted values 0.00 .. 1.00: the linear percentile q is exactly q / 100
    v = np.linspace(0.0, 1.0, 101).reshape(1, 101)
    s = exposure_stats(v)
    assert (s.p01, s.p05, s.p95, s.p99) == pytest.approx((0.01, 0.05, 0.95, 0.99))


def test_exposure_limits_found_through_the_arrays():
    dark = np.linspace(0.0, 0.249, 101).reshape(1, 101)
    assert exposure_stats(dark).p95 < 0.25
    assert codes(verdict(512, 512, exposure_stats(dark), NEAR)) == ["TOO_DARK"]
    bright = np.linspace(0.751, 1.0, 101).reshape(1, 101)
    assert exposure_stats(bright).p05 > 0.75
    assert "TOO_BRIGHT" in codes(verdict(512, 512, exposure_stats(bright), NEAR))


# ------------------------------------------------------------------ flat image
def test_uniform_grey_is_flat_and_only_that():
    s = exposure_stats(np.full((50, 50), 0.5))
    assert codes(verdict(512, 512, s, 0.0)) == ["NOT_CHEST_XRAY"]


def test_flat_range_boundary():
    assert codes(verdict(512, 512, Stats(0.40, 0.42, 0.52, 0.449), 0.0)) == ["NOT_CHEST_XRAY"]
    assert codes(verdict(512, 512, Stats(0.40, 0.42, 0.52, 0.451), 0.0)) == []


def test_black_image_is_not_xray_and_too_dark():
    s = exposure_stats(np.zeros((50, 50)))
    assert codes(verdict(512, 512, s, 0.0)) == ["NOT_CHEST_XRAY", "TOO_DARK"]


# ------------------------------------------------------------------ feature distance rule
def test_feature_distance_boundary():
    assert codes(verdict(512, 512, GOOD, FEAT_DIST_MAX + 1e-6)) == ["NOT_CHEST_XRAY"]
    assert codes(verdict(512, 512, GOOD, FEAT_DIST_MAX)) == []
    assert codes(verdict(512, 512, GOOD, FEAT_DIST_MAX - 1e-6)) == []


def test_only_the_three_layer_distance_decides():
    # a high final-layer distance alone (V1) is not a reason: V2 is the adopted rule
    assert codes(verdict(512, 512, GOOD, NEAR, dist=FEAT_DIST_MAX * 4)) == []
    assert codes(verdict(512, 512, GOOD, FEAT_DIST_MAX * 2, dist=0.5)) == ["NOT_CHEST_XRAY"]


def test_flat_and_far_give_one_reason():
    flat = Stats(0.5, 0.5, 0.5, 0.5)
    assert codes(verdict(512, 512, flat, FEAT_DIST_MAX * 3)) == ["NOT_CHEST_XRAY"]


def test_reason_order_is_fixed():
    # everything but TOO_BRIGHT (it excludes TOO_DARK)
    dark = Stats(0.0, 0.0, 0.1, 0.1)
    all_dark = verdict(100, 90, dark, FEAT_DIST_MAX * 2)
    assert codes(all_dark) == ["NOT_CHEST_XRAY", "LOW_RESOLUTION", "TOO_DARK"]
    bright = Stats(0.8, 0.8, 0.9, 0.9)
    all_bright = verdict(100, 90, bright, FEAT_DIST_MAX * 2)
    assert codes(all_bright) == ["NOT_CHEST_XRAY", "LOW_RESOLUTION", "TOO_BRIGHT"]


def test_status_follows_reasons():
    ok = verdict(512, 512, GOOD, NEAR)
    assert (ok.status, ok.reasons) == ("OK", ())
    assert verdict(512, 512, GOOD, FEAT_DIST_MAX * 2).status == "WARNING"


# ------------------------------------------------------------------ payload
def test_payload_shape_and_rounding():
    stats = Stats(0.012345, 0.05, 0.83, 0.911111)
    payload = decide(200, 180, stats, 3.123456, 4.987654).to_payload()
    assert payload == {
        "status": "WARNING",
        "reasons": [
            {"code": "NOT_CHEST_XRAY"},
            {"code": "LOW_RESOLUTION", "width": 200, "height": 180},
        ],
        "score": 4.9877,
        "version": "1",
        "signals": {
            "featDist": 3.1235,
            "featDist2": 4.9877,
            "p01": 0.0123,
            "p05": 0.05,
            "p95": 0.83,
            "p99": 0.9111,
            "width": 200,
            "height": 180,
        },
    }


def test_score_is_the_three_layer_distance():
    out = decide(512, 512, GOOD, 1.5, 2.25)
    assert out.score == 2.25
    assert out.signals["featDist"] == 1.5 and out.signals["featDist2"] == 2.25
    assert "aeError" not in out.signals


def test_payload_width_and_height_only_on_low_resolution():
    payload = verdict(200, 180, GOOD, FEAT_DIST_MAX * 2).to_payload()
    by_code = {r["code"]: r for r in payload["reasons"]}
    assert by_code["NOT_CHEST_XRAY"] == {"code": "NOT_CHEST_XRAY"}
    assert by_code["LOW_RESOLUTION"] == {"code": "LOW_RESOLUTION", "width": 200, "height": 180}


def test_ok_payload():
    payload = verdict(512, 512, GOOD, NEAR).to_payload()
    assert payload["status"] == "OK"
    assert payload["reasons"] == []
    assert payload["version"] == ic.INPUT_CHECK_VERSION == "1"


def test_unavailable_payload_has_the_class_name_only():
    payload = InputCheck.unavailable(FileNotFoundError("/secret/path")).to_payload()
    assert payload == {
        "status": "UNAVAILABLE",
        "reasons": [],
        "score": None,
        "version": "1",
        "error": "FileNotFoundError",
    }


# ------------------------------------------------------------------ feature distance
DIM, K = 1024, 64
WEIGHTS = "densenet121-res224-all"


def gaussian_world(seed: int = 0):
    """A seeded 'feature space': 64 strong directions, isotropic noise elsewhere."""
    rng = np.random.default_rng(seed)
    scales = np.concatenate([np.linspace(6, 2, K), np.full(DIM - K, 1.0)])
    basis, _ = np.linalg.qr(rng.normal(size=(DIM, DIM)))

    def sample(n: int) -> np.ndarray:
        return (rng.normal(size=(n, DIM)) * scales) @ basis.T

    return sample, scales, basis


@pytest.fixture(scope="module")
def world():
    sample, scales, basis = gaussian_world()
    meta = {"weights": WEIGHTS, "mirror_revision": "rev", "n_fit": 600, "ids_sha256": "ab"}
    stats = ic.fit_feature_stats(sample(600), k=K, meta=meta)
    return sample, scales, basis, stats


def test_same_distribution_scores_about_one(world):
    sample, _, _, stats = world
    dist = [ic.feature_distance(f, stats) for f in sample(200)]
    assert 0.8 < float(np.mean(dist)) < 1.2


def test_points_far_from_the_reference_score_high(world):
    sample, scales, basis, stats = world
    along = sample(20) + (12 * scales[:K]) @ basis[:, :K].T  # 12 sigma on every strong direction
    assert np.mean([ic.feature_distance(f, stats) for f in along]) >= 3
    residual = sample(20) + 5 * np.ones(DIM - K) @ basis[:, K:].T  # 5 sigma in the residual space
    assert np.mean([ic.feature_distance(f, stats) for f in residual]) >= 3


def test_fit_is_float32_and_shaped(world):
    stats = world[3]
    assert stats.mean.shape == (DIM,) and stats.mean.dtype == np.float32
    assert stats.components.shape == (K, DIM) and stats.components.dtype == np.float32
    assert stats.eigenvalues.shape == (K,)
    assert np.all(np.diff(stats.eigenvalues) <= 0) and stats.residual_var > 0
    assert stats.meta["k"] == K


def good_square_and_box():
    rng = np.random.default_rng(5)
    return square_from_v(np.clip(rng.normal(0.45, 0.2, (300, 300)), 0, 1))


# ------------------------------------------------------------------ three-layer feature set (V2)
LAYER_DIMS = {"final": 1024, "block3": 1024, "block2": 512}


def layer_world(dim: int, seed: int):
    rng = np.random.default_rng(seed)
    scales = np.concatenate([np.linspace(5, 2, K), np.full(dim - K, 1.0)])
    basis, _ = np.linalg.qr(rng.normal(size=(dim, dim)))

    def sample(n: int) -> np.ndarray:
        return (rng.normal(size=(n, dim)) * scales) @ basis.T

    return sample


@pytest.fixture(scope="module")
def layered():
    samplers = {name: layer_world(dim, i) for i, (name, dim) in enumerate(LAYER_DIMS.items())}
    fit = {name: s(500) for name, s in samplers.items()}
    stats = ic.fit_feature_stats_set(fit, k=K, meta={"weights": WEIGHTS, "mirror_revision": "r"})
    return samplers, stats


def taps_of(samplers, n=1, shift=None):
    taps = {name: s(n) for name, s in samplers.items()}
    if shift:
        taps[shift[0]] = taps[shift[0]] * shift[1]
    return taps


def test_v1_is_the_final_layer_distance(layered):
    samplers, stats = layered
    taps = taps_of(samplers)
    single = ic.feature_distance(taps["final"][0], stats.layers["final"])
    assert ic.feature_distance_v1(taps["final"][0], stats) == pytest.approx(single)


def test_v2_is_about_one_for_the_same_distribution(layered):
    samplers, stats = layered
    taps = taps_of(samplers, 100)
    values = [ic.feature_distance_v2({k: v[i] for k, v in taps.items()}, stats) for i in range(100)]
    assert 0.8 < float(np.mean(values)) < 1.3


def test_v2_is_high_when_one_layer_is_far_off(layered):
    samplers, stats = layered
    taps = taps_of(samplers, 20, shift=("block3", 30.0))
    values = [ic.feature_distance_v2({k: v[i] for k, v in taps.items()}, stats) for i in range(20)]
    assert float(np.mean(values)) >= 3


def test_the_medians_are_stored_per_layer(layered):
    stats = layered[1]
    assert set(stats.medians) == set(LAYER_DIMS)
    assert all(0.5 < m < 2 for m in stats.medians.values())


def test_the_set_round_trips_and_is_deterministic(layered, tmp_path):
    samplers, stats = layered
    a, b = tmp_path / "a.npz", tmp_path / "b.npz"
    ic.save_feature_stats_set(stats, a)
    ic.save_feature_stats_set(stats, b)
    assert a.read_bytes() == b.read_bytes()
    loaded = ic.load_feature_stats_set(a, weights=WEIGHTS)
    taps = {k: v[0] for k, v in taps_of(samplers).items()}
    assert ic.feature_distance_v2(taps, loaded) == pytest.approx(
        ic.feature_distance_v2(taps, stats)
    )
    assert loaded.medians == pytest.approx(stats.medians)
    assert loaded.meta["weights"] == WEIGHTS


def test_a_set_of_another_model_or_with_bad_shapes_is_refused(layered, tmp_path):
    import dataclasses

    stats = layered[1]
    wrong_model = dataclasses.replace(stats, meta={**stats.meta, "weights": "other"})
    ic.save_feature_stats_set(wrong_model, tmp_path / "w.npz")
    with pytest.raises(ic.FeatureStatsError, match="weights"):
        ic.load_feature_stats_set(tmp_path / "w.npz", weights=WEIGHTS)
    layers = dict(stats.layers)
    layers["block2"] = dataclasses.replace(layers["block2"], mean=layers["block2"].mean[:-1])
    ic.save_feature_stats_set(dataclasses.replace(stats, layers=layers), tmp_path / "s.npz")
    with pytest.raises(ic.FeatureStatsError, match="shape"):
        ic.load_feature_stats_set(tmp_path / "s.npz", weights=WEIGHTS)
    with pytest.raises(ic.FeatureStatsError):
        ic.load_feature_stats_set(tmp_path / "missing.npz", weights=WEIGHTS)
    pickled = tmp_path / "p.npz"
    np.savez(pickled, meta=np.array([object()], dtype=object))
    with pytest.raises(ic.FeatureStatsError):
        ic.load_feature_stats_set(pickled, weights=WEIGHTS)


# ------------------------------------------------------------------ the checker
def taps_for(samplers, n=1, shift=None):
    return {k: v[0] for k, v in taps_of(samplers, n, shift).items()}


def test_the_checker_reports_both_distances_and_decides_on_the_three_layer_one(layered):
    samplers, stats = layered
    square, box = good_square_and_box()
    taps = taps_for(samplers)
    out = CxrInputChecker(stats).check(square, box, 300, 300, taps)
    assert out.signals["featDist"] == pytest.approx(ic.feature_distance_v1(taps["final"], stats))
    assert out.signals["featDist2"] == pytest.approx(ic.feature_distance_v2(taps, stats))
    assert out.score == pytest.approx(out.signals["featDist2"])
    assert "aeError" not in out.signals
    assert out.status == "OK"


def test_an_image_far_from_the_references_is_not_a_chest_xray(layered):
    samplers, stats = layered
    square, box = good_square_and_box()
    far = taps_for(samplers, shift=("block3", 40.0))
    out = CxrInputChecker(stats).check(square, box, 300, 300, far)
    assert out.signals["featDist2"] > FEAT_DIST_MAX
    assert (out.status, codes(out)) == ("WARNING", ["NOT_CHEST_XRAY"])


def test_features_do_not_change_the_exposure_rules(layered):
    samplers, stats = layered
    dark = np.full((300, 300), 0.1) + np.random.default_rng(6).random((300, 300)) * 0.1
    square, box = square_from_v(dark)
    out = CxrInputChecker(stats).check(square, box, 300, 300, taps_for(samplers))
    assert codes(out) == ["TOO_DARK"]


def test_letterbox_padding_is_excluded(layered):
    rng = np.random.default_rng(1)
    v = np.clip(rng.normal(0.45, 0.2, (224, 448)), 0, 1)  # 2:1 image, padded top and bottom
    square, box = square_from_v(v)
    assert box.content_box != (0, 0, 224, 224)
    x0, y0, x1, y1 = box.content_box
    content = (square[y0:y1, x0:x1] + 1024.0) / 2048.0
    expected = exposure_stats(content)
    padded = exposure_stats((square + 1024.0) / 2048.0)
    assert padded != expected  # the padding would have changed the numbers

    out = CxrInputChecker(layered[1]).check(square, box, 448, 224, taps_for(layered[0]))
    for key in ("p01", "p05", "p95", "p99"):
        assert out.signals[key] == pytest.approx(getattr(expected, key))


def test_same_input_twice_gives_equal_payloads(layered):
    samplers, stats = layered
    square, box = square_from_v(np.random.default_rng(4).random((300, 400)))
    taps = taps_for(samplers)
    checker = CxrInputChecker(stats)
    a = checker.run_safely(square, box, 400, 300, taps).to_payload()
    b = checker.run_safely(square, box, 400, 300, taps).to_payload()
    assert a == b


def test_missing_or_wrong_features_give_unavailable_and_nothing_escapes(layered):
    samplers, stats = layered
    square, box = good_square_and_box()
    checker = CxrInputChecker(stats)
    none = checker.run_safely(square, box, 300, 300, None)
    assert (none.status, none.reasons, none.score, none.error) == (
        "UNAVAILABLE",
        (),
        None,
        "ValueError",
    )
    taps = taps_for(samplers)
    del taps["block2"]
    partial = checker.run_safely(square, box, 300, 300, taps)
    assert (partial.status, partial.error) == ("UNAVAILABLE", "KeyError")
    wrong_kind = checker.run_safely(square, box, 300, 300, np.zeros(1024))
    assert wrong_kind.status == "UNAVAILABLE"


# ------------------------------------------------------------------ the shipped statistics (R1)
def test_unusable_stats_give_unavailable_and_one_warning(caplog, layered):
    def loader():
        raise ic.FeatureStatsError("weights mismatch: file has '/home/someone/x'")

    checker = CxrInputChecker(loader)
    square, box = good_square_and_box()
    taps = taps_for(layered[0])
    with caplog.at_level("WARNING"):
        checker.warmup()
        first = checker.run_safely(square, box, 300, 300, taps)
        second = checker.run_safely(square, box, 300, 300, taps)
    assert first.status == second.status == "UNAVAILABLE"
    assert first.error == "FeatureStatsError"
    warnings = [r for r in caplog.records if r.levelname == "WARNING"]
    assert len(warnings) == 1
    assert "someone" not in warnings[0].getMessage()
    assert "someone" not in str(vars(warnings[0]).get("error", ""))


def test_a_lazy_loader_is_used_once(layered):
    calls = []

    def loader():
        calls.append(1)
        return layered[1]

    checker = CxrInputChecker(loader)
    square, box = good_square_and_box()
    taps = taps_for(layered[0])
    checker.warmup()
    assert checker.check(square, box, 300, 300, taps).status == "OK"
    checker.check(square, box, 300, 300, taps)
    assert len(calls) == 1


def test_stats_fitted_for_other_weights_are_unavailable_with_one_warning(layered, tmp_path, caplog):
    """R1 with a fake file: a model change never gives a silently wrong check."""
    samplers, stats = layered
    path = tmp_path / "stats.npz"
    other = dataclasses.replace(stats, meta={**stats.meta, "weights": "some-other-weights"})
    ic.save_feature_stats_set(other, path)
    checker = ic.default_checker(WEIGHTS, path)
    square, box = good_square_and_box()
    taps = taps_for(samplers)
    with caplog.at_level("WARNING"):
        checker.warmup()
        out = checker.run_safely(square, box, 300, 300, taps)
        again = checker.run_safely(square, box, 300, 300, taps)
    assert out.status == again.status == "UNAVAILABLE"
    assert out.error == "FeatureStatsError"
    assert len([r for r in caplog.records if r.levelname == "WARNING"]) == 1


def test_stats_with_another_k_or_shape_are_unavailable(layered, tmp_path):
    samplers, stats = layered
    square, box = good_square_and_box()
    taps = taps_for(samplers)
    other_k = dataclasses.replace(stats, meta={**stats.meta, "k": 32})
    ic.save_feature_stats_set(other_k, tmp_path / "k.npz")
    assert (
        ic.default_checker(WEIGHTS, tmp_path / "k.npz").run_safely(square, box, 300, 300, taps)
    ).status == "UNAVAILABLE"
    layers = dict(stats.layers)
    layers["final"] = dataclasses.replace(layers["final"], mean=layers["final"].mean[:-1])
    ic.save_feature_stats_set(dataclasses.replace(stats, layers=layers), tmp_path / "s.npz")
    assert (
        ic.default_checker(WEIGHTS, tmp_path / "s.npz").run_safely(square, box, 300, 300, taps)
    ).status == "UNAVAILABLE"
    missing = ic.default_checker(WEIGHTS, tmp_path / "nothing.npz")
    assert missing.run_safely(square, box, 300, 300, taps).error == "FeatureStatsError"


def test_the_committed_statistics_load_for_the_pipeline_weights():
    """The file in the image matches the DenseNet weights name, k and the three layer shapes."""
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    stats = ic.load_feature_stats_set(ic.default_stats_path(), CxrMultilabelPipeline.weights)
    assert {n: len(s.eigenvalues) for n, s in stats.layers.items()} == dict.fromkeys(
        ic.LAYERS, ic.FEATURE_K
    )
    assert {n: s.mean.shape[0] for n, s in stats.layers.items()} == ic.LAYER_DIMS
    assert stats.meta["weights"] == "densenet121-res224-all"
    assert stats.meta["n_fit"] == 1200
    assert all(0.5 < m < 2 for m in stats.medians.values())


def test_the_committed_statistics_are_the_ones_of_the_adopted_run():
    import hashlib

    digest = hashlib.sha256(ic.default_stats_path().read_bytes()).hexdigest()
    assert digest == "5bd5020c6ba314325273f6b6c4da4e95b06b4e0c0a3cf883a5c7be63f60a47d2"


# ---------------------------------------------------------- non-finite numbers, guarded features
def test_nan_features_give_unavailable_not_ok(layered):
    samplers, stats = layered
    square, box = good_square_and_box()
    for name in ("final", "block3", "block2"):
        taps = taps_for(samplers)
        taps[name] = taps[name].copy()
        taps[name][3] = np.nan
        out = CxrInputChecker(stats).run_safely(square, box, 300, 300, taps)
        assert (out.status, out.error) == ("UNAVAILABLE", "ValueError"), name
        assert out.score is None and out.reasons == ()


def test_infinite_features_give_unavailable(layered):
    samplers, stats = layered
    square, box = good_square_and_box()
    taps = taps_for(samplers)
    taps["final"] = taps["final"].copy()
    taps["final"][0] = np.inf
    assert CxrInputChecker(stats).run_safely(square, box, 300, 300, taps).status == "UNAVAILABLE"


def test_no_outcome_with_a_non_finite_number_reaches_the_payload(layered):
    import json

    samplers, stats = layered
    square, box = good_square_and_box()
    taps = taps_for(samplers)
    taps["block2"] = taps["block2"] * np.nan
    payload = CxrInputChecker(stats).run_safely(square, box, 300, 300, taps).to_payload()
    json.dumps(payload, allow_nan=False)  # raises on NaN or Infinity


def test_a_failure_while_building_the_features_is_unavailable(layered):
    square, box = good_square_and_box()

    def broken():
        raise RuntimeError("cannot build the features of /home/someone/x")

    out = CxrInputChecker(layered[1]).run_safely(square, box, 300, 300, broken)
    assert (out.status, out.error) == ("UNAVAILABLE", "RuntimeError")
    assert "someone" not in str(out.to_payload())


def test_features_may_be_given_as_a_function(layered):
    samplers, stats = layered
    square, box = good_square_and_box()
    taps = taps_for(samplers)
    checker = CxrInputChecker(stats)
    assert (
        checker.run_safely(square, box, 300, 300, lambda: taps).to_payload()
        == checker.run_safely(square, box, 300, 300, taps).to_payload()
    )
