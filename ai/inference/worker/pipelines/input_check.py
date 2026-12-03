"""Input check for `cxr-multilabel`: does the image look like a chest X-ray of usable quality?

The check warns, it never refuses: it only describes the image the model was given. Signals use
the letterboxed 224 x 224 array the DenseNet sees (values in [-1024, 1024]) restricted to the
image's content box, so letterbox padding never counts. Exposure values are expressed as
`v = (square + 1024) / 2048` in [0, 1]. Only `LOW_RESOLUTION` uses the original width and height.

| Signal                                    | Rule                       | Reason           |
| autoencoder error (mean |x - AE(x)| / 2048) | > AE_ERROR_MAX             | NOT_CHEST_XRAY   |
| p99 - p01 of v                            | < FLAT_RANGE_MIN           | NOT_CHEST_XRAY   |
| shorter original side                     | < MIN_SIDE                 | LOW_RESOLUTION   |
| p95 of v                                  | < DARK_P95_MAX             | TOO_DARK         |
| p05 of v                                  | > BRIGHT_P05_MIN           | TOO_BRIGHT       |

Any change of a threshold, a signal or the autoencoder weights must bump INPUT_CHECK_VERSION.
This module imports no torch at module level.
"""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from worker.pipelines.imaging import Letterbox

log = logging.getLogger(__name__)

INPUT_CHECK_VERSION = "1"

MIN_SIDE = 256
FLAT_RANGE_MIN = 0.05
DARK_P95_MAX = 0.25
BRIGHT_P05_MIN = 0.75
# Provisional: fixed from the calibration report once real images have been scored.
AE_ERROR_MAX = 0.05

NOT_CHEST_XRAY = "NOT_CHEST_XRAY"
LOW_RESOLUTION = "LOW_RESOLUTION"
TOO_DARK = "TOO_DARK"
TOO_BRIGHT = "TOO_BRIGHT"

OK = "OK"
WARNING = "WARNING"
UNAVAILABLE = "UNAVAILABLE"

_DECIMALS = 4


@dataclass(frozen=True)
class Reason:
    code: str
    width: int | None = None
    height: int | None = None

    def to_payload(self) -> dict[str, Any]:
        out: dict[str, Any] = {"code": self.code}
        if self.width is not None:
            out["width"] = self.width
        if self.height is not None:
            out["height"] = self.height
        return out


@dataclass(frozen=True)
class Stats:
    p01: float
    p05: float
    p95: float
    p99: float


@dataclass(frozen=True)
class InputCheck:
    status: str
    reasons: tuple[Reason, ...] = ()
    score: float | None = None
    version: str = INPUT_CHECK_VERSION
    signals: dict[str, float | int] | None = field(default=None, compare=True)
    error: str | None = None

    @classmethod
    def unavailable(cls, exc: BaseException) -> InputCheck:
        """The check itself failed. Only the exception class name is kept: a message may hold a
        path."""
        return cls(status=UNAVAILABLE, error=type(exc).__name__)

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "status": self.status,
            "reasons": [r.to_payload() for r in self.reasons],
            "score": None if self.score is None else round(self.score, _DECIMALS),
            "version": self.version,
        }
        if self.signals is not None:
            payload["signals"] = {
                key: round(value, _DECIMALS) if isinstance(value, float) else value
                for key, value in self.signals.items()
            }
        if self.error is not None:
            payload["error"] = self.error
        return payload


def exposure_stats(v: np.ndarray) -> Stats:
    """1st, 5th, 95th and 99th percentile of `v` (values in [0, 1])."""
    p01, p05, p95, p99 = np.percentile(v, [1, 5, 95, 99], method="linear")
    return Stats(float(p01), float(p05), float(p95), float(p99))


def decide(width: int, height: int, stats: Stats, ae_error: float) -> InputCheck:
    """Apply the rules. Reason order is fixed: NOT_CHEST_XRAY, LOW_RESOLUTION, TOO_DARK,
    TOO_BRIGHT; NOT_CHEST_XRAY appears once even when both of its rules fire."""
    reasons: list[Reason] = []
    if ae_error > AE_ERROR_MAX or stats.p99 - stats.p01 < FLAT_RANGE_MIN:
        reasons.append(Reason(NOT_CHEST_XRAY))
    if min(width, height) < MIN_SIDE:
        reasons.append(Reason(LOW_RESOLUTION, width=width, height=height))
    if stats.p95 < DARK_P95_MAX:
        reasons.append(Reason(TOO_DARK))
    if stats.p05 > BRIGHT_P05_MIN:
        reasons.append(Reason(TOO_BRIGHT))
    return InputCheck(
        status=WARNING if reasons else OK,
        reasons=tuple(reasons),
        score=ae_error,
        signals={
            "aeError": ae_error,
            "p01": stats.p01,
            "p05": stats.p05,
            "p95": stats.p95,
            "p99": stats.p99,
            "width": width,
            "height": height,
        },
    )


