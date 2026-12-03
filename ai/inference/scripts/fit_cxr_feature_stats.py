"""Fit the input check's reference statistics on real NIH chest X-rays.

Runs inside the AI worker test image (torch, TorchXRayVision and the weights), with the folders
written by `python tools/fetch_samples.py --only xray-reference` mounted read-only:

    python -m scripts.fit_cxr_feature_stats --fit /samples/reference/fit \\
        --threshold-split /samples/reference/threshold --test-split /samples/reference/test \\
        --samples /samples --manifest /samples/reference/manifest.json --out /out

- The fit images give, for three layers of the DenseNet (the final pooled features and the pooled
  outputs of denseblock3 and denseblock2), the mean and the 64 leading principal components, and
  the median distance of the fit images. A closed-form calibration: no labels, no optimisation.
  The result is `cxr_feature_stats.npz` (numbers only, no pixels, no patient data).
- V1 is the distance of the final layer; V2 is the mean over the three layers of each layer's
  distance divided by that layer's median.
- The threshold split and the test split are fresh patients, never used to fit. The threshold of a
  variant is the 99.5th percentile of its threshold-split scores, rounded up to 2 decimals; the
  test split measures the false warnings. Both are scored into `reference_scores.csv`
  (id, split, featDist, featDist2) and reported in `fit.md`, with the percentile of each sample.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

import numpy as np

from scripts.calibrate_input_check import (
    FeaturesFn,
    Normalize,
    ReferenceScore,
    _default_normalize,
    ceil_to,
    find_samples,
    percentile,
    preprocess,
)
from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
from worker.pipelines.input_check import (
    FEATURE_K,
    LAYERS,
    FeatureStatsSet,
    feature_distance_v1,
    feature_distance_v2,
    fit_feature_stats_set,
    save_feature_stats_set,
)

STATS_NAME = "cxr_feature_stats.npz"
SCORES_NAME = "reference_scores.csv"
REPORT_NAME = "fit.md"
PERCENTILES = (50, 95, 99, 99.5)


def image_files(folder: Path) -> list[tuple[str, Path]]:
    """`<folder>/nih-<id>.png` -> (id, path), sorted by id."""
    return sorted((p.stem.removeprefix("nih-"), p) for p in folder.glob("nih-*.png"))


def explained_variance(stats: FeatureStatsSet) -> float:
    """Share of the total variance of the final layer held by its kept components."""
    layer = stats.layers["final"]
    kept = float(layer.eigenvalues.astype(np.float64).sum())
    rest = layer.residual_var * (layer.mean.size - len(layer.eigenvalues))
    return kept / (kept + rest)


def rank(value: float, scores: list[float]) -> float:
    """Percentile of `value` among `scores` (the share of scores at or below it)."""
    return 100.0 * sum(s <= value for s in scores) / len(scores)


def fit_report(
    stats: FeatureStatsSet,
    ref: list[ReferenceScore],
    samples: dict[str, tuple[float, float]],
) -> str:
    k = len(stats.layers["final"].eigenvalues)
    thr = {
        "V1": [r.feat for r in ref if r.split == "threshold"],
        "V2": [r.feat2 for r in ref if r.split == "threshold"],
    }
    test = {
        "V1": [r.feat for r in ref if r.split == "test"],
        "V2": [r.feat2 for r in ref if r.split == "test"],
    }
    limits = {v: ceil_to(percentile(thr[v], 99.5), 2) for v in thr}

    def spread(values: list[float]) -> str:
        cells = " | ".join(f"{percentile(values, q):.3f}" for q in PERCENTILES)
        return f"{cells} | {max(values):.3f}"

    lines = [
        "### Reference statistics: fit on NIH chest X-rays",
        "",
        f"- Fit images: {stats.meta['n_fit']}; threshold split: {len(thr['V1'])}; "
        f"test split: {len(test['V1'])}; k = {k} components per layer ({', '.join(LAYERS)})",
        f"- Variance explained by the {k} components of the final layer: "
        f"{explained_variance(stats):.1%} (explained share of the total)",
        f"- Weights: {stats.meta.get('weights')}; "
        f"mirror revision: {stats.meta.get('mirror_revision')}; "
        f"SHA-256 of the id lists: {stats.meta.get('ids_sha256')}",
        "- Median distance of the fit images per layer: "
        + ", ".join(f"{name} {stats.medians[name]:.3f}" for name in LAYERS),
        "",
        "| scores | p50 | p95 | p99 | p99.5 | max |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        f"| V1 featDist, threshold split | {spread(thr['V1'])} |",
        f"| V2 featDist2, threshold split | {spread(thr['V2'])} |",
        f"| V1 featDist, test split | {spread(test['V1'])} |",
        f"| V2 featDist2, test split | {spread(test['V2'])} |",
        "",
        "Thresholds (p99.5 of the threshold split, rounded up to 2 decimals):",
        "",
        f"- V1 threshold {limits['V1']}; V2 threshold {limits['V2']}",
        "- test-split false warnings: "
        + ", ".join(
            f"{v} {sum(s > limits[v] for s in test[v])} of {len(test[v])}" for v in ("V1", "V2")
        ),
    ]
    if samples:
        lines += [
            "",
            "Where each sample falls (percentile on the threshold split; higher is further out):",
            "",
            "| sample | V1 featDist | V1 percentile | V2 featDist2 | V2 percentile |",
            "| --- | ---: | ---: | ---: | ---: |",
        ]
        for name, (d1, d2) in sorted(samples.items()):
            lines.append(
                f"| {name} | {d1:.3f} | {rank(d1, thr['V1']):.1f} | {d2:.3f} | "
                f"{rank(d2, thr['V2']):.1f} |"
            )
        lines.append("")
        lines.append("(percentile on the threshold split, per variant)")
    return "\n".join(lines) + "\n"


def main(
    argv: list[str] | None = None,
    features_fn: FeaturesFn | None = None,
    normalize: Normalize | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--fit", type=Path, required=True, help="folder of nih-<id>.png to fit on")
    parser.add_argument("--threshold-split", type=Path, required=True)
    parser.add_argument("--test-split", type=Path, required=True)
    parser.add_argument("--samples", type=Path, help="folder with cxr-<id>/xray.png")
    parser.add_argument("--manifest", type=Path, help="reference/manifest.json")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--k", type=int, default=FEATURE_K)
    args = parser.parse_args(argv)

    normalize = normalize or _default_normalize
    if features_fn is None:
        pipeline = CxrMultilabelPipeline("cpu")
        pipeline.warmup()
        features_fn = pipeline.features

    fit_files = image_files(args.fit)
    splits = {
        "threshold": image_files(args.threshold_split),
        "test": image_files(args.test_split),
    }
    if not fit_files or not all(splits.values()):
        print("error: the fit, threshold and test folders must all hold images", file=sys.stderr)
        return 1

    manifest = {}
    if args.manifest and args.manifest.is_file():
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    meta = {
        "weights": CxrMultilabelPipeline.weights,
        "mirror_revision": manifest.get("revision"),
        "ids_sha256": manifest.get("ids_sha256"),
    }

    def taps_of(path: Path) -> dict[str, np.ndarray]:
        square, _, _, _ = preprocess(path.read_bytes(), normalize)
        return {k: np.asarray(v, dtype=np.float64) for k, v in features_fn(square).items()}

    per_image = [taps_of(path) for _, path in fit_files]
    matrices = {name: np.stack([taps[name] for taps in per_image]) for name in LAYERS}
    stats = fit_feature_stats_set(matrices, k=args.k, meta=meta)
    args.out.mkdir(parents=True, exist_ok=True)
    save_feature_stats_set(stats, args.out / STATS_NAME)

    ref: list[ReferenceScore] = []
    for split, files in splits.items():
        for image_id, path in files:
            taps = taps_of(path)
            # rounded as written to the CSV, so the report and the calibration use the same numbers
            ref.append(
                ReferenceScore(
                    image_id,
                    split,
                    round(feature_distance_v1(taps["final"], stats), 6),
                    round(feature_distance_v2(taps, stats), 6),
                )
            )
    with (args.out / SCORES_NAME).open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["id", "split", "featDist", "featDist2"])
        for r in ref:
            writer.writerow([r.image, r.split, f"{r.feat:.6f}", f"{r.feat2:.6f}"])

    sample_scores: dict[str, tuple[float, float]] = {}
    if args.samples:
        for sample_id, path in find_samples(args.samples):
            taps = taps_of(path)
            sample_scores[sample_id] = (
                feature_distance_v1(taps["final"], stats),
                feature_distance_v2(taps, stats),
            )
    report = fit_report(stats, ref, sample_scores)
    (args.out / REPORT_NAME).write_text(report, encoding="utf-8")
    print(report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
