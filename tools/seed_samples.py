#!/usr/bin/env python3
"""Upload the sample CTs and chest X-rays (see fetch_samples.py) into a running stack and mark
them as samples.

For every `data/samples/<id>/ct.nii.gz` and `data/samples/cxr-<image id>/xray.png`: log in, create
the case `SAMPLE-<ID>` or `SAMPLE-CXR-<IMAGE ID>` (or reuse it), upload the file with
`/api/v1/uploads/init` + presigned PUT + `complete`, wait until the server has turned it into a
study, then mark the case as a sample (`PUT /patients/{id}/sample`) with a title, description and
source built from the sample's `meta.json` and the dataset's licence. With `--analyse`, also run
the sample's AI model (`ct-totalseg` for CTs, `cxr-multilabel` for X-rays), one at a time, and wait
for it to finish.

    python tools/seed_samples.py                                 # http://localhost:8088, admin
    python tools/seed_samples.py --analyse                       # + AI results (CT is slow)
    python tools/seed_samples.py --only xray --analyse           # X-rays only: quick
    python tools/seed_samples.py --base-url http://localhost:8080 --username doctor

Cases that already have a study are not uploaded again unless --force is given (they are still
marked, and analysed with --analyse); a sample whose study already has a DONE job of its model is
not analysed again, and one whose jobs of its model all failed or were cancelled gets a new job
(--force is not needed for that). `--segment` still works as another name for `--analyse`. A
sample is marked before its model runs, so a disabled model (HTTP 422) leaves it marked, names it
and exits 1. Marking needs an ADMIN account. Standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_BASE = "http://localhost:8088"
DEFAULT_SAMPLES = Path(__file__).resolve().parents[1] / "data" / "samples"
UPLOAD_TERMINAL = {"DONE", "FAILED"}
JOB_ACTIVE = {"QUEUED", "RUNNING"}
JOB_ENDED = {"FAILED", "CANCELLED"}
SEGMENT_MODEL = "ct-totalseg"
XRAY_MODEL = "cxr-multilabel"
SOURCE = "TotalSegmentator dataset (Zenodo 10047263), CC BY 4.0, Wasserthal et al. 2023"
TITLE_MAX, DESCRIPTION_MAX, SOURCE_MAX = 120, 500, 300


class ApiError(Exception):
    pass


class Api:
    def __init__(self, base_url: str, timeout: float = 60.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.token: str | None = None

    def call(
        self,
        method: str,
        path: str,
        body: Any = None,
        query: dict | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        url = f"{self.base_url}/api/v1{path}"
        if query:
            url += "?" + urllib.parse.urlencode(query)
        sent = {"Accept": "application/json", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            sent["Content-Type"] = "application/json"
        if self.token:
            sent["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(url, data=data, method=method, headers=sent)
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            raise ApiError(f"{method} {path}: HTTP {exc.code} {_problem(exc)}") from None
        except urllib.error.URLError as exc:
            raise ApiError(f"{method} {path}: {exc.reason} (is the stack running?)") from None
        return json.loads(raw) if raw else None

    def login(self, username: str, password: str) -> None:
        self.token = self.call("POST", "/auth/login", {"username": username, "password": password})[
            "accessToken"
        ]

    def put_file(self, put_url: str, path: Path, content_type: str) -> None:
        """PUT the file body to a presigned URL (no Authorization header: S3 would reject it)."""
        url = urllib.parse.urljoin(self.base_url + "/", put_url)
        size = path.stat().st_size
        with path.open("rb") as body:
            request = urllib.request.Request(
                url,
                data=body,
                method="PUT",
                headers={"Content-Type": content_type, "Content-Length": str(size)},
            )
            try:
                with urllib.request.urlopen(request, timeout=max(self.timeout, 600)) as response:
                    response.read()
            except urllib.error.HTTPError as exc:
                raise ApiError(f"PUT {url}: HTTP {exc.code} {_problem(exc)}") from None


def _problem(exc: urllib.error.HTTPError) -> str:
    """RFC 7807 `detail` (or the raw body) of an error response."""
    try:
        body = exc.read().decode("utf-8", "replace")
        return json.loads(body).get("detail") or body
    except (ValueError, AttributeError):
        return ""


# ---------------------------------------------------------------------- sample description


def load_meta(sample_dir: Path) -> dict[str, str]:
    """The subject's row of the dataset's meta.csv, written by fetch_samples.py (may be absent)."""
    path = sample_dir / "meta.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}


def _clean(value: object) -> str:
    text = ("" if value is None else str(value)).replace("_", " ").strip()
    return "" if text.lower() in {"", "nan", "none", "unknown", "-"} else text


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def sample_info(subject_id: str, meta: dict[str, str]) -> dict[str, str]:
    """Title, description and source of a sample case, from the subject's meta.csv row.

    Columns used when present: study_type, age, gender (f/m), pathology, pathology_location,
    manufacturer, scanner_model, kvp.
    """
    study = _clean(meta.get("study_type"))
    if study.lower().startswith("ct "):
        study = "CT " + study[3:]
    title = f"{study or 'CT scan'} ({subject_id})"

    parts: list[str] = []
    age = _clean(meta.get("age"))
    sex = {"f": "female", "m": "male"}.get(_clean(meta.get("gender")).lower(), "")
    if age and sex:
        parts.append(f"{age}-year-old {sex} patient.")
    elif age or sex:
        parts.append(f"Patient: {age + ' years' if age else sex}.")
    pathology = _clean(meta.get("pathology"))
    if pathology and pathology.lower() not in {"no pathology", "no"}:
        where = ", ".join(
            p.strip() for p in _clean(meta.get("pathology_location")).split(",") if p.strip()
        )
        parts.append(f"Pathology: {pathology}{f' ({where})' if where else ''}.")
    # the dataset writes most scanner names in lower case ("siemens", "somatom force")
    scanner = " ".join(
        v.title() if v.islower() else v
        for v in (_clean(meta.get("manufacturer")), _clean(meta.get("scanner_model")))
        if v
    )
    kvp = _clean(meta.get("kvp"))
    if scanner or kvp:
        parts.append(f"Scanner: {scanner or 'unknown'}{f', {kvp} kVp' if kvp else ''}.")
    parts.append(f"Subject {subject_id} of the TotalSegmentator small subset.")
    return {
        "title": _clip(title, TITLE_MAX),
        "description": _clip(" ".join(parts), DESCRIPTION_MAX),
        "source": SOURCE,
    }


XRAY_SOURCE = (
    "NIH Clinical Center – NIH ChestX-ray14, image {image_id}.png, "  # noqa: RUF001
    "https://nihcc.app.box.com/v/ChestXray-NIHCC. No restrictions on use. "
    "Wang X. et al., ChestX-ray8, IEEE CVPR 2017."
)


# Added only for a sample whose meta.json has an NIH box: the sample job checks that the heatmap
# peak lies inside it.
XRAY_BOX_SENTENCE = (
    "The model's heatmap for this label is centred inside the area NIH marked on the image."
)


def xray_info(image_id: str, meta: dict[str, str]) -> dict[str, str]:
    """Title, description and source of an X-ray sample case, from its `meta.json`.

    Columns used when present: label, finding, age, sex, view, box. NIH's labels are mined from the
    report text, so the description says they are not a confirmed diagnosis.
    """
    label = _clean(meta.get("label"))
    finding = _clean(meta.get("finding")) or label.lower()
    title = (
        f"Chest X-ray – {finding} (NIH {image_id})"  # noqa: RUF001
        if finding
        else f"Chest X-ray (NIH {image_id})"
    )

    parts: list[str] = []
    if label:
        parts.append(f"NIH label (text-mined from the report, not a confirmed diagnosis): {label}.")
    else:
        parts.append("Chest X-ray from the NIH ChestX-ray14 dataset.")
    view = _clean(meta.get("view"))
    if view:
        parts.append(f"Frontal {view} view." if view.upper() in {"PA", "AP"} else f"{view} view.")
    age = _clean(meta.get("age"))
    sex = {"f": "female", "m": "male"}.get(_clean(meta.get("sex")).lower(), "")
    if age and sex:
        parts.append(f"{age}-year-old {sex} patient.")
    elif age or sex:
        parts.append(f"Patient: {age + ' years' if age else sex}.")
    if meta.get("box"):
        parts.append(XRAY_BOX_SENTENCE)
    return {
        "title": _clip(title, TITLE_MAX),
        "description": _clip(" ".join(parts), DESCRIPTION_MAX),
        "source": _clip(XRAY_SOURCE.format(image_id=image_id), SOURCE_MAX),
    }


# ---------------------------------------------------------------------- API steps


def find_or_create_case(api: Api, code: str, note: str) -> dict[str, Any]:
    page = api.call("GET", "/patients", query={"q": code, "size": 50})
    for patient in page.get("content", []):
        if patient.get("code") == code:
            return patient
    return api.call("POST", "/patients", {"code": code, "note": note})


def latest_study(api: Api, patient_id: str) -> dict[str, Any] | None:
    """The case's newest study that has a volume or an image (studies come newest first)."""
    for study in api.call("GET", f"/patients/{patient_id}/studies") or []:
        if any(
            series.get("volumeUrl") or series.get("imageUrl") for series in study.get("series", [])
        ):
            return study
    return None


