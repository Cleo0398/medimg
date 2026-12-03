#!/usr/bin/env python3
"""Download sample CT volumes and chest X-rays without fetching the big archives.

The CTs come from the TotalSegmentator small subset, one 3.2 GB ZIP on Zenodo (record 10047263,
CC BY 4.0). This script reads the ZIP central directory with HTTP Range requests and extracts only
the chosen members, so a run transfers a few hundred MB instead of the whole archive. Each
subject's row of the dataset's meta.csv is saved next to its CT as `meta.json` (seed_samples.py
describes the sample with it).

Three chest X-rays come the same way from the NIH ChestX-ray14 images, read from a Hugging Face
mirror pinned at one revision (no restrictions on use, attribution required). Only the chosen PNG
files are read (under 10 MB in all), and each one is checked against a SHA-256 pinned below.

    python tools/fetch_samples.py                  # CTs and X-rays -> data/samples/
    python tools/fetch_samples.py --only xray      # just the X-rays: data/samples/cxr-<id>/xray.png
    python tools/fetch_samples.py --only xray-calibration
                                                   # 12 more NIH X-rays: data/samples/calibration/
    python tools/fetch_samples.py --only xray-reference
                                                   # 600 + 300 NIH X-rays: data/samples/reference/
    python tools/fetch_samples.py --only xray-info # 4 non-NIH chest X-rays from Wikimedia Commons
    python tools/fetch_samples.py --only ct        # just the CTs: data/samples/<id>/ct.nii.gz
    python tools/fetch_samples.py --list           # every CT subject with its study type and size
    python tools/fetch_samples.py --subjects s0058 s0513 --dest /tmp/samples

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
NIH_URL = "https://nihcc.app.box.com/v/ChestXray-NIHCC"
NIH_PAPER_DOI = "10.1109/CVPR.2017.369"

# Chosen with --list: together they cover chest and abdomen, and each CT is well under 150 MB.
DEFAULT_SUBJECTS = ("s0011", "s0965")
MAX_MEMBER_BYTES = 150 * 1024 * 1024
DEFAULT_DEST = Path(__file__).resolve().parents[1] / "data" / "samples"

USER_AGENT = "medimg-fetch-samples/1.0 (+https://github.com/MinhChien3980/medimg)"
# Wikimedia gets a generic agent with no contact details.
WIKIMEDIA_USER_AGENT = "medimg-fetch-samples/1.0"
CHUNK = 1024 * 1024
MAX_RETRY_DELAY = 60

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


def retry_delay(exc: BaseException, failures: int) -> float:
    """Seconds to wait after the `failures`-th failure: the server's Retry-After (capped) when it
    sends a number, else exponential backoff (2, 4, 8 ...)."""
    if isinstance(exc, urllib.error.HTTPError):
        value = exc.headers.get("Retry-After") if exc.headers else None
        if value and value.strip().isdigit():
            return min(int(value), MAX_RETRY_DELAY)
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
) -> bytes:
    """GET a small file, retrying with backoff on HTTP 429, 5xx and connection resets. A failure
    raises DownloadError naming the URL; nothing is written anywhere."""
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
            delay = retry_delay(exc, failures)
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


# Frontal (PA) views of adults, one NIH label each, from images_001.zip. NIH labels are mined from
# the radiology reports, so they are not confirmed diagnoses. The images carry only the usual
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


def xray_meta(sample: XraySample) -> dict[str, str | int]:
    """What seed_samples.py needs to describe the sample (saved as `meta.json`)."""
    return {
        "image_id": sample.image_id,
        "label": sample.label,
        "finding": sample.finding,
        "age": sample.age,
        "sex": sample.sex,
        "view": sample.view,
    }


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
        return False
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


def fetch_cts(args: argparse.Namespace, open_source: OpenSource, parser: argparse.ArgumentParser):
    """The CT part: list the subjects (--list) or download the chosen ones."""
    source = open_source(args.url)
    print(f"reading the central directory of {args.url} ({source.size / 1e9:.2f} GB)")
    subjects = index_subjects(source, read_entries(source))
    if args.list:
        for sid in sorted(subjects):
            s = subjects[sid]
            print(f"{sid}  {s.ct.uncompressed_size / 1e6:7.1f} MB  {s.meta.get('study_type', '')}")
        return

    missing = [sid for sid in args.subjects if sid not in subjects]
    if missing:
        parser.error(f"not in the archive: {', '.join(missing)}")
    chosen = [subjects[sid] for sid in args.subjects]
    for s in chosen:
        if s.ct.uncompressed_size > MAX_MEMBER_BYTES:
            parser.error(f"{s.subject_id} is {s.ct.uncompressed_size / 1e6:.0f} MB (> 150 MB)")

    for s in chosen:
        dest = args.dest / s.subject_id / "ct.nii.gz"
        write_meta(s, args.dest)
        if dest.exists() and dest.stat().st_size == s.ct.uncompressed_size:
            print(f"{s.subject_id}: already present ({dest})")
            continue
        print(f"{s.subject_id}: downloading {s.ct.compressed_size / 1e6:.1f} MB -> {dest}")
        extract_member(source, s.ct, dest)
    (args.dest / "ATTRIBUTION.md").write_text(attribution(chosen), encoding="utf-8")
    print(f"wrote {args.dest / 'ATTRIBUTION.md'}")


def fetch_xrays(
    args: argparse.Namespace,
    open_source: OpenSource,
    xray_bytes: int,
    samples: Sequence[XraySample],
    calibration: bool = False,
) -> int:
    """The X-ray part (the samples, or the calibration set). Returns 1 (after printing why) when
    the mirror, the pinned revision or a checksum fails, so the CTs fetched before it are kept."""
    try:
        source: RangeSource | None = None
        members: dict[str, ZipEntry] = {}
        pending = [s for s in samples if not xray_present(args.dest, s, calibration)]
        if pending:  # a second run reads nothing from the network
            source = open_source(args.xray_url)
            if args.xray_url == XRAY_ARCHIVE_URL and source.size != xray_bytes:
                raise XrayFetchError(
                    f"the pinned revision is no longer served (archive is {source.size} bytes, "
                    f"expected {xray_bytes})"
                )
            print(f"reading the central directory of {args.xray_url}")
            members = find_xray_members(read_entries(source), pending)
        for sample in samples:
            fetch_xray(source, members, sample, args.dest, calibration)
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
        print(f"error: X-ray samples: {exc} ({args.xray_url})", file=sys.stderr)
        return 1
    return 0


# ---------------------------------------------------------------------- reference images
# Reference images for the input check's statistics: from the same pinned archive, one image per
# patient, split by patient order into a fit set (2 of every 3 patients) and a held-out set (every
# third), capped at 600 and 300. The mirror's label file is pinned by SHA-256, each member's
# CRC-32 is checked against the zip directory, and nothing is committed.
REFERENCE_CSV_URL = f"{XRAY_REPO_URL}/resolve/{XRAY_REVISION}/data/Data_Entry_2017_v2020.csv"
REFERENCE_CSV_SHA256 = "dc1d2df67fdc1c5a7601d48699cda2b13dc2c4841488b4183dcf04884dbaca11"
REFERENCE_FIT = 600
REFERENCE_HELD_OUT = 300


def select_reference(
    csv_text: str,
    archive_names: set[str],
    exclude_patients: set[int],
    fit_cap: int,
    held_out_cap: int,
) -> tuple[list[str], list[str]]:
    """(fit ids, held-out ids): the rows whose image is in the archive, one image per patient (the
    lowest follow-up number), without the excluded patients, sorted by patient id; every third
    patient (the 3rd, 6th, ...) is held out, the others fit; each side stops at its cap."""
    chosen: dict[int, tuple[int, str]] = {}
    for row in csv.DictReader(io.StringIO(csv_text)):
        name = row["Image Index"]
        patient = int(row["Patient ID"])
        if name not in archive_names or patient in exclude_patients:
            continue
        candidate = (int(row["Follow-up #"]), name.removesuffix(".png"))
        if patient not in chosen or candidate < chosen[patient]:
            chosen[patient] = candidate
    fit: list[str] = []
    held: list[str] = []
    for index, patient in enumerate(sorted(chosen)):
        image_id = chosen[patient][1]
        if index % 3 == 2:
            if len(held) < held_out_cap:
                held.append(image_id)
        elif len(fit) < fit_cap:
            fit.append(image_id)
        if len(fit) >= fit_cap and len(held) >= held_out_cap:
            break
    return fit, held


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


def fetch_reference(
    args: argparse.Namespace,
    open_source: OpenSource,
    xray_bytes: int,
    fetch: Callable[..., bytes],
) -> int:
    """`--only xray-reference`: data/samples/reference/{fit,held-out}/nih-<id>.png and
    manifest.json. Returns 1 (after printing why and the URL) on any failure."""
    folder = args.dest / "reference"
    try:
        csv_text = _reference_csv(folder, fetch)
        source = open_source(args.xray_url)
        if args.xray_url == XRAY_ARCHIVE_URL and source.size != xray_bytes:
            raise XrayFetchError(
                f"the pinned revision is no longer served (archive is {source.size} bytes, "
                f"expected {xray_bytes})"
            )
        print(f"reading the central directory of {args.xray_url}")
        by_name = {e.name.rsplit("/", 1)[-1]: e for e in read_entries(source)}
        exclude = {int(s.image_id[:8]) for s in (*XRAY_SAMPLES, *XRAY_CALIBRATION)}
        fit, held = select_reference(
            csv_text, set(by_name), exclude, REFERENCE_FIT, REFERENCE_HELD_OUT
        )
        for split, ids in (("fit", fit), ("held-out", held)):
            (folder / split).mkdir(parents=True, exist_ok=True)
            fetched = 0
            for image_id in ids:
                entry = by_name[f"{image_id}.png"]
                target = folder / split / f"nih-{image_id}.png"
                if not _member_present(target, entry):
                    extract_member(source, entry, target)  # checks size and CRC-32
                    fetched += 1
            print(f"{split}: {len(ids)} images ({fetched} downloaded)")
        ids_json = json.dumps({"fit": fit, "held_out": held}, sort_keys=True, separators=(",", ":"))
        manifest = {
            "revision": XRAY_REVISION,
            "archive_bytes": xray_bytes,
            "csv_sha256": REFERENCE_CSV_SHA256,
            "ids_sha256": hashlib.sha256(ids_json.encode()).hexdigest(),
            "fit": fit,
            "held_out": held,
        }
        (folder / "manifest.json").write_text(
            json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
    except (OSError, ZipFormatError, XrayFetchError, DownloadError) as exc:
        print(f"error: X-ray reference images: {exc} ({args.xray_url})", file=sys.stderr)
        return 1
    return 0


# ---------------------------------------------------------------------- Wikimedia Commons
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


def fetch_wikimedia(
    dest: Path,
    fetch: Callable[..., bytes],
    images: Sequence[WikiImage] = WIKIMEDIA_IMAGES,
    pause: float = 2.0,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    """`--only xray-info`: data/samples/info/<file> and sources.json (the attribution of every
    image that is there). Information only: a file that cannot be fetched or does not match its
    SHA-256 is skipped with a note, and the exit code stays 0."""
    folder = dest / "info"
    folder.mkdir(parents=True, exist_ok=True)
    available: list[WikiImage] = []
    first = True
    for image in images:
        path = folder / image.file
        try:
            if not (path.is_file() and sha256_file(path) == image.sha256):
                if not first:
                    sleep(pause)
                first = False
                data = fetch(image.url, user_agent=WIKIMEDIA_USER_AGENT)
                actual = hashlib.sha256(data).hexdigest()
                if actual != image.sha256:
                    raise ValueError(f"SHA-256 is {actual}, pinned {image.sha256}")
                partial = path.with_name(path.name + ".part")
                try:
                    partial.write_bytes(data)
                    partial.replace(path)
                finally:
                    partial.unlink(missing_ok=True)
            available.append(image)
        except Exception as exc:  # information rows must never fail the job
            print(f"note: skipped {image.file} ({exc}) {image.url}", file=sys.stderr)
    sources = [
        {
            "file": i.file,
            "title": i.title,
            "page": i.page,
            "author": i.author,
            "licence": i.licence,
            "licence_url": i.licence_url,
            "view": i.view,
            "sha256": i.sha256,
        }
        for i in available
    ]
    (folder / "sources.json").write_text(
        json.dumps(sources, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(f"{len(available)} of {len(images)} Wikimedia images available in {folder}")
    return 0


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
    parser.add_argument(
        "--only",
        choices=("ct", "xray", "xray-calibration", "xray-reference", "xray-info"),
        help="fetch just one kind (default: the CTs and the samples' X-rays)",
    )
    parser.add_argument("--list", action="store_true", help="list CT subjects and exit")
    args = parser.parse_args(argv)

    if args.only in (None, "ct") or args.list:
        fetch_cts(args, open_source, parser)
        if args.list:
            return 0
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
