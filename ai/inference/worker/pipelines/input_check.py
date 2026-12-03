"""Input check for `cxr-multilabel`: does the image look like a chest X-ray of usable quality?

The check warns, it never refuses: it only describes the image the model was given. Signals use
the letterboxed 224 x 224 array the DenseNet sees (values in [-1024, 1024]) restricted to the
image's content box, so letterbox padding never counts. Exposure values are expressed as
`v = (square + 1024) / 2048` in [0, 1]. Only `LOW_RESOLUTION` uses the original width and height.

| Signal                                    | Rule                       | Reason           |
| feature distance `featDist2` (3 layers)   | > FEAT_DIST_MAX            | NOT_CHEST_XRAY   |
| p99 - p01 of v                            | < FLAT_RANGE_MIN           | NOT_CHEST_XRAY   |
| shorter original side                     | < MIN_SIDE                 | LOW_RESOLUTION   |
| p95 of v                                  | < DARK_P95_MAX             | TOO_DARK         |
| p05 of v                                  | > BRIGHT_P05_MIN           | TOO_BRIGHT       |

`featDist2` is the mean over three DenseNet layers (the final pooled features and the pooled outputs
of denseblock3 and denseblock2) of each layer's Mahalanobis distance (probabilistic PCA) from real
NIH chest X-rays, divided by that layer's median over the fit images. The reference statistics are
a file of numbers (`cxr_feature_stats.npz`) fitted by `scripts/fit_cxr_feature_stats.py`.

Any change of a threshold, a signal or the reference statistics must bump INPUT_CHECK_VERSION.
This module imports no torch at module level.
"""

from __future__ import annotations

import io
import json
import logging
import math
import os
import threading
import zipfile
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from worker.pipelines.imaging import Letterbox

log = logging.getLogger(__name__)

INPUT_CHECK_VERSION = "1"

MIN_SIDE = 256
FLAT_RANGE_MIN = 0.05
DARK_P95_MAX = 0.25
BRIGHT_P05_MIN = 0.75
# The 99.5th percentile of V2 over 600 held-out NIH chest X-rays, rounded up to 2 decimals
# (the calibration's threshold split). Fixed in code: not an admin setting.
FEAT_DIST_MAX = 2.5
STATS_FILE = "cxr_feature_stats.npz"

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


def decide(
    width: int, height: int, stats: Stats, feat_dist: float, feat_dist2: float
) -> InputCheck:
    """Apply the rules. Reason order is fixed: NOT_CHEST_XRAY, LOW_RESOLUTION, TOO_DARK,
    TOO_BRIGHT; NOT_CHEST_XRAY appears once even when both of its rules fire. The score is the
    three-layer distance `featDist2`; `featDist` (final layer only) is a signal."""
    reasons: list[Reason] = []
    if feat_dist2 > FEAT_DIST_MAX or stats.p99 - stats.p01 < FLAT_RANGE_MIN:
        reasons.append(Reason(NOT_CHEST_XRAY))
    if min(width, height) < MIN_SIDE:
        reasons.append(Reason(LOW_RESOLUTION, width=width, height=height))
    if stats.p95 < DARK_P95_MAX:
        reasons.append(Reason(TOO_DARK))
    if stats.p05 > BRIGHT_P05_MIN:
        reasons.append(Reason(TOO_BRIGHT))
    signals: dict[str, float | int] = {
        "featDist": feat_dist,
        "featDist2": feat_dist2,
        "p01": stats.p01,
        "p05": stats.p05,
        "p95": stats.p95,
        "p99": stats.p99,
        "width": width,
        "height": height,
    }
    return InputCheck(
        status=WARNING if reasons else OK,
        reasons=tuple(reasons),
        score=feat_dist2,
        signals=signals,
    )


# ---------------------------------------------------------------------- feature distance
FEATURE_DIM = 1024  # pooled DenseNet-121 features
FEATURE_K = 64  # principal components kept


class FeatureStatsError(Exception):
    """The reference statistics file is missing, unreadable or does not fit the model."""


