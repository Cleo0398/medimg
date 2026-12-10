"""Pure parts of scripts/score_samples.py (no torch, no weights)."""

from __future__ import annotations

import io
import json

import numpy as np
import pytest
from PIL import Image

from scripts import score_samples
from scripts.score_samples import (
    LESION_MAX_RANK,
    LESION_MIN_SCORE,
    SampleError,
    decide,
    expected_labels,
    heat_peak,
    input_check_cell,
    input_check_failed,
    label_rank,
    lesion_verdict,
    main,
    peak_in_box,
    read_nih_label,
    read_sample_meta,
    table_header,
    table_row,
    top_findings,
)
from worker.pipelines.base import Finding, PipelineOutput
from worker.pipelines.input_check import InputCheck, Stats
from worker.pipelines.input_check import decide as check_decide

FINDINGS = [
    Finding("Cardiomegaly", 0.91),
    Finding("Effusion", 0.49),
    Finding("Mass", 0.50),
    Finding("Nodule", 0.10),
]


def test_expected_labels_maps_nih_to_model_names():
    assert expected_labels("Cardiomegaly") == ["Cardiomegaly"]
    assert expected_labels("Effusion|Mass") == ["Effusion", "Mass"]
    assert expected_labels("No Finding") == []


def test_expected_labels_rejects_unknown_label():
    with pytest.raises(SampleError):
        expected_labels("Moon")
    with pytest.raises(SampleError):
        expected_labels("")


def test_decide_passes_when_expected_label_is_above_threshold():
    verdict = decide(["Cardiomegaly"], FINDINGS, 0.5)
    assert verdict.ok
    assert verdict.matched == [("Cardiomegaly", 0.91)]


def test_decide_threshold_is_inclusive_like_the_pipeline():
    assert decide(["Mass"], FINDINGS, 0.5).ok


def test_decide_fails_below_threshold_or_unscored():
    verdict = decide(["Effusion", "Hernia"], FINDINGS, 0.5)
    assert not verdict.ok
    assert verdict.missed == [("Effusion", 0.49), ("Hernia", None)]


def test_decide_one_of_several_is_enough():
    assert decide(["Effusion", "Cardiomegaly"], FINDINGS, 0.5).ok


def test_decide_no_finding_always_passes():
    assert decide([], FINDINGS, 0.99).ok


def test_top_findings_sorted_and_limited():
    assert top_findings(FINDINGS, 2) == [("Cardiomegaly", 0.91), ("Mass", 0.50)]


def test_heat_peak_locates_hot_area():
    alpha = np.zeros((100, 200), dtype=np.uint8)
    alpha[10:20, 150:170] = 150
    alpha[60:70, 20:30] = 40  # cooler, below 80 % of the max
    x, y = heat_peak(alpha)
    assert x == pytest.approx(0.80, abs=0.01)
    assert y == pytest.approx(0.15, abs=0.01)


def test_heat_peak_empty_is_none():
    assert heat_peak(np.zeros((4, 4), dtype=np.uint8)) is None


def test_read_nih_label(tmp_path):
    (tmp_path / "meta.json").write_text(
        json.dumps({"image_id": "00000045_000", "label": "Cardiomegaly"}), encoding="utf-8"
    )
    assert read_nih_label(tmp_path / "xray.png") == ("00000045_000", "Cardiomegaly")
    with pytest.raises(SampleError):
        read_nih_label(tmp_path / "missing" / "xray.png")


def test_main_reports_missing_meta_with_exit_2(tmp_path, capsys):
    png = tmp_path / "xray.png"
    png.write_bytes(b"x")
    assert main([str(png), "--out", str(tmp_path / "out")]) == 2
    assert "meta.json" in capsys.readouterr().err


# ------------------------------------------------------------------ the input check column
GOOD = Stats(p01=0.05, p05=0.10, p95=0.80, p99=0.90)
OK_CHECK = check_decide(512, 512, GOOD, 1.0, 1.09)
WARNED = check_decide(512, 512, GOOD, 3.0, 3.2)


