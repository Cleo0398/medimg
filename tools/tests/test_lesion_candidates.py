"""Lesion candidate search. Run from `tools/`: python -m unittest tests.test_lesion_candidates"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import ClassVar
from unittest import mock

import fetch_samples as fs
import lesion_candidates as lc

BOX_HEADER = "Image Index,Finding Label,Bbox [x,y,w,h],,,"
ENTRY_HEADER = (
    "Image Index,Finding Labels,Follow-up #,Patient ID,Patient Age,Patient Gender,View Position"
)


def box_csv(*rows: str) -> str:
    return "\n".join([BOX_HEADER, *rows]) + "\n"


def entry_csv(*rows: str) -> str:
    return "\n".join([ENTRY_HEADER, *rows]) + "\n"


def box_row(image_id: str, label: str, x="10.5", y="20.25", w="30.0", h="40.75") -> str:
    return f"{image_id}.png,{label},{x},{y},{w},{h},,,"


def entry_row(image_id: str, labels: str, age=50, sex="M", view="PA") -> str:
    patient = int(image_id[:8])
    follow_up = int(image_id[9:])
    return f"{image_id}.png,{labels},{follow_up},{patient},{age},{sex},{view}"


class ParseBoxesTest(unittest.TestCase):
    def test_reads_the_real_header_shape_and_float_coordinates(self):
        text = box_csv(
            box_row("00011157_001", "Mass", "612.5", "398.125", "120.0", "90.5"),
            "00013118_008.png,Atelectasis,225.084745762712,547.019216949153,86.7796610169492,"
            "79.1864406779661,,,",
        )
        boxes = lc.parse_boxes(text)
        self.assertEqual(boxes[0], lc.Box("00011157_001", "Mass", 612.5, 398.125, 120.0, 90.5))
        self.assertEqual(len(boxes), 2)
        self.assertEqual(boxes[1].image_id, "00013118_008")
        self.assertAlmostEqual(boxes[1].w, 86.7796610169492)

    def test_the_png_suffix_is_removed_and_blank_lines_are_skipped(self):
        boxes = lc.parse_boxes(box_csv(box_row("00000001_000", "Nodule"), ""))
        self.assertEqual([b.image_id for b in boxes], ["00000001_000"])

    def test_a_row_with_a_bad_number_names_the_image(self):
        with self.assertRaisesRegex(lc.SearchError, "00000001_000"):
            lc.parse_boxes(box_csv(box_row("00000001_000", "Mass", x="abc")))

    def test_a_row_that_is_too_short_names_the_image(self):
        with self.assertRaisesRegex(lc.SearchError, "00000001_000"):
            lc.parse_boxes(box_csv("00000001_000.png,Mass,1,2"))


class ParseEntriesTest(unittest.TestCase):
    TEXT = entry_csv(
        entry_row("00000001_000", "Cardiomegaly", 57, "M", "PA"),
        entry_row("00000002_001", "Mass|Nodule", 80, "F", "AP"),
        entry_row("00000003_000", "No Finding", 29, "M", "PA"),
    )

    def test_reads_every_row(self):
        entries = lc.parse_entries(self.TEXT)
        self.assertEqual(
            entries["00000001_000"],
            lc.Entry("00000001_000", ("Cardiomegaly",), 57, "M", "PA", 1),
        )
        self.assertEqual(entries["00000002_001"].findings, ("Mass", "Nodule"))
        self.assertEqual(entries["00000002_001"].patient, 2)
        self.assertEqual(entries["00000003_000"].age, 29)
        self.assertEqual(len(entries), 3)


def candidate_inputs(*, extra_boxes=(), extra_entries=()):
    boxes = lc.parse_boxes(
        box_csv(
            box_row("00000001_000", "Mass"),  # keeps: PA, age 40, "Mass" alone
            box_row("00000002_000", "Mass"),  # "Mass|Nodule"
            box_row("00000003_000", "Mass"),  # "Mass|Effusion"
            box_row("00000004_000", "Mass"),  # AP
            box_row("00000005_000", "Mass"),  # age 17
            box_row("00000006_000", "Mass"),  # two boxes
            box_row("00000006_000", "Mass", x="99"),
            box_row("00000007_000", "Mass"),  # age 18
            box_row("00000008_000", "Nodule"),  # round 2
            box_row("00000009_000", "Nodule"),  # round 2, no entry row: skipped
            *extra_boxes,
        )
    )
    entries = lc.parse_entries(
        entry_csv(
            entry_row("00000001_000", "Mass", 40),
            entry_row("00000002_000", "Mass|Nodule"),
            entry_row("00000003_000", "Mass|Effusion"),
            entry_row("00000004_000", "Mass", view="AP"),
            entry_row("00000005_000", "Mass", 17),
            entry_row("00000006_000", "Mass"),
            entry_row("00000007_000", "Mass", 18, "F"),
            entry_row("00000008_000", "Nodule", 61),
            *extra_entries,
        )
    )
    return boxes, entries


class CandidatesTest(unittest.TestCase):
    def test_round_one_gives_mass_only_with_every_rule_applied(self):
        boxes, entries = candidate_inputs()
        found = lc.candidates(boxes, entries, 1)
        self.assertEqual([c.image_id for c in found], ["00000001_000", "00000007_000"])
        first = found[0]
        self.assertEqual(
            (first.label, first.age, first.sex, first.view, first.patient),
            ("Mass", 40, "M", "PA", 1),
        )
        self.assertEqual(first.box, (10.5, 20.25, 30.0, 40.75))

    def test_age_18_is_kept_and_age_17_is_not(self):
        boxes, entries = candidate_inputs()
        ids = [c.image_id for c in lc.candidates(boxes, entries, 1)]
        self.assertIn("00000007_000", ids)
        self.assertNotIn("00000005_000", ids)

    def test_round_two_gives_nodule_only(self):
        boxes, entries = candidate_inputs()
        found = lc.candidates(boxes, entries, 2)
        self.assertEqual([c.image_id for c in found], ["00000008_000"])
        self.assertEqual(found[0].label, "Nodule")

    def test_sorted_by_id_whatever_the_row_order(self):
        boxes, entries = candidate_inputs()
        ids = [c.image_id for c in lc.candidates(boxes[::-1], entries, 1)]
        self.assertEqual(ids, sorted(ids))

    def test_only_rounds_one_and_two_exist(self):
        boxes, entries = candidate_inputs()
        for bad in (0, 3, -1):
            with self.assertRaises(lc.SearchError):
                lc.candidates(boxes, entries, bad)

    def test_more_than_twenty_is_an_error_not_a_cut(self):
        ids = [f"{n:08d}_000" for n in range(100, 121)]  # 21
        boxes = lc.parse_boxes(box_csv(*(box_row(i, "Mass") for i in ids)))
        entries = lc.parse_entries(entry_csv(*(entry_row(i, "Mass") for i in ids)))
        with self.assertRaisesRegex(lc.SearchError, "21"):
            lc.candidates(boxes, entries, 1)
        self.assertEqual(len(lc.candidates(boxes[:20], entries, 1)), 20)


class ReadRoundTest(unittest.TestCase):
    def test_a_single_number(self):
        self.assertEqual(lc.read_round("1\n"), 1)
        self.assertEqual(lc.read_round("2"), 2)

    def test_comment_lines_are_ignored(self):
        self.assertEqual(lc.read_round("# retry: network\n1\n"), 1)
        self.assertEqual(lc.read_round("\n1\n# later note\n"), 1)

    def test_anything_else_is_refused(self):
        for bad in ("", "\n", "# only a note\n", "3", "0", "1\n2\n", "one", "1 2"):
            with self.subTest(bad=bad), self.assertRaises(lc.SearchError):
                lc.read_round(bad)


class PinnedValuesTest(unittest.TestCase):
    def test_the_box_list_is_pinned_at_the_same_revision_as_the_images(self):
        self.assertIn(fs.XRAY_REVISION, lc.BBOX_CSV_URL)
        self.assertTrue(lc.BBOX_CSV_URL.endswith("/data/BBox_List_2017.csv"))
        self.assertEqual(
            lc.BBOX_CSV_SHA256,
            "0bbfea9d4c4e9771481b3023b1bc9f0df9dea924453b12986beb29b0c4d0c95b",
        )

    def test_the_limits(self):
        self.assertEqual(lc.LESION_LABELS, ("Mass", "Nodule"))
        self.assertEqual(lc.MAX_CANDIDATES, 20)
        self.assertEqual(lc.MIN_AGE, 18)


def candidate(image_id="00000001_000", label="Mass", patient=None, box=(10.5, 20.25, 30.0, 40.75)):
    return lc.Candidate(
        image_id, label, 50, "M", "PA", int(image_id[:8]) if patient is None else patient, box
    )


class LocateTest(unittest.TestCase):
    def test_each_candidate_is_found_by_file_name_whatever_the_folder(self):
        listings = {
            "images_001": ["images/", "images/00000001_000.png", "images/00000009_000.png"],
            "images_005": ["00000005_000.png", "deep/er/00000006_000.png"],
        }
        found = lc.locate(
            [candidate("00000001_000"), candidate("00000005_000"), candidate("00000006_000")],
            listings,
        )
        self.assertEqual([f.archive for f in found], ["images_001", "images_005", "images_005"])
        self.assertEqual(found[2].member, "deep/er/00000006_000.png")
        self.assertEqual(found[0].candidate.image_id, "00000001_000")

    def test_a_candidate_in_no_archive_is_marked_not_in_the_mirror(self):
        found = lc.locate([candidate("00000007_000")], {"images_001": ["00000001_000.png"]})
        self.assertIsNone(found[0].archive)
        self.assertEqual(found[0].status, "not in the mirror")

    def test_a_png_suffix_is_needed(self):
        found = lc.locate([candidate("00000001_000")], {"images_001": ["00000001_000.txt"]})
        self.assertIsNone(found[0].archive)


def label_csv(patients, labels="No Finding"):
    return entry_csv(*(entry_row(f"{p:08d}_000", labels) for p in patients))


def names(patients):
    return {f"{p:08d}_000.png" for p in patients}


class ReferenceBlockedTest(unittest.TestCase):
    CAPS: ClassVar[dict[str, int]] = dict(
        fit_cap=fs.REFERENCE_FIT,
        held_out_cap=fs.REFERENCE_HELD_OUT,
        extra_fit=fs.REFERENCE_EXTRA_FIT,
        threshold_cap=fs.REFERENCE_THRESHOLD,
        test_cap=fs.REFERENCE_TEST,
    )

    def test_it_compares_the_sets_with_and_without_the_patient_using_the_fetchers_caps(self):
        calls = []

        def select(csv_text, names_1, names_2, exclude, **caps):
            calls.append((set(exclude), caps))
            return (["b"] if 7 in exclude else ["a"], [], [])

        base = {3}
        self.assertTrue(
            lc.reference_blocked(candidate(patient=7), "csv", {"x"}, {"y"}, base, select=select)
        )
        self.assertEqual([c[0] for c in calls], [{3}, {3, 7}])
        self.assertEqual(calls[0][1], self.CAPS)
        self.assertEqual(base, {3})

    def test_equal_sets_are_not_blocked(self):
        def select(*_args, **_caps):
            return (["a"], ["b"], ["c"])

        self.assertFalse(
            lc.reference_blocked(candidate(patient=7), "csv", set(), set(), set(), select=select)
        )

    def test_a_change_in_any_one_set_blocks(self):
        for position in range(3):

            def select(_csv, _n1, _n2, exclude, position=position, **_caps):
                sets = [["a"], ["b"], ["c"]]
                if 7 in exclude:
                    sets[position] = ["z"]
                return tuple(sets)

            self.assertTrue(
                lc.reference_blocked(
                    candidate(patient=7), "csv", set(), set(), set(), select=select
                )
            )

    def test_real_selection_a_selected_patient_blocks_and_one_outside_does_not(self):
        csv_text = label_csv([*range(1, 31), *range(101, 131), 5000])
        names_1, names_2 = names(range(1, 31)), names(range(101, 131))
        selected = candidate("00000005_000")
        in_second = candidate("00000110_000")
        outside = candidate("00005000_000")
        for inside in (selected, in_second):
            self.assertTrue(lc.reference_blocked(inside, csv_text, names_1, names_2, set()))
        self.assertFalse(lc.reference_blocked(outside, csv_text, names_1, names_2, set()))

    def test_a_patient_already_excluded_does_not_change_anything(self):
        csv_text = label_csv(range(1, 31))
        self.assertFalse(
            lc.reference_blocked(
                candidate("00000005_000"), csv_text, names(range(1, 31)), set(), {5}
            )
        )


class WriteCandidateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)

    def test_writes_the_image_and_its_meta(self):
        png = b"PNG bytes" * 20
        lc.write_candidate(self.dest, candidate("00000005_000", "Nodule"), png, "images_005")
        folder = self.dest / "cxr-00000005_000"
        self.assertEqual((folder / "xray.png").read_bytes(), png)
        meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(
            meta,
            {
                "image_id": "00000005_000",
                "label": "Nodule",
                "finding": "nodule",
                "age": 50,
                "sex": "M",
                "view": "PA",
                "archive": "images_005",
                "box": [10.5, 20.25, 30.0, 40.75],
                "sha256": hashlib.sha256(png).hexdigest(),
                "size": len(png),
            },
        )
        self.assertEqual(sorted(p.name for p in folder.iterdir()), ["meta.json", "xray.png"])

    def test_an_error_leaves_no_file(self):
        with (
            mock.patch.object(Path, "replace", side_effect=OSError("disk full")),
            self.assertRaises(OSError),
        ):
            lc.write_candidate(self.dest, candidate(), b"PNG", "images_001")
        folder = self.dest / "cxr-00000001_000"
        self.assertEqual(list(folder.iterdir()) if folder.exists() else [], [])


class MainTest(unittest.TestCase):
    """A fake mirror: 12 tiny archives, the two lists, and the pinned values patched to match."""

    PNGS: ClassVar[dict[str, bytes]] = {
        "00000001_000": b"PNG one " * 30,  # Mass, images_001, patient 1: held by the guard
        "00000200_000": b"PNG two " * 40,  # Mass, images_003
        "00000300_000": b"PNG three " * 20,  # Mass, in no archive
        "00000400_000": b"PNG four " * 25,  # Mass, images_012
    }

    def setUp(self):
        self.label_csv = entry_csv(
            *(entry_row(f"{p:08d}_000", "No Finding") for p in range(2, 30)),
            entry_row("00000001_000", "Mass", 61, "F"),
            entry_row("00000200_000", "Mass", 44),
            entry_row("00000300_000", "Mass", 33),
            entry_row("00000400_000", "Mass", 77, "F"),
            entry_row("00000500_000", "Nodule", 50),
        )
        self.box_csv = box_csv(
            box_row("00000001_000", "Mass"),
            box_row("00000200_000", "Mass", "100", "200", "50", "60"),
            box_row("00000300_000", "Mass"),
            box_row("00000400_000", "Mass"),
            box_row("00000500_000", "Nodule"),
        )
        contents = {f"images_{n:03d}": {} for n in range(1, 13)}
        contents["images_001"] = {
            "00000001_000": self.PNGS["00000001_000"],
            **{f"{p:08d}_000": b"filler" for p in range(2, 30)},
        }
        contents["images_003"] = {"00000200_000": self.PNGS["00000200_000"]}
        contents["images_012"] = {"00000400_000": self.PNGS["00000400_000"]}
        self.zips = {name: self.make_zip(files) for name, files in contents.items()}
        self.sizes = {name: len(data) for name, data in self.zips.items()}
        self.opened: list[str] = []
        self.fetched: list[str] = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name) / "candidates"
        for patcher in (
            mock.patch.dict(fs.XRAY_ARCHIVES, self.sizes),
            mock.patch.object(lc, "BBOX_CSV_SHA256", self.sha(self.box_csv)),
            mock.patch.object(fs, "REFERENCE_CSV_SHA256", self.sha(self.label_csv)),
            mock.patch.object(fs, "REFERENCE_FIT", 6),
            mock.patch.object(fs, "REFERENCE_HELD_OUT", 3),
            mock.patch.object(fs, "REFERENCE_EXTRA_FIT", 4),
            mock.patch.object(fs, "REFERENCE_THRESHOLD", 8),
            mock.patch.object(fs, "REFERENCE_TEST", 8),
            mock.patch.object(fs, "XRAY_SAMPLES", ()),
            mock.patch.object(fs, "XRAY_CALIBRATION", ()),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    @staticmethod
    def make_zip(files: dict[str, bytes]) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("images/", b"")
            for image_id, data in files.items():
                zf.writestr(f"images/{image_id}.png", data, compress_type=zipfile.ZIP_DEFLATED)
        return buf.getvalue()

    @staticmethod
    def sha(text: str) -> str:
        return hashlib.sha256(text.encode()).hexdigest()

    def open_source(self, url: str):
        self.opened.append(url)
        for name, data in self.zips.items():
            if url == fs.archive_url(name):
                return fs.BytesSource(data)
        raise AssertionError(url)

    def fetch_bytes(self, url: str, **_kwargs) -> bytes:
        self.fetched.append(url)
        if url == lc.BBOX_CSV_URL:
            return self.box_csv.encode()
        if url == fs.REFERENCE_CSV_URL:
            return self.label_csv.encode()
        raise AssertionError(url)

    def run_main(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = lc.main(
                [*args, "--dest", str(self.dest)],
                open_source=self.open_source,
                fetch_bytes=self.fetch_bytes,
            )
        return code, out.getvalue(), err.getvalue()

    def test_round_one_writes_the_folders_and_the_table(self):
        code, _, err = self.run_main("--round", "1")
        self.assertEqual(code, 0, err)
        for image_id in ("00000200_000", "00000400_000"):
            folder = self.dest / f"cxr-{image_id}"
            self.assertEqual((folder / "xray.png").read_bytes(), self.PNGS[image_id])
            meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
            self.assertEqual(meta["label"], "Mass")
            self.assertEqual(meta["sha256"], hashlib.sha256(self.PNGS[image_id]).hexdigest())
        self.assertEqual(
            json.loads((self.dest / "cxr-00000200_000" / "meta.json").read_text("utf-8"))[
                "archive"
            ],
            "images_003",
        )
        self.assertFalse((self.dest / "cxr-00000001_000").exists())  # blocked
        self.assertFalse((self.dest / "cxr-00000300_000").exists())  # not in the mirror
        self.assertFalse((self.dest / "cxr-00000500_000").exists())  # a Nodule: round 2
        table = (self.dest / "fetched.md").read_text(encoding="utf-8")
        rows = {
            line.split("|")[1].strip(): [c.strip() for c in line.split("|")[2:-1]]
            for line in table.splitlines()
            if line.startswith("| 0")
        }
        self.assertEqual(
            sorted(rows), ["00000001_000", "00000200_000", "00000300_000", "00000400_000"]
        )
        self.assertEqual(rows["00000001_000"][:2], ["images_001", "blocked"])
        self.assertEqual(rows["00000300_000"][:2], ["-", "not in the mirror"])
        png = self.PNGS["00000200_000"]
        self.assertEqual(
            rows["00000200_000"],
            ["images_003", "fetched", str(len(png)), hashlib.sha256(png).hexdigest()],
        )

    def test_every_archive_is_opened_once_and_both_lists_are_fetched_once(self):
        self.run_main("--round", "1")
        self.assertEqual(sorted(self.opened), sorted(fs.archive_url(n) for n in self.zips))
        self.assertEqual(sorted(self.fetched), sorted([lc.BBOX_CSV_URL, fs.REFERENCE_CSV_URL]))

    def test_the_round_file_is_read(self):
        round_file = self.dest.parent / "round.txt"
        round_file.write_text("# retry: network\n2\n", encoding="utf-8")
        code, _, err = self.run_main("--round-file", str(round_file))
        self.assertEqual(code, 0, err)
        table = (self.dest / "fetched.md").read_text(encoding="utf-8")
        self.assertIn("00000500_000", table)
        self.assertNotIn("00000200_000", table)

    def test_a_bad_round_file_exits_1(self):
        round_file = self.dest.parent / "round.txt"
        round_file.write_text("3\n", encoding="utf-8")
        code, _, err = self.run_main("--round-file", str(round_file))
        self.assertEqual(code, 1)
        self.assertIn("1 or 2", err)
        self.assertEqual(self.opened, [])

    def test_a_csv_checksum_mismatch_exits_1_and_fetches_nothing(self):
        self.box_csv += "tampered\n"
        code, _, err = self.run_main("--round", "1")
        self.assertEqual(code, 1)
        self.assertIn("checksum", err)
        self.assertIn(lc.BBOX_CSV_URL, err)
        self.assertFalse(list(self.dest.glob("cxr-*")))

    def test_a_wrong_archive_size_exits_1_and_names_the_archive(self):
        with mock.patch.dict(fs.XRAY_ARCHIVES, {"images_007": self.sizes["images_007"] + 1}):
            code, _, err = self.run_main("--round", "1")
        self.assertEqual(code, 1)
        self.assertIn("no longer served", err)
        self.assertIn(fs.archive_url("images_007"), err)
        self.assertFalse(list(self.dest.glob("cxr-*")))
        self.assertFalse((self.dest / "fetched.md").exists())

    def test_a_round_needs_one_of_the_two_options(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            lc.main(["--dest", str(self.dest)], open_source=self.open_source)


if __name__ == "__main__":
    unittest.main()
