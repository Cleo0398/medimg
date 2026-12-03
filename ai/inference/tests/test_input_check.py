"""Rules of the chest X-ray input check, with synthetic arrays and a fake scorer (no torch)."""

from __future__ import annotations

import numpy as np
import pytest

from worker.pipelines import input_check as ic
from worker.pipelines.imaging import letterbox
from worker.pipelines.input_check import (
    AE_ERROR_MAX,
    CxrInputChecker,
    InputCheck,
    Stats,
    decide,
    exposure_stats,
)

GOOD = Stats(p01=0.05, p05=0.10, p95=0.80, p99=0.90)  # a plausible chest X-ray exposure
LOW_AE = AE_ERROR_MAX / 2


def codes(check: InputCheck) -> list[str]:
    return [r.code for r in check.reasons]


class FixedScorer:
    def __init__(self, value: float) -> None:
        self.value = value
        self.warmed = 0
        self.calls = 0

    def warmup(self) -> None:
        self.warmed += 1

    def score(self, square, box) -> float:
        self.calls += 1
        return self.value


class RaisingScorer:
    def warmup(self) -> None:
        raise FileNotFoundError("/home/someone/.torchxrayvision/weights.pt")

    def score(self, square, box) -> float:
        raise FileNotFoundError("/home/someone/.torchxrayvision/weights.pt")


def square_from_v(v: np.ndarray, size: int = 224):
    """A square the pipeline could have built from a content array `v` in [0, 1]."""
    arr = v.astype(np.float32) * 2048.0 - 1024.0
    return letterbox(arr, size, fill=-1024.0)


# ------------------------------------------------------------------ resolution
def test_resolution_boundary_carries_width_and_height():
    short = decide(255, 300, GOOD, LOW_AE)
    assert codes(short) == ["LOW_RESOLUTION"]
    assert (short.reasons[0].width, short.reasons[0].height) == (255, 300)
    assert codes(decide(256, 300, GOOD, LOW_AE)) == []
    wide = decide(300, 255, GOOD, LOW_AE)
    assert codes(wide) == ["LOW_RESOLUTION"]
    assert (wide.reasons[0].width, wide.reasons[0].height) == (300, 255)


# ------------------------------------------------------------------ exposure
def test_too_dark_boundary():
    assert codes(decide(512, 512, Stats(0.0, 0.05, 0.249, 0.30), LOW_AE)) == ["TOO_DARK"]
    assert codes(decide(512, 512, Stats(0.0, 0.05, 0.251, 0.30), LOW_AE)) == []


def test_too_bright_boundary():
    assert codes(decide(512, 512, Stats(0.70, 0.751, 0.95, 0.99), LOW_AE)) == ["TOO_BRIGHT"]
    assert codes(decide(512, 512, Stats(0.70, 0.749, 0.95, 0.99), LOW_AE)) == []


def test_percentiles_land_on_the_value():
    # 101 sorted values 0.00 .. 1.00: the linear percentile q is exactly q / 100
    v = np.linspace(0.0, 1.0, 101).reshape(1, 101)
    s = exposure_stats(v)
    assert (s.p01, s.p05, s.p95, s.p99) == pytest.approx((0.01, 0.05, 0.95, 0.99))


def test_exposure_limits_found_through_the_arrays():
    dark = np.linspace(0.0, 0.249, 101).reshape(1, 101)
    assert exposure_stats(dark).p95 < 0.25
    assert codes(decide(512, 512, exposure_stats(dark), LOW_AE)) == ["TOO_DARK"]
    bright = np.linspace(0.751, 1.0, 101).reshape(1, 101)
    assert exposure_stats(bright).p05 > 0.75
    assert "TOO_BRIGHT" in codes(decide(512, 512, exposure_stats(bright), LOW_AE))


# ------------------------------------------------------------------ flat image
def test_uniform_grey_is_flat_and_only_that():
    s = exposure_stats(np.full((50, 50), 0.5))
    assert codes(decide(512, 512, s, 0.0)) == ["NOT_CHEST_XRAY"]


def test_flat_range_boundary():
    assert codes(decide(512, 512, Stats(0.40, 0.42, 0.52, 0.449), 0.0)) == ["NOT_CHEST_XRAY"]
    assert codes(decide(512, 512, Stats(0.40, 0.42, 0.52, 0.451), 0.0)) == []