def test_the_row_shows_the_outcome_reasons_and_score():
    assert input_check_cell(OK_CHECK) == "OK (1.09)"
    assert input_check_cell(WARNED) == "WARNING NOT_CHEST_XRAY (3.20)"
    assert input_check_cell(InputCheck.unavailable(OSError("/secret"))) == "UNAVAILABLE (OSError)"
    assert input_check_cell(None) == "none"
    verdict = decide([], FINDINGS, 0.5)
    row = table_row("id1", "No Finding", [], verdict, FINDINGS, {}, WARNED)
    assert row.endswith("| WARNING NOT_CHEST_XRAY (3.20) |")
    assert row.count("|") == table_header(0.5)[3].count("|")


def test_anything_but_ok_fails():
    assert not input_check_failed(OK_CHECK)
    assert input_check_failed(WARNED)
    assert input_check_failed(InputCheck.unavailable(OSError()))
    assert input_check_failed(None)


class FixedPipeline:
    def __init__(self, check):
        self.check = check

    def run(self, data, params, progress):
        return PipelineOutput("v", FINDINGS, {}, input_check=self.check)


def run_main(tmp_path, monkeypatch, capsys, check):
    import worker.pipelines.cxr_multilabel as module

    folder = tmp_path / "cxr-00000045_000"
    folder.mkdir()
    (folder / "xray.png").write_bytes(b"png")
    (folder / "meta.json").write_text(
        json.dumps({"image_id": "00000045_000", "label": "No Finding"}), encoding="utf-8"
    )
    monkeypatch.setattr(module, "CxrMultilabelPipeline", lambda: FixedPipeline(check))
    code = score_samples.main([str(folder / "xray.png"), "--out", str(tmp_path / "out")])
    return code, capsys.readouterr()


def test_a_warned_sample_makes_the_run_fail_and_names_it(tmp_path, monkeypatch, capsys):
    code, out = run_main(tmp_path, monkeypatch, capsys, WARNED)
    assert code == 1
    assert "00000045_000" in out.err and "WARNING NOT_CHEST_XRAY" in out.err
    assert "Input check" in out.out


def test_an_ok_sample_passes(tmp_path, monkeypatch, capsys):
    code, out = run_main(tmp_path, monkeypatch, capsys, OK_CHECK)
    assert code == 0
    assert "OK (1.09)" in out.out


# ------------------------------------------------------------------ the lesion rule (NIH box)
SIZE = (1024, 1024)
BOX = (256.0, 128.0, 512.0, 256.0)  # x 256..768, y 128..384


def at(px, py):
    """A peak given in pixels, as the fractions heat_peak returns."""
    return (px / SIZE[0], py / SIZE[1])


def test_peak_in_box_inside():
    assert peak_in_box(at(500, 250), BOX, SIZE)


def test_peak_in_box_on_each_edge_counts_as_inside():
    assert peak_in_box(at(256, 250), BOX, SIZE)  # left
    assert peak_in_box(at(768, 250), BOX, SIZE)  # right
    assert peak_in_box(at(500, 128), BOX, SIZE)  # top
    assert peak_in_box(at(500, 384), BOX, SIZE)  # bottom


def test_peak_in_box_one_pixel_outside_is_outside():
    assert not peak_in_box(at(769, 250), BOX, SIZE)  # right
    assert not peak_in_box(at(500, 127), BOX, SIZE)  # above the top
    assert not peak_in_box(at(255, 250), BOX, SIZE)  # left
    assert not peak_in_box(at(500, 385), BOX, SIZE)  # below the bottom


def test_peak_in_box_without_a_peak_is_false():
    assert not peak_in_box(None, BOX, SIZE)


def test_peak_in_box_uses_the_heatmap_size_not_a_fixed_one():
    assert peak_in_box((0.5, 0.5), (90, 40, 20, 20), (200, 100))


