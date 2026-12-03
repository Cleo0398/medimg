"""Calibration report: generators, rows, the declared rules V1, V2 and F, and the decision chain.

No torch here. The real run is the `input-check` CI job.
"""

from __future__ import annotations

import io
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from scripts import calibrate_input_check as cal
from scripts import synthetic_inputs as si
from worker.pipelines.imaging import Letterbox
from worker.pipelines.input_check import (
    AeScorer,
    CxrInputChecker,
    InputCheck,
    Reason,
)


def decode(png: bytes) -> np.ndarray:
    with Image.open(io.BytesIO(png)) as img:
        assert img.mode == "L"
        return np.asarray(img)


# ------------------------------------------------------------------ generators
@pytest.mark.parametrize("name", list(si.NON_CHEST))
def test_non_chest_generators_are_deterministic_greyscale(name):
    make = si.NON_CHEST[name]
    first, second = make(), make()
    assert first == second
    pixels = decode(first)
    assert pixels.ndim == 2
    assert min(pixels.shape) >= 256


def test_generators_have_the_intended_content():
    assert np.unique(decode(si.uniform_grey_png())).tolist() == [128]
    noise = decode(si.noise_png())
    assert noise.std() > 60
    assert si.noise_png(seed=1) != si.noise_png(seed=0)
    ct = decode(si.ct_like_png())
    assert ct[0, 0] == 0 and ct.shape == (512, 512)  # black outside
    assert (ct > 200).any()  # bright rim
    text = decode(si.text_screenshot_png())
    assert text.max() == 245 and text.min() < 100
    assert decode(si.colour_png()).std() > 30


def test_synthetic_cxr_moved_here_keeps_its_shape():
    assert decode(si.synthetic_cxr(600, 480)).shape == (480, 600)
    assert si.synthetic_cxr() == si.synthetic_cxr()


def test_e2e_port_matches_the_typescript_formula():
    # syntheticChestXray(512): body 150 / 20 outside, lungs 60, round opacity 200
    img = decode(si.e2e_chest_xray_png(512))
    assert img.shape == (512, 512)
    assert img[256, 256] == 150  # inside the body, between the lungs
    assert img[0, 0] == 20  # outside the body
    assert img[256, 169] == 60  # inside the left lung (x = 0.33 * 512)
    assert img[215, 348] == 200  # the opacity (x = 0.68 * 512, y = 0.42 * 512)
    assert sorted(np.unique(img).tolist()) == [20, 60, 150, 200]


# ------------------------------------------------------------------ rows and table
def make_row(
    name="img",
    block="sample",
    feat=1.0,
    feat2=1.0,
    ms=12.34,
    size=512,
    headline=False,
    p=(0.01, 0.05, 0.9, 0.95),
):
    return cal.Row(
        image=name,
        block=block,
        kind="kind",
        expected=cal.EXPECTED[block],
        status="OK",
        reasons=(),
        feat_dist=feat,
        feat_dist2=feat2,
        width=size,
        height=size,
        p01=p[0],
        p05=p[1],
        p95=p[2],
        p99=p[3],
        ms=ms,
        headline=headline,
    )


def test_row_from_check_copies_the_signals():
    check = InputCheck(
        status="WARNING",
        reasons=(Reason("LOW_RESOLUTION", 200, 180),),
        signals={
            "featDist": 3.5,
            "featDist2": 4.5,
            "p01": 0.0,
            "p05": 0.02,
            "p95": 0.83,
            "p99": 0.91,
            "width": 200,
            "height": 180,
        },
    )
    row = cal.row_from_check("photo", "fresh", check, 15.0, "kind", True)
    assert row.reasons == ("LOW_RESOLUTION",)
    assert (row.feat_dist, row.feat_dist2, row.width, row.height) == (3.5, 4.5, 200, 180)
    assert (row.p01, row.p99, row.ms, row.headline) == (0.0, 0.91, 15.0, True)


