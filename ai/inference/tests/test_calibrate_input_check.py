"""The enforcing calibration: generators, rows, the judgement against the record, the floors for
the Commons files and the test split. No torch here; the real run is the `input-check` CI job."""

from __future__ import annotations

import dataclasses
import hashlib
import io
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

import worker.pipelines.input_check as ic
from scripts import calibrate_input_check as cal
from scripts import synthetic_inputs as si
from worker.pipelines.input_check import (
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
def make_row(name="img", block="sample", feat2=1.0, reasons=(), status="OK", kind="kind"):
    return cal.Row(
        image=name,
        block=block,
        kind=kind,
        status=status,
        reasons=tuple(reasons),
        feat_dist=feat2,
        feat_dist2=None if status == "UNAVAILABLE" else feat2,
        width=512,
        height=512,
        p01=0.01,
        p05=0.05,
        p95=0.9,
        p99=0.95,
        ms=12.34,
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
    row = cal.row_from_check("photo", "fresh", check, 15.0, "kind")
    assert row.reasons == ("LOW_RESOLUTION",) and not row.warned
    assert (row.feat_dist, row.feat_dist2, row.width, row.height) == (3.5, 4.5, 200, 180)
    assert (row.p01, row.p99, row.ms) == (0.0, 0.91, 15.0)


def test_row_from_unavailable_check_has_no_numbers():
    row = cal.row_from_check("x", "old", InputCheck.unavailable(RuntimeError("no")), 1.0)
    assert row.status == "UNAVAILABLE" and row.feat_dist is None and row.p01 is None


def test_row_formatting_shows_the_recorded_verdict_and_whether_it_was_reproduced():
    expected = cal.Expected("camera", "old", "k", "warn", 3.0, "local")
    row = make_row("camera", "old", feat2=3.0, reasons=("NOT_CHEST_XRAY",))
    assert cal.format_row(row, expected, "yes") == (
        "| camera | kind | warn | 3.000 | 3.000 | warn | yes | NOT_CHEST_XRAY | 0.050 | 0.900 | "
        "12.3 |"
    )
    gone = cal.row_from_check("x", "old", InputCheck.unavailable(OSError()), 0)
    assert "| - | - | - | - | - | NO | - | - | - | 0.0 |" in cal.format_row(gone, None, "NO")


def test_table_has_one_block_per_kind_in_order():
    rows = [make_row(f"{b}-1", b) for b in reversed(cal.BLOCKS)]
    judgement = cal.Judgement([], [], [], {})
    text = cal.format_table(rows, RECORD, judgement)
    for heading in cal.HEADINGS.values():
        assert heading in text
    assert text.count("| image | kind | recorded |") == len(cal.BLOCKS)
    positions = [text.index(f"{b}-1") for b in cal.BLOCKS]
    assert positions == sorted(positions)


# ------------------------------------------------------------------ the recorded results
def record_rows():
    rows = [
        cal.Expected(f"s{i}", "sample", "NIH sample", "ok", 1.0 + i / 10, "local") for i in range(3)
    ]
    rows += [cal.Expected(f"n{i}", "nih", "NIH", "ok", 1.2, "local") for i in range(12)]
    rows += [
        cal.Expected(f"File:chest{i}", "nonnih", "Commons chest", "ok", None, "commons")
        for i in range(10)
    ]
    kinds = ["animal"] * 3 + ["people"] * 3 + ["place"] * 3 + ["object"] * 3
    rows += [
        cal.Expected(f"File:photo{i}", "fresh", f"Commons {k}", "warn", None, "commons")
        for i, k in enumerate(kinds)
    ]
    rows += [
        cal.Expected(f"File:shot{i}", "fresh", "Commons screenshot", "warn", None, "commons")
        for i in range(2)
    ]
    rows += [
        cal.Expected(f"File:bone{i}", "other", "Commons other-body", "warn", None, "commons")
        for i in range(3)
    ]
    rows += [
        cal.Expected(f"synthetic{i}", "old", "synthetic", "warn", 5.0, "local") for i in range(2)
    ]
    rows += [cal.Expected("ct0", "fresh", "CT slice", "warn", 6.0, "local")]
    return rows


RECORD = cal.Record(record_rows(), 600, ("t7",), "a" * 64, 123)
NOT_XRAY = ("NOT_CHEST_XRAY",)


def result_rows(drop=(), change=None):
    """Results that reproduce the record, with some images dropped or changed."""
    change = change or {}
    out = []
    for e in RECORD.rows:
        if e.image in drop:
            continue
        score = e.score if e.score is not None else (5.0 if e.verdict == "warn" else 1.3)
        reasons = NOT_XRAY if e.verdict == "warn" else ()
        status = "WARNING" if reasons else "OK"
        row = make_row(e.image, e.block, score, reasons, status, e.kind)
        if e.image in change:
            row = change[e.image](row)
        out.append(row)
    return out


def with_(**over):
    return lambda row: dataclasses.replace(row, **over)


def unavailable_row(row):
    return dataclasses.replace(row, status="UNAVAILABLE", feat_dist=None, feat_dist2=None)


def split(n=600, warned=("t7",), any_warning=1, unavailable=0):
    return cal.SplitScores(n, tuple(warned), any_warning, unavailable)


def judged(rows=None, test=None, **kw):
    return cal.judge(result_rows() if rows is None else rows, RECORD, test or split(), **kw)


def test_results_that_reproduce_the_record_pass():
    j = judged()
    assert j.passed, j.problems
    assert j.skipped == [] and j.notes == []
    assert set(j.reproduced.values()) == {"yes"}


def test_a_sample_that_is_not_recorded_is_shown_and_never_fails_the_run():
    extra = [
        make_row("00009999_000", "sample", 1.09, kind="sample"),
        make_row("00009999_000 cropped to 3:4", "info", 1.4, kind="sample, altered"),
    ]
    j = judged(result_rows() + extra)
    assert j.passed, j.problems
    assert j.skipped == [] and j.notes == []
    assert "00009999_000" not in j.reproduced
    assert "00009999_000 cropped to 3:4" not in j.reproduced
    assert set(j.reproduced.values()) == {"yes"}
    text = cal.format_table(result_rows() + extra, RECORD, j)
    rows = {
        line.split("|")[1].strip(): [c.strip() for c in line.split("|")[2:-1]]
        for line in text.splitlines()
        if line.startswith("| 00009999_000")
    }
    assert sorted(rows) == ["00009999_000", "00009999_000 cropped to 3:4"]
    for cells in rows.values():
        assert cells[1] == "-"  # no recorded verdict
        assert cells[5] == "-"  # not judged, so nothing was reproduced
    assert rows["00009999_000"][0] == "sample"


def test_a_flagged_sample_or_a_calibration_image_with_any_reason_fails():
    flagged = result_rows(change={"s1": with_(reasons=NOT_XRAY, status="WARNING", feat_dist2=3.0)})
    assert any("s1" in p for p in cal.judge(flagged, RECORD, split()).problems)
    dark = result_rows(change={"n3": with_(reasons=("TOO_DARK",), status="WARNING")})
    problems = cal.judge(dark, RECORD, split()).problems
    assert any("n3" in p for p in problems)


def test_a_non_chest_row_that_is_not_flagged_fails():
    rows = result_rows(change={"synthetic1": with_(reasons=(), status="OK", feat_dist2=1.5)})
    assert any("synthetic1" in p for p in cal.judge(rows, RECORD, split()).problems)


def test_a_moved_score_fails_beyond_the_tolerance_only():
    near = result_rows(change={"s1": with_(feat_dist2=1.1 + 0.015)})
    assert cal.judge(near, RECORD, split()).passed
    far = result_rows(change={"s1": with_(feat_dist2=1.1 + 0.05)})
    assert any("s1" in p for p in cal.judge(far, RECORD, split()).problems)
    big = result_rows(change={"synthetic1": with_(feat_dist2=5.0 * 1.009)})
    assert cal.judge(big, RECORD, split()).passed  # within 1 % of a high score


def test_an_unavailable_row_fails():
    rows = result_rows(change={"s0": unavailable_row})
    assert any("s0" in p and "no score" in p for p in cal.judge(rows, RECORD, split()).problems)


@pytest.mark.parametrize("name", ["s2", "n11", "synthetic0", "ct0"])
def test_a_missing_required_image_fails_and_is_named(name):
    j = cal.judge(result_rows(drop={name}), RECORD, split())
    assert any(name in p and "required" in p for p in j.problems)


# ---- the Commons floors
def test_one_chest_xray_may_be_missing_and_is_listed_as_skipped():
    j = cal.judge(
        result_rows(drop={"File:chest4"}),
        RECORD,
        split(),
        {"File:chest4": "checksum changed"},
    )
    assert j.passed, j.problems
    assert j.skipped == ["File:chest4 (checksum changed)"]


def test_two_chest_xrays_missing_fails_and_names_both():
    j = cal.judge(result_rows(drop={"File:chest1", "File:chest2"}), RECORD, split())
    (problem,) = j.problems
    assert "8 of 10" in problem and "File:chest1" in problem and "File:chest2" in problem
    assert len(j.skipped) == 2 and all("not available" in s for s in j.skipped)


def warn(row):
    return dataclasses.replace(row, reasons=NOT_XRAY, status="WARNING", feat_dist2=3.0)


def test_at_most_one_present_chest_xray_may_be_warned():
    one = result_rows(change={"File:chest0": warn})
    assert cal.judge(one, RECORD, split()).passed
    two = result_rows(change={"File:chest0": warn, "File:chest1": warn})
    (problem,) = cal.judge(two, RECORD, split()).problems
    assert "2 of 10" in problem and "File:chest0" in problem


def test_the_allowance_counts_the_present_ones():
    rows = result_rows(drop={"File:chest9"}, change={"File:chest0": warn})
    assert cal.judge(rows, RECORD, split()).passed  # 9 present, 1 warned


def test_a_changed_score_on_a_recorded_ok_chest_xray_still_fails():
    # the four chest X-rays whose bytes did not change keep their recorded score
    record = dataclasses.replace(
        RECORD,
        rows=[
            dataclasses.replace(e, score=1.5) if e.image == "File:chest3" else e
            for e in RECORD.rows
        ],
    )
    rows = result_rows(change={"File:chest3": with_(feat_dist2=2.2)})
    assert any("File:chest3" in p for p in cal.judge(rows, record, split()).problems)


def test_ten_of_twelve_photos_are_enough_and_nine_are_not():
    assert cal.judge(result_rows(drop={"File:photo0", "File:photo5"}), RECORD, split()).passed
    j = cal.judge(result_rows(drop={"File:photo0", "File:photo5", "File:photo6"}), RECORD, split())
    (problem,) = j.problems
    assert "9 of 12" in problem and "File:photo6" in problem


def test_every_present_photo_and_screenshot_must_be_warned():
    rows = result_rows(
        change={
            "File:photo2": with_(reasons=(), status="OK", feat_dist2=2.0),
            "File:shot1": with_(reasons=(), status="OK", feat_dist2=2.4),
        }
    )
    problems = cal.judge(rows, RECORD, split()).problems
    assert any("File:photo2" in p and "not flagged" in p for p in problems)
    assert any("File:shot1" in p and "not flagged" in p for p in problems)


def test_one_of_two_screenshots_is_enough():
    assert cal.judge(result_rows(drop={"File:shot0"}), RECORD, split()).passed
    j = cal.judge(result_rows(drop={"File:shot0", "File:shot1"}), RECORD, split())
    (problem,) = j.problems
    assert "0 of 2" in problem and "File:shot0" in problem and "File:shot1" in problem


def test_other_body_radiographs_are_information_only():
    rows = result_rows(
        drop={"File:bone0"}, change={"File:bone1": with_(reasons=(), status="OK", feat_dist2=1.0)}
    )
    j = cal.judge(rows, RECORD, split())
    assert j.passed, j.problems
    assert any("File:bone1" in n for n in j.notes)
    assert "File:bone0 (not available)" in j.skipped


def test_skipped_lines_give_the_reason_the_fetch_recorded():
    j = cal.judge(
        result_rows(drop={"File:shot0"}), RECORD, split(), {"File:shot0": "checksum changed"}
    )
    assert j.skipped == ["File:shot0 (checksum changed)"]
    text = cal.format_skipped(j.skipped)
    assert "- skipped: File:shot0 (checksum changed)" in text
    assert cal.format_skipped([]) == "Skipped files: none\n"


# ---- the test split
def test_the_test_split_is_required_in_full():
    problems = cal.judge(result_rows(), RECORD, split(n=599)).problems
    assert any("599 of 600" in p for p in problems)
    assert any("not scored" in p for p in cal.judge(result_rows(), RECORD, None).problems)


def test_false_warnings_are_capped_at_one_percent_and_must_match_the_record():
    assert cal.judge(result_rows(), RECORD, split(any_warning=6)).passed
    assert any(
        "7 of 600" in p for p in cal.judge(result_rows(), RECORD, split(any_warning=7)).problems
    )
    newly = cal.judge(result_rows(), RECORD, split(warned=("t7", "t9"), any_warning=2)).problems
    assert any("newly warned" in p and "t9" in p for p in newly)
    gone = cal.judge(result_rows(), RECORD, split(warned=(), any_warning=0)).problems
    assert any("recorded as warned and now OK" in p and "t7" in p for p in gone)
    assert any(
        "no score" in p for p in cal.judge(result_rows(), RECORD, split(unavailable=2)).problems
    )


# ---- the statistics and the manifest
def test_other_statistics_than_the_recorded_fail():
    j = cal.judge(result_rows(), RECORD, split(), stats_sha256="b" * 64)
    assert any("not the recorded ones" in p for p in j.problems)
    assert cal.judge(result_rows(), RECORD, split(), stats_sha256="a" * 64).passed


def test_a_manifest_of_other_images_than_the_fit_fails():
    j = cal.judge(
        result_rows(), RECORD, split(), manifest_ids_sha256="c" * 8, stats_ids_sha256="d" * 8
    )
    assert any("other images" in p for p in j.problems)
    same = cal.judge(
        result_rows(), RECORD, split(), manifest_ids_sha256="c" * 8, stats_ids_sha256="c" * 8
    )
    assert same.passed


# ---- the committed record
def test_the_committed_record_holds_the_adopted_run():
    record = cal.load_expected()
    assert (record.ci_run, record.test_size, record.test_warned) == (
        47033658587,
        600,
        ("00002733_000",),
    )
    assert record.stats_sha256 == hashlib.sha256(ic.default_stats_path().read_bytes()).hexdigest()
    groups = [e.group for e in record.rows]
    assert (groups.count("chest"), groups.count("photo"), groups.count("screenshot")) == (10, 12, 2)
    by_block = {b: [e for e in record.rows if e.block == b] for b in cal.BLOCKS}
    assert [len(by_block[b]) for b in ("sample", "nih", "nonnih", "other", "info")] == [
        3,
        12,
        10,
        3,
        8,
    ]
    assert all(e.verdict == "ok" for b in ("sample", "nih", "nonnih") for e in by_block[b])
    assert all(e.verdict == "warn" for b in ("old", "fresh") for e in by_block[b])
    assert len({e.image for e in record.rows}) == len(record.rows)


def test_the_committed_record_names_what_the_script_generates():
    record = cal.load_expected()
    local = {e.image for e in record.rows if e.source == "local"}
    assert set(si.NON_CHEST) <= local
    assert {"stack E2E synthetic X-ray", "slow test synthetic_cxr()"} <= local
    skimage_names = {f"skimage {n}" for n in (*cal.OLD_SKIMAGE, *cal.FRESH_SKIMAGE)}
    assert skimage_names <= local
    assert {"chelsea (cat photo)", "chelsea (rgb2gray)", "astronaut"} <= local
    cts = {e.image for e in record.rows if e.kind == "CT slice"}
    assert cts == {f"{s} middle axial slice" for s in ("s0011", "s0965", "s0058", "s0223", "s0250")}
    kinds = {e.kind for e in record.rows if e.source == "commons"}
    assert kinds == {f"Commons {k}" for k in cal.WEB_BLOCKS}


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
    assert skipped == {"File:gone.png": "not available"}
    assert cal.find_web(tmp_path / "nowhere") == ([], {})
    text = cal.format_attribution([e for e, _ in found])
    assert "Someone" in text and "CC0" in text and "File:fox.png" in text


def test_the_fetch_records_why_a_file_was_skipped(tmp_path: Path):
    folder = tmp_path / "web"
    folder.mkdir()
    (folder / "sources.json").write_text("[]", encoding="utf-8")
    (folder / "skipped.json").write_text(
        json.dumps([{"title": "File:a.png", "file": "x/a.png", "reason": "checksum changed"}]),
        encoding="utf-8",
    )
    assert cal.find_web(folder)[1] == {"File:a.png": "checksum changed"}


def test_every_web_kind_has_a_block_and_a_group():
    assert cal.WEB_BLOCKS["chest"] == "nonnih" and cal.WEB_BLOCKS["other-body"] == "other"
    for kind in ("animal", "people", "place", "object", "screenshot"):
        assert cal.WEB_BLOCKS[kind] == "fresh"
    assert set(cal.GROUP_OF_KIND) == set(cal.WEB_BLOCKS) - {"other-body"}
    assert cal.FLOORS == {"chest": 9, "photo": 10, "screenshot": 1}


# ------------------------------------------------------------------ analyse and main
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
    rng = np.random.default_rng(0)
    taps = {
        "final": rng.normal(size=(100, 1024)),
        "block3": rng.normal(size=(100, 1024)),
        "block2": rng.normal(size=(100, 512)),
    }
    stats = ic.fit_feature_stats_set(taps, k=8, meta={"weights": "w"})
    return CxrInputChecker(stats)


def test_analyse_adds_both_feature_distances():
    check, ms = cal.analyse(
        si.synthetic_cxr(600, 480), layered_checker(), fake_normalize, fake_taps
    )
    assert 0.3 < check.signals["featDist"] < 3 and 0.3 < check.signals["featDist2"] < 3
    assert check.signals["width"] == 600 and ms >= 0


def tiny_world(tmp_path: Path, warned=()):
    """One sample, a test split of three images, and a record that matches them."""
    folder = tmp_path / "samples" / "cxr-00000045_000"
    folder.mkdir(parents=True)
    (folder / "xray.png").write_bytes(si.synthetic_cxr())
    test = tmp_path / "test"
    test.mkdir()
    for i in range(3):
        (test / f"nih-0000{i}_000.png").write_bytes(si.synthetic_cxr())
    record = {
        "reference": {"ci_run": 1, "stats_sha256": "0" * 64},
        "test_split": {"size": 3, "warned": list(warned)},
        "rows": [
            {
                "image": "00000045_000",
                "block": "sample",
                "kind": "NIH sample",
                "verdict": "ok",
                "score": None,
                "source": "local",
            }
        ],
    }
    path = tmp_path / "expected.json"
    path.write_text(json.dumps(record), encoding="utf-8")
    return path


def run_main(tmp_path: Path, expected: Path, *extra: str) -> int:
    return cal.main(
        [
            "--out",
            str(tmp_path / "out"),
            "--samples",
            str(tmp_path / "samples"),
            "--test-split",
            str(tmp_path / "test"),
            *extra,
        ],
        checker=layered_checker(),
        normalize=fake_normalize,
        skimage_images=lambda: [],
        features_fn=fake_taps,
        expected_path=expected,
        stats_path=tmp_path / "no-such-stats.npz",
    )


def test_main_passes_when_the_results_match_and_writes_the_summary_and_scores(tmp_path: Path):
    code = run_main(tmp_path, tiny_world(tmp_path))
    assert code == 0
    text = (tmp_path / "out" / "summary.md").read_text(encoding="utf-8")
    assert "**PASSED**" in text and "Skipped files: none" in text
    assert "Test split: 0 of 3 warned" in text
    scores = (tmp_path / "out" / "scores.csv").read_text(encoding="utf-8")
    assert scores.startswith("image,block,status,reasons,featDist,featDist2")
    assert "00000045_000,sample,OK" in scores


def test_main_exits_1_and_names_the_problem_when_a_result_changed(tmp_path: Path, capsys):
    code = run_main(tmp_path, tiny_world(tmp_path, warned=("00000_000",)))
    assert code == 1
    assert "recorded as warned and now OK" in capsys.readouterr().err
    assert "**FAILED**" in (tmp_path / "out" / "summary.md").read_text(encoding="utf-8")


def test_main_exits_1_when_the_test_split_is_missing(tmp_path: Path, capsys):
    path = tiny_world(tmp_path)
    cal_args = [
        "--out",
        str(tmp_path / "out"),
        "--samples",
        str(tmp_path / "samples"),
    ]
    code = cal.main(
        cal_args,
        checker=layered_checker(),
        normalize=fake_normalize,
        skimage_images=lambda: [],
        features_fn=fake_taps,
        expected_path=path,
        stats_path=tmp_path / "no-such-stats.npz",
    )
    assert code == 1
    assert "test split was not scored" in capsys.readouterr().err


def test_main_has_no_report_only_switch():
    with pytest.raises(SystemExit):
        cal.main(["--samples", "x", "--report-only"])
