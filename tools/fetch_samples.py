#!/usr/bin/env python3
"""Download sample CT volumes and chest X-rays without fetching the big archives.

The CTs come from the TotalSegmentator small subset, one 3.2 GB ZIP on Zenodo (record 10047263,
CC BY 4.0). This script reads the ZIP central directory with HTTP Range requests and extracts only
the chosen members, so a run transfers a few hundred MB instead of the whole archive. Each
subject's row of the dataset's meta.csv is saved next to its CT as `meta.json` (seed_samples.py
describes the sample with it).

Four chest X-rays come the same way from the NIH ChestX-ray14 images, read from a Hugging Face
mirror pinned at one revision (no restrictions on use, attribution required). Only the chosen PNG
files are read (under 10 MB in all), and each one is checked against a SHA-256 pinned below.

    python tools/fetch_samples.py                  # CTs and X-rays -> data/samples/
    python tools/fetch_samples.py --only xray      # just the X-rays: data/samples/cxr-<id>/xray.png
    python tools/fetch_samples.py --only xray-calibration
                                                   # 12 more NIH X-rays: data/samples/calibration/
    python tools/fetch_samples.py --only xray-reference
                                                   # 1200 + 600 + 600 NIH X-rays (reference/)
    python tools/fetch_samples.py --only xray-reference --reference-splits test
                                                   # only the 600 test-split X-rays (the CI check)
    python tools/fetch_samples.py --only ct-extra  # the 3 extra CTs of the input check calibration
    python tools/fetch_samples.py --only web-calibration
                                                   # 23 Wikimedia Commons files: data/samples/web/
                                                   # (sources.json, and skipped.json for the misses)
    python tools/fetch_samples.py --only xray-info # 4 non-NIH chest X-rays from Wikimedia Commons
    python tools/fetch_samples.py --only ct        # just the CTs: data/samples/<id>/ct.nii.gz
    python tools/fetch_samples.py --list           # every CT subject with its study type and size
    python tools/fetch_samples.py --subjects s0058 s0513 --dest /tmp/samples
    python tools/fetch_samples.py --only ct --report fetch-report.jsonl
                                                   # add a start and an end line for the run
    python tools/fetch_samples.py --summary fetch-report.jsonl
                                                   # print a Markdown table of a report

Standard library only (Python 3.12+).
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import struct
import sys
import time
import urllib.error
import urllib.request
import zlib
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

ARCHIVE_URL = (
    "https://zenodo.org/records/10047263/files/Totalsegmentator_dataset_small_v201.zip?download=1"
)
RECORD_URL = "https://zenodo.org/records/10047263"
DATASET_DOI = "10.5281/zenodo.10047263"
PAPER_DOI = "10.1148/ryai.230024"

# NIH ChestX-ray14, read from a mirror pinned at one revision. The archive's byte size is checked,
# so a changed or removed revision is reported instead of silently serving other images.
XRAY_REVISION = "36778e3b0e4f4b4fad31d1728d6190f3eda5b543"
XRAY_REPO_URL = "https://huggingface.co/datasets/alkzar90/NIH-Chest-X-ray-dataset"
XRAY_ARCHIVE_URL = f"{XRAY_REPO_URL}/resolve/{XRAY_REVISION}/data/images/images_001.zip"
XRAY_ARCHIVE_BYTES = 2_010_553_014
# The second archive of the same revision (patients 1336 to 3923), for the input check's reference.
XRAY_ARCHIVE_URL_2 = f"{XRAY_REPO_URL}/resolve/{XRAY_REVISION}/data/images/images_002.zip"
XRAY_ARCHIVE_BYTES_2 = 3_952_086_082
# All twelve archives of the revision with their byte sizes (a changed size means the revision is
# no longer served).
XRAY_ARCHIVES = {
    "images_001": XRAY_ARCHIVE_BYTES,
    "images_002": XRAY_ARCHIVE_BYTES_2,
    "images_003": 3_933_374_676,
    "images_004": 3_843_097_813,
    "images_005": 3_939_677_731,
    "images_006": 3_985_815_542,
    "images_007": 4_015_817_466,
    "images_008": 4_017_866_318,
    "images_009": 4_110_841_707,
    "images_010": 4_181_069_714,
    "images_011": 4_186_590_070,
    "images_012": 2_913_827_342,
}


def archive_url(name: str) -> str:
    """The URL of one archive of the pinned revision (`images_001` to `images_012`)."""
    return f"{XRAY_REPO_URL}/resolve/{XRAY_REVISION}/data/images/{name}.zip"


NIH_URL = "https://nihcc.app.box.com/v/ChestXray-NIHCC"
NIH_PAPER_DOI = "10.1109/CVPR.2017.369"

# Chosen with --list: together they cover chest and abdomen, and each CT is well under 150 MB.
DEFAULT_SUBJECTS = ("s0011", "s0965")
# The extra CTs (rule in extra_ct_subjects, checked against the archive at run time).
CT_EXTRA_SUBJECTS = ("s0058", "s0223", "s0250")
MAX_MEMBER_BYTES = 150 * 1024 * 1024
DEFAULT_DEST = Path(__file__).resolve().parents[1] / "data" / "samples"

USER_AGENT = "medimg-fetch-samples/1.0 (+https://github.com/MinhChien3980/medimg)"
# Wikimedia gets a generic agent with no contact details.
WIKIMEDIA_USER_AGENT = "medimg-fetch-samples/1.0"
CHUNK = 1024 * 1024
MAX_RETRY_DELAY = 60
# Wikimedia Commons rate-limits hard (429 with Retry-After up to 600 s): long backoff, more
# attempts, a fixed pause between requests, and one more pass over the files that failed.
MAX_COMMONS_DELAY = 120
COMMONS_DELAYS = (5, 15, 30, 60, 60, 60)
COMMONS_PAUSE = 2.0
COMMONS_RETRY_WAIT = 60.0

_EOCD = struct.Struct("<4s4H2IH")
_EOCD_SIG = b"PK\x05\x06"
_ZIP64_LOCATOR = struct.Struct("<4sIQI")
_ZIP64_LOCATOR_SIG = b"PK\x06\x07"
_ZIP64_EOCD = struct.Struct("<4sQ2H2I4Q")
_ZIP64_EOCD_SIG = b"PK\x06\x06"
_CENTRAL = struct.Struct("<4s6H3I5H2I")
_CENTRAL_SIG = b"PK\x01\x02"
_LOCAL = struct.Struct("<4s5H3I2H")
_LOCAL_SIG = b"PK\x03\x04"
_MAX_EOCD_SEARCH = _EOCD.size + 0xFFFF  # the EOCD comment is at most 64 KiB

STORED, DEFLATED = 0, 8

OpenSource = Callable[[str], "RangeSource"]


class ZipFormatError(Exception):
    """The archive does not look like what the ZIP specification says it should."""


# What a run did, for the report: files fetched or found, and requests retried.
_COUNTS = {"downloaded": 0, "present": 0, "retries": 0}


def _count(name: str) -> None:
    _COUNTS[name] += 1


class DownloadError(Exception):
    """A download failed for good (not retryable, or out of retries). The message names the URL."""


def is_retryable(exc: BaseException) -> bool:
    """HTTP 429 and 5xx, connection resets and timeouts are worth another try; 4xx and anything
    else (a bad ZIP, a bad checksum) are not."""
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code == 429 or 500 <= exc.code < 600
    if isinstance(exc, urllib.error.URLError):
        return isinstance(exc.reason, BaseException) and is_retryable(exc.reason)
    return isinstance(exc, ConnectionError | TimeoutError)


def retry_delay(
    exc: BaseException, failures: int, schedule: Sequence[float] | None = None
) -> float:
    """Seconds to wait after the `failures`-th failure: the server's Retry-After (capped) when it
    sends a number, else the next step of `schedule` (its last step repeats), else exponential
    backoff (2, 4, 8 ...)."""
    cap = MAX_COMMONS_DELAY if schedule else MAX_RETRY_DELAY
    if isinstance(exc, urllib.error.HTTPError):
        value = exc.headers.get("Retry-After") if exc.headers else None
        if value and value.strip().isdigit():
            return min(int(value), cap)
    if schedule:
        return schedule[min(failures, len(schedule)) - 1]
    return min(2**failures, MAX_RETRY_DELAY)


def _describe(exc: BaseException) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        return f"HTTP {exc.code}"
    return f"{type(exc).__name__}: {exc}"


def fetch_bytes(
    url: str,
    *,
    user_agent: str = USER_AGENT,
    retries: int = 4,
    timeout: float = 60.0,
    sleep: Callable[[float], None] = time.sleep,
    delays: Sequence[float] | None = None,
) -> bytes:
    """GET a small file, retrying with backoff on HTTP 429, 5xx and connection resets (with
    `delays`, one retry per step of the schedule). A failure raises DownloadError naming the URL;
    nothing is written anywhere."""
    if delays:
        retries = len(delays)
    failures = 0
    while True:
        try:
            request = urllib.request.Request(url, headers={"User-Agent": user_agent})
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read()
        except (OSError, urllib.error.URLError) as exc:
            failures += 1
            if not is_retryable(exc) or failures > retries:
                raise DownloadError(f"{url}: {_describe(exc)}") from exc
            delay = retry_delay(exc, failures, delays)
            _count("retries")
            print(f"  {_describe(exc)} for {url}, retrying in {delay:g} s", file=sys.stderr)
            sleep(delay)


class RangeSource(Protocol):
    """Random access to a remote (or in-memory) byte string."""

    @property
    def size(self) -> int: ...

    def read(self, offset: int, length: int) -> bytes: ...

    def stream(self, offset: int, length: int) -> Iterator[bytes]: ...


class BytesSource:
    """In-memory RangeSource (tests, small archives)."""

    def __init__(self, data: bytes) -> None:
        self._data = data

    @property
    def size(self) -> int:
        return len(self._data)

    def read(self, offset: int, length: int) -> bytes:
        if offset < 0 or offset + length > len(self._data):
            raise ZipFormatError(f"read past end: {offset}+{length} > {len(self._data)}")
        return self._data[offset : offset + length]

    def stream(self, offset: int, length: int) -> Iterator[bytes]:
        for start in range(offset, offset + length, CHUNK):
            yield self.read(start, min(CHUNK, offset + length - start))


_CONTENT_RANGE = re.compile(r"bytes (\d+)-(\d+)/(\d+|\*)")


class HttpRangeSource:
    """RangeSource over HTTP(S) `Range` requests; a server that ignores Range is an error."""

    def __init__(self, url: str, timeout: float = 60.0, retries: int = 4) -> None:
        self.url = url
        self.timeout = timeout
        self.retries = retries
        self._size: int | None = None

    @property
    def size(self) -> int:
        if self._size is None:
            with self._open(0, 1) as response:
                self._size = self._check_range(response, 0)[1]
        return self._size

    def read(self, offset: int, length: int) -> bytes:
        return b"".join(self.stream(offset, length))

    def stream(self, offset: int, length: int) -> Iterator[bytes]:
        """Yield `length` bytes from `offset`, resuming with a new request after a network error."""
        position, end = offset, offset + length
        failures = 0
        while position < end:
            try:
                with self._open(position, end - position) as response:
                    self._check_range(response, position)
                    while position < end:
                        block = response.read(min(CHUNK, end - position))
                        if not block:
                            raise ConnectionError("connection closed before the range ended")
                        position += len(block)
                        failures = 0
                        yield block
            except (OSError, urllib.error.URLError) as exc:
                # an HTTP status was already retried by _open; this is a broken connection
                failures += 1
                if isinstance(exc, urllib.error.HTTPError) or failures > self.retries:
                    raise
                if not is_retryable(exc):
                    raise
                delay = retry_delay(exc, failures)
                _count("retries")
                print(f"  network error ({exc}), retrying in {delay:g} s", file=sys.stderr)
                time.sleep(delay)

    def _open(self, offset: int, length: int):
        """Open one range request, retrying HTTP 429, 5xx and connection resets with backoff."""
        request = urllib.request.Request(
            self.url,
            headers={"Range": f"bytes={offset}-{offset + length - 1}", "User-Agent": USER_AGENT},
        )
        failures = 0
        while True:
            try:
                return urllib.request.urlopen(request, timeout=self.timeout)
            except (OSError, urllib.error.URLError) as exc:
                failures += 1
                if failures > self.retries or not is_retryable(exc):
                    raise
                delay = retry_delay(exc, failures)
                _count("retries")
                print(
                    f"  {_describe(exc)} for {self.url}, retrying in {delay:g} s", file=sys.stderr
                )
                time.sleep(delay)

    @staticmethod
    def _check_range(response, offset: int) -> tuple[int, int]:
        if response.status != 206:
            raise ZipFormatError(f"server ignored the Range header (HTTP {response.status})")
        match = _CONTENT_RANGE.fullmatch(response.headers.get("Content-Range", ""))
        if not match or int(match.group(1)) != offset or match.group(3) == "*":
            raise ZipFormatError(
                f"unexpected Content-Range: {response.headers.get('Content-Range')}"
            )
        return int(match.group(1)), int(match.group(3))


@dataclass(frozen=True)
class ZipEntry:
    name: str
    method: int
    flags: int
    crc32: int
    compressed_size: int
    uncompressed_size: int
    header_offset: int


@dataclass(frozen=True)
class CentralDirectory:
    offset: int
    size: int
    count: int


def locate_central_directory(source: RangeSource) -> CentralDirectory:
    """Find the (ZIP64) end-of-central-directory record in the archive tail."""
    tail_len = min(source.size, _MAX_EOCD_SEARCH)
    tail_start = source.size - tail_len
    tail = source.read(tail_start, tail_len)
    pos = tail.rfind(_EOCD_SIG)
    while pos >= 0 and pos + _EOCD.size <= len(tail):
        fields = _EOCD.unpack_from(tail, pos)
        if pos + _EOCD.size + fields[7] == len(tail):  # comment runs to the end of the file
            break
        pos = tail.rfind(_EOCD_SIG, 0, pos)
    else:
        raise ZipFormatError("end of central directory record not found")
    _, disk, cd_disk, _, count, cd_size, cd_offset, _ = fields
    if disk != 0 or cd_disk != 0:
        raise ZipFormatError("multi-disk archives are not supported")
    if count != 0xFFFF and cd_size != 0xFFFFFFFF and cd_offset != 0xFFFFFFFF:
        return CentralDirectory(offset=cd_offset, size=cd_size, count=count)

    locator_pos = pos - _ZIP64_LOCATOR.size
    if locator_pos < 0:
        raise ZipFormatError("ZIP64 locator missing")
    sig, _, eocd64_offset, _ = _ZIP64_LOCATOR.unpack_from(tail, locator_pos)
    if sig != _ZIP64_LOCATOR_SIG:
        raise ZipFormatError("ZIP64 locator missing")
    record = source.read(eocd64_offset, _ZIP64_EOCD.size)
    sig, _, _, _, _, _, _, count64, cd_size64, cd_offset64 = _ZIP64_EOCD.unpack(record)
    if sig != _ZIP64_EOCD_SIG:
        raise ZipFormatError("ZIP64 end of central directory record not found")
    return CentralDirectory(offset=cd_offset64, size=cd_size64, count=count64)


def _zip64_values(extra: bytes, needed: list[str]) -> dict[str, int]:
    """Read the ZIP64 extended information extra field (id 0x0001). Only the fields whose
    32-bit value is saturated are present, in the order usize, csize, offset."""
    pos = 0
    while pos + 4 <= len(extra):
        header_id, size = struct.unpack_from("<HH", extra, pos)
        if header_id == 0x0001:
            values = struct.unpack_from(f"<{len(needed)}Q", extra, pos + 4)
            return dict(zip(needed, values, strict=True))
        pos += 4 + size
    raise ZipFormatError("ZIP64 extra field missing")


def parse_central_directory(data: bytes, count: int) -> list[ZipEntry]:
    entries: list[ZipEntry] = []
    pos = 0
    for _ in range(count):
        if data[pos : pos + 4] != _CENTRAL_SIG:
            raise ZipFormatError(f"bad central directory entry at +{pos}")
        fields = _CENTRAL.unpack_from(data, pos)
        flags, method = fields[3], fields[4]
        crc, csize, usize = fields[7:10]
        name_len, extra_len, comment_len = fields[10:13]
        offset = fields[16]
        name_raw = data[pos + _CENTRAL.size : pos + _CENTRAL.size + name_len]
        extra = data[pos + _CENTRAL.size + name_len : pos + _CENTRAL.size + name_len + extra_len]
        needed = [
            key
            for key, value in (("usize", usize), ("csize", csize), ("offset", offset))
            if value == 0xFFFFFFFF
        ]
        if needed:
            big = _zip64_values(extra, needed)
            usize = big.get("usize", usize)
            csize = big.get("csize", csize)
            offset = big.get("offset", offset)
        name = name_raw.decode("utf-8" if flags & 0x800 else "cp437")
        entries.append(ZipEntry(name, method, flags, crc, csize, usize, offset))
        pos += _CENTRAL.size + name_len + extra_len + comment_len
    return entries


def read_entries(source: RangeSource) -> list[ZipEntry]:
    directory = locate_central_directory(source)
    return parse_central_directory(source.read(directory.offset, directory.size), directory.count)


def data_offset(source: RangeSource, entry: ZipEntry) -> int:
    """Offset of the member's data: its local header has its own name/extra lengths."""
    header = source.read(entry.header_offset, _LOCAL.size)
    sig, *_, name_len, extra_len = _LOCAL.unpack(header)
    if sig != _LOCAL_SIG:
        raise ZipFormatError(f"bad local header for {entry.name}")
    return entry.header_offset + _LOCAL.size + name_len + extra_len


