"""Zip-over-HTTP-Range reader. Run from `tools/`: python -m unittest discover -s tests"""

from __future__ import annotations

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

    def test_pinned_urls(self):
        self.assertIn(fs.XRAY_REVISION, fs.XRAY_ARCHIVE_URL)
        self.assertTrue(fs.XRAY_ARCHIVE_URL.endswith("/data/images/images_001.zip"))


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


if __name__ == "__main__":
    unittest.main()
