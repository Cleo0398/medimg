"""Calibration report: generators, table rows, pass rule and the AE scorer's offline guard.

No torch here: the checker gets a fake scorer. The real run is the `input-check` CI job.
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
    AE_ERROR_MAX,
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
    name="img", block="sample", score=0.01, status="OK", reasons=(), ms=12.34, feat=0.9, size=512
):
    return cal.Row(
        image=name,
        block=block,
        kind="kind",
        expected="OK" if block in ("sample", "nih") else "NOT_CHEST_XRAY",
        status=status,
        reasons=tuple(reasons),
        feat_dist=feat,
        width=size,
        height=size,
        ae_error=score,
        p01=0.01,
        p05=0.05,
        p95=0.9,
        p99=0.95,
        ms=ms,
    )


def flagged(name, block, score):
    return make_row(name, block, score, "WARNING", ["NOT_CHEST_XRAY"])


def test_row_from_check_copies_the_signals():
    check = InputCheck(
        status="WARNING",
        reasons=(Reason("NOT_CHEST_XRAY"), Reason("LOW_RESOLUTION", 200, 180)),
        score=0.0712,
        signals={
            "aeError": 0.0712,
            "featDist": 3.5,
            "p01": 0.0,
            "p05": 0.02,
            "p95": 0.83,
            "p99": 0.91,
            "width": 200,
            "height": 180,
        },
    )
    row = cal.row_from_check("photo", "fit", check, 15.0)
    assert row.reasons == ("NOT_CHEST_XRAY", "LOW_RESOLUTION")
    assert (row.ae_error, row.p01, row.p99, row.ms) == (0.0712, 0.0, 0.91, 15.0)
    assert (row.feat_dist, row.width, row.height) == (3.5, 200, 180)


def test_row_from_unavailable_check_has_no_numbers():
    row = cal.row_from_check("x", "fit", InputCheck.unavailable(RuntimeError("no")), 1.0)
    assert row.status == "UNAVAILABLE" and row.ae_error is None and row.p01 is None


def test_row_formatting():
    line = cal.format_row(flagged("camera", "held-out", 0.123456))
    assert line == (
        "| camera | kind | NOT_CHEST_XRAY | WARNING | NOT_CHEST_XRAY | 0.900 | 0.1235 | 0.010 | "
        "0.050 | 0.900 | 0.950 | 12.3 |"
    )
    missing = cal.format_row(cal.row_from_check("x", "fit", InputCheck.unavailable(OSError()), 0))
    assert "| UNAVAILABLE | - | - | - | - | - | - | - | 0.0 |" in missing
    ok = cal.format_row(make_row("a", ms=1.0))
    assert ok.startswith("| a | kind | OK | OK | - |")


def test_table_has_one_block_per_kind_and_a_header_each():
    rows = [
        make_row("s1", "sample"),
        make_row("n1", "nih"),
        flagged("p1", "fit", 0.2),
        flagged("h1", "held-out", 0.3),
        make_row("i1", "info"),
    ]
    text = cal.format_table(rows)
    for heading in (
        "Real chest X-rays: the three samples",
        "Real chest X-rays: extra NIH images",
        "Not chest X-rays: used to set the threshold",
        "Not chest X-rays: held out",
        "Information rows",
    ):
        assert heading in text
    assert text.count("| image | kind | expected | status |") == 5
    assert "| featDist | aeError |" in text
    assert text.index("s1") < text.index("n1") < text.index("p1") < text.index("h1")
    assert cal.format_table([make_row("s1")]).count("| image |") == 1  # empty blocks are skipped


# ------------------------------------------------------------------ pass rule
def good_rows():
    rows = [make_row(f"s{i}", "sample", 0.01 + i / 1000) for i in range(3)]
    rows += [make_row(f"n{i}", "nih", 0.012 + i / 1000) for i in range(12)]
    rows += [flagged(f"p{i}", "fit", 0.2 + i / 100) for i in range(8)]
    rows += [flagged(f"h{i}", "held-out", 0.3 + i / 100) for i in range(3)]
    rows += [make_row("inv", "info", 0.4, "WARNING", ["NOT_CHEST_XRAY"])]
    return rows


def test_pass_rule_passes_on_good_rows():
    assert cal.problems(good_rows()) == []


def test_a_sample_must_be_ok():
    rows = good_rows()
    rows[0] = make_row("s0", "sample", 0.3, "WARNING", ["TOO_DARK"])
    assert any("s0" in p and "sample" in p for p in cal.problems(rows))


def test_every_non_chest_must_be_flagged_as_not_chest_xray():
    rows = good_rows()
    rows[15] = make_row("p4", "fit", 0.03, "OK")
    rows[-2] = make_row("h2", "held-out", 0.05, "WARNING", ["TOO_DARK"])
    found = cal.problems(rows)
    assert any("p4" in p for p in found)
    assert any("h2" in p for p in found)


def test_one_extra_nih_may_be_flagged_but_not_two():
    rows = good_rows()
    rows[4] = flagged("n1", "nih", 0.15)
    assert cal.problems(rows) == []
    rows[5] = flagged("n2", "nih", 0.16)
    assert any("NIH" in p for p in cal.problems(rows))


def test_unavailable_anywhere_is_a_problem_and_info_rows_are_not():
    rows = good_rows()
    rows[-1] = make_row("inv", "info", 0.0, "OK")  # information: any outcome is fine
    assert cal.problems(rows) == []
    rows[1] = cal.row_from_check("s1", "sample", InputCheck.unavailable(OSError()), 0)
    assert any("s1" in p for p in cal.problems(rows))


def test_at_least_three_held_out_images_are_needed():
    rows = [r for r in good_rows() if r.image not in ("h1", "h2")]
    assert any("held-out" in p for p in cal.problems(rows))


# ------------------------------------------------------------------ margins
def test_margins_follow_the_gate_rule():
    rows = [
        make_row("s0", "sample", 0.010),
        make_row("s1", "sample", 0.012),
        make_row("n0", "nih", 0.014),
        make_row("n1", "nih", 0.020),  # the one extra allowed above the rest
        flagged("p0", "fit", 0.100),
        flagged("p1", "fit", 0.300),
        flagged("h0", "held-out", 0.080),
    ]
    m = cal.margins(rows)
    assert m.chest_ref == pytest.approx(0.014)
    assert m.non_chest_min == pytest.approx(0.100)
    assert m.midpoint == pytest.approx(0.057)
    assert m.margin_below == pytest.approx(0.043)
    assert m.margin_above == pytest.approx(0.043)
    assert m.share_below == pytest.approx(0.043 / 0.057)
    assert m.held_out_min == pytest.approx(0.080)
    assert m.separated
    text = cal.format_margins(m, AE_ERROR_MAX)
    assert "0.057" in text and "held-out" in text and f"{AE_ERROR_MAX}" in text


def test_margins_flag_a_gap_under_ten_percent_and_no_separation():
    rows = [make_row("s0", "sample", 0.050), flagged("p0", "fit", 0.052)]
    m = cal.margins(rows)
    assert m.separated and (m.share_below < 0.10 or m.share_above < 0.10)
    assert "under 10 %" in cal.format_margins(m, AE_ERROR_MAX)
    inverted = cal.margins([make_row("s0", "sample", 0.2), flagged("p0", "fit", 0.1)])
    assert not inverted.separated
    assert "no threshold separates" in cal.format_margins(inverted, AE_ERROR_MAX)


# ------------------------------------------------------------------ images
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
    (cal_dir / "meta.json").write_text(json.dumps({}), encoding="utf-8")
    samples = cal.find_samples(tmp_path / "samples")
    assert [name for name, _ in samples] == ["00000045_000", "00000190_000"]
    assert [n for n, _ in cal.find_calibration(cal_dir)] == ["00000002_000"]
    assert cal.find_samples(tmp_path / "nowhere") == []


# ------------------------------------------------------------------ analyse and main
class FixedScorer:
    def __init__(self, value):
        self.value = value

    def warmup(self):
        pass

    def score(self, square, box):
        return self.value


def fake_normalize(pixels, maxval):
    return (2.0 * (pixels / maxval) - 1.0) * 1024.0


def test_analyse_runs_the_same_preprocessing_as_the_pipeline():
    checker = CxrInputChecker(FixedScorer(0.001))
    check, ms = cal.analyse(si.synthetic_cxr(600, 480), checker, fake_normalize)
    assert check.status == "OK"
    assert check.signals["width"] == 600 and check.signals["height"] == 480
    assert ms >= 0
    flat, _ = cal.analyse(si.uniform_grey_png(), checker, fake_normalize)
    assert [r.code for r in flat.reasons] == ["NOT_CHEST_XRAY"]


def test_main_report_only_never_fails_and_writes_the_summary(tmp_path: Path):
    out = tmp_path / "out"
    code = cal.main(
        ["--out", str(out), "--samples", str(tmp_path / "none"), "--report-only"],
        checker=CxrInputChecker(FixedScorer(0.5)),
        normalize=fake_normalize,
        skimage_images=lambda: [],
    )
    assert code == 0
    summary = (out / "summary.md").read_text(encoding="utf-8")
    assert "synthetic uniform grey" in summary
    assert "Information rows" in summary


def test_main_enforces_by_default_and_names_the_failure(tmp_path: Path, capsys):
    code = cal.main(
        ["--out", str(tmp_path / "out"), "--samples", str(tmp_path / "none")],
        checker=CxrInputChecker(FixedScorer(0.0)),  # nothing is flagged by the autoencoder
        normalize=fake_normalize,
        skimage_images=lambda: [],
    )
    assert code == 1
    assert "held-out" in capsys.readouterr().err


# ------------------------------------------------------------------ AeScorer offline guard
def test_ae_scorer_without_weights_raises_file_not_found_and_never_downloads(tmp_path: Path):
    missing = tmp_path / "no-cache" / "ae.pt"
    scorer = AeScorer("cpu", weights_path=lambda: missing)
    with pytest.raises(FileNotFoundError):
        scorer.warmup()
    with pytest.raises(FileNotFoundError):
        scorer.score(np.zeros((224, 224), dtype=np.float32), None)
    assert not missing.parent.exists()  # nothing was created, nothing downloaded


def test_checker_with_missing_weights_reports_unavailable(tmp_path: Path):
    checker = CxrInputChecker(AeScorer("cpu", weights_path=lambda: tmp_path / "ae.pt"))
    checker.warmup()  # logs, does not raise
    square = np.full((224, 224), -1024.0, dtype=np.float32)
    box = Letterbox.compute(300, 300, 224)
    out = checker.run_safely(square, box, 300, 300)
    assert out.status == "UNAVAILABLE" and out.error == "FileNotFoundError"


# ------------------------------------------------------------------ thresholds and the two rules
def held(values_feat, values_ae=None):
    values_ae = values_ae or [0.01] * len(values_feat)
    return [
        cal.HeldOut(f"h{i:03d}", f, a)
        for i, (f, a) in enumerate(zip(values_feat, values_ae, strict=True))
    ]


def test_thresholds_round_up_from_the_held_out_99th_percentile():
    assert cal.ceil_to(0.873, 2) == 0.88
    assert cal.ceil_to(0.88, 2) == 0.88  # exact values are not pushed up by float noise
    assert cal.ceil_to(0.02412, 3) == 0.025
    ref = held(list(np.linspace(0.5, 0.873, 301)), list(np.linspace(0.01, 0.02412, 301)))
    t = cal.thresholds(ref)
    assert t.feat_max == 0.87  # p99 of the ramp is 0.8693
    assert cal.percentile([1.0, 2.0, 3.0, 4.0, 5.0], 50) == 3.0
    exact = held([0.873] * 300, [0.02412] * 300)
    assert cal.thresholds(exact) == cal.Thresholds(feat_max=0.88, ae_max=0.025)


T = cal.Thresholds(feat_max=1.0, ae_max=0.03)


def a_rows(**over):
    """Rows that pass rule A: chest rows near 0.9, non-chest rows at 3."""
    rows = [make_row(f"s{i}", "sample", 0.01, feat=0.9) for i in range(3)]
    rows += [make_row(f"n{i}", "nih", 0.01, feat=0.8 + i / 100) for i in range(12)]
    rows += [make_row(f"p{i}", "fit", 0.01, "OK", feat=3.0) for i in range(8)]
    rows += [make_row(f"h{i}", "held-out", 0.01, "OK", feat=2.0 + i) for i in range(4)]
    rows += [make_row("inv", "info", 0.01, feat=0.1)]
    return rows


def ref_set(n_over=0):
    values = [0.5 + i / 1000 for i in range(300)]
    for i in range(n_over):
        values[i] = 1.5
    return held(values)


def test_rule_a_passes_on_good_rows():
    v = cal.verdict(a_rows(), ref_set(), "A", T)
    assert v.passed and v.problems == []
    assert v.margin == pytest.approx(2.0)  # lowest non-chest featDist 2.0 / 1.0
    assert v.false_warnings == 0 and v.n_held_out == 300


def test_rule_a_fails_when_a_sample_is_flagged():
    rows = a_rows()
    rows[0] = make_row("s0", "sample", 0.01, feat=1.4)
    v = cal.verdict(rows, ref_set(), "A", T)
    assert not v.passed and any("s0" in p for p in v.problems)


def test_rule_a_allows_one_calibration_image_flagged_not_two():
    rows = a_rows()
    rows[3] = make_row("n0", "nih", 0.01, feat=1.3)
    assert cal.verdict(rows, ref_set(), "A", T).passed
    rows[4] = make_row("n1", "nih", 0.01, feat=1.3)
    v = cal.verdict(rows, ref_set(), "A", T)
    assert not v.passed and any("NIH" in p for p in v.problems)


def test_rule_a_fails_when_a_non_chest_row_is_below_the_threshold():
    rows = a_rows()
    rows[16] = make_row("p4", "fit", 0.01, feat=0.7)
    v = cal.verdict(rows, ref_set(), "A", T)
    assert not v.passed and any("p4" in p for p in v.problems)


def test_rule_a_needs_a_margin_of_1_2():
    rows = a_rows()
    rows[15] = make_row("p0", "fit", 0.01, feat=1.19)
    v = cal.verdict(rows, ref_set(), "A", T)
    assert v.margin == pytest.approx(1.19) and not v.passed
    assert any("1.2" in p for p in v.problems)
    rows[15] = make_row("p0", "fit", 0.01, feat=1.2)
    assert cal.verdict(rows, ref_set(), "A", T).passed


def test_a_flat_image_counts_as_flagged_without_a_feature_distance_above_the_threshold():
    rows = a_rows()
    flat = cal.Row(**{**rows[15].__dict__, "feat_dist": 5.0, "p01": 0.5, "p99": 0.5})
    rows[15] = cal.Row(**{**flat.__dict__, "feat_dist": 0.2})
    v = cal.verdict(rows, ref_set(), "A", T)
    assert not any("image p0" in p for p in v.problems)  # the flat rule flags it


def test_information_rows_never_count_and_unavailable_rows_do():
    rows = a_rows()
    rows[-1] = make_row("inv", "info", 0.01, feat=0.1)
    assert cal.verdict(rows, ref_set(), "A", T).passed
    rows[1] = cal.row_from_check("s1", "sample", InputCheck.unavailable(OSError()), 0)
    v = cal.verdict(rows, ref_set(), "A", T)
    assert not v.passed and any("s1" in p for p in v.problems)


def test_held_out_nih_false_warnings_are_counted():
    v = cal.verdict(a_rows(), ref_set(n_over=3), "A", T)
    assert v.false_warnings == 3 and v.n_held_out == 300
    text = cal.format_verdict(v)
    assert "3 of 300" in text and "Rule A" in text


def test_rule_b_combines_both_scores_and_caps_false_warnings_at_two_percent():
    rows = a_rows()
    rows[16] = make_row("p4", "fit", 0.2, feat=0.7)  # below A, flagged by the autoencoder
    assert not cal.verdict(rows, ref_set(), "A", T).passed
    ok = cal.verdict(rows, ref_set(), "B", T)
    assert ok.passed and ok.margin == pytest.approx(min(2.0, 0.2 / 0.03))
    # six held-out images flagged = 2 %: still fine; seven is over
    base = [cal.HeldOut(f"h{i}", 0.8, 0.01) for i in range(300)]
    six = [cal.HeldOut(f"h{i}", 1.5 if i < 6 else 0.8, 0.01) for i in range(300)]
    seven = [cal.HeldOut(f"h{i}", 1.5 if i < 7 else 0.8, 0.01) for i in range(300)]
    assert cal.verdict(rows, base, "B", T).passed
    assert cal.verdict(rows, six, "B", T).passed
    over = cal.verdict(rows, seven, "B", T)
    assert not over.passed and any("2 %" in p for p in over.problems)


def test_po_escalation_lines_follow_the_agreed_limits():
    assert "back to the PO" in cal.format_verdict(cal.verdict(a_rows(), ref_set(n_over=4), "A", T))
    assert "back to the PO" not in cal.format_verdict(
        cal.verdict(a_rows(), ref_set(n_over=3), "A", T)
    )
    rows = a_rows()
    rows[16] = make_row("p4", "fit", 0.2, feat=0.7)
    seven = [cal.HeldOut(f"h{i}", 1.5 if i < 7 else 0.8, 0.01) for i in range(300)]
    assert "back to the PO" in cal.format_verdict(cal.verdict(rows, seven, "B", T))


def test_held_out_block_lists_counts_percentiles_and_highest_rows():
    ref = held([0.5 + i / 1000 for i in range(300)])
    text = cal.format_held_out(ref, T)
    assert "300" in text and "p99" in text and "max" in text
    assert text.count("| h") == 5  # the five highest rows
    assert text.index("h299") < text.index("h298")


def test_held_out_scores_csv_round_trip(tmp_path: Path):
    path = tmp_path / "s.csv"
    path.write_text("id,featDist,aeError\n00000001_000,0.9,0.02\n00000002_000,1.1,0.03\n")
    rows = cal.read_held_out_scores(path)
    assert [(r.image, r.feat_dist, r.ae_error) for r in rows] == [
        ("00000001_000", 0.9, 0.02),
        ("00000002_000", 1.1, 0.03),
    ]
    assert cal.read_held_out_scores(tmp_path / "none.csv") == []


def test_analyse_adds_the_feature_distance_when_asked():
    import worker.pipelines.input_check as ic

    rng = np.random.default_rng(0)
    stats = ic.fit_feature_stats(rng.normal(size=(100, 1024)), k=8, meta={"weights": "w"})
    checker = CxrInputChecker(FixedScorer(0.001), feature_stats=stats)
    check, _ = cal.analyse(
        si.synthetic_cxr(), checker, fake_normalize, lambda square: rng.normal(size=1024)
    )
    assert 0.5 < check.signals["featDist"] < 2


def test_wikimedia_information_rows_come_with_their_attribution(tmp_path: Path):
    folder = tmp_path / "info"
    folder.mkdir()
    (folder / "wiki-a.png").write_bytes(si.synthetic_cxr())
    (folder / "sources.json").write_text(
        json.dumps(
            [
                {
                    "file": "wiki-a.png",
                    "title": "File:A.png",
                    "page": "https://commons.wikimedia.org/wiki/File:A.png",
                    "author": "Someone",
                    "licence": "CC0",
                    "licence_url": "https://creativecommons.org/publicdomain/zero/1.0/",
                },
                {
                    "file": "wiki-gone.png",
                    "title": "File:Gone.png",
                    "page": "p",
                    "author": "x",
                    "licence": "CC0",
                    "licence_url": "u",
                },
            ]
        ),
        encoding="utf-8",
    )
    found, skipped = cal.find_info(folder)
    assert [e["file"] for e, _ in found] == ["wiki-a.png"]
    assert skipped == ["wiki-gone.png"]
    text = cal.format_attribution([e for e, _ in found], skipped)
    assert "Someone" in text and "CC0" in text and "File:A.png" in text and "wiki-gone.png" in text
    assert cal.find_info(tmp_path / "nowhere") == ([], [])