def test_black_image_is_not_xray_and_too_dark():
    s = exposure_stats(np.zeros((50, 50)))
    assert codes(decide(512, 512, s, 0.0)) == ["NOT_CHEST_XRAY", "TOO_DARK"]


# ------------------------------------------------------------------ autoencoder error
def test_ae_error_boundary():
    assert codes(decide(512, 512, GOOD, AE_ERROR_MAX + 1e-6)) == ["NOT_CHEST_XRAY"]
    assert codes(decide(512, 512, GOOD, AE_ERROR_MAX)) == []
    assert codes(decide(512, 512, GOOD, AE_ERROR_MAX - 1e-6)) == []


def test_flat_and_high_error_give_one_reason():
    flat = Stats(0.5, 0.5, 0.5, 0.5)
    assert codes(decide(512, 512, flat, AE_ERROR_MAX * 3)) == ["NOT_CHEST_XRAY"]


def test_reason_order_is_fixed():
    # everything but TOO_BRIGHT (it excludes TOO_DARK)
    dark = Stats(0.0, 0.0, 0.1, 0.1)
    all_dark = decide(100, 90, dark, AE_ERROR_MAX * 2)
    assert codes(all_dark) == ["NOT_CHEST_XRAY", "LOW_RESOLUTION", "TOO_DARK"]
    bright = Stats(0.8, 0.8, 0.9, 0.9)
    all_bright = decide(100, 90, bright, AE_ERROR_MAX * 2)
    assert codes(all_bright) == ["NOT_CHEST_XRAY", "LOW_RESOLUTION", "TOO_BRIGHT"]


def test_status_follows_reasons():
    ok = decide(512, 512, GOOD, LOW_AE)
    assert (ok.status, ok.reasons) == ("OK", ())
    assert decide(512, 512, GOOD, AE_ERROR_MAX * 2).status == "WARNING"


# ------------------------------------------------------------------ checker
def test_letterbox_padding_is_excluded():
    rng = np.random.default_rng(1)
    v = np.clip(rng.normal(0.45, 0.2, (224, 448)), 0, 1)  # 2:1 image, padded top and bottom
    square, box = square_from_v(v)
    assert box.content_box != (0, 0, 224, 224)
    x0, y0, x1, y1 = box.content_box
    content = (square[y0:y1, x0:x1] + 1024.0) / 2048.0
    expected = exposure_stats(content)
    padded = exposure_stats((square + 1024.0) / 2048.0)
    assert padded != expected  # the padding would have changed the numbers

    out = CxrInputChecker(FixedScorer(LOW_AE)).check(square, box, 448, 224)
    for key in ("p01", "p05", "p95", "p99"):
        assert out.signals[key] == pytest.approx(getattr(expected, key))


def test_scorer_gets_square_and_box_and_its_value_is_the_score():
    rng = np.random.default_rng(2)
    square, box = square_from_v(np.clip(rng.normal(0.45, 0.2, (300, 300)), 0, 1))
    scorer = FixedScorer(0.01234567)
    out = CxrInputChecker(scorer).check(square, box, 300, 300)
    assert scorer.calls == 1
    assert out.to_payload()["score"] == 0.0123
    assert out.signals["aeError"] == out.score


def test_raising_scorer_gives_unavailable_and_nothing_escapes(caplog):
    square, box = square_from_v(np.random.default_rng(3).random((256, 256)))
    out = CxrInputChecker(RaisingScorer()).run_safely(square, box, 256, 256)
    assert out.status == "UNAVAILABLE"
    assert out.reasons == ()
    assert out.score is None
    assert out.error == "FileNotFoundError"
    assert "someone" not in str(out.to_payload())


def test_warmup_failure_is_logged_once_and_does_not_raise(caplog):
    checker = CxrInputChecker(RaisingScorer())
    with caplog.at_level("WARNING"):
        checker.warmup()
        checker.warmup()
    warnings = [r for r in caplog.records if r.levelname == "WARNING"]
    assert len(warnings) == 1
    assert "someone" not in warnings[0].getMessage()