def test_label_rank_follows_the_confidence_order_of_top_findings():
    assert label_rank(FINDINGS, "Cardiomegaly") == 1
    assert label_rank(FINDINGS, "Mass") == 2
    assert label_rank(FINDINGS, "Effusion") == 3
    assert label_rank(FINDINGS, "Nodule") == 4
    assert label_rank(FINDINGS, "Hernia") is None
    names = [name for name, _ in top_findings(FINDINGS, 10)]
    assert [label_rank(FINDINGS, n) for n in names] == [1, 2, 3, 4]


def test_label_rank_ties_keep_the_pipeline_order():
    tied = [Finding("A", 0.7), Finding("B", 0.7), Finding("C", 0.7)]
    assert [label_rank(tied, n) for n in ("A", "B", "C")] == [1, 2, 3]


def test_label_rank_ignores_findings_without_a_score():
    assert label_rank([Finding("A", None), Finding("B", 0.2)], "B") == 1


LESION = [Finding("Mass", 0.85), Finding("Nodule", 0.30), Finding("Effusion", 0.20)]
INSIDE = at(500, 250)


def verdict(findings=LESION, peak=INSIDE, check=OK_CHECK, label="Mass"):
    return lesion_verdict(label, findings, peak, BOX, SIZE, check)


def test_the_lesion_limits():
    assert LESION_MIN_SCORE == 0.60
    assert LESION_MAX_RANK == 3


def test_lesion_verdict_all_pass():
    result = verdict()
    assert result.ok
    assert result.reasons == []


def test_lesion_verdict_score_below_the_minimum():
    result = verdict([Finding("Mass", 0.59), Finding("Nodule", 0.30)])
    assert not result.ok
    assert result.reasons == ["score < 0.60"]


def test_lesion_verdict_score_at_the_minimum_passes():
    assert verdict([Finding("Mass", 0.60)]).ok


def test_lesion_verdict_rank_below_three():
    findings = [
        Finding("A", 0.95),
        Finding("B", 0.90),
        Finding("C", 0.80),
        Finding("Mass", 0.70),
    ]
    result = verdict(findings)
    assert not result.ok
    assert result.reasons == ["rank > 3"]


def test_lesion_verdict_rank_three_passes():
    findings = [Finding("A", 0.95), Finding("B", 0.90), Finding("Mass", 0.80)]
    assert verdict(findings).ok


def test_lesion_verdict_peak_outside_the_box():
    result = verdict(peak=at(900, 900))
    assert not result.ok
    assert result.reasons == ["peak outside box"]


def test_lesion_verdict_no_heatmap():
    result = verdict(peak=None)
    assert not result.ok
    assert result.reasons == ["no heatmap"]


def test_lesion_verdict_input_check_not_ok():
    result = verdict(check=WARNED)
    assert not result.ok
    assert result.reasons == ["input check not OK"]
    assert not verdict(check=None).ok


def test_lesion_verdict_lists_every_reason():
    result = verdict([Finding("Nodule", 0.9)], peak=None, check=WARNED)
    assert result.reasons == ["score < 0.60", "rank > 3", "no heatmap", "input check not OK"]


def test_read_sample_meta_with_and_without_a_box(tmp_path):
    (tmp_path / "meta.json").write_text(
        json.dumps({"image_id": "00000045_000", "label": "Mass", "box": [600, 380.5, 120, 90]}),
        encoding="utf-8",
    )
    meta = read_sample_meta(tmp_path / "xray.png")
    assert (meta.image_id, meta.label) == ("00000045_000", "Mass")
    assert meta.box == (600.0, 380.5, 120.0, 90.0)
    (tmp_path / "meta.json").write_text(
        json.dumps({"image_id": "00000045_000", "label": "Mass"}), encoding="utf-8"
    )
    assert read_sample_meta(tmp_path / "xray.png").box is None


def test_read_sample_meta_rejects_a_bad_box(tmp_path):
    (tmp_path / "meta.json").write_text(
        json.dumps({"image_id": "i", "label": "Mass", "box": [1, 2, 3]}), encoding="utf-8"
    )
    with pytest.raises(SampleError):
        read_sample_meta(tmp_path / "xray.png")