def iter_member(source: RangeSource, entry: ZipEntry) -> Iterator[bytes]:
    """Yield the decompressed bytes of one member, checking its size and CRC-32."""
    if entry.flags & 0x1:
        raise ZipFormatError(f"{entry.name} is encrypted")
    if entry.method not in (STORED, DEFLATED):
        raise ZipFormatError(f"{entry.name}: unsupported compression method {entry.method}")
    inflater = zlib.decompressobj(-zlib.MAX_WBITS) if entry.method == DEFLATED else None
    crc, produced = 0, 0
    for block in source.stream(data_offset(source, entry), entry.compressed_size):
        out = inflater.decompress(block) if inflater else block
        if out:
            crc = zlib.crc32(out, crc)
            produced += len(out)
            if produced > entry.uncompressed_size:
                raise ZipFormatError(f"{entry.name} is larger than its declared size")
            yield out
    if inflater:
        out = inflater.flush()
        if out:
            crc = zlib.crc32(out, crc)
            produced += len(out)
            yield out
    if produced != entry.uncompressed_size or crc != entry.crc32:
        raise ZipFormatError(f"{entry.name}: size or CRC-32 mismatch")


def extract_member(source: RangeSource, entry: ZipEntry, dest: Path) -> None:
    """Write the member to `dest` atomically (a partial file never has the final name)."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_name(dest.name + ".part")
    try:
        with partial.open("wb") as out:
            for block in iter_member(source, entry):
                out.write(block)
        partial.replace(dest)
    finally:
        partial.unlink(missing_ok=True)


def read_member(source: RangeSource, entry: ZipEntry) -> bytes:
    return b"".join(iter_member(source, entry))


# ---------------------------------------------------------------------- dataset layout


@dataclass(frozen=True)
class Subject:
    subject_id: str
    ct: ZipEntry
    meta: dict[str, str]


def _strip_root(name: str) -> str:
    """Archive members may sit under one top-level folder; drop it."""
    parts = name.split("/")
    return "/".join(parts[1:]) if len(parts) > 1 and not re.fullmatch(r"s\d{4}", parts[0]) else name


def index_subjects(source: RangeSource, entries: list[ZipEntry]) -> dict[str, Subject]:
    by_name = {_strip_root(e.name): e for e in entries}
    meta_rows: dict[str, dict[str, str]] = {}
    if "meta.csv" in by_name:
        text = read_member(source, by_name["meta.csv"]).decode("utf-8-sig")
        dialect = csv.Sniffer().sniff(text.splitlines()[0], delimiters=";,")
        for row in csv.DictReader(io.StringIO(text), dialect=dialect):
            meta_rows[row.get("image_id", "")] = row
    subjects: dict[str, Subject] = {}
    for name, entry in by_name.items():
        match = re.fullmatch(r"(s\d{4})/ct\.nii\.gz", name)
        if match:
            sid = match.group(1)
            subjects[sid] = Subject(sid, entry, meta_rows.get(sid, {}))
    return subjects


def write_meta(subject: Subject, dest: Path) -> Path:
    """The subject's meta.csv row as `<dest>/<id>/meta.json` (seed_samples.py builds the sample's
    title and description from it)."""
    path = dest / subject.subject_id / "meta.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(subject.meta, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return path


def attribution(subjects: list[Subject]) -> str:
    lines = [
        "# Sample data attribution",
        "",
        "The CT volumes in this folder are unmodified `ct.nii.gz` files from the",
        "**Small subset of the TotalSegmentator dataset** (v2.0.1), downloaded from Zenodo by",
        "`tools/fetch_samples.py`.",
        "",
        f"- Record: {RECORD_URL} (DOI [{DATASET_DOI}](https://doi.org/{DATASET_DOI}))",
        "- License: [Creative Commons Attribution 4.0 International (CC BY 4.0)]"
        "(https://creativecommons.org/licenses/by/4.0/)",
        "- Citation: Wasserthal J, Breit H-C, Meyer MT, et al. TotalSegmentator: Robust "
        "Segmentation of 104 Anatomic Structures in CT Images. *Radiology: Artificial "
        f"Intelligence* 2023;5(5):e230024. DOI [{PAPER_DOI}](https://doi.org/{PAPER_DOI})",
        "",
        "| Subject | Study type | Size |",
        "| --- | --- | --- |",
    ]
    for s in subjects:
        study = s.meta.get("study_type", "") or "-"
        lines.append(f"| {s.subject_id} | {study} | {s.ct.uncompressed_size / 1e6:.1f} MB |")
    lines += ["", "These files are not part of the repository (`data/` is git-ignored).", ""]
    return "\n".join(lines)


# ---------------------------------------------------------------------- chest X-rays


@dataclass(frozen=True)
class XraySample:
    """One pinned NIH ChestX-ray14 image. `label` is NIH's text-mined label, not a diagnosis."""

    image_id: str
    label: str
    finding: str
    age: int
    sex: str
    view: str
    size: int
    sha256: str
    archive: str = "images_001"
    # NIH's box around the finding (x, y, w, h in pixels of the 1024 x 1024 image), when it has one
    box: tuple[float, float, float, float] | None = None