def test_row_from_unavailable_check_has_no_numbers():
    row = cal.row_from_check("x", "old", InputCheck.unavailable(RuntimeError("no")), 1.0)
    assert row.status == "UNAVAILABLE" and row.feat_dist is None and row.p01 is None


THRESHOLDS = cal.Variants(v1=2.0, v2=1.5)


def test_row_formatting_shows_both_distances_and_the_flags():
    line = cal.format_row(make_row("camera", "old", feat=3.0, feat2=1.0), THRESHOLDS)
    assert line == (
        "| camera | kind | NOT_CHEST_XRAY | 3.000 | 1.000 | warn | ok | 0.010 | 0.050 | 0.900 | "
        "0.950 | 12.3 |"
    )
    missing = cal.format_row(
        cal.row_from_check("x", "old", InputCheck.unavailable(OSError()), 0), THRESHOLDS
    )
    assert "| UNAVAILABLE | - | - | - | - | - |" not in missing  # no such status column
    assert "| - | - | - | - | - | - | - | - | 0.0 |" in missing


def test_table_has_one_block_per_kind_in_order():
    rows = [make_row(f"{b}-1", b) for b in reversed(cal.BLOCKS)]
    text = cal.format_table(rows, THRESHOLDS)
    for heading in cal.HEADINGS.values():
        assert heading in text
    assert text.count("| image | kind | expected |") == len(cal.BLOCKS)
    positions = [text.index(f"{b}-1") for b in cal.BLOCKS]
    assert positions == sorted(positions)
    assert cal.format_table([make_row("s1")], None).count("| image |") == 1


# ------------------------------------------------------------------ thresholds and reference scores
def ref_scores(n_thr=600, n_test=600, test_over=0, v2_over=0, hi=2.0):
    """Reference scores: threshold split ramps 0.5..1.5; test split below the thresholds except
    `test_over` images that are above `hi`."""
    thr = [
        cal.ReferenceScore(f"t{i:03d}", "threshold", 0.5 + i / n_thr, 0.5 + i / n_thr)
        for i in range(n_thr)
    ]
    test = [
        cal.ReferenceScore(
            f"x{i:03d}",
            "test",
            hi + 1 if i < test_over else 0.9,
            hi + 1 if i < v2_over else 0.9,
        )
        for i in range(n_test)
    ]
    return thr + test


def test_p995_threshold_is_rounded_up():
    assert cal.ceil_to(2.4413, 2) == 2.45
    assert cal.ceil_to(2.45, 2) == 2.45
    assert cal.percentile([1.0, 2.0, 3.0, 4.0, 5.0], 50) == 3.0
    ref = ref_scores()
    t = cal.thresholds(ref)
    assert (
        t.v1
        == t.v2
        == cal.ceil_to(cal.percentile([r.feat for r in ref if r.split == "threshold"], 99.5), 2)
    )


def test_reference_scores_csv_round_trip(tmp_path: Path):
    path = tmp_path / "s.csv"
    path.write_text("id,split,featDist,featDist2\na,threshold,0.9,1.1\nb,test,1.2,1.3\n")
    rows = cal.read_reference_scores(path)
    assert [(r.image, r.split, r.feat, r.feat2) for r in rows] == [
        ("a", "threshold", 0.9, 1.1),
        ("b", "test", 1.2, 1.3),
    ]
    assert cal.read_reference_scores(tmp_path / "none.csv") == []


# ------------------------------------------------------------------ the declared rules
T = cal.Variants(v1=1.0, v2=1.0)


def good_rows(**over):
    """Rows that pass V1 and V2 at thresholds of 1.0."""
    rows = [make_row(f"s{i}", "sample", 0.9, 0.9) for i in range(3)]
    rows += [make_row(f"n{i}", "nih", 0.8 + i / 100, 0.8 + i / 100) for i in range(12)]
    rows += [make_row(f"w{i}", "nonnih", 0.9, 0.9) for i in range(10)]
    rows += [make_row(f"o{i}", "old", 3.0, 3.0, headline=i < 4) for i in range(8)]
    rows += [make_row(f"f{i}", "fresh", 2.0 + i, 2.0 + i, headline=i < 4) for i in range(10)]
    rows += [make_row("body", "other", 0.5, 0.5), make_row("inv", "info", 0.1, 0.1)]
    return rows


