"""The chest X-ray input check with the real model and the shipped statistics (CI only).

Run: pytest -m input_check -s tests/test_input_check_real.py

Proves, with the DenseNet weights baked into the image:
- images that are not chest X-rays are warned (criterion 3, the synthetic part);
- the same image gives the same payload twice;
- the check changes no finding and no heatmap, and a failing check leaves them as they were;
- the features handed to the check are the ones `features()` computes;
- the check needs no network.
"""

from __future__ import annotations

import os
import socket

import numpy as np
import pytest

from scripts import synthetic_inputs as si
from worker.pipelines import input_check as ic
from worker.pipelines.imaging import decode_grayscale, letterbox

xrv = pytest.importorskip("torchxrayvision")
pytest.importorskip("torch")

pytestmark = [pytest.mark.slow, pytest.mark.input_check]


def _weights_cached() -> bool:
    url = xrv.models.model_urls["densenet121-res224-all"]["weights_url"]
    return os.path.exists(os.path.join(xrv.utils.get_cache_dir(), os.path.basename(url)))


if not _weights_cached():
    pytest.skip("xrv weights not cached (build the Docker image)", allow_module_level=True)

PARAMS = {"threshold": 0.0}  # every label qualifies: five heatmaps


def noop(_percent: int) -> None:
    pass


@pytest.fixture(scope="module")
def pipeline():
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    p = CxrMultilabelPipeline("cpu")
    p.warmup()
    return p


@pytest.fixture(scope="module")
def unchecked():
    """The same model with no check and no hooks: the pipeline as it was before the check."""
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    p = CxrMultilabelPipeline("cpu", check_input=False)
    p.warmup()
    return p


@pytest.fixture
def no_network(monkeypatch):
    """Any attempt to open a connection fails the test: the check works offline."""

    def refuse(self, *args, **kwargs):
        raise AssertionError("the input check opened a network connection")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(socket.socket, "connect_ex", refuse)


def codes(check) -> list[str]:
    return [r.code for r in check.reasons]


# ------------------------------------------------------------------ images that are not X-rays
@pytest.mark.parametrize("name", list(si.NON_CHEST))
def test_a_synthetic_non_chest_image_is_warned(pipeline, name):
    out = pipeline.run(si.NON_CHEST[name](), {}, noop)
    check = out.input_check
    assert check.status == "WARNING", (name, check.to_payload())
    assert "NOT_CHEST_XRAY" in codes(check)
    print(f"[input-check] {name}: {codes(check)} featDist2 {check.signals['featDist2']:.3f}")


def test_the_stack_e2e_synthetic_xray_is_warned(pipeline):
    """The stack E2E uploads this image: its outcome is a fact the E2E asserts."""
    check = pipeline.run(si.e2e_chest_xray_png(), {}, noop).input_check
    assert check.status == "WARNING" and codes(check) == ["NOT_CHEST_XRAY"]
    print(f"[input-check] stack E2E synthetic X-ray featDist2 {check.signals['featDist2']:.3f}")


def test_the_same_image_twice_gives_equal_payloads(pipeline):
    data = si.synthetic_cxr()
    a = pipeline.run(data, {}, noop).input_check.to_payload()
    b = pipeline.run(data, {}, noop).input_check.to_payload()
    assert a == b
    assert a["version"] == "1" and set(a["signals"]) >= {"featDist", "featDist2", "p01", "p99"}


def test_the_threshold_param_does_not_change_the_check(pipeline):
    data = si.synthetic_cxr()
    low = pipeline.run(data, {"threshold": 0.1}, noop).input_check.to_payload()
    high = pipeline.run(data, {"threshold": 0.9}, noop).input_check.to_payload()
    assert low == high


# ------------------------------------------------------------------ nothing else moves
def assert_same_output(a, b) -> None:
    assert a.model_version == b.model_version
    assert [(f.label, f.confidence, f.bbox) for f in a.findings] == [
        (f.label, f.confidence, f.bbox) for f in b.findings
    ]
    assert list(a.heatmaps) == list(b.heatmaps)
    for label in a.heatmaps:
        assert a.heatmaps[label] == b.heatmaps[label], label  # byte-identical PNGs