@dataclass
class Waiter:
    """Polling with an injectable clock, so the waits can be tested without sleeping."""

    timeout: float
    interval: float = 2.0
    sleep: Callable[[float], None] = time.sleep
    clock: Callable[[], float] = time.monotonic

    def until(
        self,
        fetch: Callable[[], dict],
        done: Callable[[dict], bool],
        what: str,
        first: dict | None = None,
    ) -> dict:
        """Poll `fetch` (starting from `first` when given) until `done`; ApiError on timeout."""
        deadline = self.clock() + self.timeout
        state = first if first is not None else fetch()
        shown = None
        while not done(state):
            if self.clock() > deadline:
                raise ApiError(f"{what} still {state.get('status')} after {self.timeout:.0f} s")
            now = (state.get("status"), state.get("progress"))
            if now != shown:
                print(f"    {now[0]} {now[1] or 0}%", flush=True)
                shown = now
            self.sleep(self.interval)
            state = fetch()
        return state


@dataclass(frozen=True)
class SampleKind:
    """What differs between the CT and the X-ray samples."""

    name: str  # the --only value
    file_name: str  # `data/samples/<dir>/<file_name>`
    content_type: str
    modality_hint: str
    model_code: str  # run with --analyse
    dir_prefix: str  # sample folders of this kind start with it ("" for the CTs)
    code_prefix: str  # case code = code_prefix + folder name without dir_prefix, upper case
    note: str  # the case note, `{sid}` is the folder name without dir_prefix
    describe: Callable[[str, dict[str, str]], dict[str, str]]

    def sample_id(self, path: Path) -> str:
        return path.parent.name.removeprefix(self.dir_prefix)

    def case_code(self, path: Path) -> str:
        return f"{self.code_prefix}{self.sample_id(path).upper()}"