def test_the_table_has_a_peak_in_box_column_and_rows_keep_its_shape():
    header = table_header(0.5)
    assert "Peak in NIH box" in header[2]
    assert header[2].count("|") == header[3].count("|")
    verdict_ok = decide([], FINDINGS, 0.5)
    plain = table_row("id1", "No Finding", [], verdict_ok, FINDINGS, {}, OK_CHECK)
    assert plain.count("|") == header[3].count("|")
    boxed = table_row(
        "id1", "Mass", ["Mass"], verdict_ok, FINDINGS, {}, OK_CHECK, in_box="yes (612, 398 px)"
    )
    assert "| yes (612, 398 px) |" in boxed
    assert boxed.count("|") == header[3].count("|")
    assert "| - |" in plain  # no box: the column shows a dash


# ------------------------------------------------------------------ a boxed sample, end to end
W, H = 200, 100
HOT = (120, 30, 140, 50)  # the heatmap's hot rectangle: centre (130, 40)


def png_bytes(image):
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def heatmap_png():
    heat = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    heat.paste((255, 0, 0, 200), HOT)
    return png_bytes(heat)


class BoxedPipeline:
    def __init__(self, findings, check=OK_CHECK, with_heatmap=True):
        self.findings = findings
        self.check = check
        self.with_heatmap = with_heatmap

    def run(self, data, params, progress):
        maps = {"Mass": heatmap_png()} if self.with_heatmap else {}
        return PipelineOutput("v", self.findings, maps, input_check=self.check)


def make_boxed(tmp_path, box):
    folder = tmp_path / "cxr-00000100_000"
    folder.mkdir()
    (folder / "xray.png").write_bytes(png_bytes(Image.new("L", (W, H), 90)))
    (folder / "meta.json").write_text(
        json.dumps({"image_id": "00000100_000", "label": "Mass", "box": list(box)}),
        encoding="utf-8",
    )
    return folder / "xray.png"


def run_boxed(tmp_path, monkeypatch, capsys, box, pipeline, extra=()):
    import worker.pipelines.cxr_multilabel as module

    png = make_boxed(tmp_path, box)
    monkeypatch.setattr(module, "CxrMultilabelPipeline", lambda: pipeline)
    code = score_samples.main([*extra, str(png), "--out", str(tmp_path / "out")])
    return code, capsys.readouterr()


AROUND_PEAK = (100, 20, 60, 40)  # x 100..160, y 20..60: contains (130, 40)
ELSEWHERE = (5, 60, 40, 30)


def test_a_boxed_sample_with_its_peak_inside_passes(tmp_path, monkeypatch, capsys):
    code, out = run_boxed(tmp_path, monkeypatch, capsys, AROUND_PEAK, BoxedPipeline(LESION))
    assert code == 0, out.err
    assert "yes (130, 40 px) in 100,20 60x40" in out.out


def test_a_boxed_sample_with_its_peak_outside_fails_and_names_the_image(
    tmp_path, monkeypatch, capsys
):
    code, out = run_boxed(tmp_path, monkeypatch, capsys, ELSEWHERE, BoxedPipeline(LESION))
    assert code == 1
    assert "00000100_000" in out.err and "peak outside box" in out.err
    assert "NO (130, 40 px) in 5,60 40x30" in out.out


def test_a_boxed_sample_without_a_heatmap_fails(tmp_path, monkeypatch, capsys):
    pipeline = BoxedPipeline(LESION, with_heatmap=False)
    code, out = run_boxed(tmp_path, monkeypatch, capsys, AROUND_PEAK, pipeline)
    assert code == 1
    assert "no heatmap" in out.err


def test_a_boxed_sample_with_a_low_score_fails(tmp_path, monkeypatch, capsys):
    pipeline = BoxedPipeline([Finding("Mass", 0.55), Finding("Nodule", 0.1)])
    code, out = run_boxed(tmp_path, monkeypatch, capsys, AROUND_PEAK, pipeline)
    assert code == 1
    assert "score < 0.60" in out.err