def ref_for(t=1.0, test_over=0):
    ref = [
        cal.ReferenceScore(f"t{i}", "threshold", t * (0.5 + i / 1200), t * (0.5 + i / 1200))
        for i in range(600)
    ]
    ref += [
        cal.ReferenceScore(
            f"x{i}", "test", 0.9 if i >= test_over else 5.0, 0.9 if i >= test_over else 5.0
        )
        for i in range(600)
    ]
    return ref


def check(rows, ref=None, variant="V1", t=T):
    return cal.evaluate(rows, ref or ref_for(), variant, getattr(t, variant.lower()))


def test_a_variant_passes_on_good_rows():
    v = check(good_rows())
    assert v.passed and v.problems == []
    assert v.test_false_warnings == 0 and v.n_test == 600
    assert v.margin == pytest.approx(2.0)  # lowest fresh score 2.0 / threshold 1.0
    assert v.misses == []


def test_each_condition_fails_on_its_own():
    rows = good_rows()
    flag_sample = [make_row("s0", "sample", 1.4, 1.4), *rows[1:]]
    assert any("s0" in p for p in check(flag_sample).problems)

    two_nih = list(rows)
    two_nih[3] = make_row("n0", "nih", 1.3, 1.3)
    assert check(two_nih).passed  # one flagged is allowed
    two_nih[4] = make_row("n1", "nih", 1.3, 1.3)
    assert any("NIH" in p for p in check(two_nih).problems)

    two_wiki = list(rows)
    two_wiki[15] = make_row("w0", "nonnih", 1.3, 1.3)
    assert check(two_wiki).passed
    two_wiki[16] = make_row("w1", "nonnih", 1.3, 1.3)
    assert any("non-NIH" in p for p in check(two_wiki).problems)

    assert any("test" in p for p in check(rows, ref_for(test_over=7)).problems)
    assert check(rows, ref_for(test_over=6)).passed

    old_miss = list(rows)
    old_miss[25] = make_row("o0", "old", 0.7, 0.7)
    assert any("o0" in p for p in check(old_miss).problems)
    fresh_miss = list(rows)
    fresh_miss[34] = make_row("f5", "fresh", 0.7, 0.7)
    assert any("f5" in p for p in check(fresh_miss).problems)


def test_the_margin_uses_fresh_rows_only_and_needs_1_1():
    rows = good_rows()
    rows[25] = make_row("o0", "old", 1.01, 1.01)  # an old row near the line does not matter
    assert check(rows).passed
    rows[33] = make_row("f4", "fresh", 1.09, 1.09)
    v = check(rows)
    assert v.margin == pytest.approx(1.09) and not v.passed
    assert any("1.1" in p for p in v.problems)
    rows[33] = make_row("f4", "fresh", 1.1, 1.1)
    assert check(rows).passed


def test_information_rows_never_count_and_unavailable_rows_do():
    rows = good_rows()
    assert check(rows).passed  # 'body' (other body part) and 'inv' pass freely
    rows[1] = cal.row_from_check("s1", "sample", InputCheck.unavailable(OSError()), 0)
    assert any("s1" in p for p in check(rows).problems)


def test_a_flat_non_chest_image_counts_as_flagged_by_the_flat_rule():
    rows = good_rows()
    rows[25] = make_row("o0", "old", 0.2, 0.2, p=(0.5, 0.5, 0.5, 0.5))
    assert check(rows).passed


def test_v2_uses_its_own_score_and_threshold():
    rows = good_rows()
    rows[25] = make_row("o0", "old", 3.0, 0.5)  # V1 flags it, V2 does not
    assert check(rows, variant="V1").passed
    assert any("o0" in p for p in check(rows, variant="V2").problems)


