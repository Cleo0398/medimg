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
