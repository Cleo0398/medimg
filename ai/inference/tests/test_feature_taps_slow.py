"""The feature taps must not change what `run()` returns (real model, CI only).

Run: pytest -m input_check -s
"""

from __future__ import annotations

import os

import numpy as np
import pytest

from scripts.synthetic_inputs import e2e_chest_xray_png, synthetic_cxr
from worker.pipelines.imaging import decode_grayscale, letterbox

xrv = pytest.importorskip("torchxrayvision")
torch = pytest.importorskip("torch")

pytestmark = [pytest.mark.slow, pytest.mark.input_check]


def _weights_cached() -> bool:
    url = xrv.models.model_urls["densenet121-res224-all"]["weights_url"]
    return os.path.exists(os.path.join(xrv.utils.get_cache_dir(), os.path.basename(url)))


if not _weights_cached():
    pytest.skip("xrv weights not cached (build the Docker image)", allow_module_level=True)

IMAGES = {
    "synthetic_cxr 600x480": synthetic_cxr(600, 480),
    "sample-sized 1024": e2e_chest_xray_png(1024),
}


@pytest.fixture(scope="module")
def with_taps():
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline

    pipeline = CxrMultilabelPipeline("cpu")
    pipeline.warmup()
    return pipeline


@pytest.fixture(scope="module")
def without_taps():
    """A pipeline whose model never got the hooks."""
    from worker.pipelines import cxr_multilabel as module

    original = module._Taps.register
    module._Taps.register = lambda self, model: None
    try:
        pipeline = module.CxrMultilabelPipeline("cpu")
        pipeline.warmup()
    finally:
        module._Taps.register = original
    return pipeline


def _square(png: bytes) -> np.ndarray:
    pixels, maxval = decode_grayscale(png)
    return letterbox(xrv.datasets.normalize(pixels, maxval), 224, fill=-1024.0)[0]


def _same(a, b) -> None:
    assert a.model_version == b.model_version
    assert [(f.label, f.confidence, f.bbox) for f in a.findings] == [
        (f.label, f.confidence, f.bbox) for f in b.findings
    ]
    assert list(a.heatmaps) == list(b.heatmaps)
    for label in a.heatmaps:
        assert a.heatmaps[label] == b.heatmaps[label], label  # byte-identical PNGs


@pytest.mark.parametrize("name", list(IMAGES))
def test_run_is_byte_identical_with_the_hooks(with_taps, without_taps, name):
    data = IMAGES[name]
    params = {"threshold": 0.0}  # every label qualifies: five heatmaps
    reference = without_taps.run(data, params, lambda _: None)
    first = with_taps.run(data, params, lambda _: None)
    _same(first, reference)
    # run() reads the taps for the input check: it has all three layers, the model without
    # hooks has none (its check is UNAVAILABLE, and its findings are the same)
    assert first.input_check.status in ("OK", "WARNING")
    assert (reference.input_check.status, reference.input_check.error) == (
        "UNAVAILABLE",
        "KeyError",
    )
    # reading the taps in between (tapping switched on, then off) leaves run() untouched
    with_taps.features(_square(data))
    after = with_taps.run(data, params, lambda _: None)
    _same(after, reference)
    assert len(reference.heatmaps) == 5


@pytest.mark.parametrize("name", list(IMAGES))
def test_final_features_equal_the_pooled_vector_of_run(with_taps, name):
    import torch.nn.functional as F

    square = _square(IMAGES[name])
    lm = with_taps._load()
    x = torch.from_numpy(square)[None, None].to(lm.device)
    with torch.no_grad():
        feats = lm.model.features(x)
        pooled = F.adaptive_avg_pool2d(F.relu(feats), (1, 1)).flatten(1)[0].cpu().numpy()
    taps = with_taps.features(square)
    assert np.array_equal(taps["final"], pooled)
    assert {k: v.shape for k, v in taps.items()} == {
        "final": (1024,),
        "block3": (1024,),
        "block2": (512,),
    }
    assert all(np.isfinite(v).all() for v in taps.values())


def test_the_taps_are_deterministic_and_off_by_default(with_taps):
    square = _square(IMAGES["synthetic_cxr 600x480"])
    one, two = with_taps.features(square), with_taps.features(square)
    assert all(np.array_equal(one[k], two[k]) for k in one)
    assert with_taps._load().taps.enabled is False