# Frontal (PA) views of adults, one NIH label each. The first three are from images_001.zip; the
# Mass sample is from images_008.zip and carries NIH's box around the finding. NIH labels are mined
# from the radiology reports, so they are not confirmed diagnoses. The images carry only the usual
# L or R marker, which may carry the technologist's initials: no names, dates or ID numbers.
XRAY_SAMPLES = (
    XraySample(
        "00000190_000",
        "No Finding",
        "no finding",
        29,
        "M",
        "PA",
        374_080,
        "48092ad7a0fe977ebc9a5bea91e14103d00f7a583f76adfc70c7c753dc92ad9f",
    ),
    XraySample(
        "00000045_000",
        "Cardiomegaly",
        "cardiomegaly",
        70,
        "F",
        "PA",
        348_924,
        "815f65b031b78c53872d14c76c23c82202b0c076b1819290aa4309fabefb6208",
    ),
    XraySample(
        "00000025_000",
        "Effusion",
        "effusion",
        71,
        "M",
        "PA",
        412_810,
        "0b0292a56e824b1e1b0b3fb1ad77eebf76b615e2499a4e774f212d34021e4ab5",
    ),
    XraySample(
        "00018101_012",
        "Mass",
        "mass",
        34,
        "M",
        "PA",
        440_690,
        "2b28b83c4cfa9e7c811233bdc607f81655626b02bb10fa51eefec9f1a5f26c90",
        archive="images_008",
        box=(172.3, 184.2, 259.0, 324.0),
    ),
)


# Twelve more frontal NIH images (first visit of each patient, adults), for the input check's
# calibration: 5 PA and 7 AP, 6 with a large finding. Chosen with the mirror's
# data/Data_Entry_2017_v2020.csv; none of them is one of the samples above. Same mirror, same
# archive and the same range reader and checksum path as the samples.
XRAY_CALIBRATION = (
    XraySample(
        "00000002_000",
        "No Finding",
        "no finding",
        80,
        "M",
        "PA",
        402_332,
        "84cb473f69dbf9dca2fb946de92545031f03d6501be510555067aee46c17033e",
    ),
    XraySample(
        "00000005_000",
        "No Finding",
        "no finding",
        69,
        "F",
        "PA",
        369_053,
        "95f0b0e7666d5763484851d099af2bff0632dddf5d87ce5adcbe2a448e762060",
    ),
    XraySample(
        "00000001_000",
        "Cardiomegaly",
        "cardiomegaly",
        57,
        "M",
        "PA",
        457_171,
        "54637429eef039060cf9feb4a07042d4986a71042b41cd1c833befd26cabe9bd",
    ),
    XraySample(
        "00000008_000",
        "Cardiomegaly",
        "cardiomegaly",
        68,
        "F",
        "PA",
        410_034,
        "c61f7d421528466a26d05780feea470273c699d947f5c977ff0e5e84e449e64c",
    ),
    XraySample(
        "00000930_000",
        "Consolidation",
        "consolidation",
        47,
        "F",
        "PA",
        400_986,
        "1bc4ccc21db2e87f31eef0034a8358bf3b24edc40a055f062f0dd37a399938e8",
    ),
    XraySample(
        "00000493_000",
        "Pneumothorax",
        "pneumothorax",
        35,
        "F",
        "AP",
        331_047,
        "580d177a4ff868e69a96d3cf272a7ea20440866556fced7801417edc09c0a45b",
    ),
    XraySample(
        "00000856_000",
        "Effusion",
        "effusion",
        66,
        "M",
        "AP",
        616_036,
        "23f038bc0d25e9b94ca8819f49d389472d1321792d9e037fc18f85989509e924",
    ),
    XraySample(
        "00001194_000",
        "Pneumothorax",
        "pneumothorax",
        38,
        "M",
        "AP",
        320_983,
        "9de1fc47b7c91d4c02f67468366c5cc7f57ee190eb8a1d44cd982b2288e7279a",
    ),
    XraySample(
        "00000015_000",
        "No Finding",
        "no finding",
        70,
        "M",
        "AP",
        371_889,
        "9d4352abe7bde6ec7e339ceb3ffc2fd7f405b62007b974b56e7b5ea9114a1650",
    ),
    XraySample(
        "00000042_000",
        "No Finding",
        "no finding",
        71,
        "M",
        "AP",
        424_838,
        "17b160dd6c39d40948fb704183926fdaee68c746014551300f3e61de489e24f4",
    ),
    XraySample(
        "00000109_000",
        "Atelectasis",
        "atelectasis",
        54,
        "M",
        "AP",
        420_206,
        "e5c0b055b45208e2fe08f6eb5e992ec7df8cd0819dd8f7c74c12d1b2aef81b54",
    ),
    XraySample(
        "00000134_000",
        "Infiltration",
        "infiltration",
        76,
        "F",
        "AP",
        345_112,
        "3f530d785ffa2c48abd3445cd98da08790de3bb07a1e2ade04a8d926b1c75f49",
    ),
)


