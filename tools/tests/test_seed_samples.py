"""seed_samples.py without a server: sample descriptions and the API flow against a fake API.

Run from `tools/`: python -m unittest discover -s tests
"""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any

import fetch_samples as fs
import seed_samples as ss

META = {
    "image_id": "s0011",
    "age": "63",
    "gender": "f",
    "institute": "B",
    "study_type": "ct neck-thorax-abdomen-pelvis",
    "split": "train",
    "manufacturer": "Siemens",
    "scanner_model": "SOMATOM Definition AS+",
    "kvp": "120",
    "pathology": "no_pathology",
    "pathology_location": "",
}


class SampleInfoTest(unittest.TestCase):
    def test_title_and_description_from_meta(self):
        info = ss.sample_info("s0011", META)
        self.assertEqual(info["title"], "CT neck-thorax-abdomen-pelvis (s0011)")
        self.assertEqual(
            info["description"],
            "63-year-old female patient. Scanner: Siemens SOMATOM Definition AS+, 120 kVp. "
            "Subject s0011 of the TotalSegmentator small subset.",
        )
        self.assertEqual(
            info["source"],
            "TotalSegmentator dataset (Zenodo 10047263), CC BY 4.0, Wasserthal et al. 2023",
        )

    def test_pathology_and_lower_case_scanner(self):
        # as in the dataset's meta.csv for s0011
        meta = {
            **META,
            "pathology": "tumor",
            "pathology_location": "thorax,abdomen,pelvis",
            "manufacturer": "siemens",
            "scanner_model": "emotion 16",
        }
        self.assertIn(
            "Pathology: tumor (thorax, abdomen, pelvis). Scanner: Siemens Emotion 16, 120 kVp.",
            ss.sample_info("s0011", meta)["description"],
        )

    def test_without_meta(self):
        info = ss.sample_info("s0965", {})
        self.assertEqual(info["title"], "CT scan (s0965)")
        self.assertEqual(info["description"], "Subject s0965 of the TotalSegmentator small subset.")

    def test_lengths_fit_the_api_limits(self):
        long = {**META, "study_type": "ct " + "x" * 300, "scanner_model": "y" * 600}
        info = ss.sample_info("s0001", long)
        self.assertLessEqual(len(info["title"]), 120)
        self.assertLessEqual(len(info["description"]), 500)
        self.assertTrue(info["title"].endswith("…"))

    def test_load_meta(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            self.assertEqual(ss.load_meta(folder), {})
            (folder / "meta.json").write_text(json.dumps({"age": 63}), encoding="utf-8")
            self.assertEqual(ss.load_meta(folder), {"age": "63"})
            (folder / "meta.json").write_text("not json", encoding="utf-8")
            self.assertEqual(ss.load_meta(folder), {})


XRAY_META = {
    "image_id": "00000003_000",
    "label": "Cardiomegaly",
    "finding": "cardiomegaly",
    "age": "81",
    "sex": "F",
    "view": "PA",
}


class XrayInfoTest(unittest.TestCase):
    def test_title_names_finding_and_image(self):
        info = ss.xray_info("00000003_000", XRAY_META)
        self.assertEqual(info["title"], "Chest X-ray \u2013 cardiomegaly (NIH 00000003_000)")

    def test_no_finding_title(self):
        meta = {**XRAY_META, "label": "No Finding", "finding": "no finding"}
        self.assertEqual(
            ss.xray_info("00000003_000", meta)["title"],
            "Chest X-ray \u2013 no finding (NIH 00000003_000)",
        )

    def test_description_says_label_is_not_a_diagnosis(self):
        description = ss.xray_info("00000003_000", XRAY_META)["description"]
        self.assertTrue(
            description.startswith(
                "NIH label (text-mined from the report, not a confirmed diagnosis): Cardiomegaly."
            )
        )
        self.assertIn("Frontal PA view.", description)
        self.assertIn("81-year-old female patient.", description)

    def test_source_text(self):
        self.assertEqual(
            ss.xray_info("00000003_000", XRAY_META)["source"],
            "NIH Clinical Center \u2013 NIH ChestX-ray14, image 00000003_000.png, "
            "https://nihcc.app.box.com/v/ChestXray-NIHCC. No restrictions on use. "
            "Wang X. et al., ChestX-ray8, IEEE CVPR 2017.",
        )

    def test_every_pinned_sample_fits_the_api_limits(self):
        for sample in fs.XRAY_SAMPLES:
            info = ss.xray_info(sample.image_id, fs.xray_meta(sample))
            self.assertLessEqual(len(info["title"]), 120)
            self.assertLessEqual(len(info["description"]), 500)
            self.assertLessEqual(len(info["source"]), 300)

    def test_the_first_three_descriptions_are_unchanged(self):
        stem = "NIH label (text-mined from the report, not a confirmed diagnosis): "
        expected = {
            "00000190_000": f"{stem}No Finding. Frontal PA view. 29-year-old male patient.",
            "00000045_000": f"{stem}Cardiomegaly. Frontal PA view. 70-year-old female patient.",
            "00000025_000": f"{stem}Effusion. Frontal PA view. 71-year-old male patient.",
        }
        samples = {s.image_id: s for s in fs.XRAY_SAMPLES}
        for image_id, description in expected.items():
            info = ss.xray_info(image_id, fs.xray_meta(samples[image_id]))
            self.assertEqual(info["description"], description)

    def test_a_boxed_sample_says_where_the_heatmap_falls_after_the_label_sentence(self):
        sentence = (
            "The model's heatmap for this label is centred inside the area NIH marked on the image."
        )
        boxed = next(s for s in fs.XRAY_SAMPLES if s.box is not None)
        description = ss.xray_info(boxed.image_id, fs.xray_meta(boxed))["description"]
        self.assertTrue(description.startswith("NIH label (text-mined from the report, not a "))
        self.assertTrue(description.endswith(sentence))
        self.assertEqual(description.count(sentence), 1)
        self.assertNotIn("…", description)  # _clip cut nothing
        self.assertLessEqual(len(description), ss.DESCRIPTION_MAX)

    def test_the_sentence_needs_a_box_in_the_meta(self):
        boxed = next(s for s in fs.XRAY_SAMPLES if s.box is not None)
        meta = fs.xray_meta(boxed)
        del meta["box"]
        self.assertNotIn("heatmap", ss.xray_info(boxed.image_id, meta)["description"])
        self.assertNotIn("heatmap", ss.xray_info("00000003_000", XRAY_META)["description"])

    def test_the_source_of_the_boxed_sample_is_under_300_characters(self):
        boxed = next(s for s in fs.XRAY_SAMPLES if s.box is not None)
        info = ss.xray_info(boxed.image_id, fs.xray_meta(boxed))
        self.assertLess(len(info["source"]), 300)

    def test_without_meta_still_valid(self):
        info = ss.xray_info("00000003_000", {})
        self.assertTrue(info["title"])
        self.assertIn("00000003_000", info["title"])
        self.assertTrue(info["description"])
        self.assertIn("00000003_000.png", info["source"])


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def sleep(self, seconds: float) -> None:
        self.now += seconds

    def __call__(self) -> float:
        return self.now


class Seq:
    """Successive answers of one route; the last one repeats."""

    def __init__(self, *values: Any) -> None:
        self.values = list(values)

    def next(self) -> Any:
        return self.values.pop(0) if len(self.values) > 1 else self.values[0]


class FakeApi:
    """Records calls; answers from `routes`: (method, path) -> value or Seq."""

    def __init__(self, routes: dict[tuple[str, str], Any]) -> None:
        self.routes = routes
        self.calls: list[tuple[str, str, Any, dict | None]] = []

    def call(self, method, path, body=None, query=None, headers=None):
        self.calls.append((method, path, body, headers))
        value = self.routes[(method, path)]
        if isinstance(value, Exception):
            raise value
        return value.next() if isinstance(value, Seq) else value

    def put_file(self, url, path, content_type):
        self.calls.append(("PUT-FILE", url, path.name, {"Content-Type": content_type}))

    def paths(self, method: str) -> list[str]:
        return [path for m, path, _, _ in self.calls if m == method]


STUDY = {"id": "st1", "series": [{"id": "se1", "volumeUrl": "/medimg/v.nii.gz"}]}


def job(status: str, progress: int = 0, **extra: Any) -> dict[str, Any]:
    return {
        "jobId": "j1",
        "status": status,
        "progress": progress,
        "model": {"code": "ct-totalseg"},
        **extra,
    }


def waiter(timeout: float = 100) -> ss.Waiter:
    clock = FakeClock()
    return ss.Waiter(timeout, interval=5, sleep=clock.sleep, clock=clock)


class AnalyseCtTest(unittest.TestCase):
    def run_analyse(self, api: FakeApi, timeout: float = 100):
        with redirect_stdout(io.StringIO()):
            return ss.analyse(api, STUDY, ss.CT_KIND, waiter(timeout))

    def test_creates_a_job_and_waits_for_done(self):
        api = FakeApi(
            {
                ("GET", "/studies/st1/predictions"): [],
                ("POST", "/predictions"): {"jobId": "j1", "status": "QUEUED"},
                ("GET", "/predictions/j1"): Seq(
                    job("QUEUED"), job("RUNNING", 20), job("DONE", 100, findings=[{}, {}])
                ),
            }
        )
        result = self.run_analyse(api)
        self.assertEqual(result["status"], "DONE")
        _, _, body, headers = next(c for c in api.calls if c[0] == "POST")
        self.assertEqual(body, {"studyId": "st1", "seriesId": "se1", "modelCode": "ct-totalseg"})
        self.assertEqual(headers, {"Idempotency-Key": "seed-ct-totalseg-se1"})
        self.assertEqual(api.paths("GET").count("/predictions/j1"), 3)

    def test_already_segmented_study_is_skipped(self):
        other = {**job("DONE"), "model": {"code": "cxr-multilabel"}}
        api = FakeApi({("GET", "/studies/st1/predictions"): [job("FAILED"), job("DONE"), other]})
        self.assertIsNone(self.run_analyse(api))
        self.assertEqual(api.paths("POST"), [])

    def test_waits_for_a_job_already_running(self):
        api = FakeApi(
            {
                ("GET", "/studies/st1/predictions"): [job("RUNNING", 40)],
                ("GET", "/predictions/j1"): Seq(job("RUNNING", 60), job("DONE", 100)),
            }
        )
        self.assertEqual(self.run_analyse(api)["status"], "DONE")
        self.assertEqual(api.paths("POST"), [])

    def test_failed_job_is_an_error(self):
        api = FakeApi(
            {
                ("GET", "/studies/st1/predictions"): [],
                ("POST", "/predictions"): {"jobId": "j1"},
                ("GET", "/predictions/j1"): job("FAILED", error="out of memory"),
            }
        )
        with self.assertRaisesRegex(ss.ApiError, "j1 FAILED: out of memory"):
            self.run_analyse(api)

    def test_timeout(self):
        api = FakeApi(
            {
                ("GET", "/studies/st1/predictions"): [],
                ("POST", "/predictions"): {"jobId": "j1"},
                ("GET", "/predictions/j1"): job("RUNNING", 50),
            }
        )
        with self.assertRaisesRegex(ss.ApiError, "still RUNNING after 30 s"):
            self.run_analyse(api, timeout=30)


class SeedOneTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ct = Path(tmp.name) / "s0011" / "ct.nii.gz"
        self.ct.parent.mkdir()
        self.ct.write_bytes(b"\x1f\x8b fake ct")
        (self.ct.parent / "meta.json").write_text(json.dumps(META), encoding="utf-8")

    def seed(self, api: FakeApi, **options: Any) -> None:
        opts = ss.Options(upload_wait=waiter(), analyse_wait=waiter(), **options)
        with redirect_stdout(io.StringIO()):
            ss.seed_one(api, self.ct, ss.CT_KIND, opts)

    def test_new_case_is_uploaded_marked_and_segmented(self):
        api = FakeApi(
            {
                ("GET", "/patients"): {"content": []},
                ("POST", "/patients"): {"id": "p1", "code": "SAMPLE-S0011", "studyCount": 0},
                ("POST", "/uploads/init"): {"uploadId": "u1", "files": [{"putUrl": "/medimg/x"}]},
                ("POST", "/uploads/u1/complete"): {"status": "PROCESSING", "progress": 10},
                ("GET", "/uploads/u1"): {"status": "DONE", "studyId": "st1"},
                ("GET", "/studies/st1"): STUDY,
                ("PUT", "/patients/p1/sample"): None,
                ("GET", "/studies/st1/predictions"): [],
                ("POST", "/predictions"): {"jobId": "j1"},
                ("GET", "/predictions/j1"): job("DONE", 100),
            }
        )
        self.seed(api, analyse=True)
        methods = [(m, p) for m, p, _, _ in api.calls]
        self.assertLess(
            methods.index(("GET", "/uploads/u1")), methods.index(("PUT", "/patients/p1/sample"))
        )
        self.assertLess(
            methods.index(("PUT", "/patients/p1/sample")), methods.index(("POST", "/predictions"))
        )
        mark = next(body for m, p, body, _ in api.calls if m == "PUT")
        self.assertEqual(mark, ss.sample_info("s0011", META))

    def test_existing_study_is_marked_without_uploading(self):
        api = FakeApi(
            {
                ("GET", "/patients"): {
                    "content": [{"id": "p1", "code": "SAMPLE-S0011", "studyCount": 1}]
                },
                ("GET", "/patients/p1/studies"): [{"id": "old", "series": [{"id": "x"}]}, STUDY],
                ("PUT", "/patients/p1/sample"): None,
            }
        )
        self.seed(api)
        self.assertEqual(api.paths("POST"), [])
        self.assertEqual(api.paths("PUT"), ["/patients/p1/sample"])

    def test_failed_upload_is_an_error_and_nothing_is_marked(self):
        api = FakeApi(
            {
                ("GET", "/patients"): {
                    "content": [{"id": "p1", "code": "SAMPLE-S0011", "studyCount": 0}]
                },
                ("POST", "/uploads/init"): {"uploadId": "u1", "files": [{"putUrl": "/medimg/x"}]},
                ("POST", "/uploads/u1/complete"): {"status": "FAILED", "error": "bad file"},
            }
        )
        with self.assertRaisesRegex(ss.ApiError, "upload FAILED: bad file"):
            self.seed(api)
        self.assertEqual(api.paths("PUT"), [])


XRAY_STUDY = {"id": "st1", "series": [{"id": "se1", "imageUrl": "/medimg/x.png"}]}
XRAY_CASE = "SAMPLE-CXR-00000003_000"


def xray_job(status: str, **extra: Any) -> dict[str, Any]:
    return job(status, 100 if status == "DONE" else 0, model={"code": "cxr-multilabel"}, **extra)


class XraySeedTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.png = Path(tmp.name) / "cxr-00000003_000" / "xray.png"
        self.png.parent.mkdir()
        self.png.write_bytes(b"fake png")
        (self.png.parent / "meta.json").write_text(json.dumps(XRAY_META), encoding="utf-8")

    def seed(self, api: FakeApi, analyse: bool = True) -> None:
        opts = ss.Options(analyse=analyse, upload_wait=waiter(), analyse_wait=waiter())
        with redirect_stdout(io.StringIO()):
            ss.seed_one(api, self.png, ss.XRAY_KIND, opts)

    def new_case_routes(self) -> dict[tuple[str, str], Any]:
        return {
            ("GET", "/patients"): {"content": []},
            ("POST", "/patients"): {"id": "p1", "code": XRAY_CASE, "studyCount": 0},
            ("POST", "/uploads/init"): {"uploadId": "u1", "files": [{"putUrl": "/medimg/x"}]},
            ("POST", "/uploads/u1/complete"): {"status": "PROCESSING", "progress": 10},
            ("GET", "/uploads/u1"): {"status": "DONE", "studyId": "st1"},
            ("GET", "/studies/st1"): XRAY_STUDY,
            ("PUT", "/patients/p1/sample"): None,
            ("GET", "/studies/st1/predictions"): [],
            ("POST", "/predictions"): {"jobId": "j1"},
            ("GET", "/predictions/j1"): xray_job("DONE"),
        }

    def test_xray_new_case_is_uploaded_marked_and_analysed(self):
        api = FakeApi(self.new_case_routes())
        self.seed(api)
        created = next(body for m, p, body, _ in api.calls if (m, p) == ("POST", "/patients"))
        self.assertEqual(created["code"], XRAY_CASE)
        init = next(body for m, p, body, _ in api.calls if (m, p) == ("POST", "/uploads/init"))
        self.assertEqual(init["files"][0]["contentType"], "image/png")
        self.assertEqual(init["files"][0]["name"], "xray.png")
        self.assertEqual(init["modalityHint"], "CR")
        put = next(headers for m, _, _, headers in api.calls if m == "PUT-FILE")
        self.assertEqual(put, {"Content-Type": "image/png"})
        mark = next(body for m, p, body, _ in api.calls if m == "PUT")
        self.assertEqual(mark, ss.xray_info("00000003_000", XRAY_META))
        _, _, body, headers = next(c for c in api.calls if c[:2] == ("POST", "/predictions"))
        self.assertEqual(body["modelCode"], "cxr-multilabel")
        self.assertEqual(body["seriesId"], "se1")
        self.assertEqual(headers, {"Idempotency-Key": "seed-cxr-multilabel-se1"})
        methods = [(m, p) for m, p, _, _ in api.calls]
        steps = [
            ("POST", "/uploads/init"),
            ("PUT", "/patients/p1/sample"),
            ("POST", "/predictions"),
        ]
        positions = [methods.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))

    def test_xray_existing_study_with_image_is_not_uploaded_again(self):
        api = FakeApi(
            {
                ("GET", "/patients"): {
                    "content": [{"id": "p1", "code": XRAY_CASE, "studyCount": 1}]
                },
                ("GET", "/patients/p1/studies"): [XRAY_STUDY],
                ("PUT", "/patients/p1/sample"): None,
            }
        )
        self.seed(api, analyse=False)
        self.assertEqual(api.paths("POST"), [])
        self.assertEqual(api.paths("PUT-FILE"), [])
        self.assertEqual(api.paths("PUT"), ["/patients/p1/sample"])

    def test_second_run_creates_nothing(self):
        api = FakeApi(
            {
                ("GET", "/patients"): {
                    "content": [{"id": "p1", "code": XRAY_CASE, "studyCount": 1}]
                },
                ("GET", "/patients/p1/studies"): [XRAY_STUDY],
                ("PUT", "/patients/p1/sample"): None,
                ("GET", "/studies/st1/predictions"): [xray_job("DONE")],
            }
        )
        self.seed(api)
        self.assertEqual(api.paths("POST"), [])
        self.assertEqual(api.paths("PUT-FILE"), [])

    def test_disabled_model_fails_after_marking(self):
        routes = self.new_case_routes()
        routes[("POST", "/predictions")] = ss.ApiError(
            "POST /predictions: HTTP 422 Model cxr-multilabel is disabled"
        )
        api = FakeApi(routes)
        with self.assertRaisesRegex(ss.ApiError, "disabled"):
            self.seed(api)
        self.assertEqual(api.paths("PUT"), ["/patients/p1/sample"])

    def test_failed_xray_job_is_an_error(self):
        routes = self.new_case_routes()
        routes[("GET", "/predictions/j1")] = xray_job("FAILED", error="model crashed")
        with self.assertRaisesRegex(ss.ApiError, "cxr-multilabel.*FAILED: model crashed"):
            self.seed(FakeApi(routes))


class DiscoverAndSeedAllTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "s0011").mkdir()
        (self.root / "s0011" / "ct.nii.gz").write_bytes(b"ct")
        (self.root / "cxr-00000003_000").mkdir()
        (self.root / "cxr-00000003_000" / "xray.png").write_bytes(b"png")
        (self.root / "empty").mkdir()

    def test_discover_samples(self):
        found = ss.discover_samples(self.root)
        self.assertEqual(
            found,
            [
                (self.root / "cxr-00000003_000" / "xray.png", ss.XRAY_KIND),
                (self.root / "s0011" / "ct.nii.gz", ss.CT_KIND),
            ],
        )
        self.assertEqual([k for _, k in ss.discover_samples(self.root, "xray")], [ss.XRAY_KIND])
        self.assertEqual([k for _, k in ss.discover_samples(self.root, "ct")], [ss.CT_KIND])

    def test_seed_all_counts_failures_and_names_the_sample(self):
        api = FakeApi(
            {
                ("GET", "/patients"): {
                    "content": [{"id": "p2", "code": "SAMPLE-S0011", "studyCount": 1}]
                },
                ("POST", "/patients"): {"id": "p1", "code": XRAY_CASE, "studyCount": 0},
                ("POST", "/uploads/init"): ss.ApiError("POST /uploads/init: HTTP 500"),
                ("GET", "/patients/p2/studies"): [STUDY],
                ("PUT", "/patients/p2/sample"): None,
            }
        )
        err = io.StringIO()
        with redirect_stdout(io.StringIO()), redirect_stderr(err):
            failures = ss.seed_all(api, ss.discover_samples(self.root), ss.Options())
        self.assertEqual(failures, 1)
        self.assertIn(XRAY_CASE, err.getvalue())
        self.assertEqual(api.paths("PUT"), ["/patients/p2/sample"])  # the CT still ran

    def test_segment_is_an_alias_of_analyse(self):
        self.assertTrue(ss.parse_args(["--segment"]).analyse)
        self.assertTrue(ss.parse_args(["--analyse"]).analyse)
        self.assertFalse(ss.parse_args([]).analyse)
        self.assertEqual(ss.parse_args(["--segment-timeout", "7"]).analyse_timeout, 7)
        self.assertEqual(ss.parse_args(["--analyse-timeout", "9"]).analyse_timeout, 9)
        self.assertEqual(ss.parse_args(["--only", "xray"]).only, "xray")


if __name__ == "__main__":
    unittest.main()