def test_the_nonnih_rows_must_all_be_present():
    rows = [r for r in good_rows() if not r.image.startswith("w")][:]
    assert any("non-NIH" in p for p in check(rows).problems)


# ------------------------------------------------------------------ the fallback F and the chain
def test_f_threshold_keeps_the_samples_clear():
    rows = good_rows()
    rows[0] = make_row("s0", "sample", 2.3, 0.9)  # V1 would flag a sample at p99.5 = 1.0 + 0.0
    ref = ref_for(t=1.0)
    f = cal.fallback(rows, ref)
    p995 = cal.ceil_to(cal.percentile([r.feat for r in ref if r.split == "threshold"], 99.5), 2)
    assert f.threshold == cal.ceil_to(max(p995, 1.05 * 2.3), 2)
    assert f.variant in ("F (V1)", "F (V2)")


def headline_rows_all_above(rows, t):
    return all(r.feat_dist > t for r in rows if r.headline)


def test_f_prefers_the_variant_with_fewer_test_false_warnings_and_v1_on_a_tie():
    rows = good_rows()
    ref = ref_for(test_over=0)
    assert cal.fallback(rows, ref).variant == "F (V1)"  # a tie goes to V1
    ref = [
        cal.ReferenceScore(
            r.image, r.split, 5.0 if r.split == "test" and r.image < "x003" else r.feat, r.feat2
        )
        for r in ref_for()
    ]
    assert cal.fallback(rows, ref).variant == "F (V2)"


def test_f_passes_only_with_the_headline_set_flagged_and_few_false_warnings():
    rows = good_rows()
    ref = ref_for()
    rows[0] = make_row("s0", "sample", 2.3, 2.3)
    f = cal.fallback(rows, ref)
    assert f.threshold >= 1.05 * 2.3
    # all headline rows (score >= 2.0) are above 2.42? no: fresh headline rows start at 2.0
    assert not f.passed and any("headline" in p for p in f.problems)
    for r in range(len(rows)):
        if rows[r].headline:
            rows[r] = make_row(rows[r].image, rows[r].block, 4.0, 4.0, headline=True)
    f = cal.fallback(rows, ref)
    assert f.passed, f.problems


def test_f_lists_non_headline_non_chest_rows_that_pass_as_known_misses():
    rows = good_rows()
    for i, r in enumerate(rows):
        if r.headline:
            rows[i] = make_row(r.image, r.block, 4.0, 4.0, headline=True)
    rows[0] = make_row("s0", "sample", 2.3, 2.3)
    rows.append(make_row("clock", "old", 2.4, 2.4))
    f = cal.fallback(rows, ref_for())
    assert f.passed and [m.split(" ")[0] for m in f.misses] == ["clock"]


def test_f_fails_on_false_warnings_and_on_the_non_nih_guard():
    rows = good_rows()
    for i, r in enumerate(rows):
        if r.headline:
            rows[i] = make_row(r.image, r.block, 9.0, 9.0, headline=True)
    assert not cal.fallback(rows, ref_for(test_over=600)).passed
    rows[15] = make_row("w0", "nonnih", 99.0, 99.0)
    rows[16] = make_row("w1", "nonnih", 99.0, 99.0)
    assert any("non-NIH" in p for p in cal.fallback(rows, ref_for()).problems)


def test_the_chain_picks_v1_then_v2_then_f_then_nothing():
    rows = good_rows()
    ref = ref_for()
    assert cal.decide(rows, ref).kind == "V1"

    only_v2 = list(rows)
    only_v2[25] = make_row("o0", "old", 0.7, 3.0)  # V1 misses an old row, V2 flags it
    d = cal.decide(only_v2, ref)
    assert d.kind == "V2"

    neither = list(rows)
    neither[25] = make_row("o0", "old", 0.7, 0.7, headline=False)
    neither[26] = make_row("o1", "old", 0.7, 0.7, headline=False)
    d = cal.decide(neither, ref)
    assert d.kind == "F" and d.fallback.passed  # no headline row passes

    nothing = list(rows)
    nothing[25] = make_row("o0", "old", 0.7, 0.7, headline=True)
    d = cal.decide(nothing, ref)
    assert d.kind == "none"
    assert "no NOT_CHEST_XRAY rule" in cal.format_decision(d, THRESHOLDS)