@dataclass(frozen=True, eq=False)
class FeatureStats:
    """Mean and probabilistic-PCA covariance of the pooled features of real chest X-rays.

    `meta` ties the file to the model: `weights` (the DenseNet weights name), `k`, and where the
    reference images came from. It holds numbers only: no pixels, no patient fields.
    """

    mean: np.ndarray  # (D,) float32
    components: np.ndarray  # (k, D) float32, orthonormal rows
    eigenvalues: np.ndarray  # (k,) float32, descending
    residual_var: float  # mean variance in the D - k remaining directions
    meta: dict[str, Any]


def fit_feature_stats(
    features: np.ndarray, k: int = FEATURE_K, meta: dict[str, Any] | None = None
) -> FeatureStats:
    """Closed-form fit (no labels, no optimisation): mean, k leading principal components of the
    centred matrix and their variances, and the mean variance of everything else. float64 maths,
    stored as float32."""
    x = np.asarray(features, dtype=np.float64)
    n, dim = x.shape
    if not 0 < k < min(n, dim):
        raise ValueError(f"k must be within 1..{min(n, dim) - 1}, got {k}")
    mean = x.mean(axis=0)
    _, singular, vt = np.linalg.svd(x - mean, full_matrices=False)
    variances = singular**2 / (n - 1)
    residual = float(variances[k:].sum() / (dim - k))
    info = {"n_fit": n, **(meta or {}), "k": k}
    return FeatureStats(
        mean=mean.astype(np.float32),
        components=vt[:k].astype(np.float32),
        eigenvalues=variances[:k].astype(np.float32),
        residual_var=residual,
        meta=info,
    )


def feature_distance(f: np.ndarray, stats: FeatureStats) -> float:
    """Mahalanobis distance of the pooled features `f`, with the probabilistic-PCA covariance:
    d2 = sum(z_i^2 / lambda_i) + (|f - mean|^2 - |z|^2) / sigma2, z = V (f - mean).
    Returned as sqrt(d2 / D), about 1 for images like the reference images."""
    d = np.asarray(f, dtype=np.float64) - stats.mean.astype(np.float64)
    z = stats.components.astype(np.float64) @ d
    inside = float(np.sum(z**2 / stats.eigenvalues.astype(np.float64)))
    residual = max(float(d @ d - z @ z), 0.0) / stats.residual_var
    return float(np.sqrt((inside + residual) / d.size))


_ARRAYS = ("mean", "components", "eigenvalues", "residual_var")


def _write_npz(arrays: dict[str, np.ndarray], path: str | os.PathLike[str]) -> None:
    """Write an `.npz` whose bytes depend only on the values (fixed member dates)."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as archive:
        for name in sorted(arrays):
            buf = io.BytesIO()
            np.lib.format.write_array(buf, arrays[name], allow_pickle=False)
            info = zipfile.ZipInfo(f"{name}.npy", date_time=(1980, 1, 1, 0, 0, 0))
            archive.writestr(info, buf.getvalue())


def _layer_arrays(stats: FeatureStats, prefix: str = "") -> dict[str, np.ndarray]:
    return {
        f"{prefix}components": np.ascontiguousarray(stats.components),
        f"{prefix}eigenvalues": np.ascontiguousarray(stats.eigenvalues),
        f"{prefix}mean": np.ascontiguousarray(stats.mean),
        f"{prefix}residual_var": np.array(stats.residual_var, dtype=np.float64),
    }


def _check_layer(
    mean: np.ndarray,
    components: np.ndarray,
    eigenvalues: np.ndarray,
    residual: np.ndarray,
    k: int,
    dim: int,
) -> None:
    if (
        mean.shape != (dim,)
        or components.shape != (k, dim)
        or eigenvalues.shape != (k,)
        or residual.shape != ()
    ):
        raise FeatureStatsError(
            f"unexpected shape: mean {mean.shape}, components {components.shape}, "
            f"eigenvalues {eigenvalues.shape}, expected ({dim},), ({k}, {dim}), ({k},)"
        )
    values = np.concatenate([mean.ravel(), components.ravel(), eigenvalues, residual.ravel()])
    if not np.all(np.isfinite(values)) or np.any(eigenvalues <= 0) or float(residual) <= 0:
        raise FeatureStatsError("feature statistics hold non-finite or non-positive variances")


# ---------------------------------------------------------------------- three layers (V2)
LAYERS = (
    "final",
    "block3",
    "block2",
)  # the pooled DenseNet features: final, denseblock3, denseblock2
LAYER_DIMS = {"final": 1024, "block3": 1024, "block2": 512}


@dataclass(frozen=True, eq=False)
class FeatureStatsSet:
    """One PPCA per tapped layer plus the median distance of the fit images in that layer (the
    unit V2 divides by). `meta` ties the file to the model, as for a single layer."""

    layers: dict[str, FeatureStats]
    medians: dict[str, float]
    meta: dict[str, Any]


def fit_feature_stats_set(
    taps: dict[str, np.ndarray], k: int = FEATURE_K, meta: dict[str, Any] | None = None
) -> FeatureStatsSet:
    """Fit every layer on the fit images (`taps[layer]` is n x dim) and take the median of each
    layer's distance over those same images."""
    layers: dict[str, FeatureStats] = {}
    medians: dict[str, float] = {}
    for name in LAYERS:
        matrix = np.asarray(taps[name], dtype=np.float64)
        layers[name] = fit_feature_stats(matrix, k=k, meta=meta)
        medians[name] = float(np.median([feature_distance(row, layers[name]) for row in matrix]))
    n_fit = int(np.asarray(taps[LAYERS[0]]).shape[0])
    return FeatureStatsSet(layers, medians, {"n_fit": n_fit, **(meta or {}), "k": k})