def test_warmup_calls_the_scorer():
    scorer = FixedScorer(0.0)
    CxrInputChecker(scorer).warmup()
    assert scorer.warmed == 1


# ------------------------------------------------------------------ payload
def test_payload_shape_and_rounding():
    stats = Stats(0.012345, 0.05, 0.83, 0.911111)
    ae = AE_ERROR_MAX + 0.0123456
    payload = decide(200, 180, stats, ae).to_payload()
    rounded = round(ae, 4)
    assert payload == {
        "status": "WARNING",
        "reasons": [
            {"code": "NOT_CHEST_XRAY"},
            {"code": "LOW_RESOLUTION", "width": 200, "height": 180},
        ],
        "score": rounded,
        "version": "1",
        "signals": {
            "aeError": rounded,
            "p01": 0.0123,
            "p05": 0.05,
            "p95": 0.83,
            "p99": 0.9111,
            "width": 200,
            "height": 180,
        },
    }


def test_payload_width_and_height_only_on_low_resolution():
    payload = decide(200, 180, GOOD, AE_ERROR_MAX * 2).to_payload()
    by_code = {r["code"]: r for r in payload["reasons"]}
    assert by_code["NOT_CHEST_XRAY"] == {"code": "NOT_CHEST_XRAY"}
    assert by_code["LOW_RESOLUTION"] == {"code": "LOW_RESOLUTION", "width": 200, "height": 180}


def test_ok_payload():
    payload = decide(512, 512, GOOD, LOW_AE).to_payload()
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


def test_same_input_twice_gives_equal_payloads():
    square, box = square_from_v(np.random.default_rng(4).random((300, 400)))
    checker = CxrInputChecker(FixedScorer(0.02))
    a = checker.run_safely(square, box, 400, 300).to_payload()
    b = checker.run_safely(square, box, 400, 300).to_payload()
    assert a == b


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


def test_saved_file_is_identical_twice_and_round_trips(world, tmp_path):
    stats = world[3]
    a, b = tmp_path / "a.npz", tmp_path / "b.npz"
    ic.save_feature_stats(stats, a)
    ic.save_feature_stats(stats, b)
    assert a.read_bytes() == b.read_bytes()
    loaded = ic.load_feature_stats(a, weights=WEIGHTS)
    assert np.array_equal(loaded.mean, stats.mean)
    assert np.array_equal(loaded.components, stats.components)
    assert np.array_equal(loaded.eigenvalues, stats.eigenvalues)
    assert loaded.residual_var == stats.residual_var
    assert loaded.meta == stats.meta
    probe = world[0](1)[0]
    assert ic.feature_distance(probe, loaded) == pytest.approx(ic.feature_distance(probe, stats))


def test_the_fit_is_deterministic():
    sample, _, _ = gaussian_world(3)
    x = sample(300)
    meta = {"weights": WEIGHTS}
    one = ic.fit_feature_stats(x, k=K, meta=meta)
    two = ic.fit_feature_stats(x.copy(), k=K, meta=meta)
    assert np.array_equal(one.components, two.components)


def test_a_pickled_file_is_refused(tmp_path):
    path = tmp_path / "bad.npz"
    np.savez(path, mean=np.array([object()], dtype=object))
    with pytest.raises(ic.FeatureStatsError):
        ic.load_feature_stats(path, weights=WEIGHTS)


def test_missing_file_is_a_stats_error(tmp_path):
    with pytest.raises(ic.FeatureStatsError):
        ic.load_feature_stats(tmp_path / "none.npz", weights=WEIGHTS)


def rewrite(stats, tmp_path, **changes):
    """Save a copy of `stats` with some fields replaced (to fake a bad file)."""
    import dataclasses

    path = tmp_path / "changed.npz"
    ic.save_feature_stats(dataclasses.replace(stats, **changes), path)
    return path


def test_a_mis_shaped_file_is_refused(world, tmp_path):
    stats = world[3]
    short = rewrite(stats, tmp_path, components=stats.components[:-1])
    with pytest.raises(ic.FeatureStatsError, match="shape"):
        ic.load_feature_stats(short, weights=WEIGHTS)
    narrow = rewrite(stats, tmp_path, mean=stats.mean[:-1])
    with pytest.raises(ic.FeatureStatsError, match="shape"):
        ic.load_feature_stats(narrow, weights=WEIGHTS)