def test_the_decision_text_gives_threshold_count_margin_and_misses():
    rows = good_rows()
    text = cal.format_decision(cal.decide(rows, ref_for()), cal.thresholds(ref_for()))
    for needle in ("adopt V1", "false warnings", "of 600", "margin", "non-NIH"):
        assert needle in text


# ------------------------------------------------------------------ images and folders
def test_ct_window_maps_hu_to_8_bit():
    hu = np.array([[-1000.0, -160.0, 40.0, 240.0, 3000.0]])
    out = cal.window_ct_slice(hu)
    assert out.dtype == np.uint8
    assert out.tolist() == [[0, 0, 128, 255, 255]]


def test_information_images_are_derived_from_a_sample():
    src = si.synthetic_cxr(800, 640)
    info = cal.information_images(src)
    assert set(info) == {"inverted", "rotated 90 degrees", "cropped to 3:4", "downscaled to 512"}
    base = decode(src)
    assert np.array_equal(decode(info["inverted"]), 255 - base)
    assert decode(info["rotated 90 degrees"]).shape == (800, 640)
    crop = decode(info["cropped to 3:4"])
    assert crop.shape[1] / crop.shape[0] == pytest.approx(0.75, abs=0.01)
    assert max(decode(info["downscaled to 512"]).shape) == 512


def test_folders_are_read_by_name(tmp_path: Path):
    for name in ("00000190_000", "00000045_000"):
        folder = tmp_path / "samples" / f"cxr-{name}"
        folder.mkdir(parents=True)
        (folder / "xray.png").write_bytes(si.synthetic_cxr())
    cal_dir = tmp_path / "calibration"
    cal_dir.mkdir()
    (cal_dir / "nih-00000002_000.png").write_bytes(si.synthetic_cxr())
    assert [n for n, _ in cal.find_samples(tmp_path / "samples")] == [
        "00000045_000",
        "00000190_000",
    ]
    assert [n for n, _ in cal.find_calibration(cal_dir)] == ["00000002_000"]
    assert cal.find_samples(tmp_path / "nowhere") == []


def entry(kind, name, file=None):
    return {
        "file": file or f"{kind}/{name}.png",
        "kind": kind,
        "title": f"File:{name}.png",
        "page": f"https://commons.wikimedia.org/wiki/File:{name}.png",
        "author": "Someone",
        "licence": "CC0",
        "licence_url": "https://creativecommons.org/publicdomain/zero/1.0/",
    }


def test_web_images_are_read_with_their_kind_and_missing_files_are_skipped(tmp_path: Path):
    folder = tmp_path / "web"
    (folder / "animal").mkdir(parents=True)
    (folder / "animal" / "fox.png").write_bytes(si.synthetic_cxr())
    entries = [entry("animal", "fox"), entry("people", "gone")]
    (folder / "sources.json").write_text(json.dumps(entries), encoding="utf-8")
    found, skipped = cal.find_web(folder)
    assert [e["kind"] for e, _ in found] == ["animal"]
    assert skipped == ["people/gone.png"]
    assert cal.find_web(tmp_path / "nowhere") == ([], [])
    text = cal.format_attribution([e for e, _ in found], skipped)
    assert (
        "Someone" in text and "CC0" in text and "File:fox.png" in text and "people/gone.png" in text
    )