def feature_distance_v1(final: np.ndarray, stats: FeatureStatsSet) -> float:
    """V1: the distance of the final pooled features (the single-layer formula)."""
    return feature_distance(final, stats.layers["final"])


def feature_distance_v2(taps: dict[str, np.ndarray], stats: FeatureStatsSet) -> float:
    """V2: the mean over the three layers of that layer's distance divided by its fit median."""
    ratios = [feature_distance(taps[n], stats.layers[n]) / stats.medians[n] for n in LAYERS]
    return float(np.mean(ratios))


def save_feature_stats_set(stats: FeatureStatsSet, path: str | os.PathLike[str]) -> None:
    arrays: dict[str, np.ndarray] = {}
    for name in LAYERS:
        arrays.update(_layer_arrays(stats.layers[name], f"{name}."))
        arrays[f"{name}.median"] = np.array(stats.medians[name], dtype=np.float64)
    arrays["meta"] = np.array(json.dumps(stats.meta, sort_keys=True))
    _write_npz(arrays, path)


def load_feature_stats_set(
    path: str | os.PathLike[str], weights: str | None = None, k: int = FEATURE_K
) -> FeatureStatsSet:
    """Read and check the three-layer statistics: the weights name, `k` and every shape must be as
    expected, else FeatureStatsError (the check then reports UNAVAILABLE)."""
    try:
        with np.load(path, allow_pickle=False) as data:
            meta = json.loads(str(data["meta"]))
            raw = {
                name: {
                    part: data[f"{name}.{part}"]
                    for part in ("mean", "components", "eigenvalues", "residual_var", "median")
                }
                for name in LAYERS
            }
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as exc:
        raise FeatureStatsError(
            f"cannot read the feature statistics: {type(exc).__name__}"
        ) from exc
    if not isinstance(meta, dict):
        raise FeatureStatsError("feature statistics have no metadata")
    if weights is not None and meta.get("weights") != weights:
        raise FeatureStatsError(
            f"feature statistics were fitted for weights {meta.get('weights')!r}, "
            f"the model uses {weights!r}"
        )
    if meta.get("k") != k:
        raise FeatureStatsError(f"feature statistics have k={meta.get('k')}, expected {k}")
    layers: dict[str, FeatureStats] = {}
    medians: dict[str, float] = {}
    for name, part in raw.items():
        _check_layer(
            part["mean"],
            part["components"],
            part["eigenvalues"],
            part["residual_var"],
            k,
            LAYER_DIMS[name],
        )
        median = float(part["median"])
        if not np.isfinite(median) or median <= 0:
            raise FeatureStatsError(f"feature statistics have a bad median for {name}")
        layers[name] = FeatureStats(
            mean=part["mean"].astype(np.float32),
            components=part["components"].astype(np.float32),
            eigenvalues=part["eigenvalues"].astype(np.float32),
            residual_var=float(part["residual_var"]),
            meta={**meta, "layer": name},
        )
        medians[name] = median
    return FeatureStatsSet(layers, medians, meta)


