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

import contextlib
import io
import json
import logging
import os
import threading
import zipfile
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


def decide(
    width: int,
    height: int,
    stats: Stats,
    ae_error: float | None,
    feat_dist: float | None = None,
    feat_dist2: float | None = None,
) -> InputCheck:
    """Apply the rules. Reason order is fixed: NOT_CHEST_XRAY, LOW_RESOLUTION, TOO_DARK,
    TOO_BRIGHT; NOT_CHEST_XRAY appears once even when both of its rules fire."""
    reasons: list[Reason] = []
    if (ae_error is not None and ae_error > AE_ERROR_MAX) or (
        stats.p99 - stats.p01 < FLAT_RANGE_MIN
    ):
        reasons.append(Reason(NOT_CHEST_XRAY))
    if min(width, height) < MIN_SIDE:
        reasons.append(Reason(LOW_RESOLUTION, width=width, height=height))
    if stats.p95 < DARK_P95_MAX:
        reasons.append(Reason(TOO_DARK))
    if stats.p05 > BRIGHT_P05_MIN:
        reasons.append(Reason(TOO_BRIGHT))
    signals: dict[str, float | int] = {}
    if ae_error is not None:
        signals["aeError"] = ae_error
    # the feature distances are reported only for now: they do not change the decision
    if feat_dist is not None:
        signals["featDist"] = feat_dist
    if feat_dist2 is not None:
        signals["featDist2"] = feat_dist2
    signals.update(
        p01=stats.p01,
        p05=stats.p05,
        p95=stats.p95,
        p99=stats.p99,
        width=width,
        height=height,
    )
    return InputCheck(
        status=WARNING if reasons else OK,
        reasons=tuple(reasons),
        score=ae_error if ae_error is not None else feat_dist,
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


def save_feature_stats(stats: FeatureStats, path: str | os.PathLike[str]) -> None:
    arrays = _layer_arrays(stats)
    arrays["meta"] = np.array(json.dumps(stats.meta, sort_keys=True))
    _write_npz(arrays, path)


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


def load_feature_stats(
    path: str | os.PathLike[str],
    weights: str | None = None,
    k: int = FEATURE_K,
    dim: int = FEATURE_DIM,
) -> FeatureStats:
    """Read the statistics (`allow_pickle=False`) and check them against the model: the file's
    weights name must be `weights`, and `k` and every shape must be as expected. Anything else
    raises FeatureStatsError, so a model change never gives a silently wrong check."""
    try:
        with np.load(path, allow_pickle=False) as data:
            mean = data["mean"]
            components = data["components"]
            eigenvalues = data["eigenvalues"]
            residual = data["residual_var"]
            meta = json.loads(str(data["meta"]))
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
    _check_layer(mean, components, eigenvalues, residual, k, dim)
    return FeatureStats(
        mean=mean.astype(np.float32),
        components=components.astype(np.float32),
        eigenvalues=eigenvalues.astype(np.float32),
        residual_var=float(residual),
        meta=meta,
    )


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


StatsSource = FeatureStats | FeatureStatsSet | Callable[[], FeatureStats | FeatureStatsSet]


class CxrInputChecker:
    def __init__(self, scorer: Scorer | None, feature_stats: StatsSource | None = None) -> None:
        self._scorer = scorer
        self._feature_stats = feature_stats
        self._stats: FeatureStats | FeatureStatsSet | None = None
        self._stats_error: Exception | None = None
        self._warned: set[str] = set()
        self._lock = threading.Lock()

    def _warn_once(self, what: str, exc: Exception) -> None:
        with self._lock:
            first = what not in self._warned
            self._warned.add(what)
        if first:
            log.warning(
                "input check could not be loaded: %s", what, extra={"error": type(exc).__name__}
            )

    def _load_stats(self) -> FeatureStats | FeatureStatsSet | None:
        """The reference statistics, loaded once. A failure is remembered and logged once."""
        source = self._feature_stats
        if source is None:
            return None
        if isinstance(source, FeatureStats | FeatureStatsSet):
            return source
        with self._lock:
            if self._stats is None and self._stats_error is None:
                try:
                    self._stats = source()
                except Exception as exc:
                    self._stats_error = exc
                    failed = exc
                else:
                    failed = None
            else:
                failed = None
        if failed is not None:
            self._warn_once("feature statistics", failed)
        if self._stats_error is not None:
            raise self._stats_error
        return self._stats

    def warmup(self) -> None:
        """Load the scorer and the statistics. A failure is logged once and never raised: the
        worker and the DenseNet must still start, and each job then reports UNAVAILABLE."""
        try:
            if self._scorer is not None:
                self._scorer.warmup()
        except Exception as exc:
            self._warn_once("scorer", exc)
        with contextlib.suppress(Exception):  # already logged
            self._load_stats()

    def check(
        self,
        square: np.ndarray,
        box: Letterbox,
        width: int,
        height: int,
        features: np.ndarray | dict[str, np.ndarray] | None = None,
    ) -> InputCheck:
        x0, y0, x1, y1 = box.content_box
        content = square[y0:y1, x0:x1]
        v = (content.astype(np.float64) + 1024.0) / 2048.0
        stats = exposure_stats(v)
        feat_stats = self._load_stats()
        feat_dist = feat_dist2 = None
        if isinstance(feat_stats, FeatureStatsSet) and features is not None:
            if not isinstance(features, dict):
                raise TypeError("a feature statistics set needs the tapped features")
            feat_dist = feature_distance_v1(features["final"], feat_stats)
            feat_dist2 = feature_distance_v2(features, feat_stats)
        elif isinstance(feat_stats, FeatureStats) and features is not None:
            feat_dist = feature_distance(np.asarray(features), feat_stats)
        ae_error = None if self._scorer is None else float(self._scorer.score(square, box))
        return decide(width, height, stats, ae_error, feat_dist, feat_dist2)

    def run_safely(
        self,
        square: np.ndarray,
        box: Letterbox,
        width: int,
        height: int,
        features: np.ndarray | dict[str, np.ndarray] | None = None,
    ) -> InputCheck:
        try:
            return self.check(square, box, width, height, features)
        except Exception as exc:
            return InputCheck.unavailable(exc)