CT_KIND = SampleKind(
    name="ct",
    file_name="ct.nii.gz",
    content_type="application/gzip",
    modality_hint="CT",
    model_code=SEGMENT_MODEL,
    dir_prefix="",
    code_prefix="SAMPLE-",
    note="TotalSegmentator sample {sid} (CC BY 4.0, Wasserthal et al. 2023)",
    describe=sample_info,
)
XRAY_KIND = SampleKind(
    name="xray",
    file_name="xray.png",
    content_type="image/png",
    modality_hint="CR",
    model_code=XRAY_MODEL,
    dir_prefix="cxr-",
    code_prefix="SAMPLE-CXR-",
    note="NIH ChestX-ray14 sample {sid} (no restrictions on use, Wang et al. CVPR 2017)",
    describe=xray_info,
)
KINDS = (CT_KIND, XRAY_KIND)

Sample = tuple[Path, SampleKind]


def discover_samples(root: Path, only: str | None = None) -> list[Sample]:
    """The fetched samples under `root`, sorted by path; `only` keeps one kind ("ct"/"xray")."""
    found: list[Sample] = []
    for kind in KINDS:
        if only in (None, kind.name):
            found += [
                (path, kind)
                for path in root.glob(f"{kind.dir_prefix}*/{kind.file_name}")
                if path.is_file()
            ]
    return sorted(found, key=lambda sample: sample[0])