def test_every_web_kind_has_a_block_and_the_photo_kinds_are_headlines():
    assert cal.WEB_BLOCKS["chest"] == "nonnih" and cal.WEB_BLOCKS["other-body"] == "other"
    for kind in ("animal", "people", "place", "object", "screenshot"):
        assert cal.WEB_BLOCKS[kind] == "fresh"
    assert {"animal", "people", "screenshot"} == cal.WEB_HEADLINE


# ------------------------------------------------------------------ analyse and main
class FakeStats:
    pass


def fake_normalize(pixels, maxval):
    return (2.0 * (pixels / maxval) - 1.0) * 1024.0


def fake_taps(square):
    rng = np.random.default_rng(1)
    return {
        "final": rng.normal(size=1024),
        "block3": rng.normal(size=1024),
        "block2": rng.normal(size=512),
    }


def layered_checker():
    import worker.pipelines.input_check as ic

    rng = np.random.default_rng(0)
    taps = {
        "final": rng.normal(size=(100, 1024)),
        "block3": rng.normal(size=(100, 1024)),
        "block2": rng.normal(size=(100, 512)),
    }
    stats = ic.fit_feature_stats_set(taps, k=8, meta={"weights": "w"})
    return CxrInputChecker(None, feature_stats=stats)


def test_analyse_adds_both_feature_distances():
    check, ms = cal.analyse(
        si.synthetic_cxr(600, 480), layered_checker(), fake_normalize, fake_taps
    )
    assert 0.3 < check.signals["featDist"] < 3 and 0.3 < check.signals["featDist2"] < 3
    assert check.signals["width"] == 600 and ms >= 0


def test_main_report_only_never_fails_and_writes_the_summary(tmp_path: Path):
    out = tmp_path / "out"
    code = cal.main(
        ["--out", str(out), "--samples", str(tmp_path / "none"), "--report-only"],
        checker=layered_checker(),
        normalize=fake_normalize,
        skimage_images=lambda: [],
        features_fn=fake_taps,
    )
    assert code == 0
    summary = (out / "summary.md").read_text(encoding="utf-8")
    assert "synthetic uniform grey" in summary and "Information rows" in summary
    assert "no reference scores" in summary


def test_main_exits_1_without_a_decision_unless_report_only(tmp_path: Path, capsys):
    ref = tmp_path / "ref.csv"
    rows = ["id,split,featDist,featDist2"]
    rows += [f"t{i},threshold,{0.5 + i / 600},{0.5 + i / 600}" for i in range(600)]
    rows += [f"x{i},test,0.9,0.9" for i in range(600)]
    ref.write_text("\n".join(rows) + "\n")
    code = cal.main(
        [
            "--out",
            str(tmp_path / "out"),
            "--samples",
            str(tmp_path / "none"),
            "--reference-scores",
            str(ref),
        ],
        checker=layered_checker(),
        normalize=fake_normalize,
        skimage_images=lambda: [],
        features_fn=fake_taps,
    )
    assert code == 1
    assert "no NOT_CHEST_XRAY rule" in (tmp_path / "out" / "summary.md").read_text(encoding="utf-8")


# ------------------------------------------------------------------ AeScorer offline guard
def test_ae_scorer_without_weights_raises_file_not_found_and_never_downloads(tmp_path: Path):
    missing = tmp_path / "no-cache" / "ae.pt"
    scorer = AeScorer("cpu", weights_path=lambda: missing)
    with pytest.raises(FileNotFoundError):
        scorer.warmup()
    with pytest.raises(FileNotFoundError):
        scorer.score(np.zeros((224, 224), dtype=np.float32), None)
    assert not missing.parent.exists()


def test_checker_with_missing_weights_reports_unavailable(tmp_path: Path):
    checker = CxrInputChecker(AeScorer("cpu", weights_path=lambda: tmp_path / "ae.pt"))
    checker.warmup()
    square = np.full((224, 224), -1024.0, dtype=np.float32)
    out = checker.run_safely(square, Letterbox.compute(300, 300, 224), 300, 300)
    assert out.status == "UNAVAILABLE" and out.error == "FileNotFoundError"