def default_stats_path() -> Path:
    """The reference statistics shipped with the worker (numbers only, in the package)."""
    return Path(__file__).with_name(STATS_FILE)


Features = dict[str, np.ndarray] | Callable[[], dict[str, np.ndarray]]
StatsSource = FeatureStatsSet | Callable[[], FeatureStatsSet]


def default_checker(weights: str, path: Path | None = None) -> CxrInputChecker:
    """The worker's checker: loads the shipped statistics lazily and checks them against the
    model's weights name, `k` and the shapes; a mismatch gives UNAVAILABLE, never a wrong check."""
    source = path or default_stats_path()
    return CxrInputChecker(lambda: load_feature_stats_set(source, weights))


class CxrInputChecker:
    """Reads the image's exposure and the three-layer feature distance and applies the rules.

    `feature_stats` is the reference statistics or a function that loads them (called once; a
    failure is remembered and logged once). Without usable statistics every check is UNAVAILABLE."""

    def __init__(self, feature_stats: StatsSource) -> None:
        self._feature_stats = feature_stats
        self._stats: FeatureStatsSet | None = None
        self._stats_error: Exception | None = None
        self._logged = False
        self._lock = threading.Lock()

    def _load_stats(self) -> FeatureStatsSet:
        source = self._feature_stats
        if isinstance(source, FeatureStatsSet):
            return source
        with self._lock:
            if self._stats is None and self._stats_error is None:
                try:
                    self._stats = source()
                except Exception as exc:
                    self._stats_error = exc
            failed = self._stats_error
            first = failed is not None and not self._logged
            self._logged = self._logged or failed is not None
        if first and failed is not None:
            # the class name only: a message may hold a path
            log.warning(
                "input check could not be loaded: feature statistics",
                extra={"error": type(failed).__name__},
            )
        if failed is not None:
            raise failed
        assert self._stats is not None
        return self._stats

    def warmup(self) -> None:
        """Load the statistics. A failure is logged once and never raised: the worker and the
        DenseNet must still start, and each job then reports UNAVAILABLE."""
        try:
            self._load_stats()
        except Exception:  # already logged
            return

    def check(
        self,
        square: np.ndarray,
        box: Letterbox,
        width: int,
        height: int,
        features: Features | None,
    ) -> InputCheck:
        """`features` holds the pooled DenseNet features of this image: `final`, `block3` and
        `block2` (see `CxrMultilabelPipeline.features`), or a function that builds them (called
        here, so a failure while building them is the check's failure, not the job's)."""
        x0, y0, x1, y1 = box.content_box
        content = square[y0:y1, x0:x1]
        v = (content.astype(np.float64) + 1024.0) / 2048.0
        stats = exposure_stats(v)
        feat_stats = self._load_stats()
        if features is None:
            raise ValueError("the check needs the image's DenseNet features")
        if callable(features):
            features = features()
        feat_dist = feature_distance_v1(features["final"], feat_stats)
        feat_dist2 = feature_distance_v2(features, feat_stats)
        # NaN > FEAT_DIST_MAX is False: a non-finite distance must never read as OK, and a NaN
        # or Infinity in the payload is not valid JSON for core
        if not (math.isfinite(feat_dist) and math.isfinite(feat_dist2)):
            raise ValueError("the feature distance is not a finite number")
        if not all(math.isfinite(v) for v in (stats.p01, stats.p05, stats.p95, stats.p99)):
            raise ValueError("the exposure statistics are not finite numbers")
        return decide(width, height, stats, feat_dist, feat_dist2)

    def run_safely(
        self,
        square: np.ndarray,
        box: Letterbox,
        width: int,
        height: int,
        features: Features | None,
    ) -> InputCheck:
        """Never raises: any failure of the check is the UNAVAILABLE outcome."""
        try:
            return self.check(square, box, width, height, features)
        except Exception as exc:
            return InputCheck.unavailable(exc)