class XrayFetchError(Exception):
    """An X-ray sample could not be fetched (missing member, bad checksum, revision gone)."""


class ChecksumError(XrayFetchError):
    """A downloaded X-ray does not match its pinned SHA-256."""


def find_xray_members(
    entries: list[ZipEntry], samples: Sequence[XraySample]
) -> dict[str, ZipEntry]:
    """The archive member of each sample, found by file name whatever folder it sits in."""
    by_file = {e.name.rsplit("/", 1)[-1]: e for e in entries}
    found: dict[str, ZipEntry] = {}
    for sample in samples:
        entry = by_file.get(f"{sample.image_id}.png")
        if entry is None:
            raise XrayFetchError(f"{sample.image_id}.png is not in the archive")
        found[sample.image_id] = entry
    return found


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


def xray_meta(sample: XraySample) -> dict[str, str | int | list[float]]:
    """What seed_samples.py needs to describe the sample (saved as `meta.json`). A sample with an
    NIH box also carries the box and its archive."""
    meta: dict[str, str | int | list[float]] = {
        "image_id": sample.image_id,
        "label": sample.label,
        "finding": sample.finding,
        "age": sample.age,
        "sex": sample.sex,
        "view": sample.view,
    }
    if sample.box is not None:
        meta["box"] = list(sample.box)
        meta["archive"] = sample.archive
    return meta


def xray_path(dest: Path, sample: XraySample, calibration: bool = False) -> Path:
    if calibration:
        return dest / "calibration" / f"nih-{sample.image_id}.png"
    return dest / f"cxr-{sample.image_id}" / "xray.png"


def xray_present(dest: Path, sample: XraySample, calibration: bool = False) -> bool:
    path = xray_path(dest, sample, calibration)
    return path.is_file() and sha256_file(path) == sample.sha256


def fetch_xray(
    source: RangeSource | None,
    members: dict[str, ZipEntry],
    sample: XraySample,
    dest: Path,
    calibration: bool = False,
) -> bool:
    """Make `dest/cxr-<id>/xray.png` (or `dest/calibration/nih-<id>.png`) match the pinned
    SHA-256. Returns False when it already did (nothing is read from `source`). A download that
    does not match is deleted and raises ChecksumError."""
    path = xray_path(dest, sample, calibration)
    path.parent.mkdir(parents=True, exist_ok=True)
    if not calibration:
        (path.parent / "meta.json").write_text(
            json.dumps(xray_meta(sample), indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
    if xray_present(dest, sample, calibration):
        print(f"{sample.image_id}: already present ({path})")
        _count("present")
        return False
    if path.exists():
        path.unlink()
        print(f"{sample.image_id}: SHA-256 differs from the pin; downloaded again")
    entry = members.get(sample.image_id)
    if entry is None or source is None:
        raise XrayFetchError(f"{sample.image_id}.png is not in the archive")
    print(f"{sample.image_id}: downloading {entry.compressed_size / 1e3:.0f} kB -> {path}")
    extract_member(source, entry, path)
    actual = sha256_file(path)
    if actual != sample.sha256:
        path.unlink(missing_ok=True)
        raise ChecksumError(
            f"{sample.image_id}: SHA-256 is {actual}, pinned {sample.sha256}; file deleted"
        )
    _count("downloaded")
    return True


def xray_attribution(samples: Sequence[XraySample]) -> str:
    lines = [
        "# Chest X-ray attribution",
        "",
        "The chest X-rays in this folder are unmodified PNG files from the **NIH ChestX-ray14**",
        "dataset (also called ChestX-ray8). The data provider is the **NIH Clinical Center**.",
        "`tools/fetch_samples.py` downloaded them from a mirror pinned at one revision.",
        "",
        f"- NIH download site: {NIH_URL}",
        f"- Mirror: {XRAY_REPO_URL}/tree/{XRAY_REVISION}",
        '- Terms, as published by NIH: "There are no restrictions on the use of the NIH chest '
        "x-ray images. However, the dataset has the following attribution requirements: provide "
        "a link to the NIH download site; include a citation to the CVPR 2017 paper; acknowledge "
        'that the NIH Clinical Center is the data provider."',
        "- Citation: Wang X, Peng Y, Lu L, Lu Z, Bagheri M, Summers RM. ChestX-ray8: "
        "Hospital-scale Chest X-ray Database and Benchmarks on Weakly-Supervised "
        "Classification and Localization of Common Thorax Diseases. IEEE CVPR 2017, pp. 3462-3471. "
        f"DOI [{NIH_PAPER_DOI}](https://doi.org/{NIH_PAPER_DOI})",
        "- NIH mined the labels from the radiology reports. They are not confirmed diagnoses.",
        "",
        "| Image | NIH label | Age | Sex |",
        "| --- | --- | --- | --- |",
    ]
    for s in samples:
        lines.append(f"| {s.image_id} | {s.label} | {s.age} | {s.sex} |")
    lines += ["", "These files are not part of the repository (`data/` is git-ignored).", ""]
    return "\n".join(lines)


def extra_ct_subjects(subjects: dict[str, Subject]) -> list[str]:
    """The extra CTs of the input check calibration: the first 3 subjects in `--list` order other
    than the default two, whose CT is within the size limit."""
    chosen = [
        sid
        for sid in sorted(subjects)
        if sid not in DEFAULT_SUBJECTS and subjects[sid].ct.uncompressed_size <= MAX_MEMBER_BYTES
    ]
    return chosen[:3]


def fetch_cts(
    args: argparse.Namespace,
    open_source: OpenSource,
    parser: argparse.ArgumentParser,
    extra: bool = False,
):
    """The CT part: list the subjects (--list) or download the chosen ones. With `extra`, the
    pinned extra subjects (checked against the rule) and their own attribution file."""
    source = open_source(args.url)
    print(f"reading the central directory of {args.url} ({source.size / 1e9:.2f} GB)")
    subjects = index_subjects(source, read_entries(source))
    if args.list:
        for sid in sorted(subjects):
            s = subjects[sid]
            print(f"{sid}  {s.ct.uncompressed_size / 1e6:7.1f} MB  {s.meta.get('study_type', '')}")
        return

    wanted = list(args.subjects)
    if extra:
        by_rule = extra_ct_subjects(subjects)
        if by_rule != list(CT_EXTRA_SUBJECTS):
            parser.error(
                f"the extra CT rule gives {', '.join(by_rule)}, the pinned list is "
                f"{', '.join(CT_EXTRA_SUBJECTS)}"
            )
        wanted = list(CT_EXTRA_SUBJECTS)
    missing = [sid for sid in wanted if sid not in subjects]
    if missing:
        parser.error(f"not in the archive: {', '.join(missing)}")
    chosen = [subjects[sid] for sid in wanted]
    for s in chosen:
        if s.ct.uncompressed_size > MAX_MEMBER_BYTES:
            parser.error(f"{s.subject_id} is {s.ct.uncompressed_size / 1e6:.0f} MB (> 150 MB)")

    for s in chosen:
        dest = args.dest / s.subject_id / "ct.nii.gz"
        write_meta(s, args.dest)
        if _member_present(dest, s.ct):
            print(f"{s.subject_id}: already present ({dest})")
            _count("present")
            continue
        if dest.exists():
            dest.unlink()
            print(f"{s.subject_id}: size or CRC-32 differs from the archive; downloaded again")
        print(f"{s.subject_id}: downloading {s.ct.compressed_size / 1e6:.1f} MB -> {dest}")
        extract_member(source, s.ct, dest)
        _count("downloaded")
    name = "ATTRIBUTION-ct-extra.md" if extra else "ATTRIBUTION.md"
    (args.dest / name).write_text(attribution(chosen), encoding="utf-8")
    print(f"wrote {args.dest / name}")


def fetch_xrays(
    args: argparse.Namespace,
    open_source: OpenSource,
    xray_bytes: int,
    samples: Sequence[XraySample],
    calibration: bool = False,
) -> int:
    """The X-ray part (the samples, or the calibration set). Returns 1 (after printing why) when
    the mirror, the pinned revision or a checksum fails, so the CTs fetched before it are kept."""
    url = args.xray_url
    try:
        sources: dict[str, RangeSource] = {}
        members: dict[str, ZipEntry] = {}
        pending = [s for s in samples if not xray_present(args.dest, s, calibration)]
        by_archive: dict[str, list[XraySample]] = {}
        for sample in pending:  # a second run reads nothing from the network
            by_archive.setdefault(sample.archive, []).append(sample)
        unknown = [name for name in by_archive if name not in XRAY_ARCHIVES]
        if unknown:
            raise XrayFetchError(f"{unknown[0]} is not an archive of the pinned revision")
        for name, group in by_archive.items():
            # --xray-url replaces the first archive only (the tests' local server)
            url = args.xray_url if name == "images_001" else archive_url(name)
            expected = xray_bytes if name == "images_001" else XRAY_ARCHIVES[name]
            source = open_source(url)
            if url == archive_url(name) and source.size != expected:
                raise XrayFetchError(
                    f"the pinned revision is no longer served (archive is {source.size} bytes, "
                    f"expected {expected})"
                )
            print(f"reading the central directory of {url}")
            members.update(find_xray_members(read_entries(source), group))
            sources[name] = source
        for sample in samples:
            fetch_xray(sources.get(sample.archive), members, sample, args.dest, calibration)
        folder = args.dest / "calibration" if calibration else args.dest
        folder.mkdir(parents=True, exist_ok=True)
        if calibration:
            table = {s.image_id: xray_meta(s) for s in samples}
            (folder / "meta.json").write_text(
                json.dumps(table, indent=2, sort_keys=True) + "\n", encoding="utf-8"
            )
        (folder / "ATTRIBUTION-xray.md").write_text(xray_attribution(samples), encoding="utf-8")
        print(f"wrote {folder / 'ATTRIBUTION-xray.md'}")
    except (OSError, ZipFormatError, XrayFetchError) as exc:  # OSError includes URLError
        print(f"error: X-ray samples: {exc} ({url})", file=sys.stderr)
        return 1
    return 0


# ---------------------------------------------------------------------- reference images
# Reference images for the input check's statistics: from the same pinned archive, one image per
# patient, split by patient order into a fit set (2 of every 3 patients) and a held-out set (every
# third), capped at 600 and 300. The mirror's label file is pinned by SHA-256, each member's
# CRC-32 is checked against the zip directory, and nothing is committed.
REFERENCE_CSV_URL = f"{XRAY_REPO_URL}/resolve/{XRAY_REVISION}/data/Data_Entry_2017_v2020.csv"
REFERENCE_CSV_SHA256 = "dc1d2df67fdc1c5a7601d48699cda2b13dc2c4841488b4183dcf04884dbaca11"
REFERENCE_FIT = 600  # of images_001: the fit part of the first reference selection
REFERENCE_HELD_OUT = 300  # of images_001: the held-out part of the first selection (now fit)
REFERENCE_EXTRA_FIT = 300  # first eligible patients of images_002, added to the fit
REFERENCE_THRESHOLD = 600  # the next ones: the threshold split
REFERENCE_TEST = 600  # and the next: the test split
REFERENCE_SPLITS = ("fit", "threshold", "test")


def _one_per_patient(
    csv_text: str, archive_names: set[str], exclude_patients: set[int]
) -> dict[int, str]:
    """patient -> image id: the rows whose image is in the archive, the lowest follow-up number of
    each patient, without the excluded patients."""
    chosen: dict[int, tuple[int, str]] = {}
    for row in csv.DictReader(io.StringIO(csv_text)):
        name = row["Image Index"]
        patient = int(row["Patient ID"])
        if name not in archive_names or patient in exclude_patients:
            continue
        candidate = (int(row["Follow-up #"]), name.removesuffix(".png"))
        if patient not in chosen or candidate < chosen[patient]:
            chosen[patient] = candidate
    return {patient: image_id for patient, (_, image_id) in chosen.items()}


def select_reference(
    csv_text: str,
    archive_names: set[str],
    exclude_patients: set[int],
    fit_cap: int,
    held_out_cap: int,
) -> tuple[list[str], list[str]]:
    """(fit ids, held-out ids): one image per patient (the lowest follow-up number), without the
    excluded patients, sorted by patient id; every third patient (the 3rd, 6th, ...) is held out,
    the others fit; each side stops at its cap."""
    chosen = _one_per_patient(csv_text, archive_names, exclude_patients)
    fit: list[str] = []
    held: list[str] = []
    for index, patient in enumerate(sorted(chosen)):
        image_id = chosen[patient]
        if index % 3 == 2:
            if len(held) < held_out_cap:
                held.append(image_id)
        elif len(fit) < fit_cap:
            fit.append(image_id)
        if len(fit) >= fit_cap and len(held) >= held_out_cap:
            break
    return fit, held


def select_reference_sets(
    csv_text: str,
    names_1: set[str],
    names_2: set[str],
    exclude_patients: set[int],
    *,
    fit_cap: int,
    held_out_cap: int,
    extra_fit: int,
    threshold_cap: int,
    test_cap: int,
) -> tuple[list[str], list[str], list[str]]:
    """(fit, threshold split, test split). The fit is the first selection of images_001 (fit and
    held-out parts) plus the first `extra_fit` eligible patients of images_002 in id order; the
    next `threshold_cap` and the next `test_cap` patients are the threshold and test splits. A
    patient is in one split only."""
    first_fit, first_held = select_reference(
        csv_text, names_1, exclude_patients, fit_cap, held_out_cap
    )
    previous = first_fit + first_held
    used = {int(image_id[:8]) for image_id in previous}
    chosen = _one_per_patient(csv_text, names_2, exclude_patients)
    fresh = [chosen[p] for p in sorted(chosen) if p not in used]
    end_threshold = extra_fit + threshold_cap
    return (
        previous + fresh[:extra_fit],
        fresh[extra_fit:end_threshold],
        fresh[end_threshold : end_threshold + test_cap],
    )


def _reference_csv(folder: Path, fetch: Callable[..., bytes]) -> str:
    """The label file, checked against its pinned SHA-256 (kept next to the images)."""
    path = folder / "Data_Entry_2017_v2020.csv"
    if path.is_file() and sha256_file(path) == REFERENCE_CSV_SHA256:
        return path.read_text(encoding="utf-8")
    data = fetch(REFERENCE_CSV_URL, user_agent=USER_AGENT)
    actual = hashlib.sha256(data).hexdigest()
    if actual != REFERENCE_CSV_SHA256:
        raise XrayFetchError(
            f"{REFERENCE_CSV_URL}: checksum is {actual}, pinned {REFERENCE_CSV_SHA256}"
        )
    folder.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".part")
    try:
        partial.write_bytes(data)
        partial.replace(path)
    finally:
        partial.unlink(missing_ok=True)
    return data.decode("utf-8")


def _member_present(path: Path, entry: ZipEntry) -> bool:
    if not path.is_file() or path.stat().st_size != entry.uncompressed_size:
        return False
    crc = 0
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(CHUNK), b""):
            crc = zlib.crc32(block, crc)
    return crc == entry.crc32