def upload(api: Api, patient_id: str, path: Path, kind: SampleKind, waiter: Waiter) -> dict:
    init = api.call(
        "POST",
        "/uploads/init",
        {
            "patientId": patient_id,
            "files": [
                {
                    "name": path.name,
                    "size": path.stat().st_size,
                    "contentType": kind.content_type,
                }
            ],
            "modalityHint": kind.modality_hint,
        },
    )
    upload_id = init["uploadId"]
    api.put_file(init["files"][0]["putUrl"], path, kind.content_type)
    return waiter.until(
        lambda: api.call("GET", f"/uploads/{upload_id}"),
        lambda s: s["status"] in UPLOAD_TERMINAL,
        f"upload {upload_id}",
        first=api.call("POST", f"/uploads/{upload_id}/complete"),
    )


def mark_sample(api: Api, patient_id: str, info: dict[str, str]) -> None:
    api.call("PUT", f"/patients/{patient_id}/sample", info)


def job_key(model: str, series_id: str, ended: int) -> str:
    """Idempotency key of a sample's job. The server answers a key it has seen with that key's
    job, also once the job has failed, so each job after an ended one gets its own key: the
    number of the model's ended jobs on the study is added from the second job on."""
    base = f"seed-{model}-{series_id}"
    return base if ended == 0 else f"{base}-{ended}"


def analyse(
    api: Api, study: dict[str, Any], kind: SampleKind, waiter: Waiter
) -> dict[str, Any] | None:
    """Run the kind's model on the study's volume or image and wait for it. Returns the finished
    job, or None when the study already had one. A failed or cancelled job is followed by a new
    one. Raises ApiError when the job fails or times out (or the server refuses it, for example
    because the model is disabled)."""
    study_id, model = study["id"], kind.model_code
    jobs = [
        job
        for job in api.call("GET", f"/studies/{study_id}/predictions") or []
        if (job.get("model") or {}).get("code") == model
    ]
    if any(job["status"] == "DONE" for job in jobs):
        return None
    active = next((job for job in jobs if job["status"] in JOB_ACTIVE), None)
    if active:
        job_id = active["jobId"]
        print(f"    waiting for the running {model} job {job_id}", flush=True)
    else:
        series = next(
            (s for s in study.get("series", []) if s.get("volumeUrl") or s.get("imageUrl")), None
        )
        if series is None:
            raise ApiError(f"study {study_id} has no volume or image to analyse")
        ended = [job for job in jobs if job["status"] in JOB_ENDED]
        if ended:
            print(
                f"    the last {model} job {ended[0]['jobId']} {ended[0]['status']}: "
                "starting a new one",
                flush=True,
            )
        created = api.call(
            "POST",
            "/predictions",
            {"studyId": study_id, "seriesId": series["id"], "modelCode": model},
            headers={"Idempotency-Key": job_key(model, series["id"], len(ended))},
        )
        job_id = created["jobId"]
        if job_id in {job["jobId"] for job in ended}:
            raise ApiError(
                f"the server answered with the earlier {model} job {job_id}; nothing was started"
            )
    job = waiter.until(
        lambda: api.call("GET", f"/predictions/{job_id}"),
        lambda j: j["status"] not in JOB_ACTIVE,
        f"{model} job {job_id}",
    )
    if job["status"] != "DONE":
        raise ApiError(f"{model} job {job_id} {job['status']}: {job.get('error')}")
    return job