def test_stats_of_another_model_are_refused(world, tmp_path):
    stats = world[3]
    path = rewrite(stats, tmp_path, meta={**stats.meta, "weights": "some-other-weights"})
    with pytest.raises(ic.FeatureStatsError, match="weights"):
        ic.load_feature_stats(path, weights=WEIGHTS)
    other_k = rewrite(stats, tmp_path, meta={**stats.meta, "k": 32})
    with pytest.raises(ic.FeatureStatsError, match="k"):
        ic.load_feature_stats(other_k, weights=WEIGHTS)


def good_square_and_box():
    rng = np.random.default_rng(5)
    return square_from_v(np.clip(rng.normal(0.45, 0.2, (300, 300)), 0, 1))


def test_feat_dist_is_a_signal_only_with_features_and_stats(world):
    stats = world[3]
    square, box = good_square_and_box()
    feats = world[0](1)[0]
    scorer = FixedScorer(LOW_AE)
    both = CxrInputChecker(scorer, feature_stats=stats).check(square, box, 300, 300, feats)
    assert both.signals["featDist"] == pytest.approx(ic.feature_distance(feats, stats))
    no_features = CxrInputChecker(scorer, feature_stats=stats).check(square, box, 300, 300)
    no_stats = CxrInputChecker(scorer).check(square, box, 300, 300, feats)
    assert "featDist" not in no_features.signals and "featDist" not in no_stats.signals


def test_the_decision_ignores_the_feature_distance(world):
    stats = world[3]
    square, box = good_square_and_box()
    far = world[0](1)[0] * 50  # a huge distance, still no reason in this task
    with_feat = CxrInputChecker(FixedScorer(LOW_AE), feature_stats=stats)
    plain = CxrInputChecker(FixedScorer(LOW_AE))
    a = with_feat.check(square, box, 300, 300, far)
    b = plain.check(square, box, 300, 300)
    assert (a.status, a.reasons, a.score) == (b.status, b.reasons, b.score)


def test_unusable_stats_give_unavailable_and_one_warning(tmp_path, caplog):
    def loader():
        raise ic.FeatureStatsError("weights mismatch: file has 'x'")

    checker = CxrInputChecker(FixedScorer(LOW_AE), feature_stats=loader)
    square, box = good_square_and_box()
    feats = np.zeros(DIM, dtype=np.float32)
    with caplog.at_level("WARNING"):
        checker.warmup()
        first = checker.run_safely(square, box, 300, 300, feats)
        second = checker.run_safely(square, box, 300, 300, feats)
    assert first.status == second.status == "UNAVAILABLE"
    assert first.error == "FeatureStatsError"
    assert len([r for r in caplog.records if r.levelname == "WARNING"]) == 1


def test_a_lazy_loader_is_used_once(world):
    calls = []

    def loader():
        calls.append(1)
        return world[3]

    checker = CxrInputChecker(FixedScorer(LOW_AE), feature_stats=loader)
    square, box = good_square_and_box()
    feats = world[0](1)[0]
    checker.warmup()
    checker.check(square, box, 300, 300, feats)
    checker.check(square, box, 300, 300, feats)
    assert len(calls) == 1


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


def test_the_checker_reports_both_distances_without_the_autoencoder(layered):
    samplers, stats = layered
    square, box = good_square_and_box()
    taps = {k: v[0] for k, v in taps_of(samplers).items()}
    out = CxrInputChecker(None, feature_stats=stats).check(square, box, 300, 300, taps)
    assert out.signals["featDist"] == pytest.approx(ic.feature_distance_v1(taps["final"], stats))
    assert out.signals["featDist2"] == pytest.approx(ic.feature_distance_v2(taps, stats))
    assert "aeError" not in out.signals
    assert out.status == "OK"  # report-only: the distances change nothing


def test_a_set_with_features_of_the_wrong_kind_is_unavailable(layered):
    square, box = good_square_and_box()
    out = CxrInputChecker(None, feature_stats=layered[1]).run_safely(
        square, box, 300, 300, np.zeros(1024)
    )
    assert out.status == "UNAVAILABLE"
