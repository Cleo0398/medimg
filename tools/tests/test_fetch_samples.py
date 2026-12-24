"""Zip-over-HTTP-Range reader. Run from `tools/`: python -m unittest discover -s tests"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import io
import json
import re
import struct
import tempfile
import threading
import unittest
import urllib.error
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar
from unittest import mock

import fetch_samples as fs

CT = bytes(range(256)) * 400  # compressible, 100 KiB


def make_zip(root: str = "Totalsegmentator_dataset_small_v201/") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{root}meta.csv", "image_id;age;study_type\ns0001;60;ct thorax\n")
        zf.writestr(f"{root}s0001/ct.nii.gz", CT, compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr(f"{root}s0001/segmentations/liver.nii.gz", b"x" * 10)
        zf.writestr(f"{root}s0002/ct.nii.gz", b"stored ct", compress_type=zipfile.ZIP_STORED)
    return buf.getvalue()


def as_zip64(data: bytes) -> bytes:
    """Rewrite the end of a small archive the way large ones look: saturated EOCD fields and a
    ZIP64 end-of-central-directory record + locator in front of it."""
    eocd_at = data.rindex(fs._EOCD_SIG)
    _, _, _, n_disk, count, cd_size, cd_offset, _ = fs._EOCD.unpack_from(data, eocd_at)
    body = data[:eocd_at]
    record = fs._ZIP64_EOCD.pack(
        fs._ZIP64_EOCD_SIG,
        fs._ZIP64_EOCD.size - 12,
        45,
        45,
        0,
        0,
        n_disk,
        count,
        cd_size,
        cd_offset,
    )
    locator = fs._ZIP64_LOCATOR.pack(fs._ZIP64_LOCATOR_SIG, 0, len(body), 1)
    eocd = fs._EOCD.pack(fs._EOCD_SIG, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
    return body + record + locator + eocd


class CentralDirectoryTest(unittest.TestCase):
    def test_lists_entries_with_sizes_and_offsets(self):
        data = make_zip()
        entries = fs.read_entries(fs.BytesSource(data))
        reference = zipfile.ZipFile(io.BytesIO(data)).infolist()
        self.assertEqual([e.name for e in entries], [i.filename for i in reference])
        for entry, info in zip(entries, reference, strict=True):
            self.assertEqual(entry.header_offset, info.header_offset)
            self.assertEqual(entry.compressed_size, info.compress_size)
            self.assertEqual(entry.uncompressed_size, info.file_size)
            self.assertEqual(entry.crc32, info.CRC)

    def test_reads_zip64_end_records(self):
        entries = fs.read_entries(fs.BytesSource(as_zip64(make_zip())))
        self.assertEqual(len(entries), 4)

    def test_archive_comment_is_skipped(self):
        buf = io.BytesIO(make_zip())
        with zipfile.ZipFile(buf, "a") as zf:
            zf.comment = b"PK\x05\x06 looks like an EOCD but is a comment"
        self.assertEqual(len(fs.read_entries(fs.BytesSource(buf.getvalue()))), 4)

    def test_zip64_extra_field_values(self):
        extra = struct.pack("<HHQQ", 0x0001, 16, 5_000_000_000, 6_000_000_000)
        values = fs._zip64_values(b"\x0a\x00\x04\x00abcd" + extra, ["usize", "offset"])
        self.assertEqual(values, {"usize": 5_000_000_000, "offset": 6_000_000_000})

    def test_not_a_zip(self):
        with self.assertRaises(fs.ZipFormatError):
            fs.read_entries(fs.BytesSource(b"no zip here" * 10))


class ExtractTest(unittest.TestCase):
    def setUp(self):
        self.data = make_zip()
        self.source = fs.BytesSource(self.data)
        self.entries = {e.name.split("/", 1)[1]: e for e in fs.read_entries(self.source)}

    def test_deflated_and_stored_members(self):
        self.assertEqual(fs.read_member(self.source, self.entries["s0001/ct.nii.gz"]), CT)
        self.assertEqual(fs.read_member(self.source, self.entries["s0002/ct.nii.gz"]), b"stored ct")

    def test_extract_writes_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "s0001" / "ct.nii.gz"
            fs.extract_member(self.source, self.entries["s0001/ct.nii.gz"], dest)
            self.assertEqual(dest.read_bytes(), CT)
            self.assertEqual(list(dest.parent.iterdir()), [dest])

    def test_crc_mismatch_is_detected_and_leaves_no_file(self):
        entry = self.entries["s0002/ct.nii.gz"]
        offset = fs.data_offset(self.source, entry)
        broken = bytearray(self.data)
        broken[offset] ^= 0xFF
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "ct.nii.gz"
            with self.assertRaises(fs.ZipFormatError):
                fs.extract_member(fs.BytesSource(bytes(broken)), entry, dest)
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_index_subjects_reads_meta_csv(self):
        subjects = fs.index_subjects(self.source, list(self.entries.values()))
        self.assertEqual(sorted(subjects), ["s0001", "s0002"])
        self.assertEqual(subjects["s0001"].meta["study_type"], "ct thorax")
        self.assertEqual(subjects["s0002"].meta, {})

    def test_write_meta_saves_the_subject_row(self):
        subjects = fs.index_subjects(self.source, list(self.entries.values()))
        with tempfile.TemporaryDirectory() as tmp:
            path = fs.write_meta(subjects["s0001"], Path(tmp))
            self.assertEqual(path, Path(tmp) / "s0001" / "meta.json")
            self.assertEqual(
                json.loads(path.read_text(encoding="utf-8")),
                {"image_id": "s0001", "age": "60", "study_type": "ct thorax"},
            )

    def test_attribution_cites_license_and_paper(self):
        subjects = fs.index_subjects(self.source, list(self.entries.values()))
        text = fs.attribution([subjects["s0001"]])
        self.assertIn("CC BY 4.0", text)
        self.assertIn("10.1148/ryai.230024", text)
        self.assertIn("10.5281/zenodo.10047263", text)
        self.assertIn("| s0001 | ct thorax |", text)


class _RangeHandler(BaseHTTPRequestHandler):
    payload = b""
    honour_range = True

    def do_GET(self):
        spec = self.headers.get("Range", "")
        if not self.honour_range or not spec.startswith("bytes="):
            self.send_response(200)
            self.send_header("Content-Length", str(len(self.payload)))
            self.end_headers()
            self.wfile.write(self.payload)
            return
        start, end = (int(v) for v in spec[len("bytes=") :].split("-"))
        body = self.payload[start : end + 1]
        self.send_response(206)
        self.send_header(
            "Content-Range", f"bytes {start}-{start + len(body) - 1}/{len(self.payload)}"
        )
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class HttpRangeSourceTest(unittest.TestCase):
    def serve(self, honour_range: bool) -> str:
        handler = type("H", (_RangeHandler,), {"payload": make_zip(), "honour_range": honour_range})
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}/archive.zip"

    def test_extracts_over_http_ranges(self):
        source = fs.HttpRangeSource(self.serve(honour_range=True), retries=0)
        self.assertEqual(source.size, len(make_zip()))
        entries = {e.name.split("/", 1)[1]: e for e in fs.read_entries(source)}
        self.assertEqual(fs.read_member(source, entries["s0001/ct.nii.gz"]), CT)

    def test_server_ignoring_range_is_an_error(self):
        source = fs.HttpRangeSource(self.serve(honour_range=False), retries=0)
        with self.assertRaises(fs.ZipFormatError):
            _ = source.size


# ---------------------------------------------------------------------- chest X-rays


def make_xray_zip(images: dict[str, bytes], folder: str = "images/") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(folder, b"")
        for image_id, data in images.items():
            zf.writestr(f"{folder}{image_id}.png", data, compress_type=zipfile.ZIP_STORED)
    return buf.getvalue()


def make_sample(image_id: str, data: bytes, label: str = "Cardiomegaly") -> fs.XraySample:
    return fs.XraySample(
        image_id=image_id,
        label=label,
        finding=label.lower(),
        age=70,
        sex="F",
        view="PA",
        size=len(data),
        sha256=hashlib.sha256(data).hexdigest(),
    )


class XrayTableTest(unittest.TestCase):
    def test_pinned_table_rules(self):
        samples = fs.XRAY_SAMPLES
        self.assertTrue(3 <= len(samples) <= 5)
        ids = [s.image_id for s in samples]
        self.assertEqual(len(set(ids)), len(ids))
        for s in samples:
            self.assertRegex(s.image_id, r"^\d{8}_\d{3}$")
            self.assertRegex(s.sha256, r"^[0-9a-f]{64}$")
            self.assertEqual(s.view, "PA")
            self.assertGreaterEqual(s.age, 18)
        no_finding = [s for s in samples if s.label == "No Finding"]
        self.assertEqual(len(no_finding), 1)
        self.assertEqual(no_finding[0].finding, "no finding")
        others = [s.label for s in samples if s.label != "No Finding"]
        self.assertEqual(len(set(others)), len(others))
        self.assertLess(sum(s.size for s in samples), 10_000_000)

    def test_lesion_sample(self):
        boxed = [s for s in fs.XRAY_SAMPLES if s.box is not None]
        self.assertEqual(len(boxed), 1)
        s = boxed[0]
        self.assertEqual(s.image_id, "00018101_012")
        self.assertIn(s.label, ("Mass", "Nodule"))
        self.assertEqual(s.finding, s.label.lower())
        self.assertIn(s.archive, fs.XRAY_ARCHIVES)
        self.assertEqual(s.archive, "images_008")
        x, y, w, h = s.box
        self.assertTrue(0 <= x < x + w <= 1024 and 0 <= y < y + h <= 1024)
        self.assertEqual(s.box, (172.3, 184.2, 259.0, 324.0))
        self.assertEqual(
            s.sha256, "2b28b83c4cfa9e7c811233bdc607f81655626b02bb10fa51eefec9f1a5f26c90"
        )
        self.assertEqual(s.size, 440_690)
        self.assertEqual((s.age, s.sex, s.view), (34, "M", "PA"))
        self.assertLess(sum(x.size for x in fs.XRAY_SAMPLES), 10_000_000)

    def test_pinned_urls(self):
        self.assertIn(fs.XRAY_REVISION, fs.XRAY_ARCHIVE_URL)
        self.assertTrue(fs.XRAY_ARCHIVE_URL.endswith("/data/images/images_001.zip"))


class XrayArchiveTableTest(unittest.TestCase):
    SIZES: ClassVar[dict[str, int]] = {
        "images_001": 2010553014,
        "images_002": 3952086082,
        "images_003": 3933374676,
        "images_004": 3843097813,
        "images_005": 3939677731,
        "images_006": 3985815542,
        "images_007": 4015817466,
        "images_008": 4017866318,
        "images_009": 4110841707,
        "images_010": 4181069714,
        "images_011": 4186590070,
        "images_012": 2913827342,
    }

    def test_the_twelve_archives_are_pinned_by_size(self):
        self.assertEqual(fs.XRAY_ARCHIVES, self.SIZES)

    def test_the_first_two_sizes_are_the_existing_constants(self):
        self.assertEqual(fs.XRAY_ARCHIVES["images_001"], fs.XRAY_ARCHIVE_BYTES)
        self.assertEqual(fs.XRAY_ARCHIVES["images_002"], fs.XRAY_ARCHIVE_BYTES_2)

    def test_archive_url(self):
        self.assertEqual(
            fs.archive_url("images_005"),
            f"{fs.XRAY_REPO_URL}/resolve/{fs.XRAY_REVISION}/data/images/images_005.zip",
        )
        self.assertEqual(fs.archive_url("images_001"), fs.XRAY_ARCHIVE_URL)
        self.assertEqual(fs.archive_url("images_002"), fs.XRAY_ARCHIVE_URL_2)

    def test_samples_without_a_box_are_in_the_first_archive(self):
        for s in (*fs.XRAY_SAMPLES, *fs.XRAY_CALIBRATION):
            if s.box is None:
                self.assertEqual(s.archive, "images_001")

    def test_meta_of_a_sample_without_a_box_is_unchanged(self):
        sample = make_sample("00000001_000", b"x")
        self.assertEqual(
            sorted(fs.xray_meta(sample)), ["age", "finding", "image_id", "label", "sex", "view"]
        )

    def test_meta_of_a_boxed_sample_has_its_box_and_archive(self):
        sample = fs.XraySample(
            "00000001_000",
            "Mass",
            "mass",
            70,
            "F",
            "PA",
            1,
            "0" * 64,
            archive="images_005",
            box=(290, 326.5, 154, 198),
        )
        meta = fs.xray_meta(sample)
        self.assertEqual(meta["box"], [290, 326.5, 154, 198])
        self.assertEqual(meta["archive"], "images_005")
        self.assertEqual(json.loads(json.dumps(meta)), meta)


class XrayCalibrationTableTest(unittest.TestCase):
    def test_table_rules(self):
        table = fs.XRAY_CALIBRATION
        self.assertEqual(len(table), 12)
        ids = [s.image_id for s in table]
        self.assertEqual(len(set(ids)), len(ids))
        self.assertFalse(set(ids) & {s.image_id for s in fs.XRAY_SAMPLES})
        for s in table:
            self.assertRegex(s.image_id, r"^\d{8}_000$")
            self.assertRegex(s.sha256, r"^[0-9a-f]{64}$")
            self.assertIn(s.view, ("PA", "AP"))
            self.assertGreaterEqual(s.age, 18)
            self.assertGreater(s.size, 0)
        self.assertGreaterEqual(sum(s.view == "PA" for s in table), 4)
        self.assertGreaterEqual(sum(s.view == "AP" for s in table), 4)
        large = {"Effusion", "Cardiomegaly", "Mass", "Pneumothorax", "Consolidation"}
        self.assertGreaterEqual(sum(s.label in large for s in table), 4)
        self.assertLess(sum(s.size for s in table), 10_000_000)


class _NoReadSource:
    """A source that must not be touched."""

    size = 0

    def read(self, offset, length):
        raise AssertionError("the source was read")

    def stream(self, offset, length):
        raise AssertionError("the source was streamed")


class XrayFetchTest(unittest.TestCase):
    def setUp(self):
        self.data = {"00000001_000": b"PNG fake one" * 50, "00000002_000": b"PNG two" * 70}
        self.source = fs.BytesSource(make_xray_zip(self.data))
        self.sample = make_sample("00000001_000", self.data["00000001_000"])
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)
        self.target = self.dest / "cxr-00000001_000" / "xray.png"

    def members(self, *samples):
        return fs.find_xray_members(fs.read_entries(self.source), list(samples or [self.sample]))

    def fetch(self, source=None, sample=None, members=None) -> bool:
        sample = sample or self.sample
        with contextlib.redirect_stdout(io.StringIO()):
            return fs.fetch_xray(
                source or self.source,
                members if members is not None else self.members(sample),
                sample,
                self.dest,
            )

    def test_member_found_by_file_name_in_any_folder(self):
        for folder in ("images/", "a/b/", ""):
            source = fs.BytesSource(make_xray_zip(self.data, folder))
            found = fs.find_xray_members(fs.read_entries(source), [self.sample])
            self.assertEqual(found[self.sample.image_id].name, f"{folder}00000001_000.png")

    def test_missing_member_names_the_image(self):
        ghost = make_sample("00000009_000", b"x")
        with self.assertRaisesRegex(fs.XrayFetchError, "00000009_000"):
            self.members(ghost)

    def test_fetch_writes_png_and_meta(self):
        self.assertTrue(self.fetch())
        self.assertEqual(self.target.read_bytes(), self.data["00000001_000"])
        meta = json.loads((self.target.parent / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(meta, fs.xray_meta(self.sample))
        self.assertEqual(sorted(meta), ["age", "finding", "image_id", "label", "sex", "view"])

    def test_second_run_reads_nothing(self):
        self.fetch()
        before = self.target.read_bytes()
        self.assertFalse(self.fetch(source=_NoReadSource(), members={}))
        self.assertEqual(self.target.read_bytes(), before)

    def test_wrong_file_on_disk_is_downloaded_again(self):
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(b"not the right bytes")
        self.assertTrue(self.fetch())
        self.assertEqual(self.target.read_bytes(), self.data["00000001_000"])

    def test_a_wrong_file_on_disk_is_named_in_the_log(self):
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(bytes(len(self.data["00000001_000"])))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            fs.fetch_xray(self.source, self.members(), self.sample, self.dest)
        self.assertIn(
            "00000001_000: SHA-256 differs from the pin; downloaded again", out.getvalue()
        )
        self.assertEqual(self.target.read_bytes(), self.data["00000001_000"])

    def test_checksum_mismatch_deletes_file_and_names_sample(self):
        wrong = fs.XraySample(**{**self.sample.__dict__, "sha256": "0" * 64})
        with self.assertRaisesRegex(fs.ChecksumError, "00000001_000"):
            self.fetch(sample=wrong, members=self.members(self.sample))
        self.assertFalse(self.target.exists())
        self.assertFalse(self.target.with_name("xray.png.part").exists())

    def test_xray_attribution(self):
        samples = [self.sample, make_sample("00000002_000", self.data["00000002_000"], "Mass")]
        text = fs.xray_attribution(samples)
        for needle in (
            "NIH Clinical Center",
            fs.NIH_URL,
            "There are no restrictions on the use of the NIH chest x-ray images",
            "CVPR 2017",
            "10.1109/CVPR.2017.369",
            f"{fs.XRAY_REPO_URL}/tree/{fs.XRAY_REVISION}",
        ):
            self.assertIn(needle, text)
        for s in samples:
            self.assertEqual(len(re.findall(rf"^\| {s.image_id} \|", text, re.M)), 1)


class FetchMainTest(unittest.TestCase):
    def setUp(self):
        self.images = {"00000001_000": b"PNG one" * 40, "00000002_000": b"PNG two" * 60}
        self.samples = (
            make_sample("00000001_000", self.images["00000001_000"], "No Finding"),
            make_sample("00000002_000", self.images["00000002_000"], "Mass"),
        )
        patcher = mock.patch.object(fs, "XRAY_SAMPLES", self.samples)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.xray_zip = make_xray_zip(self.images)
        self.sources: dict[str, object] = {
            fs.ARCHIVE_URL: fs.BytesSource(make_zip()),
            fs.XRAY_ARCHIVE_URL: fs.BytesSource(self.xray_zip),
        }
        self.opened: list[str] = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)

    def open_source(self, url: str):
        self.opened.append(url)
        source = self.sources[url]
        if isinstance(source, Exception):
            raise source
        return source

    def run_main(self, *args: str, xray_bytes: int | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        argv = ["--dest", str(self.dest), "--subjects", "s0001", *args]
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = fs.main(
                argv,
                open_source=self.open_source,
                xray_bytes=len(self.xray_zip) if xray_bytes is None else xray_bytes,
            )
        return code, out.getvalue(), err.getvalue()

    def test_only_xray_never_opens_the_ct_archive(self):
        code, _, _ = self.run_main("--only", "xray")
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [fs.XRAY_ARCHIVE_URL])
        self.assertTrue((self.dest / "ATTRIBUTION-xray.md").is_file())
        self.assertFalse((self.dest / "ATTRIBUTION.md").exists())
        self.assertTrue((self.dest / "cxr-00000001_000" / "xray.png").is_file())

    def test_only_ct_never_opens_the_xray_archive(self):
        code, _, _ = self.run_main("--only", "ct")
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [fs.ARCHIVE_URL])
        self.assertTrue((self.dest / "s0001" / "ct.nii.gz").is_file())
        self.assertFalse((self.dest / "ATTRIBUTION-xray.md").exists())

    def test_mirror_down_keeps_the_cts_and_exits_1(self):
        self.sources[fs.XRAY_ARCHIVE_URL] = urllib.error.URLError("mirror is down")
        code, _, err = self.run_main()
        self.assertEqual(code, 1)
        self.assertTrue((self.dest / "s0001" / "ct.nii.gz").is_file())
        self.assertIn(fs.XRAY_ARCHIVE_URL, err)
        self.assertIn("X-ray samples", err)

    def test_archive_size_change_means_revision_gone(self):
        code, _, err = self.run_main(xray_bytes=len(self.xray_zip) + 1)
        self.assertEqual(code, 1)
        self.assertIn("no longer served", err)
        self.assertIn(fs.XRAY_ARCHIVE_URL, err)
        self.assertFalse(list(self.dest.glob("cxr-*/xray.png")))

    def test_checksum_failure_exits_1_and_names_sample(self):
        wrong = fs.XraySample(**{**self.samples[1].__dict__, "sha256": "f" * 64})
        with mock.patch.object(fs, "XRAY_SAMPLES", (self.samples[0], wrong)):
            code, _, err = self.run_main("--only", "xray")
        self.assertEqual(code, 1)
        self.assertIn("00000002_000", err)
        self.assertFalse((self.dest / "cxr-00000002_000" / "xray.png").exists())

    def test_default_runs_ct_then_xray(self):
        code, _, _ = self.run_main()
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [fs.ARCHIVE_URL, fs.XRAY_ARCHIVE_URL])

    def test_second_run_does_not_open_the_xray_archive(self):
        self.run_main("--only", "xray")
        self.opened.clear()
        code, out, _ = self.run_main("--only", "xray")
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [])
        self.assertIn("already present", out)

    def test_only_xray_calibration_uses_the_same_reader_and_checksums(self):
        images = {"00000011_000": b"PNG cal one" * 30, "00000012_000": b"PNG cal two" * 33}
        cal = (
            make_sample("00000011_000", images["00000011_000"], "No Finding"),
            make_sample("00000012_000", images["00000012_000"], "Mass"),
        )
        self.sources[fs.XRAY_ARCHIVE_URL] = fs.BytesSource(make_xray_zip(images))
        with mock.patch.object(fs, "XRAY_CALIBRATION", cal):
            code, _, _ = self.run_main(
                "--only", "xray-calibration", xray_bytes=len(make_xray_zip(images))
            )
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [fs.XRAY_ARCHIVE_URL])
        folder = self.dest / "calibration"
        for s in cal:
            self.assertEqual((folder / f"nih-{s.image_id}.png").read_bytes(), images[s.image_id])
        meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(meta), ["00000011_000", "00000012_000"])
        self.assertEqual(meta["00000012_000"], fs.xray_meta(cal[1]))
        self.assertFalse(list(self.dest.glob("cxr-*")))
        self.assertFalse((self.dest / "ATTRIBUTION.md").exists())

    def test_calibration_checksum_failure_exits_1_and_deletes(self):
        data = b"PNG cal" * 30
        wrong = fs.XraySample(**{**make_sample("00000011_000", data).__dict__, "sha256": "e" * 64})
        zipped = make_xray_zip({"00000011_000": data})
        self.sources[fs.XRAY_ARCHIVE_URL] = fs.BytesSource(zipped)
        with mock.patch.object(fs, "XRAY_CALIBRATION", (wrong,)):
            code, _, err = self.run_main("--only", "xray-calibration", xray_bytes=len(zipped))
        self.assertEqual(code, 1)
        self.assertIn("00000011_000", err)
        self.assertFalse((self.dest / "calibration" / "nih-00000011_000.png").exists())

    def test_a_ct_with_the_right_size_and_wrong_bytes_is_downloaded_again(self):
        target = self.dest / "s0001" / "ct.nii.gz"
        target.parent.mkdir(parents=True)
        target.write_bytes(bytes(len(CT)))
        code, out, _ = self.run_main("--only", "ct")
        self.assertEqual(code, 0)
        self.assertNotIn("already present", out)
        self.assertIn("s0001: size or CRC-32 differs from the archive; downloaded again", out)
        self.assertEqual(target.read_bytes(), CT)

    def test_a_correct_ct_is_accepted_without_reading_the_member(self):
        self.run_main("--only", "ct")
        source = self.sources[fs.ARCHIVE_URL]
        streamed: list[int] = []
        original = source.stream

        def counting(offset, length):
            streamed.append(length)
            return original(offset, length)

        source.stream = counting  # type: ignore[method-assign]
        code, out, _ = self.run_main("--only", "ct")
        self.assertEqual(code, 0)
        self.assertIn("s0001: already present", out)
        self.assertNotIn("differs", out)
        member = fs.index_subjects(source, fs.read_entries(source))["s0001"].ct
        self.assertNotIn(member.compressed_size, streamed)

    def test_a_calibration_file_with_the_wrong_bytes_is_downloaded_again(self):
        data = b"PNG cal" * 30
        zipped = make_xray_zip({"00000011_000": data})
        self.sources[fs.XRAY_ARCHIVE_URL] = fs.BytesSource(zipped)
        cal = (make_sample("00000011_000", data),)
        target = self.dest / "calibration" / "nih-00000011_000.png"
        target.parent.mkdir(parents=True)
        target.write_bytes(bytes(len(data)))
        with mock.patch.object(fs, "XRAY_CALIBRATION", cal):
            code, out, _ = self.run_main("--only", "xray-calibration", xray_bytes=len(zipped))
        self.assertEqual(code, 0)
        self.assertIn("00000011_000: SHA-256 differs from the pin; downloaded again", out)
        self.assertEqual(target.read_bytes(), data)

    def read_report(self, path: Path) -> list[dict]:
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    def test_the_report_has_a_start_and_an_end_line_with_the_counts(self):
        report = self.dest / "report" / "fetch-report.jsonl"
        self.assertEqual(self.run_main("--only", "ct", "--report", str(report))[0], 0)
        self.assertEqual(self.run_main("--only", "ct", "--report", str(report))[0], 0)
        first_start, first_end, second_start, second_end = self.read_report(report)
        self.assertEqual(first_start, {"event": "start", "set": "ct"})
        self.assertEqual(second_start, first_start)
        self.assertEqual(
            {k: first_end[k] for k in ("event", "set", "downloaded", "present", "retries")},
            {"event": "end", "set": "ct", "downloaded": 1, "present": 0, "retries": 0},
        )
        self.assertEqual(
            {k: second_end[k] for k in ("downloaded", "present", "retries", "result")},
            {"downloaded": 0, "present": 1, "retries": 0, "result": "ok"},
        )
        self.assertIsInstance(first_end["seconds"], float)

    def test_the_report_counts_files_of_the_xray_sets(self):
        report = self.dest / "xray-report.jsonl"
        self.run_main("--only", "xray", "--report", str(report))
        self.run_main("--only", "xray", "--report", str(report))
        ends = [r for r in self.read_report(report) if r["event"] == "end"]
        self.assertEqual([(r["downloaded"], r["present"]) for r in ends], [(2, 0), (0, 2)])

    def test_a_set_that_raises_still_gets_an_end_line(self):
        report = self.dest / "failed-report.jsonl"
        self.sources[fs.ARCHIVE_URL] = urllib.error.URLError("zenodo is down")
        with self.assertRaises(urllib.error.URLError):
            self.run_main("--only", "ct", "--report", str(report))
        start, end = self.read_report(report)
        self.assertEqual(start["event"], "start")
        self.assertEqual((end["event"], end["result"]), ("end", "failed (URLError)"))

    def test_a_set_that_exits_1_is_reported_as_failed(self):
        report = self.dest / "exit-report.jsonl"
        self.sources[fs.XRAY_ARCHIVE_URL] = urllib.error.URLError("mirror is down")
        code, _, _ = self.run_main("--only", "xray", "--report", str(report))
        self.assertEqual(code, 1)
        self.assertEqual(self.read_report(report)[-1]["result"], "failed")

    def test_calibration_second_run_reads_nothing(self):
        data = b"PNG cal" * 30
        zipped = make_xray_zip({"00000011_000": data})
        self.sources[fs.XRAY_ARCHIVE_URL] = fs.BytesSource(zipped)
        cal = (make_sample("00000011_000", data),)
        with mock.patch.object(fs, "XRAY_CALIBRATION", cal):
            self.run_main("--only", "xray-calibration", xray_bytes=len(zipped))
            self.opened.clear()
            code, out, _ = self.run_main("--only", "xray-calibration", xray_bytes=len(zipped))
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [])
        self.assertIn("already present", out)


class FetchXraysArchivesTest(unittest.TestCase):
    """Samples in two archives: each archive is opened once, size-checked, and read for its own."""

    def setUp(self):
        self.images_1 = {"00000001_000": b"PNG one" * 40}
        self.images_5 = {"00000005_000": b"PNG five" * 50}
        self.zip_1 = make_xray_zip(self.images_1)
        self.zip_5 = make_xray_zip(self.images_5)
        self.sample_1 = make_sample("00000001_000", self.images_1["00000001_000"], "No Finding")
        self.sample_5 = fs.XraySample(
            **{
                **make_sample("00000005_000", self.images_5["00000005_000"], "Mass").__dict__,
                "archive": "images_005",
                "box": (10, 20, 30, 40),
            }
        )
        self.url_5 = fs.archive_url("images_005")
        self.sources = {
            fs.XRAY_ARCHIVE_URL: fs.BytesSource(self.zip_1),
            self.url_5: fs.BytesSource(self.zip_5),
        }
        self.opened: list[str] = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)
        patcher = mock.patch.dict(fs.XRAY_ARCHIVES, {"images_005": len(self.zip_5)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def open_source(self, url: str):
        self.opened.append(url)
        return self.sources[url]

    def run_fetch(self, samples, xray_url=None):
        args = argparse.Namespace(dest=self.dest, xray_url=xray_url or fs.XRAY_ARCHIVE_URL)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = fs.fetch_xrays(args, self.open_source, len(self.zip_1), samples)
        return code, out.getvalue(), err.getvalue()

    def test_each_archive_is_opened_once_and_each_member_comes_from_its_own(self):
        samples = (self.sample_1, self.sample_5)
        code, _, _ = self.run_fetch(samples)
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [fs.XRAY_ARCHIVE_URL, self.url_5])
        self.assertEqual(
            (self.dest / "cxr-00000001_000" / "xray.png").read_bytes(),
            self.images_1["00000001_000"],
        )
        self.assertEqual(
            (self.dest / "cxr-00000005_000" / "xray.png").read_bytes(),
            self.images_5["00000005_000"],
        )
        meta = json.loads((self.dest / "cxr-00000005_000" / "meta.json").read_text("utf-8"))
        self.assertEqual(meta["box"], [10, 20, 30, 40])
        self.assertEqual(meta["archive"], "images_005")

    def test_two_samples_of_one_archive_open_it_once(self):
        second = make_sample("00000001_001", b"x" * 9)
        zipped = make_xray_zip({**self.images_1, "00000001_001": b"x" * 9})
        self.sources[fs.XRAY_ARCHIVE_URL] = fs.BytesSource(zipped)
        args = argparse.Namespace(dest=self.dest, xray_url=fs.XRAY_ARCHIVE_URL)
        with contextlib.redirect_stdout(io.StringIO()):
            code = fs.fetch_xrays(args, self.open_source, len(zipped), (self.sample_1, second))
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [fs.XRAY_ARCHIVE_URL])

    def test_a_second_run_opens_nothing(self):
        samples = (self.sample_1, self.sample_5)
        self.run_fetch(samples)
        self.opened.clear()
        code, out, _ = self.run_fetch(samples)
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [])
        self.assertIn("already present", out)

    def test_only_the_missing_sample_opens_its_archive(self):
        self.run_fetch((self.sample_1,))
        self.opened.clear()
        code, _, _ = self.run_fetch((self.sample_1, self.sample_5))
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [self.url_5])

    def test_a_changed_archive_size_means_the_revision_is_gone(self):
        with mock.patch.dict(fs.XRAY_ARCHIVES, {"images_005": len(self.zip_5) + 1}):
            code, _, err = self.run_fetch((self.sample_1, self.sample_5))
        self.assertEqual(code, 1)
        self.assertIn("the pinned revision is no longer served", err)
        self.assertIn(self.url_5, err)
        self.assertFalse((self.dest / "cxr-00000005_000" / "xray.png").exists())

    def test_a_sample_of_an_unknown_archive_is_refused(self):
        odd = fs.XraySample(**{**self.sample_5.__dict__, "archive": "images_099"})
        code, _, err = self.run_fetch((odd,))
        self.assertEqual(code, 1)
        self.assertIn("images_099", err)
        self.assertEqual(self.opened, [])

    def test_a_checksum_mismatch_in_the_second_archive_still_fails(self):
        wrong = fs.XraySample(**{**self.sample_5.__dict__, "sha256": "f" * 64})
        code, _, err = self.run_fetch((self.sample_1, wrong))
        self.assertEqual(code, 1)
        self.assertIn("00000005_000", err)
        self.assertFalse((self.dest / "cxr-00000005_000" / "xray.png").exists())

    def test_the_url_override_replaces_the_first_archive_only(self):
        override = "http://test.invalid/first.zip"
        self.sources[override] = fs.BytesSource(self.zip_1)
        code, _, _ = self.run_fetch((self.sample_1, self.sample_5), xray_url=override)
        self.assertEqual(code, 0)
        self.assertEqual(self.opened, [override, self.url_5])

    def test_an_override_is_not_size_checked(self):
        override = "http://test.invalid/first.zip"
        self.sources[override] = fs.BytesSource(self.zip_1 + b"")
        args = argparse.Namespace(dest=self.dest, xray_url=override)
        with contextlib.redirect_stdout(io.StringIO()):
            code = fs.fetch_xrays(args, self.open_source, 1, (self.sample_1,))
        self.assertEqual(code, 0)


# ---------------------------------------------------------------------- retries (429, 5xx, resets)


def _http_error(code: int, retry_after: str | None = None) -> urllib.error.HTTPError:
    headers = {"Retry-After": retry_after} if retry_after else {}
    return urllib.error.HTTPError("http://x/y", code, "msg", headers, None)  # type: ignore[arg-type]


class RetryPolicyTest(unittest.TestCase):
    def test_which_errors_are_retried(self):
        for code in (429, 500, 502, 503, 504):
            self.assertTrue(fs.is_retryable(_http_error(code)), code)
        for code in (400, 401, 403, 404, 416):
            self.assertFalse(fs.is_retryable(_http_error(code)), code)
        self.assertTrue(fs.is_retryable(ConnectionResetError()))
        self.assertTrue(fs.is_retryable(TimeoutError()))
        self.assertTrue(fs.is_retryable(urllib.error.URLError(ConnectionResetError())))
        self.assertFalse(fs.is_retryable(fs.ZipFormatError("bad")))
        self.assertFalse(fs.is_retryable(ValueError("bad")))

    def test_a_schedule_replaces_the_exponential_backoff(self):
        schedule = (5, 15, 30, 60)
        got = [fs.retry_delay(_http_error(429), n, schedule) for n in (1, 2, 3, 4, 9)]
        self.assertEqual(got, [5, 15, 30, 60, 60])
        self.assertEqual(fs.retry_delay(_http_error(429, "7"), 1, schedule), 7)
        self.assertEqual(fs.retry_delay(_http_error(429, "600"), 1, schedule), fs.MAX_COMMONS_DELAY)

    def test_backoff_grows_and_retry_after_is_honoured_up_to_a_cap(self):
        self.assertEqual([fs.retry_delay(OSError(), n) for n in (1, 2, 3)], [2, 4, 8])
        self.assertEqual(fs.retry_delay(_http_error(429, "7"), 1), 7)
        self.assertEqual(fs.retry_delay(_http_error(429, "9999"), 1), fs.MAX_RETRY_DELAY)
        self.assertEqual(fs.retry_delay(_http_error(503, "soon"), 2), 4)  # not a number


class _FlakyHandler(BaseHTTPRequestHandler):
    script: ClassVar[list] = []  # statuses to answer with, then 200
    payload = b"the body"
    seen: ClassVar[list[str]] = []

    def do_GET(self):
        type(self).seen.append(self.headers.get("User-Agent", ""))
        status = type(self).script.pop(0) if type(self).script else 200
        retry_after = None
        if isinstance(status, tuple):
            status, retry_after = status
        if status == 200:
            self.send_response(200)
            self.send_header("Content-Length", str(len(self.payload)))
            self.end_headers()
            self.wfile.write(self.payload)
        else:
            self.send_response(status)
            if retry_after is not None:
                self.send_header("Retry-After", str(retry_after))
            self.send_header("Content-Length", "0")
            self.end_headers()

    def log_message(self, *args):
        pass


class FetchBytesTest(unittest.TestCase):
    def serve(self, script: list[int]) -> str:
        handler = type("F", (_FlakyHandler,), {"script": list(script), "seen": []})
        self.handler = handler
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}/file"

    def test_retries_429_and_5xx_then_succeeds(self):
        sleeps: list[float] = []
        url = self.serve([429, 503, 500])
        data = fs.fetch_bytes(url, sleep=sleeps.append)
        self.assertEqual(data, b"the body")
        self.assertEqual(sleeps, [2, 4, 8])

    def test_a_404_is_not_retried_and_the_error_names_the_url(self):
        sleeps: list[float] = []
        url = self.serve([404, 404])
        with self.assertRaises(fs.DownloadError) as caught:
            fs.fetch_bytes(url, sleep=sleeps.append)
        self.assertIn(url, str(caught.exception))
        self.assertEqual(sleeps, [])
        self.assertEqual(len(self.handler.seen), 1)

    def test_gives_up_after_the_retries_and_names_the_url(self):
        url = self.serve([503] * 10)
        with self.assertRaises(fs.DownloadError) as caught:
            fs.fetch_bytes(url, retries=2, sleep=lambda _: None)
        self.assertIn(url, str(caught.exception))
        self.assertEqual(len(self.handler.seen), 3)

    def test_a_schedule_backs_off_long_and_survives_more_attempts(self):
        sleeps: list[float] = []
        url = self.serve([429] * 6)
        data = fs.fetch_bytes(url, delays=fs.COMMONS_DELAYS, sleep=sleeps.append)
        self.assertEqual(data, b"the body")
        self.assertEqual(sleeps, [5, 15, 30, 60, 60, 60])

    def test_retry_after_is_honoured_even_with_a_schedule(self):
        sleeps: list[float] = []
        url = self.serve([(429, 7), (429, 600)])
        fs.fetch_bytes(url, delays=fs.COMMONS_DELAYS, sleep=sleeps.append)
        self.assertEqual(sleeps, [7, fs.MAX_COMMONS_DELAY])

    def test_a_schedule_gives_up_after_its_last_delay_and_names_the_url(self):
        url = self.serve([429] * 20)
        with self.assertRaises(fs.DownloadError) as caught:
            fs.fetch_bytes(url, delays=(1, 2), sleep=lambda _: None)
        self.assertIn(url, str(caught.exception))
        self.assertEqual(len(self.handler.seen), 3)

    def test_sends_the_given_user_agent(self):
        url = self.serve([])
        fs.fetch_bytes(url, user_agent="a-generic-agent/1.0")
        self.assertEqual(self.handler.seen, ["a-generic-agent/1.0"])

    def test_range_source_retries_a_429_and_not_a_404(self):
        slept: list[float] = []
        url = self.serve([429])
        self.handler.payload = make_zip()
        retries_before = fs._COUNTS["retries"]
        with mock.patch.object(fs.time, "sleep", slept.append):
            source = fs.HttpRangeSource(url, retries=3)
            with self.assertRaises(fs.ZipFormatError):  # the flaky server ignores Range: HTTP 200
                _ = source.size
        self.assertEqual(slept, [2])  # the 429 was retried once, the 200 is a format error
        self.assertEqual(fs._COUNTS["retries"], retries_before + 1)
        url = self.serve([404])
        with (
            mock.patch.object(fs.time, "sleep", slept.append),
            self.assertRaises(urllib.error.HTTPError),
        ):
            _ = fs.HttpRangeSource(url, retries=3).size
        self.assertEqual(len(self.handler.seen), 1)


# ---------------------------------------------------------------------- reference images

CSV_HEADER = (
    "Image Index,Finding Labels,Follow-up #,Patient ID,Patient Age,Patient Gender,View Position"
)


def make_csv(patients: range, follow_ups: tuple[int, ...] = (0, 1)) -> str:
    lines = [CSV_HEADER]
    for patient in patients:
        for follow_up in follow_ups:
            name = f"{patient:08d}_{follow_up:03d}.png"
            lines.append(f"{name},No Finding,{follow_up},{patient},50,M,PA")
    return "\n".join(lines) + "\n"


def archive_names(patients: range, follow_ups: tuple[int, ...] = (0, 1)) -> set[str]:
    return {f"{p:08d}_{f:03d}.png" for p in patients for f in follow_ups}


class SelectReferenceTest(unittest.TestCase):
    def select(self, patients=range(1, 41), exclude=(), fit=600, held=300, names=None, **kw):
        return fs.select_reference(
            make_csv(patients, **kw),
            names if names is not None else archive_names(patients, **kw),
            set(exclude),
            fit,
            held,
        )

    def test_one_image_per_patient_with_the_lowest_follow_up(self):
        fit, held = self.select()
        ids = fit + held
        self.assertEqual(len(ids), 40)
        self.assertTrue(all(i.endswith("_000") for i in ids))
        self.assertEqual(len({i[:8] for i in ids}), 40)

    def test_lowest_follow_up_that_is_in_the_archive(self):
        names = {"00000001_001.png", "00000002_000.png", "00000002_001.png"}
        fit, held = fs.select_reference(make_csv(range(1, 3)), names, set(), 600, 300)
        self.assertEqual(sorted(fit + held), ["00000001_001", "00000002_000"])

    def test_images_not_in_the_archive_are_skipped(self):
        fit, held = self.select(names=archive_names(range(1, 11)))
        self.assertEqual({i[:8] for i in fit + held}, {f"{p:08d}" for p in range(1, 11)})

    def test_excluded_patients_are_left_out(self):
        fit, held = self.select(exclude={3, 7})
        self.assertFalse({"00000003_000", "00000007_000"} & set(fit + held))
        self.assertEqual(len(fit + held), 38)

    def test_every_third_patient_is_held_out(self):
        fit, held = self.select(patients=range(10, 40))
        ordered = [f"{p:08d}_000" for p in range(10, 40)]
        self.assertEqual(held, [ordered[i] for i in range(2, 30, 3)])
        self.assertEqual(fit, [ordered[i] for i in range(30) if i % 3 != 2])
        self.assertEqual(len(fit), 2 * len(held))

    def test_the_caps_hold_and_the_choice_is_deterministic(self):
        first = self.select(fit=5, held=2)
        self.assertEqual((len(first[0]), len(first[1])), (5, 2))
        self.assertEqual(first, self.select(fit=5, held=2))

    def test_patient_order_not_row_order_decides(self):
        rows = make_csv(range(1, 13)).splitlines()
        shuffled = rows[:1] + rows[1:][::-1]
        names = archive_names(range(1, 13))
        a = fs.select_reference("\n".join(shuffled) + "\n", names, set(), 600, 300)
        b = fs.select_reference(make_csv(range(1, 13)), names, set(), 600, 300)
        self.assertEqual(a, b)


class SelectReferenceSetsTest(unittest.TestCase):
    def sets(self, names_1, names_2, exclude=(), **caps):
        patients = range(1, 200)
        defaults = {
            "fit_cap": 6,
            "held_out_cap": 3,
            "extra_fit": 4,
            "threshold_cap": 8,
            "test_cap": 8,
        }
        defaults.update(caps)
        return fs.select_reference_sets(
            make_csv(patients, (0,)), names_1, names_2, set(exclude), **defaults
        )

    def test_previous_ids_go_to_fit_and_the_new_patients_follow_in_id_order(self):
        names_1 = archive_names(range(1, 13), (0,))
        names_2 = archive_names(range(101, 131), (0,))
        fit, threshold, test = self.sets(names_1, names_2, exclude={5})
        previous_fit, previous_held = fs.select_reference(
            make_csv(range(1, 200), (0,)), names_1, {5}, 6, 3
        )
        self.assertEqual(fit[:9], previous_fit + previous_held)
        ordered = [f"{p:08d}_000" for p in range(101, 131)]
        self.assertEqual(fit[9:], ordered[:4])
        self.assertEqual(threshold, ordered[4:12])
        self.assertEqual(test, ordered[12:20])

    def test_the_splits_are_disjoint_by_patient_and_deterministic(self):
        names_1 = archive_names(range(1, 13), (0, 1))
        names_2 = archive_names(range(101, 131), (0, 1))
        fit, threshold, test = self.sets(names_1, names_2)
        patients = [i[:8] for i in fit + threshold + test]
        self.assertEqual(len(patients), len(set(patients)))
        self.assertEqual((fit, threshold, test), self.sets(names_1, names_2))

    def test_a_patient_chosen_from_the_first_archive_is_not_chosen_again(self):
        names_1 = archive_names(range(1, 10), (0,))
        names_2 = archive_names(range(1, 40), (1,))  # patients 1-9 also have images in archive 2
        fit, threshold, test = self.sets(names_1, names_2)
        used_in_1 = {i[:8] for i in fit[:9]}
        later = {i[:8] for i in fit[9:] + threshold + test}
        self.assertFalse(used_in_1 & later)

    def test_excluded_patients_and_caps(self):
        names_1 = archive_names(range(1, 13), (0,))
        names_2 = archive_names(range(101, 131), (0,))
        fit, threshold, test = self.sets(names_1, names_2, exclude={101, 102}, threshold_cap=3)
        self.assertNotIn("00000101_000", fit + threshold + test)
        self.assertEqual(len(threshold), 3)


class FetchReferenceTest(unittest.TestCase):
    CAPS = (("REFERENCE_FIT", 6), ("REFERENCE_HELD_OUT", 3), ("REFERENCE_EXTRA_FIT", 4),
            ("REFERENCE_THRESHOLD", 8), ("REFERENCE_TEST", 8))  # fmt: skip

    def setUp(self):
        self.p1, self.p2 = range(1, 13), range(101, 131)
        self.images_1 = {f"{p:08d}_000": f"PNG {p}".encode() * 20 for p in self.p1}
        self.images_2 = {f"{p:08d}_000": f"PNG {p}".encode() * 20 for p in self.p2}
        self.csv = make_csv(range(1, 200), (0,)).encode()
        self.zip_1 = make_xray_zip(self.images_1)
        self.zip_2 = make_xray_zip(self.images_2)
        mods = [
            ("XRAY_SAMPLES", ()),
            ("XRAY_CALIBRATION", (make_sample("00000005_000", b"x"),)),
            ("REFERENCE_CSV_SHA256", hashlib.sha256(self.csv).hexdigest()),
            *self.CAPS,
        ]
        for name, value in mods:
            patcher = mock.patch.object(fs, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)
        self.opened: list[str] = []
        self.sources = {
            fs.XRAY_ARCHIVE_URL: fs.BytesSource(self.zip_1),
            fs.XRAY_ARCHIVE_URL_2: fs.BytesSource(self.zip_2),
        }
        self.sizes = {fs.XRAY_ARCHIVE_URL: len(self.zip_1), fs.XRAY_ARCHIVE_URL_2: len(self.zip_2)}

    def open_source(self, url: str):
        self.opened.append(url)
        return self.sources[url]

    def fetch_csv(self, url: str, **kwargs) -> bytes:
        self.assertEqual(url, fs.REFERENCE_CSV_URL)
        return self.csv

    def run_main(self, fetch=None, extra=()):
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(fs, "XRAY_ARCHIVE_BYTES", self.sizes[fs.XRAY_ARCHIVE_URL]),
            mock.patch.object(fs, "XRAY_ARCHIVE_BYTES_2", self.sizes[fs.XRAY_ARCHIVE_URL_2]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = fs.main(
                ["--dest", str(self.dest), "--only", "xray-reference", *extra],
                open_source=self.open_source,
                xray_bytes=self.sizes[fs.XRAY_ARCHIVE_URL],
                fetch_bytes_fn=fetch or self.fetch_csv,
            )
        return code, out.getvalue(), err.getvalue()

    def ids(self, split: str) -> list[str]:
        folder = self.dest / "reference" / split
        return sorted(p.stem.removeprefix("nih-") for p in folder.glob("nih-*.png"))

    def test_writes_the_three_split_folders_and_the_manifest(self):
        code, _, err = self.run_main()
        self.assertEqual(code, 0, err)
        fit, threshold, test = self.ids("fit"), self.ids("threshold"), self.ids("test")
        self.assertEqual((len(fit), len(threshold), len(test)), (13, 8, 8))
        self.assertNotIn("00000005_000", fit)
        ordered = [f"{p:08d}_000" for p in self.p2]
        self.assertEqual(threshold, ordered[4:12])
        self.assertEqual(test, ordered[12:20])
        one = self.dest / "reference" / "threshold" / f"nih-{threshold[0]}.png"
        self.assertEqual(one.read_bytes(), self.images_2[threshold[0]])
        manifest = json.loads((self.dest / "reference" / "manifest.json").read_text())
        self.assertEqual(manifest["revision"], fs.XRAY_REVISION)
        self.assertEqual(manifest["csv_sha256"], hashlib.sha256(self.csv).hexdigest())
        self.assertEqual(sorted(manifest["fit"]), fit)
        self.assertEqual(manifest["threshold"], threshold)
        self.assertEqual(manifest["test"], test)
        expected = hashlib.sha256(
            json.dumps(
                {k: manifest[k] for k in ("fit", "threshold", "test")},
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        self.assertEqual(manifest["ids_sha256"], expected)
        self.assertEqual(self.opened, [fs.XRAY_ARCHIVE_URL, fs.XRAY_ARCHIVE_URL_2])

    def test_only_the_asked_splits_are_downloaded_and_the_manifest_still_lists_all(self):
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(fs, "XRAY_ARCHIVE_BYTES", self.sizes[fs.XRAY_ARCHIVE_URL]),
            mock.patch.object(fs, "XRAY_ARCHIVE_BYTES_2", self.sizes[fs.XRAY_ARCHIVE_URL_2]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = fs.main(
                [
                    "--dest",
                    str(self.dest),
                    "--only",
                    "xray-reference",
                    "--reference-splits",
                    "test",
                ],
                open_source=self.open_source,
                xray_bytes=self.sizes[fs.XRAY_ARCHIVE_URL],
                fetch_bytes_fn=self.fetch_csv,
            )
        self.assertEqual(code, 0, err.getvalue())
        self.assertEqual(len(self.ids("test")), 8)
        self.assertFalse((self.dest / "reference" / "fit").exists())
        self.assertFalse((self.dest / "reference" / "threshold").exists())
        manifest = json.loads((self.dest / "reference" / "manifest.json").read_text())
        self.assertEqual((len(manifest["fit"]), len(manifest["threshold"])), (13, 8))
        self.assertEqual(manifest["test"], self.ids("test"))
        full = self.dest.parent / "full"
        self.dest = full
        self.run_main()
        full_manifest = json.loads((full / "reference" / "manifest.json").read_text())
        self.assertEqual(manifest["ids_sha256"], full_manifest["ids_sha256"])

    def test_an_unknown_split_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            fs.main(["--only", "xray-reference", "--reference-splits", "train"])

    def test_the_splits_do_not_share_a_patient(self):
        self.run_main()
        everything = self.ids("fit") + self.ids("threshold") + self.ids("test")
        self.assertEqual(len({i[:8] for i in everything}), len(everything))

    def test_a_second_run_downloads_no_image_again(self):
        self.run_main()
        reads: list[int] = []
        for source in self.sources.values():
            original = source.stream

            def counting(offset, length, original=original):
                reads.append(length)
                return original(offset, length)

            source.stream = counting  # type: ignore[method-assign]
        code, _, _ = self.run_main()
        self.assertEqual(code, 0)
        self.assertEqual(reads, [])

    def test_a_test_image_with_the_wrong_bytes_is_downloaded_again(self):
        self.run_main()
        victim = self.dest / "reference" / "test" / f"nih-{self.ids('test')[0]}.png"
        good = victim.read_bytes()
        victim.write_bytes(bytes(len(good)))
        code, out, err = self.run_main()
        self.assertEqual(code, 0, err)
        self.assertIn(
            f"{victim.name}: size or CRC-32 differs from the archive; downloaded again", out
        )
        self.assertIn("test: 8 images (1 downloaded)", out)
        self.assertEqual(victim.read_bytes(), good)

    def test_the_report_counts_a_retry_and_the_files_of_the_split(self):
        handler = type("F", (_FlakyHandler,), {"script": [503], "seen": [], "payload": self.csv})
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_address[1]}/labels.csv"

        def flaky(_url, **kwargs):
            return fs.fetch_bytes(url, sleep=lambda _delay: None, **kwargs)

        report = self.dest / "reference-report.jsonl"
        code, _, err = self.run_main(
            fetch=flaky, extra=("--reference-splits", "test", "--report", str(report))
        )
        self.assertEqual(code, 0, err)
        start, end = [json.loads(line) for line in report.read_text().splitlines()]
        self.assertEqual(start, {"event": "start", "set": "xray-reference test"})
        self.assertEqual(
            {k: end[k] for k in ("downloaded", "present", "retries", "result")},
            {"downloaded": 8, "present": 0, "retries": 1, "result": "ok"},
        )
        self.assertIn("HTTP 503", err)

    def test_the_report_of_a_failed_reference_run_says_failed(self):
        def failing(url, **kw):
            raise fs.DownloadError(f"{url}: HTTP 503")

        report = self.dest / "reference-failed.jsonl"
        code, _, _ = self.run_main(fetch=failing, extra=("--report", str(report)))
        self.assertEqual(code, 1)
        end = json.loads(report.read_text().splitlines()[-1])
        self.assertEqual(
            (end["set"], end["result"]), ("xray-reference fit threshold test", "failed")
        )

    def test_a_csv_with_the_wrong_checksum_is_refused(self):
        code, _, err = self.run_main(fetch=lambda url, **kw: self.csv + b"x")
        self.assertEqual(code, 1)
        self.assertIn("checksum", err)
        self.assertFalse((self.dest / "reference" / "fit").exists())

    def test_a_crc_mismatch_in_either_archive_raises_and_leaves_no_partial_file(self):
        for url, images, zipped in (
            (fs.XRAY_ARCHIVE_URL, self.images_1, self.zip_1),
            (fs.XRAY_ARCHIVE_URL_2, self.images_2, self.zip_2),
        ):
            with self.subTest(url=url):
                self.setUp()
                source = fs.BytesSource(zipped)
                image_id = sorted(images)[0]
                entry = fs.find_xray_members(
                    fs.read_entries(source), [make_sample(image_id, b"x")]
                )[image_id]
                data = bytearray(zipped)
                data[fs.data_offset(source, entry)] ^= 0xFF
                self.sources[url] = fs.BytesSource(bytes(data))
                self.sizes[url] = len(data)
                code, _, err = self.run_main()
                self.assertEqual(code, 1)
                self.assertIn(image_id, err)
                self.assertFalse(list((self.dest / "reference").rglob("*.part")))

    def test_the_second_archive_size_is_pinned(self):
        self.sizes[fs.XRAY_ARCHIVE_URL_2] = len(self.zip_2) + 1
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = fs.main(
                ["--dest", str(self.dest), "--only", "xray-reference"],
                open_source=self.open_source,
                xray_bytes=len(self.zip_1),
                fetch_bytes_fn=self.fetch_csv,
            )
        self.assertEqual(code, 1)
        self.assertIn("no longer served", err.getvalue())
        self.assertIn(fs.XRAY_ARCHIVE_URL_2, err.getvalue())

    def test_a_download_failure_names_the_url_and_exits_1(self):
        def failing(url, **kw):
            raise fs.DownloadError(f"{url}: HTTP 503")

        code, _, err = self.run_main(fetch=failing)
        self.assertEqual(code, 1)
        self.assertIn(fs.REFERENCE_CSV_URL, err)

    def test_the_real_sizes_and_caps_are_the_declared_ones(self):
        mock.patch.stopall()
        self.assertEqual(fs.XRAY_ARCHIVE_BYTES_2, 3_952_086_082)
        self.assertTrue(fs.XRAY_ARCHIVE_URL_2.endswith("/data/images/images_002.zip"))
        self.assertIn(fs.XRAY_REVISION, fs.XRAY_ARCHIVE_URL_2)
        self.assertEqual(
            (fs.REFERENCE_FIT, fs.REFERENCE_HELD_OUT, fs.REFERENCE_EXTRA_FIT), (600, 300, 300)
        )
        self.assertEqual((fs.REFERENCE_THRESHOLD, fs.REFERENCE_TEST), (600, 600))


class ExtraCtTest(unittest.TestCase):
    def subjects(self, sizes: dict[str, int]) -> dict[str, fs.Subject]:
        def entry(size: int) -> fs.ZipEntry:
            return fs.ZipEntry("x/ct.nii.gz", 0, 0, 0, size, size, 0)

        return {sid: fs.Subject(sid, entry(size), {}) for sid, size in sizes.items()}

    def test_the_first_three_other_subjects_under_150_mb(self):
        mb = 1024 * 1024
        subjects = self.subjects(
            {
                "s0011": 10 * mb,
                "s0058": 34 * mb,
                "s0100": 151 * mb,  # too big
                "s0223": 15 * mb,
                "s0250": 35 * mb,
                "s0310": 12 * mb,
                "s0965": 20 * mb,
            }
        )
        self.assertEqual(fs.extra_ct_subjects(subjects), ["s0058", "s0223", "s0250"])

    def test_the_pinned_subjects_follow_the_rule_on_the_real_listing(self):
        self.assertEqual(fs.CT_EXTRA_SUBJECTS, ("s0058", "s0223", "s0250"))
        self.assertFalse(set(fs.CT_EXTRA_SUBJECTS) & set(fs.DEFAULT_SUBJECTS))

    def test_only_ct_extra_fetches_the_pinned_ones_and_keeps_the_other_attribution(self):
        root = "Totalsegmentator_dataset_small_v201/"
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr(f"{root}meta.csv", "image_id;age;study_type\n")
            for sid in ("s0011", *fs.CT_EXTRA_SUBJECTS):
                zf.writestr(
                    f"{root}{sid}/ct.nii.gz", sid.encode() * 50, compress_type=zipfile.ZIP_STORED
                )
        source = fs.BytesSource(buf.getvalue())
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp)
            (dest / "ATTRIBUTION.md").write_text("the first two", encoding="utf-8")
            with contextlib.redirect_stdout(io.StringIO()):
                code = fs.main(
                    ["--dest", str(dest), "--only", "ct-extra"], open_source=lambda url: source
                )
            self.assertEqual(code, 0)
            for sid in fs.CT_EXTRA_SUBJECTS:
                self.assertTrue((dest / sid / "ct.nii.gz").is_file())
            self.assertFalse((dest / "s0011").exists())
            self.assertEqual((dest / "ATTRIBUTION.md").read_text(encoding="utf-8"), "the first two")
            self.assertIn("s0058", (dest / "ATTRIBUTION-ct-extra.md").read_text(encoding="utf-8"))

    def test_a_listing_that_breaks_the_rule_is_an_error(self):
        root = "Totalsegmentator_dataset_small_v201/"
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr(f"{root}meta.csv", "image_id;age;study_type\n")
            for sid in ("s0001", "s0058", "s0223"):
                zf.writestr(f"{root}{sid}/ct.nii.gz", b"x" * 100, compress_type=zipfile.ZIP_STORED)
        source = fs.BytesSource(buf.getvalue())
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit):
            fs.main(["--dest", tmp, "--only", "ct-extra"], open_source=lambda url: source)


# ---------------------------------------------------------------------- Wikimedia images


class WikimediaTableTest(unittest.TestCase):
    def test_table_rules(self):
        table = fs.WIKIMEDIA_IMAGES
        self.assertEqual(len(table), 4)
        self.assertEqual(len({w.file for w in table}), 4)
        self.assertEqual(len({w.url for w in table}), 4)
        allowed = {"CC0", "CC BY-SA 2.0", "CC BY-SA 4.0", "CC BY 4.0", "CC BY 2.0", "CC BY-SA 3.0"}
        for w in table:
            self.assertRegex(w.sha256, r"^[0-9a-f]{64}$")
            self.assertTrue(w.url.startswith("https://upload.wikimedia.org/"))
            self.assertTrue(w.page.startswith("https://commons.wikimedia.org/wiki/File:"))
            self.assertIn(w.licence, allowed)
            self.assertTrue(w.licence_url.startswith("https://creativecommons.org/"))
            self.assertTrue(w.author)
            self.assertLess(w.size, 5_000_000)
            self.assertIn(w.view, ("PA", "AP"))

    def test_the_user_agent_is_generic(self):
        agent = fs.WIKIMEDIA_USER_AGENT
        self.assertNotIn("@", agent)
        self.assertNotIn("github.com", agent)
        self.assertNotIn("MinhChien", agent)


class FetchWikimediaTest(unittest.TestCase):
    def setUp(self):
        self.data = {"a.png": b"image a" * 30, "b.png": b"image b" * 30}
        self.images = tuple(
            fs.WikiImage(
                file=name,
                title=f"File:{name}",
                page=f"https://commons.wikimedia.org/wiki/File:{name}",
                url=f"https://upload.wikimedia.org/x/{name}",
                author=f"Author {name}",
                licence="CC0",
                licence_url="https://creativecommons.org/publicdomain/zero/1.0/",
                view="PA",
                size=len(data),
                sha256=hashlib.sha256(data).hexdigest(),
            )
            for name, data in self.data.items()
        )
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)
        self.agents: list[str] = []
        self.sleeps: list[float] = []

    def fetch(self, url: str, **kwargs) -> bytes:
        self.agents.append(kwargs.get("user_agent", ""))
        name = url.rsplit("/", 1)[1]
        if name not in self.data:
            raise fs.DownloadError(f"{url}: HTTP 404")
        return self.data[name]

    def run_fetch(self, images=None, fetch=None) -> tuple[int, str]:
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            code = fs.fetch_wikimedia(
                self.dest,
                fetch or self.fetch,
                images or self.images,
                pause=0,
                sleep=self.sleeps.append,
            )
        return code, err.getvalue()

    def test_downloads_check_the_checksum_and_list_the_sources(self):
        code, _ = self.run_fetch()
        self.assertEqual(code, 0)
        folder = self.dest / "info"
        self.assertEqual((folder / "a.png").read_bytes(), self.data["a.png"])
        sources = json.loads((folder / "sources.json").read_text(encoding="utf-8"))
        self.assertEqual([e["file"] for e in sources], ["a.png", "b.png"])
        self.assertEqual(
            sorted(sources[0]),
            ["author", "file", "licence", "licence_url", "page", "sha256", "title", "view"],
        )
        self.assertEqual(set(self.agents), {fs.WIKIMEDIA_USER_AGENT})

    def test_a_missing_file_is_skipped_with_a_note_and_never_fails(self):
        ghost = fs.WikiImage(
            **{
                **self.images[0].__dict__,
                "file": "ghost.png",
                "url": "https://upload.wikimedia.org/x/ghost.png",
            }
        )
        code, err = self.run_fetch(images=(ghost, self.images[1]))
        self.assertEqual(code, 0)
        self.assertIn("ghost.png", err)
        self.assertIn("https://upload.wikimedia.org/x/ghost.png", err)
        sources = json.loads((self.dest / "info" / "sources.json").read_text(encoding="utf-8"))
        self.assertEqual([e["file"] for e in sources], ["b.png"])
        self.assertFalse((self.dest / "info" / "ghost.png").exists())

    def test_a_wrong_checksum_is_skipped_and_the_file_is_not_kept(self):
        code, err = self.run_fetch(fetch=lambda url, **kw: b"not the pinned bytes")
        self.assertEqual(code, 0)
        self.assertIn("SHA-256", err)
        self.assertFalse(list((self.dest / "info").glob("*.png")))
        self.assertFalse(list((self.dest / "info").glob("*.part")))

    def test_an_unexpected_error_never_fails_the_job(self):
        def boom(url, **kw):
            raise RuntimeError("anything")

        code, err = self.run_fetch(fetch=boom)
        self.assertEqual(code, 0)
        self.assertIn("skipped", err)

    def test_present_files_are_not_downloaded_again(self):
        self.run_fetch()
        self.agents.clear()
        self.run_fetch()
        self.assertEqual(self.agents, [])


class WebTableTest(unittest.TestCase):
    def test_the_list_has_the_declared_kinds(self):
        kinds = [w.kind for w in fs.WEB_IMAGES]
        counts = {k: kinds.count(k) for k in set(kinds)}
        self.assertEqual(
            counts,
            {
                "chest": 6,
                "other-body": 3,
                "animal": 3,
                "people": 3,
                "place": 3,
                "object": 3,
                "screenshot": 2,
            },
        )

    def test_every_pinned_file_is_an_original_of_at_most_10_mb(self):
        for w in fs.WEB_IMAGES:
            self.assertNotIn("/thumb/", w.url, w.title)
            self.assertLessEqual(w.size, 10_000_000, w.title)

    def test_every_entry_is_pinned_and_freely_licensed(self):
        allowed = {
            "Public domain",
            "CC0",
            "CC BY 2.0",
            "CC BY 3.0",
            "CC BY 4.0",
            "CC BY-SA 2.0",
            "CC BY-SA 3.0",
            "CC BY-SA 4.0",
        }
        urls = [w.url for w in (*fs.WEB_IMAGES, *fs.WIKIMEDIA_IMAGES)]
        self.assertEqual(len(set(urls)), len(urls))
        files = [w.file for w in fs.WEB_IMAGES]
        self.assertEqual(len(set(files)), len(files))
        for w in fs.WEB_IMAGES:
            self.assertRegex(w.sha256, r"^[0-9a-f]{64}$")
            self.assertTrue(w.url.startswith("https://upload.wikimedia.org/"))
            self.assertTrue(w.page.startswith("https://commons.wikimedia.org/wiki/File:"))
            self.assertIn(w.licence, allowed)
            self.assertTrue(w.author)
            self.assertLess(w.size, 5_000_000)
            self.assertTrue(w.licence_url.startswith("https://"))
        self.assertLess(sum(w.size for w in fs.WEB_IMAGES), 40_000_000)


class FetchWebTest(unittest.TestCase):
    def setUp(self):
        self.data = {"a.jpg": b"image a" * 30, "b.png": b"image b" * 30}
        self.images = tuple(
            fs.WikiImage(
                file=name,
                title=f"File:{name}",
                page=f"https://commons.wikimedia.org/wiki/File:{name}",
                url=f"https://upload.wikimedia.org/x/{name}",
                author="Someone",
                licence="CC0",
                licence_url="https://creativecommons.org/publicdomain/zero/1.0/",
                view="",
                size=len(data),
                sha256=hashlib.sha256(data).hexdigest(),
                kind=kind,
            )
            for (name, data), kind in zip(self.data.items(), ("animal", "chest"), strict=True)
        )
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)
        self.sleeps: list[float] = []

    def fetch(self, url: str, **kwargs) -> bytes:
        self.assertEqual(kwargs.get("user_agent"), fs.WIKIMEDIA_USER_AGENT)
        name = url.rsplit("/", 1)[1]
        if name not in self.data:
            raise fs.DownloadError(f"{url}: HTTP 404")
        return self.data[name]

    def run_fetch(self, images=None, fetch=None) -> tuple[int, str]:
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            code = fs.fetch_web(
                self.dest,
                fetch or self.fetch,
                images or self.images,
                pause=0,
                sleep=self.sleeps.append,
            )
        return code, err.getvalue()

    def test_files_go_to_a_folder_per_kind_with_sources_json(self):
        code, _ = self.run_fetch()
        self.assertEqual(code, 0)
        self.assertEqual((self.dest / "web" / "animal" / "a.jpg").read_bytes(), self.data["a.jpg"])
        self.assertEqual((self.dest / "web" / "chest" / "b.png").read_bytes(), self.data["b.png"])
        sources = json.loads((self.dest / "web" / "sources.json").read_text(encoding="utf-8"))
        self.assertEqual([e["file"] for e in sources], ["animal/a.jpg", "chest/b.png"])
        self.assertEqual([e["kind"] for e in sources], ["animal", "chest"])
        self.assertEqual(sources[0]["author"], "Someone")

    def test_skipped_json_gives_the_reason_for_each_miss(self):
        ghost = fs.WikiImage(
            **{
                **self.images[0].__dict__,
                "file": "ghost.jpg",
                "title": "File:ghost.jpg",
                "url": "https://upload.wikimedia.org/x/ghost.jpg",
            }
        )
        changed = fs.WikiImage(
            **{**self.images[1].__dict__, "sha256": hashlib.sha256(b"other bytes").hexdigest()}
        )
        code, _ = self.run_fetch(images=(ghost, changed, self.images[0]))
        self.assertEqual(code, 0)
        skipped = json.loads((self.dest / "web" / "skipped.json").read_text(encoding="utf-8"))
        self.assertEqual(
            [(s["title"], s["reason"]) for s in skipped],
            [("File:ghost.jpg", "not available"), ("File:b.png", "checksum changed")],
        )
        self.assertEqual(skipped[0]["url"], "https://upload.wikimedia.org/x/ghost.jpg")
        sources = json.loads((self.dest / "web" / "sources.json").read_text(encoding="utf-8"))
        self.assertEqual([e["title"] for e in sources], ["File:a.jpg"])

    def test_skipped_json_is_empty_when_everything_was_fetched(self):
        self.run_fetch()
        skipped = json.loads((self.dest / "web" / "skipped.json").read_text(encoding="utf-8"))
        self.assertEqual(skipped, [])

    def test_a_file_fetched_on_the_second_pass_is_not_listed_as_skipped(self):
        calls: dict[str, int] = {}

        def fetch(url, **kwargs):
            name = url.rsplit("/", 1)[1]
            calls[name] = calls.get(name, 0) + 1
            if name == "a.jpg" and calls[name] == 1:
                raise fs.DownloadError(f"{url}: HTTP 429")
            return self.data[name]

        self.run_fetch(fetch=fetch)
        skipped = json.loads((self.dest / "web" / "skipped.json").read_text(encoding="utf-8"))
        self.assertEqual(skipped, [])

    def test_a_missing_file_or_a_wrong_checksum_is_skipped_with_a_note(self):
        ghost = fs.WikiImage(
            **{
                **self.images[0].__dict__,
                "file": "ghost.jpg",
                "url": "https://upload.wikimedia.org/x/ghost.jpg",
            }
        )
        code, err = self.run_fetch(images=(ghost, self.images[1]))
        self.assertEqual(code, 0)
        self.assertIn("ghost.jpg", err)
        self.assertIn("https://upload.wikimedia.org/x/ghost.jpg", err)
        code, err = self.run_fetch(fetch=lambda url, **kw: b"not the pinned bytes")
        self.assertEqual(code, 0)
        self.assertIn("SHA-256", err)
        self.assertFalse(list((self.dest / "web").rglob("*.part")))

    def test_commons_requests_use_the_long_backoff_schedule_and_a_polite_pause(self):
        seen = []

        def fetch(url, **kwargs):
            seen.append(kwargs.get("delays"))
            return self.data[url.rsplit("/", 1)[1]]

        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            fs.fetch_web(self.dest, fetch, self.images, sleep=self.sleeps.append)
        self.assertEqual(seen, [fs.COMMONS_DELAYS, fs.COMMONS_DELAYS])
        self.assertGreaterEqual(fs.COMMONS_PAUSE, 1)
        self.assertEqual(self.sleeps, [fs.COMMONS_PAUSE])  # between the two requests, none first

    def test_a_skipped_file_is_tried_once_more_after_a_long_wait(self):
        calls: dict[str, int] = {}

        def fetch(url, **kwargs):
            name = url.rsplit("/", 1)[1]
            calls[name] = calls.get(name, 0) + 1
            if name == "a.jpg" and calls[name] == 1:
                raise fs.DownloadError(f"{url}: HTTP 429")
            return self.data[name]

        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            fs.fetch_web(self.dest, fetch, self.images, pause=0, sleep=self.sleeps.append)
        self.assertEqual(calls, {"a.jpg": 2, "b.png": 1})
        self.assertIn(fs.COMMONS_RETRY_WAIT, self.sleeps)
        sources = json.loads((self.dest / "web" / "sources.json").read_text(encoding="utf-8"))
        self.assertEqual([e["file"] for e in sources], ["animal/a.jpg", "chest/b.png"])
        self.assertIn("skipped a.jpg", err.getvalue())  # the first miss is still reported

    def test_a_file_that_keeps_failing_is_skipped_after_the_second_pass(self):
        calls = []

        def fetch(url, **kwargs):
            calls.append(url)
            raise fs.DownloadError(f"{url}: HTTP 429")

        code, _ = self.run_fetch(fetch=fetch)
        self.assertEqual(code, 0)
        self.assertEqual(len(calls), 4)  # two files, two passes

    def test_present_files_are_not_downloaded_again(self):
        self.run_fetch()
        calls = []
        self.run_fetch(fetch=lambda url, **kw: calls.append(url) or b"")
        self.assertEqual(calls, [])

    def test_only_web_calibration_is_wired_to_main(self):
        seen = []
        with mock.patch.object(fs, "fetch_web", lambda dest, fetch, **kw: seen.append(dest) or 0):
            code = fs.main(["--dest", str(self.dest), "--only", "web-calibration"])
        self.assertEqual((code, seen), (0, [self.dest]))


class SummaryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.report = self.folder / "fetch-report.jsonl"

    def write(self, *records: dict) -> None:
        self.report.write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")

    def end(self, name: str, seconds: float, downloaded=0, present=0, retries=0, result="ok"):
        return {
            "event": "end",
            "set": name,
            "seconds": seconds,
            "downloaded": downloaded,
            "present": present,
            "retries": retries,
            "result": result,
        }

    def summary(self, *args: str) -> str:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = fs.main(["--summary", str(self.report), *args])
        self.assertEqual(code, 0)
        return out.getvalue()

    def rows(self, text: str) -> list[list[str]]:
        table = [line for line in text.splitlines() if line.startswith("| ")][2:]
        return [[cell.strip() for cell in line.strip("|").split("|")] for line in table]

    def test_one_row_per_set_in_run_order(self):
        self.write(
            {"event": "start", "set": "xray"},
            self.end("xray", 4.2, present=4),
            {"event": "start", "set": "xray-reference test"},
            self.end("xray-reference test", 125.0, downloaded=598, present=2, retries=3),
            {"event": "start", "set": "ct"},
            self.end("ct", 61.0, result="failed (DownloadError)"),
        )
        rows = self.rows(self.summary())
        self.assertEqual(
            rows,
            [
                ["xray", "0:04", "0", "4", "0", "ok"],
                ["xray-reference test", "2:05", "598", "2", "3", "ok"],
                ["ct", "1:01", "0", "0", "0", "failed (DownloadError)"],
            ],
        )

    def test_a_set_with_a_start_and_no_end_did_not_finish(self):
        self.write(
            {"event": "start", "set": "xray"},
            self.end("xray", 3.0, present=4),
            {"event": "start", "set": "xray-reference test"},
        )
        rows = self.rows(self.summary())
        self.assertEqual(rows[1][0], "xray-reference test")
        self.assertEqual(rows[1][-1], "did not finish")
        self.assertIn("Total fetch time: 0:03", self.summary())

    def test_the_cache_line_names_the_key_or_a_cold_run(self):
        self.write({"event": "start", "set": "xray"}, self.end("xray", 1.0))
        self.assertIn("Cache: none (cold run)", self.summary())
        text = self.summary("--cache-key", "input-samples-abc-1-1")
        self.assertIn("Cache: input-samples-abc-1-1", text)

    def test_the_manifest_hashes_are_printed_when_the_manifest_is_there(self):
        self.write({"event": "start", "set": "xray"}, self.end("xray", 1.0))
        manifest = self.folder / "manifest.json"
        self.assertIn("Manifest: not written", self.summary("--manifest", str(manifest)))
        manifest.write_text(json.dumps({"ids_sha256": "a" * 64, "csv_sha256": "b" * 64}))
        text = self.summary("--manifest", str(manifest))
        self.assertIn(f"Manifest ids_sha256: `{'a' * 64}`", text)
        self.assertIn(f"Manifest csv_sha256: `{'b' * 64}`", text)

    def test_a_line_cut_short_by_a_kill_is_skipped(self):
        self.write({"event": "start", "set": "xray"}, self.end("xray", 1.0, present=4))
        with self.report.open("a", encoding="utf-8") as handle:
            handle.write('{"event": "start", "set": "xray-ref')
        rows = self.rows(self.summary())
        self.assertEqual(rows, [["xray", "0:01", "0", "4", "0", "ok"]])

    def test_a_missing_report_still_prints_a_table(self):
        text = self.summary()
        self.assertIn("no report was written", text)
        self.assertIn("Cache: none (cold run)", text)


if __name__ == "__main__":
    unittest.main()
