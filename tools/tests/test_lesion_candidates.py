"""Lesion candidate search. Run from `tools/`: python -m unittest tests.test_lesion_candidates"""

from __future__ import annotations

import unittest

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
        self.assertIn(lc.fs.XRAY_REVISION, lc.BBOX_CSV_URL)
        self.assertTrue(lc.BBOX_CSV_URL.endswith("/data/BBox_List_2017.csv"))
        self.assertEqual(
            lc.BBOX_CSV_SHA256,
            "0bbfea9d4c4e9771481b3023b1bc9f0df9dea924453b12986beb29b0c4d0c95b",
        )

    def test_the_limits(self):
        self.assertEqual(lc.LESION_LABELS, ("Mass", "Nodule"))
        self.assertEqual(lc.MAX_CANDIDATES, 20)
        self.assertEqual(lc.MIN_AGE, 18)


if __name__ == "__main__":
    unittest.main()