@pytest.mark.parametrize("make", [si.synthetic_cxr, lambda: si.e2e_chest_xray_png(1024)])
def test_the_check_changes_no_finding_and_no_heatmap(pipeline, unchecked, make):
    data = make()
    plain = unchecked.run(data, PARAMS, noop)
    checked = pipeline.run(data, PARAMS, noop)
    assert plain.input_check is None and checked.input_check is not None
    assert len(plain.heatmaps) == 5
    assert_same_output(checked, plain)


def test_a_failing_check_leaves_findings_and_heatmaps_and_reports_unavailable(unchecked, caplog):
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    def broken():
        raise ic.FeatureStatsError("cannot read the feature statistics: OSError")

    failing = CxrMultilabelPipeline("cpu", checker=ic.CxrInputChecker(broken))
    failing.warmup()  # a failure to load never stops the worker
    data = si.synthetic_cxr()
    out = failing.run(data, PARAMS, noop)
    assert out.input_check.status == "UNAVAILABLE"
    assert out.input_check.error == "FeatureStatsError"
    assert_same_output(out, unchecked.run(data, PARAMS, noop))


def test_statistics_of_another_model_give_unavailable_and_the_job_goes_on(
    unchecked, tmp_path, no_network
):
    import dataclasses

    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    stats = ic.load_feature_stats_set(ic.default_stats_path())
    other = dataclasses.replace(stats, meta={**stats.meta, "weights": "other-weights"})
    path = tmp_path / "stats.npz"
    ic.save_feature_stats_set(other, path)
    pipe = CxrMultilabelPipeline("cpu", checker=ic.default_checker("densenet121-res224-all", path))
    pipe.warmup()
    data = si.synthetic_cxr()
    out = pipe.run(data, PARAMS, noop)
    assert (out.input_check.status, out.input_check.error) == ("UNAVAILABLE", "FeatureStatsError")
    assert_same_output(out, unchecked.run(data, PARAMS, noop))


def test_a_missing_statistics_file_gives_unavailable_without_a_download(tmp_path, no_network):
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    checker = ic.default_checker("densenet121-res224-all", tmp_path / "nothing.npz")
    pipe = CxrMultilabelPipeline("cpu", checker=checker)
    out = pipe.run(si.synthetic_cxr(), {}, noop)
    assert out.input_check.status == "UNAVAILABLE"
    assert out.findings  # the findings are still there


def test_the_shipped_check_works_offline(pipeline, no_network):
    out = pipeline.run(si.synthetic_cxr(), {}, noop)
    assert out.input_check.status in ("OK", "WARNING")


# ------------------------------------------------------------------ the features of run()
def test_the_features_the_check_receives_are_those_of_features(pipeline):
    """`features()` serves the fit and the calibration; `run()` hands the check the same vectors."""
    seen: list[dict[str, np.ndarray]] = []

    class Recorder(ic.CxrInputChecker):
        def run_safely(self, square, box, width, height, features):
            # run() hands over a builder so that building the features is guarded too.
            built = features() if callable(features) else features
            seen.append(built)
            return super().run_safely(square, box, width, height, built)

    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    recording = CxrMultilabelPipeline("cpu", checker=Recorder(lambda: _stats()))
    recording.warmup()
    data = si.synthetic_cxr(600, 480)
    recording.run(data, {}, noop)
    pixels, maxval = decode_grayscale(data)
    square, _ = letterbox(xrv.datasets.normalize(pixels, maxval), 224, fill=-1024.0)
    expected = pipeline.features(square)
    assert set(seen[0]) == {"final", "block3", "block2"}
    for name, vector in expected.items():
        assert np.array_equal(seen[0][name], vector), name


def _stats():
    return ic.load_feature_stats_set(ic.default_stats_path(), "densenet121-res224-all")


def test_a_failure_while_building_the_features_gives_unavailable_and_the_job_returns_its_findings(
    unchecked,
):
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    class FailingBuild(ic.CxrInputChecker):
        def run_safely(self, square, box, width, height, features):
            def failing():
                features()
                raise RuntimeError("cannot build the features")

            return super().run_safely(square, box, width, height, failing)

    pipe = CxrMultilabelPipeline("cpu", checker=FailingBuild(lambda: _stats()))
    pipe.warmup()
    data = si.synthetic_cxr()
    out = pipe.run(data, PARAMS, noop)
    assert (out.input_check.status, out.input_check.error) == ("UNAVAILABLE", "RuntimeError")
    assert_same_output(out, unchecked.run(data, PARAMS, noop))