class Scorer(Protocol):
    def warmup(self) -> None: ...

    def score(self, square: np.ndarray, box: Letterbox) -> float:
        """Reconstruction error over the content box, in [0, 1] (1 = the full 2048 range)."""
        ...


AE_WEIGHTS = "101-elastic"


def default_weights_path() -> Path:
    """Where TorchXRayVision caches the autoencoder weights (baked into the image at build)."""
    import torchxrayvision as xrv

    url = xrv.autoencoders.model_urls[AE_WEIGHTS]["weights_url"]
    return Path(xrv.utils.get_cache_dir()) / os.path.basename(url)


class AeScorer:
    """Reconstruction error of the TorchXRayVision chest X-ray autoencoder (`101-elastic`).

    The weights file is memory-mapped, so its pages are file-backed (page cache): they cost no
    anonymous memory until the first X-ray job touches them and the kernel can drop them under
    pressure. The file must already be in the cache: this class never downloads anything, a
    missing file raises FileNotFoundError (the job then reports UNAVAILABLE).
    """

    def __init__(
        self,
        device_kind: str = "cpu",
        weights_path: Callable[[], Path] = default_weights_path,
    ) -> None:
        self._device_kind = device_kind
        self._weights_path = weights_path
        self._lock = threading.Lock()
        self._loaded: tuple[Any, Any] | None = None  # (model, device)

    @property
    def loaded(self) -> bool:
        return self._loaded is not None

    def warmup(self) -> None:
        self._load()

    def _load(self) -> tuple[Any, Any]:
        if self._loaded is not None:
            return self._loaded
        with self._lock:
            if self._loaded is None:
                path = self._weights_path()
                if not os.path.isfile(path):  # before any torch import: never a download
                    raise FileNotFoundError(f"autoencoder weights not cached: {path.name}")
                import torch
                import torchxrayvision as xrv

                state = torch.load(path, map_location="cpu", weights_only=True, mmap=True)
                with torch.device("meta"):
                    model = xrv.autoencoders.ResNetAE101()
                model.load_state_dict(state, assign=True)
                use_cuda = self._device_kind == "gpu" and torch.cuda.is_available()
                device = torch.device("cuda" if use_cuda else "cpu")
                model = model.to(device).eval()
                model.requires_grad_(False)
                self._loaded = (model, device)
                log.info("loaded autoencoder %s on %s", AE_WEIGHTS, device)
        return self._loaded

    def score(self, square: np.ndarray, box: Letterbox) -> float:
        model, device = self._load()  # raises before torch is imported when the file is missing
        import torch

        # its own tensor: nothing is shared with the DenseNet's input
        x = torch.from_numpy(np.ascontiguousarray(square, dtype=np.float32)).clone()
        x = x[None, None].to(device)
        with torch.no_grad():
            recon = model(x)["out"]
        x0, y0, x1, y1 = box.content_box
        diff = (x - recon).abs()[0, 0, y0:y1, x0:x1]
        return float(diff.mean().item()) / 2048.0


class CxrInputChecker:
    def __init__(self, scorer: Scorer) -> None:
        self._scorer = scorer
        self._warned = False
        self._lock = threading.Lock()

    def warmup(self) -> None:
        """Load the scorer. A failure is logged once and never raised: the worker and the
        DenseNet must still start, and each job then reports UNAVAILABLE."""
        try:
            self._scorer.warmup()
        except Exception as exc:
            with self._lock:
                first, self._warned = not self._warned, True
            if first:
                log.warning("input check could not be loaded", extra={"error": type(exc).__name__})

    def check(self, square: np.ndarray, box: Letterbox, width: int, height: int) -> InputCheck:
        x0, y0, x1, y1 = box.content_box
        content = square[y0:y1, x0:x1]
        v = (content.astype(np.float64) + 1024.0) / 2048.0
        stats = exposure_stats(v)
        ae_error = float(self._scorer.score(square, box))
        return decide(width, height, stats, ae_error)

    def run_safely(self, square: np.ndarray, box: Letterbox, width: int, height: int) -> InputCheck:
        try:
            return self.check(square, box, width, height)
        except Exception as exc:
            return InputCheck.unavailable(exc)
