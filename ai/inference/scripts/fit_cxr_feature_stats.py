"""Fit the input check's reference statistics on real NIH chest X-rays.

Runs inside the AI worker test image (torch, TorchXRayVision and the weights), with the folders
written by `python tools/fetch_samples.py --only xray-reference` mounted read-only:

    python -m scripts.fit_cxr_feature_stats --fit /samples/reference/fit \\
        --held-out /samples/reference/held-out --manifest /samples/reference/manifest.json \\
        --out /out

- The fit images give the mean and the 64 leading principal components of the DenseNet's pooled
  features (`CxrMultilabelPipeline.features`): a closed-form calibration, no labels and no
  optimisation. The result is `cxr_feature_stats.npz` (numbers only, no pixels, no patient data).
- The held-out images are not used to fit. Their `featDist` and `aeError` go to
  `held_out_scores.csv`, and their 99th percentiles give the two thresholds, declared before any
  non-chest image is looked at: FEAT_DIST_MAX (rounded up to 2 decimals, rule A) and AE_ERROR_MAX
  (rounded up to 3 decimals, rule B). `fit.md` reports them with the percentiles.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from collections.abc import Callable
from pathlib import Path

import numpy as np

from scripts.calibrate_input_check import (
    HeldOut,
    Normalize,
    _default_normalize,
    ceil_to,
    percentile,
    preprocess,
)
from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
from worker.pipelines.input_check import (
    FEATURE_K,
    AeScorer,
    FeatureStats,
    Scorer,
    feature_distance,
    fit_feature_stats,
    save_feature_stats,
)

STATS_NAME = "cxr_feature_stats.npz"
SCORES_NAME = "held_out_scores.csv"
REPORT_NAME = "fit.md"
PERCENTILES = (50, 90, 95, 99)


def image_files(folder: Path) -> list[tuple[str, Path]]:
    """`<folder>/nih-<id>.png` -> (id, path), sorted by id."""
    return sorted((p.stem.removeprefix("nih-"), p) for p in folder.glob("nih-*.png"))


def explained_variance(stats: FeatureStats, dim: int) -> float:
    kept = float(stats.eigenvalues.astype(np.float64).sum())
    rest = stats.residual_var * (dim - len(stats.eigenvalues))
    return kept / (kept + rest)


def fit_report(stats: FeatureStats, n_held: int, held: list[HeldOut]) -> str:
    k = len(stats.eigenvalues)
    feats = [h.feat_dist for h in held]
    aes = [h.ae_error for h in held]
    feat_max = ceil_to(percentile(feats, 99), 2)
    ae_max = ceil_to(percentile(aes, 99), 3)

    def spread(values: list[float], digits: int) -> str:
        cells = " | ".join(f"{percentile(values, q):.{digits}f}" for q in PERCENTILES)
        return f"{cells} | {max(values):.{digits}f}"

    return (
        "### Reference statistics: fit on NIH chest X-rays\n\n"
        f"- Fit images: {stats.meta['n_fit']}; held-out images: {n_held}; k = {k} components\n"
        f"- Variance explained by the {k} components: "
        f"{explained_variance(stats, stats.mean.size):.1%} (explained share of the total)\n"
        f"- Weights: {stats.meta.get('weights')}; "
        f"mirror revision: {stats.meta.get('mirror_revision')}; "
        f"SHA-256 of the id lists: {stats.meta.get('ids_sha256')}\n\n"
        "| held-out score | p50 | p90 | p95 | p99 | max |\n"
        "| --- | ---: | ---: | ---: | ---: | ---: |\n"
        f"| featDist | {spread(feats, 3)} |\n"
        f"| aeError | {spread(aes, 4)} |\n\n"
        "Thresholds (the held-out 99th percentiles, set before any non-chest image is scored):\n\n"
        f"- Rule A: FEAT_DIST_MAX = {feat_max}\n"
        f"- Rule B: FEAT_DIST_MAX = {feat_max} or AE_ERROR_MAX = {ae_max}\n"
    )


def main(
    argv: list[str] | None = None,
    features_fn: Callable[[np.ndarray], np.ndarray] | None = None,
    scorer: Scorer | None = None,
    normalize: Normalize | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--fit", type=Path, required=True, help="folder of nih-<id>.png to fit on")
    parser.add_argument("--held-out", type=Path, required=True, help="folder of held-out images")
    parser.add_argument("--manifest", type=Path, help="reference/manifest.json")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--k", type=int, default=FEATURE_K)
    args = parser.parse_args(argv)

    normalize = normalize or _default_normalize
    if features_fn is None:
        pipeline = CxrMultilabelPipeline("cpu")
        pipeline.warmup()
        features_fn = pipeline.features
    scorer = scorer or AeScorer("cpu")
    scorer.warmup()

    fit_files = image_files(args.fit)
    held_files = image_files(args.held_out)
    if not fit_files or not held_files:
        print("error: the fit and held-out folders must both hold images", file=sys.stderr)
        return 1

    manifest = {}
    if args.manifest and args.manifest.is_file():
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    meta = {
        "weights": CxrMultilabelPipeline.weights,
        "mirror_revision": manifest.get("revision"),
        "ids_sha256": manifest.get("ids_sha256"),
    }

    def features_of(path: Path) -> np.ndarray:
        square, _, _, _ = preprocess(path.read_bytes(), normalize)
        return np.asarray(features_fn(square), dtype=np.float64)

    matrix = np.stack([features_of(path) for _, path in fit_files])
    stats = fit_feature_stats(matrix, k=args.k, meta=meta)
    args.out.mkdir(parents=True, exist_ok=True)
    save_feature_stats(stats, args.out / STATS_NAME)

    held: list[HeldOut] = []
    for image_id, path in held_files:
        square, box, _, _ = preprocess(path.read_bytes(), normalize)
        dist = feature_distance(features_fn(square), stats)
        # rounded as written to the CSV, so the report and the calibration use the same numbers
        held.append(HeldOut(image_id, round(dist, 6), round(float(scorer.score(square, box)), 6)))
    with (args.out / SCORES_NAME).open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["id", "featDist", "aeError"])
        for h in held:
            writer.writerow([h.image, f"{h.feat_dist:.6f}", f"{h.ae_error:.6f}"])
    report = fit_report(stats, len(held), held)
    (args.out / REPORT_NAME).write_text(report, encoding="utf-8")
    print(report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
