"""Model card consistency check. Run from `tools/`: python -m unittest discover -s tests"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import check_model_cards as cmc

SEED = """INSERT INTO ai_model (id, code, version, name, task, input_types, modality, body_part,
  labels, status)
VALUES ('00000000-0000-0000-0000-000000000001', 'cxr-multilabel', '0.1.0-xrv',
        'Chest X-ray', 'CLASSIFICATION_2D', 'IMAGE_2D', 'CR', 'CHEST',
        '["A","B","C"]',
        'ACTIVE');
INSERT INTO ai_model (id, code, version, name, task, input_types, modality, body_part,
  labels, status)
VALUES ('00000000-0000-0000-0000-000000000002', 'ct-totalseg', '2.18.0-fast',
        'CT organs', 'SEGMENTATION_3D', 'NIFTI', 'CT', NULL,
        '["liver","spleen"]',
        'ACTIVE');
"""
CXR_WORKER = (
    "DEFAULT_THRESHOLD = 0.5\nMAX_HEATMAPS = 5\n\n"
    'class Cxr:\n    model_code = "cxr-multilabel"\n    model_version = "0.1.0-xrv"\n'
)
CT_LABELS = (
    "LABELS: tuple[OrganLabel, ...] = (\n"
    '    OrganLabel("liver", "#000000", ("liver",)),\n'
    '    OrganLabel("spleen", "#111111", ("spleen",)),\n'
    ")\n"
)
CT_WORKER = (
    "MIN_VOLUME_ML = 1.0\n"
    "from worker.pipelines.totalseg_runner import TOTALSEG_VERSION\n\n"
    'class Ct:\n    model_code = "ct-totalseg"\n'
    '    model_version = f"{TOTALSEG_VERSION}-fast"\n'
)
RUNNER = 'TOTALSEG_VERSION = "2.18.0"\n'
INPUT_CHECK = 'INPUT_CHECK_VERSION = "1"\nFEAT_DIST_MAX = 2.5\n'
PYPROJECT = (
    '[project]\nname = "x"\ndependencies = [\n  "torchxrayvision==1.5.7",\n'
    '  "TotalSegmentator==2.18.0",\n  "nnunetv2==2.8.1",\n]\n'
)
SECTIONS = [
    "Model",
    "Intended use",
    "Out of scope uses",
    "Inputs",
    "Outputs",
    "Training data",
    "Licences",
    "Performance",
    "Known limits",
    "Versioning",
    "References",
]


def card(front: str, sections: list[str]) -> str:
    return f"---\n{front}\n---\n# Title\n\n" + "".join(f"## {s}\n\ntext\n\n" for s in sections)


CXR_FRONT = (
    "code: cxr-multilabel\nversion: 0.1.0-xrv\npins: torchxrayvision==1.5.7\n"
    'input_check_version: "1"\nfeat_dist_max: 2.5'
)
CT_FRONT = (
    "code: ct-totalseg\nversion: 2.18.0-fast\npins: TotalSegmentator==2.18.0, nnunetv2==2.8.1\n"
    "upstream_class_count: 117"
)
CXR_SECTIONS = [*SECTIONS[:5], "Input check", *SECTIONS[5:]]
JSON = {
    "githubBase": "https://example.test/",
    "cards": [
        {
            "code": "cxr-multilabel",
            "version": "0.1.0-xrv",
            "pins": ["torchxrayvision==1.5.7"],
            "card": "ai/model-cards/cxr-multilabel.md",
            "inputCheck": {"version": "1", "featDistMax": 2.5},
            "labelCount": 3,
            "maxHeatmaps": 5,
            "threshold": 0.5,
        },
        {
            "code": "ct-totalseg",
            "version": "2.18.0-fast",
            "pins": ["TotalSegmentator==2.18.0", "nnunetv2==2.8.1"],
            "card": "ai/model-cards/ct-totalseg.md",
            "structureCount": 2,
            "minVolumeMl": 1,
            "minSlices": 20,
            "upstreamClassCount": 117,
        },
    ],
}


def facts_with(code: str, **changes: object) -> dict:
    facts = json.loads(json.dumps(JSON))
    for entry in facts["cards"]:
        if entry["code"] == code:
            entry.update(changes)
    return facts


class CheckModelCards(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.write("backend/core-service/src/main/resources/db/migration/V2__x.sql", SEED)
        self.write("ai/inference/worker/pipelines/cxr_multilabel.py", CXR_WORKER)
        self.write("ai/inference/worker/pipelines/ct_totalseg.py", CT_WORKER)
        self.write("ai/inference/worker/pipelines/totalseg_runner.py", RUNNER)
        self.write("ai/inference/worker/pipelines/ct_labels.py", CT_LABELS)
        for name in ("dicom", "nifti", "image_stack"):
            self.write(f"ai/inference/worker/ingest/{name}.py", "MIN_SLICES = 20\n")
        self.write("ai/inference/worker/pipelines/input_check.py", INPUT_CHECK)
        self.write("ai/inference/pyproject.toml", PYPROJECT)
        self.write("ai/model-cards/README.md", "# Index\n")
        self.write("ai/model-cards/cxr-multilabel.md", card(CXR_FRONT, CXR_SECTIONS))
        self.write("ai/model-cards/ct-totalseg.md", card(CT_FRONT, SECTIONS))
        self.write("frontend/src/features/about/modelCards.json", json.dumps(JSON))
        self.write(
            "frontend/src/i18n/locales/en.ts", "export default { about: { title: 'About' } };\n"
        )
        self.write(
            "frontend/src/i18n/locales/vi.ts",
            "export default { about: { title: 'Gioi thieu' } };\n",
        )

    def write(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def replace(self, rel: str, old: str, new: str) -> None:
        path = self.root / rel
        text = path.read_text(encoding="utf-8")
        self.assertIn(old, text)
        path.write_text(text.replace(old, new), encoding="utf-8")

    def assert_red(self, *needles: str) -> None:
        errors = "\n".join(cmc.check(self.root))
        self.assertTrue(errors, "expected the check to fail")
        for needle in needles:
            self.assertIn(needle, errors)

    def test_consistent_repo_passes(self) -> None:
        self.assertEqual(cmc.check(self.root), [])

    def test_card_version_changed(self) -> None:
        self.replace(
            "ai/model-cards/ct-totalseg.md", "version: 2.18.0-fast", "version: 2.19.0-fast"
        )
        self.assert_red(
            "ct-totalseg.md: version vs Flyway seed",
            "version vs worker",
            "modelCards.json: ct-totalseg version",
        )

    def test_seed_version_changed(self) -> None:
        self.replace(
            "backend/core-service/src/main/resources/db/migration/V2__x.sql",
            "'0.1.0-xrv'",
            "'0.2.0-xrv'",
        )
        self.assert_red("cxr-multilabel.md: version vs Flyway seed")

    def test_worker_string_version_changed(self) -> None:
        self.replace("ai/inference/worker/pipelines/cxr_multilabel.py", "0.1.0-xrv", "0.3.0-xrv")
        self.assert_red("cxr-multilabel.md: version vs worker model_version")

    def test_worker_f_string_constant_changed(self) -> None:
        self.replace("ai/inference/worker/pipelines/totalseg_runner.py", "2.18.0", "2.20.0")
        self.assert_red("ct-totalseg.md: version vs worker model_version")

    def test_pyproject_pin_changed(self) -> None:
        self.replace("ai/inference/pyproject.toml", "nnunetv2==2.8.1", "nnunetv2==2.9.0")
        self.assert_red("nnunetv2==2.8.1' is not in ai/inference/pyproject.toml")

    def test_input_check_version_changed(self) -> None:
        self.replace("ai/inference/worker/pipelines/input_check.py", '"1"', '"2"')
        self.assert_red("input_check_version vs INPUT_CHECK_VERSION")

    def test_feat_dist_max_changed(self) -> None:
        self.replace("ai/inference/worker/pipelines/input_check.py", "2.5", "3.0")
        self.assert_red("feat_dist_max vs FEAT_DIST_MAX")

    def test_json_drift(self) -> None:
        for change, needle in (
            ({"version": "9.9.9"}, "cxr-multilabel version"),
            ({"pins": ["torchxrayvision==1.0.0"]}, "cxr-multilabel pins"),
            ({"inputCheck": {"version": "7", "featDistMax": 2.5}}, "inputCheck.version"),
            ({"inputCheck": {"version": "1", "featDistMax": 9.0}}, "inputCheck.featDistMax"),
            ({"card": "ai/model-cards/other.md"}, "cxr-multilabel card path"),
        ):
            with self.subTest(change=change):
                facts = facts_with("cxr-multilabel", **change)
                self.write("frontend/src/features/about/modelCards.json", json.dumps(facts))
                self.assert_red(needle)

    def test_json_missing_or_extra_code(self) -> None:
        facts = {"cards": [JSON["cards"][0], {"code": "other", "version": "1"}]}
        self.write("frontend/src/features/about/modelCards.json", json.dumps(facts))
        self.assert_red("ct-totalseg: missing", "other: has no card")

    def test_empty_cards_list_is_red(self) -> None:
        self.write("frontend/src/features/about/modelCards.json", json.dumps({"cards": []}))
        self.assert_red("cxr-multilabel: missing", "ct-totalseg: missing")

    def test_count_must_match_the_seed_labels(self) -> None:
        facts = facts_with("cxr-multilabel", labelCount=18)
        self.write("frontend/src/features/about/modelCards.json", json.dumps(facts))
        self.assert_red("cxr-multilabel labelCount vs Flyway seed labels")

    def drift(self, code: str, field: str, value: object) -> None:
        facts = facts_with(code, **{field: value})
        self.write("frontend/src/features/about/modelCards.json", json.dumps(facts))

    def test_label_count_drift_names_the_field(self) -> None:
        self.drift("cxr-multilabel", "labelCount", 18)
        self.assert_red("cxr-multilabel labelCount")

    def test_structure_count_must_match_the_seed_labels(self) -> None:
        self.drift("ct-totalseg", "structureCount", 21)
        self.assert_red("ct-totalseg structureCount vs Flyway seed labels")

    def test_structure_count_must_match_ct_labels(self) -> None:
        self.replace(
            "ai/inference/worker/pipelines/ct_labels.py",
            '    OrganLabel("spleen", "#111111", ("spleen",)),\n',
            '    OrganLabel("spleen", "#111111", ("spleen",)),\n'
            '    OrganLabel("heart", "#222222", ("heart",)),\n',
        )
        self.assert_red("ct-totalseg structureCount vs LABELS in ct_labels.py")

    def test_min_slices_drift(self) -> None:
        self.drift("ct-totalseg", "minSlices", 30)
        self.assert_red("ct-totalseg minSlices vs MIN_SLICES")

    def test_min_slices_must_agree_across_ingest_formats(self) -> None:
        self.replace("ai/inference/worker/ingest/nifti.py", "MIN_SLICES = 20", "MIN_SLICES = 25")
        self.assert_red("MIN_SLICES differs between ingest formats", "nifti.py")

    def test_min_volume_drift(self) -> None:
        self.drift("ct-totalseg", "minVolumeMl", 2)
        self.assert_red("ct-totalseg minVolumeMl vs MIN_VOLUME_ML")

    def test_max_heatmaps_drift(self) -> None:
        self.drift("cxr-multilabel", "maxHeatmaps", 6)
        self.assert_red("cxr-multilabel maxHeatmaps vs MAX_HEATMAPS")

    def test_threshold_drift(self) -> None:
        self.drift("cxr-multilabel", "threshold", 0.6)
        self.assert_red("cxr-multilabel threshold vs DEFAULT_THRESHOLD")

    def test_code_constant_changed(self) -> None:
        self.replace(
            "ai/inference/worker/pipelines/cxr_multilabel.py",
            "MAX_HEATMAPS = 5",
            "MAX_HEATMAPS = 4",
        )
        self.assert_red("cxr-multilabel maxHeatmaps vs MAX_HEATMAPS")

    def test_upstream_class_count_checked_against_the_card_only(self) -> None:
        self.drift("ct-totalseg", "upstreamClassCount", 118)
        self.assert_red("ct-totalseg upstreamClassCount vs the card")
        self.replace(
            "ai/model-cards/ct-totalseg.md",
            "upstream_class_count: 117",
            "upstream_class_count: 118",
        )
        self.assertEqual(cmc.check(self.root), [])

    def test_version_literal_in_a_locale(self) -> None:
        self.write("frontend/src/i18n/locales/vi.ts", "export default { a: 'Model 0.1.0-xrv' };\n")
        self.assert_red("vi.ts: version '0.1.0-xrv'")

    def test_bare_library_version_in_a_locale(self) -> None:
        for bare in ("1.5.7", "2.18.0", "2.8.1"):
            with self.subTest(bare=bare):
                self.write(
                    "frontend/src/i18n/locales/en.ts", f"export default {{ a: 'Lib {bare}.' }};\n"
                )
                self.assert_red(f"en.ts: version '{bare}'")

    def test_other_numbers_in_a_locale_are_fine(self) -> None:
        self.write(
            "frontend/src/i18n/locales/en.ts", "export default { a: '12.8.10 and 2.8.12' };\n"
        )
        self.assertEqual(cmc.check(self.root), [])

    def test_sections_out_of_order(self) -> None:
        swapped = [*SECTIONS[:1], SECTIONS[2], SECTIONS[1], *SECTIONS[3:]]
        self.write("ai/model-cards/ct-totalseg.md", card(CT_FRONT, swapped))
        self.assert_red("ct-totalseg.md: sections")

    def test_cxr_needs_the_input_check_section(self) -> None:
        self.write("ai/model-cards/cxr-multilabel.md", card(CXR_FRONT, SECTIONS))
        self.assert_red("cxr-multilabel.md: sections")

    def test_missing_json_and_cards_are_reported(self) -> None:
        (self.root / "frontend/src/features/about/modelCards.json").unlink()
        self.assert_red("modelCards.json: file is missing")


if __name__ == "__main__":
    unittest.main()