@dataclass
class Options:
    force: bool = False
    analyse: bool = False
    upload_wait: Waiter | None = None
    analyse_wait: Waiter | None = None


def seed_one(api: Api, path: Path, kind: SampleKind, options: Options) -> None:
    """Upload (if needed), mark and optionally analyse one sample. Raises ApiError on failure."""
    sid = kind.sample_id(path)
    code = kind.case_code(path)
    case = find_or_create_case(api, code, kind.note.format(sid=sid))
    study = None
    if case.get("studyCount", 0) and not options.force:
        study = latest_study(api, case["id"])
    if study is not None:
        print(f"{code}: already has a study, not uploaded again")
    else:
        print(f"{code}: uploading {path.stat().st_size / 1e6:.1f} MB")
        result = upload(api, case["id"], path, kind, options.upload_wait or Waiter(600))
        if result["status"] != "DONE":
            raise ApiError(f"upload FAILED: {result.get('error')}")
        print(f"{code}: DONE, study {result['studyId']}")
        study = api.call("GET", f"/studies/{result['studyId']}")

    info = kind.describe(sid, load_meta(path.parent))
    mark_sample(api, case["id"], info)
    print(f"{code}: marked as sample {info['title']!r}")

    if options.analyse:
        print(f"{code}: analysing with {kind.model_code}")
        job = analyse(api, study, kind, options.analyse_wait or Waiter(1800, interval=5))
        if job is None:
            print(f"{code}: already analysed")
        else:
            print(f"{code}: done, {len(job.get('findings') or [])} findings")


def seed_all(api: Api, samples: list[Sample], options: Options) -> int:
    """Seed every sample, one after the other; a failure is reported (naming the sample's case)
    and does not stop the next one. Returns the number of failures."""
    failures = 0
    for path, kind in samples:
        try:
            seed_one(api, path, kind, options)
        except ApiError as exc:
            failures += 1
            print(f"{kind.case_code(path)}: {exc}", file=sys.stderr)
    return failures


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--base-url", default=DEFAULT_BASE)
    parser.add_argument("--username", default="admin")
    parser.add_argument("--password", default=os.environ.get("DEMO_PASSWORD", "Demo@12345"))
    parser.add_argument("--samples", type=Path, default=DEFAULT_SAMPLES)
    parser.add_argument("--only", choices=[k.name for k in KINDS], help="seed one kind only")
    parser.add_argument("--timeout", type=float, default=600, help="seconds per upload")
    parser.add_argument("--force", action="store_true", help="upload even if the case has a study")
    parser.add_argument(
        "--analyse",
        "--segment",
        dest="analyse",
        action="store_true",
        help=f"run the AI on each sample and wait: {SEGMENT_MODEL} for CTs, {XRAY_MODEL} for "
        "X-rays (--segment is the old name)",
    )
    parser.add_argument(
        "--analyse-timeout",
        "--segment-timeout",
        dest="analyse_timeout",
        type=float,
        default=1800,
        help="seconds per AI job, queue time included (default 1800)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    samples = discover_samples(args.samples, args.only)
    if not samples:
        what = {"ct": "CT ", "xray": "X-ray "}.get(args.only or "", "")
        print(
            f"error: no {what}samples in {args.samples}; run tools/fetch_samples.py first",
            file=sys.stderr,
        )
        return 2

    api = Api(args.base_url)
    options = Options(
        force=args.force,
        analyse=args.analyse,
        upload_wait=Waiter(args.timeout),
        analyse_wait=Waiter(args.analyse_timeout, interval=5),
    )
    try:
        api.login(args.username, args.password)
    except ApiError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 1 if seed_all(api, samples, options) else 0


if __name__ == "__main__":
    sys.exit(main())