def test_the_overlay_of_a_boxed_sample_draws_the_box_in_green(tmp_path, monkeypatch, capsys):
    run_boxed(tmp_path, monkeypatch, capsys, AROUND_PEAK, BoxedPipeline(LESION))
    overlay_png = tmp_path / "out" / "00000100_000-Mass.png"
    with Image.open(overlay_png) as img:
        rgba = img.convert("RGBA")
    assert rgba.getpixel((100, 40)) == (0, 255, 0, 255)  # left edge
    assert rgba.getpixel((101, 40)) == (0, 255, 0, 255)  # 3 px wide
    assert rgba.getpixel((102, 40)) == (0, 255, 0, 255)
    assert rgba.getpixel((130, 20)) == (0, 255, 0, 255)  # top edge
    assert rgba.getpixel((180, 90)) != (0, 255, 0, 255)  # nothing drawn elsewhere


def test_a_sample_without_a_box_gets_no_green_frame(tmp_path, monkeypatch, capsys):
    import worker.pipelines.cxr_multilabel as module

    folder = tmp_path / "cxr-00000100_000"
    folder.mkdir()
    (folder / "xray.png").write_bytes(png_bytes(Image.new("L", (W, H), 90)))
    (folder / "meta.json").write_text(
        json.dumps({"image_id": "00000100_000", "label": "Mass"}), encoding="utf-8"
    )
    monkeypatch.setattr(module, "CxrMultilabelPipeline", lambda: BoxedPipeline(LESION))
    code = score_samples.main([str(folder / "xray.png"), "--out", str(tmp_path / "out")])
    assert code == 0, capsys.readouterr().err
    with Image.open(tmp_path / "out" / "00000100_000-Mass.png") as img:
        assert img.convert("RGBA").getpixel((100, 40)) != (0, 255, 0, 255)
    assert "| - |" in (tmp_path / "out" / "summary.md").read_text(encoding="utf-8")


# ------------------------------------------------------------------ candidates mode
A_ID, B_ID = "00000100_000", "00000200_000"
LOW = [Finding("Mass", 0.40), Finding("Nodule", 0.30)]