def _check_archive(source: RangeSource, url: str, expected: int, default_url: str) -> None:
    if url == default_url and source.size != expected:
        raise XrayFetchError(
            f"the pinned revision is no longer served (archive is {source.size} bytes, "
            f"expected {expected})"
        )


def fetch_reference(
    args: argparse.Namespace,
    open_source: OpenSource,
    xray_bytes: int,
    fetch: Callable[..., bytes],
) -> int:
    """`--only xray-reference`: data/samples/reference/{fit,threshold,test}/nih-<id>.png and
    manifest.json, from images_001 and images_002. Returns 1 (after printing why and the URL) on
    any failure."""
    folder = args.dest / "reference"
    url_1, url_2 = args.xray_url, args.xray_url_2
    try:
        csv_text = _reference_csv(folder, fetch)
        sources = {}
        members: dict[str, tuple[RangeSource, ZipEntry]] = {}
        names: list[set[str]] = []
        for url, expected, default in (
            (url_1, xray_bytes, XRAY_ARCHIVE_URL),
            (url_2, XRAY_ARCHIVE_BYTES_2, XRAY_ARCHIVE_URL_2),
        ):
            source = open_source(url)
            _check_archive(source, url, expected, default)
            print(f"reading the central directory of {url}")
            by_name = {e.name.rsplit("/", 1)[-1]: e for e in read_entries(source)}
            sources[url] = source
            names.append(set(by_name))
            for name, entry in by_name.items():
                members.setdefault(name, (source, entry))
        exclude = {int(s.image_id[:8]) for s in (*XRAY_SAMPLES, *XRAY_CALIBRATION)}
        fit, threshold, test = select_reference_sets(
            csv_text,
            names[0],
            names[1],
            exclude,
            fit_cap=REFERENCE_FIT,
            held_out_cap=REFERENCE_HELD_OUT,
            extra_fit=REFERENCE_EXTRA_FIT,
            threshold_cap=REFERENCE_THRESHOLD,
            test_cap=REFERENCE_TEST,
        )
        splits = {"fit": fit, "threshold": threshold, "test": test}
        wanted = set(args.reference_splits)
        for split, ids in splits.items():
            if split not in wanted:
                continue
            (folder / split).mkdir(parents=True, exist_ok=True)
            fetched = 0
            for image_id in ids:
                source, entry = members[f"{image_id}.png"]
                target = folder / split / f"nih-{image_id}.png"
                if _member_present(target, entry):
                    _count("present")
                else:
                    if target.exists():
                        target.unlink()
                        print(
                            f"{target.name}: size or CRC-32 differs from the archive; "
                            "downloaded again"
                        )
                    extract_member(source, entry, target)  # checks size and CRC-32
                    _count("downloaded")
                    fetched += 1
            print(f"{split}: {len(ids)} images ({fetched} downloaded)")
        ids_json = json.dumps(splits, sort_keys=True, separators=(",", ":"))
        manifest = {
            "revision": XRAY_REVISION,
            "archive_bytes": {"images_001": xray_bytes, "images_002": XRAY_ARCHIVE_BYTES_2},
            "csv_sha256": REFERENCE_CSV_SHA256,
            "ids_sha256": hashlib.sha256(ids_json.encode()).hexdigest(),
            **splits,
        }
        (folder / "manifest.json").write_text(
            json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
    except (OSError, ZipFormatError, XrayFetchError, DownloadError) as exc:
        print(f"error: X-ray reference images: {exc} ({url_1}, {url_2})", file=sys.stderr)
        return 1
    return 0


# ---------------------------------------------------------------------- Wikimedia Commons
class ChecksumChanged(ValueError):
    """A Commons file's bytes are not the pinned ones (it was re-uploaded or re-rendered)."""


@dataclass(frozen=True)
class WikiImage:
    """One non-NIH chest X-ray from Wikimedia Commons, for the input check's information rows.
    Free licences only; no name, ID, date or hospital is burned into the pixels."""

    file: str
    title: str
    page: str
    url: str
    author: str
    licence: str
    licence_url: str
    view: str
    size: int
    sha256: str
    kind: str = ""  # only the calibration list (WEB_IMAGES) sorts its files into kinds


_CC0 = "https://creativecommons.org/publicdomain/zero/1.0/"
_BY_SA_2 = "https://creativecommons.org/licenses/by-sa/2.0/"
_BY_SA_4 = "https://creativecommons.org/licenses/by-sa/4.0/"
_COMMONS = "https://commons.wikimedia.org/wiki/File:"
_UPLOAD = "https://upload.wikimedia.org/wikipedia/commons/"

# Adult frontal chest X-rays, none from NIH. Original-file URLs, pinned by SHA-256.
WIKIMEDIA_IMAGES = (
    WikiImage(
        "wiki-haggstrom-pa.jpg",
        "File:Normal posteroanterior (PA) chest radiograph (X-ray).jpg",
        _COMMONS + "Normal_posteroanterior_(PA)_chest_radiograph_(X-ray).jpg",
        _UPLOAD + "a/a1/Normal_posteroanterior_%28PA%29_chest_radiograph_%28X-ray%29.jpg",
        "Mikael Häggström",
        "CC0",
        _CC0,
        "PA",
        906_335,
        "4cbbcf805291db949e4ff085ca3c7258b2823de21b2857ae684e6c91ff9a38a4",
    ),
    WikiImage(
        "wiki-rosen-pa.jpg",
        "File:Normal PA chest x-ray (5414485536).jpg",
        _COMMONS + "Normal_PA_chest_x-ray_(5414485536).jpg",
        _UPLOAD + "b/bc/Normal_PA_chest_x-ray_%285414485536%29.jpg",
        "Yale Rosen",
        "CC BY-SA 2.0",
        _BY_SA_2,
        "PA",
        561_580,
        "65ac014de518096f59eae3441038aaa3eff65193968b24d1fff62a0fc437847a",
    ),
    WikiImage(
        "wiki-stillwaterising-pa.png",
        "File:Chest Xray PA 3-8-2010.png",
        _COMMONS + "Chest_Xray_PA_3-8-2010.png",
        _UPLOAD + "c/c8/Chest_Xray_PA_3-8-2010.png",
        "Stillwaterising",
        "CC0",
        _CC0,
        "PA",
        4_198_015,
        "a43431b089a6dfab031c10eceef6c821e4f326913bf9015f73f4a1f0446d2be1",
    ),
    WikiImage(
        "wiki-hellerhoff-ap.jpg",
        "File:Pektoralisschatten im Roentgenbild 38M - CR pa - 001.jpg",
        _COMMONS + "Pektoralisschatten_im_Roentgenbild_38M_-_CR_pa_-_001.jpg",
        _UPLOAD + "1/12/Pektoralisschatten_im_Roentgenbild_38M_-_CR_pa_-_001.jpg",
        "Hellerhoff",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "AP",
        327_257,
        "cd07c8d5829905d876ea6815a16b898ecce057d322cfade8c26162349d0d85a3",
    ),
)


_BY_SA_3 = "https://creativecommons.org/licenses/by-sa/3.0/"
_BY_2 = "https://creativecommons.org/licenses/by/2.0/"
_BY_3 = "https://creativecommons.org/licenses/by/3.0/"
_PD = "https://creativecommons.org/publicdomain/mark/1.0/"

# The input check's calibration images from Wikimedia Commons: 6 more non-NIH chest X-rays, 3
# radiographs of other body parts (information), and 14 photos and screenshots that are not chest
# X-rays. Free licences only. Each URL is the original file (all are under 10 MB), pinned by size
# and SHA-256: an original's bytes change only when someone uploads a new version, unlike a
# thumbnail, which Wikimedia re-renders. Wikimedia throttles clients (HTTP 429, Retry-After up to
# 600 s), so the fetch backs off and passes over the files that failed a second time; a file that
# is still missing, or whose checksum changed, is listed in skipped.json and the calibration
# judges with the rest, above a floor per group.
WEB_IMAGES = (
    WikiImage(
        "chest-1.jpg",
        "File:Chest x-ray - posteroanterior view.jpg",
        _COMMONS + "Chest_x-ray_-_posteroanterior_view.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/9/9e/Chest_x-ray_-_posteroanterior_view.jpg",
        "O'Dea",
        "CC BY-SA 3.0",
        _BY_SA_3,
        "PA",
        727_264,
        "cbf1d18004f510eacd4c60e9d2531956ae3f16e855da7b70799ff05a09f605de",
        "chest",
    ),
    WikiImage(
        "chest-2.jpg",
        "File:Chest radiograph in influensa and H influenzae, posteroanterior.jpg",
        _COMMONS + "Chest_radiograph_in_influensa_and_H_influenzae,_posteroanterior.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/d/da/Chest_radiograph_in_influensa_and_H_influenzae%2C_posteroanterior.jpg",
        "Mikael Häggström",
        "CC0",
        _CC0,
        "PA",
        454_394,
        "8925f49b4c6aeee969d113813e5c0e3f62a2184254dd2d76acdddd861bfc2d2b",
        "chest",
    ),
    WikiImage(
        "chest-3.jpg",
        "File:Mitralklappenverkalkungen 80M - CR pa - 001.jpg",
        _COMMONS + "Mitralklappenverkalkungen_80M_-_CR_pa_-_001.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/b/b3/Mitralklappenverkalkungen_80M_-_CR_pa_-_001.jpg",
        "Hellerhoff",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "PA",
        114_409,
        "7c89ab3f22415948199d7e7e563b6d6fff0037343b4e15b44aafefb85f560562",
        "chest",
    ),
    WikiImage(
        "chest-4.jpg",
        "File:Ablatio mammae rechts 46W - CR pa - 001.jpg",
        _COMMONS + "Ablatio_mammae_rechts_46W_-_CR_pa_-_001.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/b/b4/Ablatio_mammae_rechts_46W_-_CR_pa_-_001.jpg",
        "Hellerhoff",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "PA",
        143_689,
        "1a8abaf3fd83b43d43a46255636737f8480d3fe09557081f9a32f90954901b8c",
        "chest",
    ),
    WikiImage(
        "chest-5.jpg",
        "File:Covid-19-Pneumonie im Roentgen-Thorax 56W - CR pa - 001.jpg",
        _COMMONS + "Covid-19-Pneumonie_im_Roentgen-Thorax_56W_-_CR_pa_-_001.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/e/e1/Covid-19-Pneumonie_im_Roentgen-Thorax_56W_-_CR_pa_-_001.jpg",
        "Hellerhoff",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "PA",
        116_067,
        "1df1e895b2212461ed81efae07c998cf1342bbff7059ee887e3f77640eb2cb45",
        "chest",
    ),
    WikiImage(
        "chest-6.jpg",
        "File:Verschlusssystem fuer PFO-ASD-Verschluss im Thorax-Roentgenbild 54W - CR pa "
        "- 001.jpg",
        _COMMONS
        + "Verschlusssystem_fuer_PFO-ASD-Verschluss_im_Thorax-Roentgenbild_54W_-_CR_pa_-_001.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/9/95/Verschlusssystem_fuer_PFO-ASD-Verschluss_im_Thorax-Roentgenbild_54W_-_CR_pa_-_001.jpg",
        "Hellerhoff",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "PA",
        179_591,
        "538636f51e21d30a20efd74dbd9f39ea1a9d2b67a726f24a3c1ad3b53197e853",
        "chest",
    ),
    WikiImage(
        "other-body-1.jpg",
        "File:Tuberculum adductorium 59M - CR ap - 001.jpg",
        _COMMONS + "Tuberculum_adductorium_59M_-_CR_ap_-_001.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/f/fd/Tuberculum_adductorium_59M_-_CR_ap_-_001.jpg",
        "Hellerhoff",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "AP",
        66_670,
        "4d799b42b8c9fd1a37a5cc7e8fc1da3492d6525c752c14dd3d18cb89dc35ebc5",
        "other-body",
    ),
    WikiImage(
        "other-body-2.jpg",
        "File:Oblique hand radiograph showing tumoral calcinosis.jpg",
        _COMMONS + "Oblique_hand_radiograph_showing_tumoral_calcinosis.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/d/d3/Oblique_hand_radiograph_showing_tumoral_calcinosis.jpg",
        "Jto410",
        "CC BY-SA 3.0",
        _BY_SA_3,
        "",
        84_998,
        "3703cfcd9ccb936d1cc1f01f9479d98866d73cf9b304f968dd585fe70e475283",
        "other-body",
    ),
    WikiImage(
        "other-body-3.jpg",
        "File:X-Ray Skull.jpg",
        _COMMONS + "X-Ray_Skull.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/8/8f/X-Ray_Skull.jpg",
        "Mnolf",
        "CC BY-SA 3.0",
        _BY_SA_3,
        "",
        1_086_715,
        "65d58f27ab421cec43ff1453eb2a22176c9c717eb986448d6a6799aab876a46f",
        "other-body",
    ),
    WikiImage(
        "animal-1.jpg",
        "File:IcelandicHorseInWinter.jpg",
        _COMMONS + "IcelandicHorseInWinter.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/e/e6/IcelandicHorseInWinter.jpg",
        "Andreas Tille",
        "CC BY-SA 3.0",
        _BY_SA_3,
        "",
        886_526,
        "9c1daed2491dd883573c58c9782ce13317edbaadd86a9829e5bc489530b14167",
        "animal",
    ),
    WikiImage(
        "animal-2.jpg",
        "File:Sleepy Tawny owl - geograph.org.uk - 4329280.jpg",
        _COMMONS + "Sleepy_Tawny_owl_-_geograph.org.uk_-_4329280.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/2/2b/Sleepy_Tawny_owl_-_geograph.org.uk_-_4329280.jpg",
        "Pauline E",
        "CC BY-SA 2.0",
        _BY_SA_2,
        "",
        393_793,
        "f9b3723c46e2df4d4118e87ed058937e23bc34bf80e834058bd963088da8b171",
        "animal",
    ),
    WikiImage(
        "animal-3.jpg",
        "File:Red Fox (Vulpes vulpes) (4).jpg",
        _COMMONS + "Red_Fox_(Vulpes_vulpes)_(4).jpg",
        "https://upload.wikimedia.org/wikipedia/commons/8/8b/Red_Fox_%28Vulpes_vulpes%29_%284%29.jpg",
        "Ken Billington",
        "CC BY-SA 3.0",
        _BY_SA_3,
        "",
        3_246_642,
        "a6b6cfb5e3bcfadb015bccbc6cba72f13639d21ed23af73b2cb347697da04f13",
        "animal",
    ),
    WikiImage(
        "people-1.jpg",
        "File:Albert Einstein photo 1921.jpg",
        _COMMONS + "Albert_Einstein_photo_1921.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/1/11/Albert_Einstein_photo_1921.jpg",
        "Underwood and Underwood, New York",
        "Public domain",
        _PD,
        "",
        222_941,
        "bb02d8986a28db4406ac84c3ec611fca73cf0f9b0a2ccf0b9b23af3cbd51f90e",
        "people",
    ),
    WikiImage(
        "people-2.jpg",
        "File:Marie Curie c. 1920s - original.jpg",
        _COMMONS + "Marie_Curie_c._1920s_-_original.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/9/97/Marie_Curie_c._1920s_-_original.jpg",
        "Henri Manuel",
        "Public domain",
        _PD,
        "",
        617_232,
        "1d60fcbfe2f04496b97fd0b9cf2f52e201f4a39091802b2f014e39f3ddc2f36d",
        "people",
    ),
    WikiImage(
        "people-3.jpg",
        "File:Official portrait of Barack Obama (1).jpg",
        _COMMONS + "Official_portrait_of_Barack_Obama_(1).jpg",
        "https://upload.wikimedia.org/wikipedia/commons/0/04/Official_portrait_of_Barack_Obama_%281%29.jpg",
        "Pete Souza",
        "CC BY 3.0",
        _BY_3,
        "",
        702_629,
        "c00719b14633924a844e3a174491411e7f7d106edb9a57d116518bd385f27b20",
        "people",
    ),
    WikiImage(
        "place-1.jpg",
        "File:Matterhorn from Klein Matterhorn.jpg",
        _COMMONS + "Matterhorn_from_Klein_Matterhorn.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/6/6e/Matterhorn_from_Klein_Matterhorn.jpg",
        "simonsimages",
        "CC BY 2.0",
        _BY_2,
        "",
        312_866,
        "88c619b22e61f46f3907f1452023b3c32b12dd527d51639af6fd4926d98e7dfa",
        "place",
    ),
    WikiImage(
        "place-2.jpg",
        "File:Golden Gate Bridge Yang Ming Line.jpg",
        _COMMONS + "Golden_Gate_Bridge_Yang_Ming_Line.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/a/ac/Golden_Gate_Bridge_Yang_Ming_Line.jpg",
        "Cary Bass",
        "CC BY-SA 3.0",
        _BY_SA_3,
        "",
        672_787,
        "d3b52da661dc9d817c12537bd728c874dadf1c4f45bcb23dde24d9c9758e29ab",
        "place",
    ),
    WikiImage(
        "place-3.jpg",
        "File:Marie-Curie-Oberschule-Berlin-Wilmersdorf-12-2017.jpg",
        _COMMONS + "Marie-Curie-Oberschule-Berlin-Wilmersdorf-12-2017.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/7/76/Marie-Curie-Oberschule-Berlin-Wilmersdorf-12-2017.jpg",
        "Gunnar Klack",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "",
        2_107_585,
        "399cede11f6b2201d0e6423c6675d58df9e1ea030c01766b057927b85caf00cb",
        "place",
    ),
    WikiImage(
        "object-1.jpg",
        "File:Violin MET 255844.jpg",
        _COMMONS + "Violin_MET_255844.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/4/44/Violin_MET_255844.jpg",
        "Joachim Tielke (The Metropolitan Museum of Art)",
        "CC0",
        _CC0,
        "",
        87_226,
        "f5a0a60f977a1bbb18bd719a51404a6550884663c374ac9ad0379c9938ffb916",
        "object",
    ),
    WikiImage(
        "object-2.jpg",
        "File:Teapot with arabesque design, British Museum.jpg",
        _COMMONS + "Teapot_with_arabesque_design,_British_Museum.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/4/4d/Teapot_with_arabesque_design%2C_British_Museum.jpg",
        "14GTR",
        "CC0",
        _CC0,
        "",
        1_406_160,
        "6e7dfb7df158f74c810db14e3972aefdfa82635cdc623d2b0bc5ea1fa8039184",
        "object",
    ),
    WikiImage(
        "object-3.jpg",
        "File:Abandoned Bicycle on Norfolk Coastal Path - geograph.org.uk - 4149374.jpg",
        _COMMONS + "Abandoned_Bicycle_on_Norfolk_Coastal_Path_-_geograph.org.uk_-_4149374.jpg",
        "https://upload.wikimedia.org/wikipedia/commons/9/99/Abandoned_Bicycle_on_Norfolk_Coastal_Path_-_geograph.org.uk_-_4149374.jpg",
        "Kim Fyson",
        "CC BY-SA 2.0",
        _BY_SA_2,
        "",
        891_670,
        "6b613fcd43471a2e40e727a84d7bcff41c1ecf44cdbbc516d2cec10567002434",
        "object",
    ),
    WikiImage(
        "screenshot-1.png",
        "File:TECOC on Linux.png",
        _COMMONS + "TECOC_on_Linux.png",
        "https://upload.wikimedia.org/wikipedia/commons/1/17/TECOC_on_Linux.png",
        "Morn",
        "CC0",
        _CC0,
        "",
        96_968,
        "5619b03662bcf5d091727e9c483cedbd1ef359b36fd219424165acdc8f214c30",
        "screenshot",
    ),
    WikiImage(
        "screenshot-2.png",
        "File:Emacs-linux-console.png",
        _COMMONS + "Emacs-linux-console.png",
        "https://upload.wikimedia.org/wikipedia/commons/3/36/Emacs-linux-console.png",
        "OMPIRE",
        "CC BY-SA 4.0",
        _BY_SA_4,
        "",
        189_450,
        "9b43d5933cb437c6ee2c70c0295fde182024e0a39614666d7284857a6c401539",
        "screenshot",
    ),
)


def _fetch_commons(
    folder: Path,
    fetch: Callable[..., bytes],
    images: Sequence[WikiImage],
    pause: float,
    sleep: Callable[[float], None],
    by_kind: bool,
) -> None:
    """Download each image to `folder` (or `folder/<kind>`), one at a time with a fixed pause
    between requests, check its SHA-256, and write `sources.json` with the attribution of every
    image that is there. Each request backs off on 429 and 5xx (COMMONS_DELAYS). A file that
    failed is tried once more after COMMONS_RETRY_WAIT; one that still fails is skipped with a
    note naming the URL, and nothing is raised."""
    folder.mkdir(parents=True, exist_ok=True)
    available: list[WikiImage] = []
    reasons: dict[str, str] = {}
    state = {"first": True}

    def fetch_one(image: WikiImage) -> None:
        path = folder / image.kind / image.file if by_kind else folder / image.file
        if path.is_file() and sha256_file(path) == image.sha256:
            _count("present")
            return
        if not state["first"]:
            sleep(pause)
        state["first"] = False
        data = fetch(image.url, user_agent=WIKIMEDIA_USER_AGENT, delays=COMMONS_DELAYS)
        actual = hashlib.sha256(data).hexdigest()
        if actual != image.sha256:
            raise ChecksumChanged(f"SHA-256 is {actual}, pinned {image.sha256}")
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_name(path.name + ".part")
        try:
            partial.write_bytes(data)
            partial.replace(path)
        finally:
            partial.unlink(missing_ok=True)
        _count("downloaded")

    def attempt(image: WikiImage, again: bool) -> bool:
        try:
            fetch_one(image)
        except Exception as exc:  # information rows must never fail the job
            word = "skipped again" if again else "skipped"
            print(f"note: {word} {image.file} ({exc}) {image.url}", file=sys.stderr)
            reasons[image.title] = (
                "checksum changed" if isinstance(exc, ChecksumChanged) else "not available"
            )
            return False
        reasons.pop(image.title, None)
        return True

    failed: list[WikiImage] = []
    for image in images:
        if attempt(image, again=False):
            available.append(image)
        else:
            failed.append(image)
    if failed:
        sleep(COMMONS_RETRY_WAIT)
        available += [image for image in failed if attempt(image, again=True)]
    available.sort(key=images.index)
    sources = []
    for i in available:
        entry = {
            "file": f"{i.kind}/{i.file}" if by_kind else i.file,
            "title": i.title,
            "page": i.page,
            "author": i.author,
            "licence": i.licence,
            "licence_url": i.licence_url,
            "view": i.view,
            "sha256": i.sha256,
        }
        if by_kind:
            entry["kind"] = i.kind
        sources.append(entry)
    (folder / "sources.json").write_text(
        json.dumps(sources, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    # a missing file or a changed checksum is never silent: the calibration lists each one
    skipped = [
        {"title": i.title, "file": f"{i.kind}/{i.file}" if by_kind else i.file, "url": i.url}
        | {"reason": reasons[i.title]}
        for i in images
        if i.title in reasons
    ]
    (folder / "skipped.json").write_text(
        json.dumps(skipped, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(f"{len(available)} of {len(images)} Commons images available in {folder}")


def fetch_wikimedia(
    dest: Path,
    fetch: Callable[..., bytes],
    images: Sequence[WikiImage] = WIKIMEDIA_IMAGES,
    pause: float = COMMONS_PAUSE,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    """`--only xray-info`: data/samples/info/<file> and sources.json (4 non-NIH chest X-rays).
    Information only: the exit code stays 0."""
    _fetch_commons(dest / "info", fetch, images, pause, sleep, by_kind=False)
    return 0


def fetch_web(
    dest: Path,
    fetch: Callable[..., bytes],
    images: Sequence[WikiImage] | None = None,
    pause: float = COMMONS_PAUSE,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    """`--only web-calibration`: data/samples/web/<kind>/<file> and sources.json (photos,
    screenshots, 6 more non-NIH chest X-rays and 3 other-body radiographs). Information only: a
    missing file is skipped with a note and the exit code stays 0."""
    chosen = WEB_IMAGES if images is None else images
    _fetch_commons(dest / "web", fetch, chosen, pause, sleep, by_kind=True)
    return 0


# ---------------------------------------------------------------------- run report
def _set_name(args: argparse.Namespace) -> str:
    """The name a run goes by in the report: `--only`, with the splits for the reference images."""
    if args.only == "xray-reference":
        return f"xray-reference {' '.join(args.reference_splits)}"
    return args.only or "all"


def _write_report(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, sort_keys=True) + "\n")


def _minutes(seconds: float) -> str:
    whole = round(seconds)
    return f"{whole // 60}:{whole % 60:02d}"


def render_summary(report: Path, cache_key: str, manifest: Path | None) -> str:
    """A Markdown table with one row per set of the report, in run order. A set with a start line
    and no end line (the run was killed) reads `did not finish`. Under it: the cache key that was
    restored, the total fetch time and the manifest's hashes."""
    rows: list[dict] = []
    lines = report.read_text(encoding="utf-8").splitlines() if report.is_file() else []
    for line in lines:
        try:
            record = json.loads(line)
        except json.JSONDecodeError:  # a line cut short when the run was killed
            continue
        if record["event"] == "start":
            rows.append({"set": record["set"], "end": None})
            continue
        row = next(r for r in reversed(rows) if r["set"] == record["set"] and r["end"] is None)
        row["end"] = record
    out = [
        "### Sample fetch",
        "",
        "| Set | Time | Downloaded | Already present | Retries | Result |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    total = 0.0
    for row in rows:
        end = row["end"]
        if end is None:
            out.append(f"| {row['set']} | - | - | - | - | did not finish |")
            continue
        total += end["seconds"]
        out.append(
            f"| {row['set']} | {_minutes(end['seconds'])} | {end['downloaded']} | "
            f"{end['present']} | {end['retries']} | {end['result']} |"
        )
    if not rows:
        out.append("| (no report was written) | - | - | - | - | - |")
    out += ["", f"Cache: {cache_key or 'none (cold run)'}", f"Total fetch time: {_minutes(total)}"]
    if manifest is not None and manifest.is_file():
        data = json.loads(manifest.read_text(encoding="utf-8"))
        out.append(f"Manifest ids_sha256: `{data['ids_sha256']}`")
        out.append(f"Manifest csv_sha256: `{data['csv_sha256']}`")
    else:
        out.append("Manifest: not written")
    return "\n".join(out) + "\n"


def main(
    argv: list[str] | None = None,
    open_source: OpenSource = HttpRangeSource,
    xray_bytes: int = XRAY_ARCHIVE_BYTES,
    fetch_bytes_fn: Callable[..., bytes] = fetch_bytes,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--subjects", nargs="+", default=list(DEFAULT_SUBJECTS), metavar="ID")
    parser.add_argument("--dest", type=Path, default=DEFAULT_DEST)
    parser.add_argument("--url", default=ARCHIVE_URL, help="CT archive")
    parser.add_argument("--xray-url", default=XRAY_ARCHIVE_URL, help="X-ray archive")
    parser.add_argument("--xray-url-2", default=XRAY_ARCHIVE_URL_2, help="second X-ray archive")
    parser.add_argument(
        "--only",
        choices=(
            "ct",
            "ct-extra",
            "xray",
            "xray-calibration",
            "xray-reference",
            "xray-info",
            "web-calibration",
        ),
        help="fetch just one kind (default: the CTs and the samples' X-rays)",
    )
    parser.add_argument(
        "--reference-splits",
        nargs="+",
        choices=REFERENCE_SPLITS,
        default=list(REFERENCE_SPLITS),
        metavar="SPLIT",
        help="with --only xray-reference: download just these splits (default: all of "
        + ", ".join(REFERENCE_SPLITS)
        + "); the manifest always lists every split",
    )
    parser.add_argument("--list", action="store_true", help="list CT subjects and exit")
    parser.add_argument(
        "--report",
        type=Path,
        metavar="PATH",
        help="append a JSON line when the run starts and one when it ends (seconds, files "
        "downloaded and already present, retries, result)",
    )
    parser.add_argument(
        "--summary",
        type=Path,
        metavar="PATH",
        help="print a Markdown table of the report at PATH and exit",
    )
    parser.add_argument("--cache-key", default="", help="with --summary: the restored cache key")
    parser.add_argument(
        "--manifest", type=Path, help="with --summary: the reference manifest to quote"
    )
    args = parser.parse_args(argv)

    if args.summary:
        print(render_summary(args.summary, args.cache_key, args.manifest), end="")
        return 0
    if not args.report:
        return _fetch(args, parser, open_source, xray_bytes, fetch_bytes_fn)

    name = _set_name(args)
    _write_report(args.report, {"event": "start", "set": name})
    _COUNTS.update(downloaded=0, present=0, retries=0)
    started = time.monotonic()
    result = "failed"
    try:
        code = _fetch(args, parser, open_source, xray_bytes, fetch_bytes_fn)
        result = "ok" if code == 0 else "failed"
        return code
    except BaseException as exc:
        result = f"failed ({type(exc).__name__})"
        raise
    finally:
        _write_report(
            args.report,
            {
                "event": "end",
                "set": name,
                "seconds": round(time.monotonic() - started, 1),
                **_COUNTS,
                "result": result,
            },
        )


def _fetch(
    args: argparse.Namespace,
    parser: argparse.ArgumentParser,
    open_source: OpenSource,
    xray_bytes: int,
    fetch_bytes_fn: Callable[..., bytes],
) -> int:
    if args.only in (None, "ct") or args.list:
        fetch_cts(args, open_source, parser)
        if args.list:
            return 0
    if args.only == "ct-extra":
        fetch_cts(args, open_source, parser, extra=True)
        return 0
    if args.only == "web-calibration":
        return fetch_web(args.dest, fetch_bytes_fn)
    if args.only == "xray-reference":
        return fetch_reference(args, open_source, xray_bytes, fetch_bytes_fn)
    if args.only == "xray-info":
        return fetch_wikimedia(args.dest, fetch_bytes_fn)
    if args.only == "xray-calibration":
        return fetch_xrays(args, open_source, xray_bytes, XRAY_CALIBRATION, calibration=True)
    if args.only != "ct":
        return fetch_xrays(args, open_source, xray_bytes, XRAY_SAMPLES)
    return 0


if __name__ == "__main__":
    sys.exit(main())