def make_candidate(tmp_path, image_id, shade, box, **extra):
    folder = tmp_path / f"cxr-{image_id}"
    folder.mkdir()
    data = png_bytes(Image.new("L", (W, H), shade))
    (folder / "xray.png").write_bytes(data)
    meta = {
        "image_id": image_id,
        "label": "Mass",
        "box": list(box),
        "age": 44,
        "sex": "F",
        "view": "PA",
        "archive": "images_003",
        "sha256": "ab" * 32,
        "size": len(data),
    }
    meta.update(extra)
    (folder / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    return folder / "xray.png", data


class ByImagePipeline:
    """Gives the image `fail_data` a low score and an unavailable-looking check; the rest pass."""

    def __init__(self, fail_data):
        self.fail_data = fail_data

    def run(self, data, params, progress):
        failing = data == self.fail_data
        return PipelineOutput(
            "v",
            LOW if failing else LESION,
            {"Mass": heatmap_png()},
            input_check=WARNED if failing else OK_CHECK,
        )


def run_candidates(tmp_path, monkeypatch, capsys):
    import worker.pipelines.cxr_multilabel as module

    a, _ = make_candidate(tmp_path, A_ID, 90, AROUND_PEAK)
    b, b_data = make_candidate(tmp_path, B_ID, 91, ELSEWHERE)
    monkeypatch.setattr(module, "CxrMultilabelPipeline", lambda: ByImagePipeline(b_data))
    out = tmp_path / "out"
    code = score_samples.main(["--candidates", "--out", str(out), str(a), str(b)])
    return code, out, capsys.readouterr()


def table_rows(text):
    return [line for line in text.splitlines() if line.startswith("| 0")]


def test_candidates_mode_returns_0_and_writes_one_row_per_image(tmp_path, monkeypatch, capsys):
    code, out, captured = run_candidates(tmp_path, monkeypatch, capsys)
    assert code == 0, captured.err
    text = (out / "candidates.md").read_text(encoding="utf-8")
    rows = table_rows(text)
    assert [row.split("|")[1].strip() for row in rows] == [A_ID, B_ID]
    header = next(line for line in text.splitlines() if line.startswith("| Image"))
    assert all(row.count("|") == header.count("|") for row in rows)


def test_candidates_rows_carry_the_columns_the_pick_needs(tmp_path, monkeypatch, capsys):
    _, out, _ = run_candidates(tmp_path, monkeypatch, capsys)
    text = (out / "candidates.md").read_text(encoding="utf-8")
    first, second = ([cell.strip() for cell in row.split("|")[1:-1]] for row in table_rows(text))
    header = [
        cell.strip()
        for cell in next(line for line in text.splitlines() if line.startswith("| Image")).split(
            "|"
        )[1:-1]
    ]
    named = dict(zip(header, first, strict=True))
    assert named["Image"] == A_ID
    assert named["NIH label"] == "Mass"
    assert (named["Age"], named["Sex"], named["Archive"]) == ("44", "F", "images_003")
    assert named["NIH box (x, y, w, h px)"] == "100.0,20.0 60.0x40.0"
    assert named["Score"] == "0.850"  # at least three decimals
    assert named["Rank"] == "1"
    assert named["Top 3"] == "Mass 0.850, Nodule 0.300, Effusion 0.200"
    assert named["Peak (px)"] == "(130, 40)"
    assert named["In box"] == "yes"
    assert named["Input check"] == "OK (1.09)"
    assert named["Result"] == "PASS"
    assert named["SHA-256"] == "ab" * 32
    assert named["Size"] == str(len(png_bytes(Image.new("L", (W, H), 90))))
    other = dict(zip(header, second, strict=True))
    assert other["Result"].startswith("FAIL")
    for reason in ("score < 0.60", "peak outside box", "input check not OK"):
        assert reason in other["Result"]
    assert other["In box"] == "NO"
    assert other["Input check"] == "WARNING NOT_CHEST_XRAY (3.20)"


def test_candidates_mode_lists_the_passing_ids(tmp_path, monkeypatch, capsys):
    _, out, _ = run_candidates(tmp_path, monkeypatch, capsys)
    lines = (out / "candidates.md").read_text(encoding="utf-8").rstrip("\n").splitlines()
    assert lines[-1] == f"Passing: {A_ID}"


def test_candidates_mode_with_no_pass_says_none(tmp_path, monkeypatch, capsys):
    import worker.pipelines.cxr_multilabel as module

    b, b_data = make_candidate(tmp_path, B_ID, 91, ELSEWHERE)
    monkeypatch.setattr(module, "CxrMultilabelPipeline", lambda: ByImagePipeline(b_data))
    out = tmp_path / "out"
    assert score_samples.main(["--candidates", "--out", str(out), str(b)]) == 0
    assert (out / "candidates.md").read_text(encoding="utf-8").rstrip().endswith("Passing: none")


def test_candidates_mode_writes_no_summary_and_keeps_going_on_a_failed_check(
    tmp_path, monkeypatch, capsys
):
    code, out, captured = run_candidates(tmp_path, monkeypatch, capsys)
    assert code == 0
    assert not (out / "summary.md").exists()
    assert "input check is not OK" not in captured.err
    assert (out / f"{A_ID}-Mass.png").is_file()  # the overlay with the box, for the artifact


def test_candidates_mode_needs_a_box(tmp_path, monkeypatch, capsys):
    import worker.pipelines.cxr_multilabel as module

    folder = tmp_path / "cxr-x"
    folder.mkdir()
    (folder / "xray.png").write_bytes(png_bytes(Image.new("L", (W, H), 90)))
    (folder / "meta.json").write_text(
        json.dumps({"image_id": "x", "label": "Mass"}), encoding="utf-8"
    )
    monkeypatch.setattr(module, "CxrMultilabelPipeline", lambda: BoxedPipeline(LESION))
    code = score_samples.main(
        ["--candidates", "--out", str(tmp_path / "out"), str(folder / "xray.png")]
    )
    assert code == 2
    assert "box" in capsys.readouterr().err
