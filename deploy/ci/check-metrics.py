#!/usr/bin/env python3
"""Checks one scrape of core-service's Prometheus metrics, taken from inside the CI stack.

Usage: check-metrics.py <scrape.txt> --seconds <time of the scrape> [--bytes <size>] [--seeds <file>] [--model <code>]
       check-metrics.py --self-test

Fails when:
- a medimg_* metric the stack must have is missing, or an expected value is not there (a finished AI job,
  a ready upload, a live cpu and ingest worker, all seven stream lengths);
- a medimg_* label name is not in the allow-list, or a value is outside its closed set;
- any label value of the whole scrape (Spring's meters too) holds a UUID, an IP address, an e-mail address
  or one of the seeded values (one per line in --seeds; values shorter than 4 characters are ignored);
- the scrape has more than 2000 series, is larger than 256 KB or took 0.5 s or more.

Standard library only. Prints one summary line and then each problem.
"""

import argparse
import re
import sys
from dataclasses import dataclass
from pathlib import Path

MAX_SERIES = 2000
MAX_BYTES = 256 * 1024
MAX_SECONDS = 0.5
MIN_SEED = 4

STREAMS = {"ai.jobs.cpu", "ai.jobs.gpu", "imaging.jobs", "ai.results", "imaging.results",
           "ai.results.dlq", "imaging.results.dlq"}
GROUPS = {"ai-workers", "ingest-workers", "core", "core-imaging"}
MODEL = re.compile(r"[A-Za-z0-9._-]{1,50}")

# Closed value sets by (metric, label). A label not listed here has no closed set; its name must still be allowed.
CLOSED = {
    ("medimg_ai_jobs", "state"): {"queued", "running"},
    ("medimg_ai_jobs_finished_total", "outcome"): {"done", "failed", "cancelled"},
    ("medimg_ai_job_duration_seconds", "outcome"): {"done", "failed", "cancelled"},
    ("medimg_ingest_jobs", "state"): {"waiting", "processing"},
    ("medimg_ingest_jobs_finished_total", "outcome"): {"ready", "failed"},
    ("medimg_ingest_duration_seconds", "outcome"): {"ready", "failed"},
    ("medimg_stream_length", "stream"): STREAMS,
    ("medimg_stream_trimmed_total", "stream"): STREAMS,
    ("medimg_stream_backlog", "stream"): STREAMS,
    ("medimg_stream_backlog", "group"): GROUPS,
    ("medimg_stream_backlog", "state"): {"undelivered", "pending"},
    ("medimg_workers_alive", "kind"): {"cpu", "gpu", "ingest", "other"},
    ("medimg_workers_paused", "queue"): {"ai", "ingest"},
}
ALLOWED_LABELS = {"state", "model", "model_version", "outcome", "stream", "group", "kind", "queue", "le"}
HISTOGRAMS = ("medimg_ai_job_wait_seconds", "medimg_ai_job_duration_seconds", "medimg_ingest_duration_seconds")
SUFFIXES = ("_bucket", "_count", "_sum", "_max")

SAMPLE = re.compile(r"^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+-?\d+)?$")
LABEL = re.compile(r'([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"\s*(?:,|$)')
UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
IPV4 = re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])")
IPV6 = re.compile(r"(?<![\w:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|[0-9a-fA-F:]*::[0-9a-fA-F:]*)(?![\w:])")
EMAIL = re.compile(r"[^@\s\"]+@[^@\s\"]+\.[A-Za-z]{2,}")


@dataclass
class Sample:
    name: str
    labels: dict
    value: float


def parse(text: str) -> tuple[list[Sample], list[str]]:
    """The samples of a scrape and the lines that are not valid exposition text."""
    samples, bad = [], []
    for number, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = SAMPLE.match(line)
        if not m:
            bad.append(f"line {number}: not a sample: {line[:80]}")
            continue
        raw = m.group(2) or ""
        labels = {k: v.replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\") for k, v in LABEL.findall(raw)}
        if raw and len(re.sub(LABEL, "", raw).strip()) > 0:
            bad.append(f"line {number}: labels do not parse: {raw[:80]}")
            continue
        try:
            value = float(m.group(3))
        except ValueError:
            bad.append(f"line {number}: value is not a number: {m.group(3)}")
            continue
        samples.append(Sample(m.group(1), labels, value))
    return samples, bad


def family(name: str) -> str:
    """The metric a sample belongs to: a histogram's _bucket, _count, _sum and _max map to the histogram."""
    for suffix in SUFFIXES:
        if name.endswith(suffix) and name[: -len(suffix)] in HISTOGRAMS:
            return name[: -len(suffix)]
    return name


def label_rule(samples: list[Sample], seeds: list[str]) -> list[str]:
    """Label values of the whole scrape that hold an identifier, an address, an e-mail or a seeded value.

    The message names the metric, the label and the kind of match, never the value: the CI log is public."""
    problems, seen = [], set()
    for s in samples:
        for key, value in s.labels.items():
            found = None
            if UUID.search(value):
                found = "uuid"
            elif IPV4.search(value):
                found = "ipv4"
            elif IPV6.search(value):
                found = "ipv6"
            elif EMAIL.search(value):
                found = "email"
            else:
                found = next(("seed" for seed in seeds if seed in value), None)
            if found and (s.name, key, value) not in seen:
                seen.add((s.name, key, value))
                problems.append(f"{s.name}: label {key} holds a value that matches {found}")
    return problems


def medimg_labels(samples: list[Sample]) -> list[str]:
    """Label names outside the allow-list, and values outside the closed sets, on medimg_* metrics."""
    problems = []
    for s in samples:
        if not s.name.startswith("medimg_"):
            continue
        base = family(s.name)
        for key, value in s.labels.items():
            if key not in ALLOWED_LABELS:
                problems.append(f"{s.name}: label name {key} is not allowed")
            elif key in ("model", "model_version"):
                if not MODEL.fullmatch(value):
                    problems.append(f"{s.name}: {key} is not a plain model code or version: {value[:40]}")
            elif key != "le" and (base, key) in CLOSED and value not in CLOSED[(base, key)]:
                problems.append(f"{s.name}: {key}={value} is outside its closed set")
            elif key != "le" and (base, key) not in CLOSED:
                problems.append(f"{s.name}: label {key} has no closed set for this metric")
    return problems


def total(samples: list[Sample], name: str, **labels: str) -> float:
    return sum(s.value for s in samples if s.name == name and all(s.labels.get(k) == v for k, v in labels.items())
               and s.value == s.value)


def present(samples: list[Sample], name: str) -> bool:
    return any(s.name == name for s in samples)


def expected(samples: list[Sample], model: str | None) -> list[str]:
    problems = []
    for name in ("medimg_ai_jobs", "medimg_ai_jobs_finished_total", "medimg_ingest_jobs",
                 "medimg_ingest_jobs_finished_total", "medimg_stream_length", "medimg_stream_backlog",
                 "medimg_workers_alive", "medimg_outbox_pending", "medimg_workers_paused"):
        if not present(samples, name):
            problems.append(f"{name} is missing")
    for name in HISTOGRAMS:
        if not present(samples, name + "_count"):
            problems.append(f"{name} has no samples")
    done = {"outcome": "done"} | ({"model": model} if model else {})
    if total(samples, "medimg_ai_jobs_finished_total", **done) < 1:
        problems.append("medimg_ai_jobs_finished_total{outcome=\"done\"}"
                        + (f" for model {model}" if model else "") + " is below 1")
    if total(samples, "medimg_ingest_jobs_finished_total", outcome="ready") < 1:
        problems.append("medimg_ingest_jobs_finished_total{outcome=\"ready\"} is below 1")
    for kind in ("cpu", "ingest"):
        if total(samples, "medimg_workers_alive", kind=kind) < 1:
            problems.append(f"medimg_workers_alive{{kind=\"{kind}\"}} is below 1")
    lengths = {s.labels.get("stream") for s in samples if s.name == "medimg_stream_length"}
    for stream in sorted(STREAMS - lengths):
        problems.append(f"medimg_stream_length has no series for {stream}")
    return problems


def check(text: str, seconds: float, size: int | None = None, seeds: list[str] | None = None,
          model: str | None = None) -> tuple[str, list[str], list[str]]:
    """The summary line, the problems that will not go away, and the values not there yet.

    A value not there yet (a counter, a series or a worker the earlier steps have not produced) may still
    arrive, so the caller may scrape again. Everything else is final."""
    samples, problems = parse(text)
    size = len(text.encode()) if size is None else size
    summary = f"series={len(samples)} bytes={size} seconds={seconds:.3f}"
    pending = expected(samples, model)
    problems += medimg_labels(samples)
    problems += label_rule(samples, [s for s in (seeds or []) if len(s) >= MIN_SEED])
    if len(samples) > MAX_SERIES:
        problems.append(f"{len(samples)} series, more than {MAX_SERIES}")
    if size > MAX_BYTES:
        problems.append(f"{size} bytes, more than {MAX_BYTES}")
    if seconds >= MAX_SECONDS:
        problems.append(f"{seconds:.3f} s, not under {MAX_SECONDS} s")
    return summary, problems, pending


NOT_YET = 3


def exit_code(problems: list[str], pending: list[str]) -> int:
    """0 when all is well, 3 when only values are not there yet, 1 on any final problem."""
    if problems:
        return 1
    return NOT_YET if pending else 0


# ---- self test ----

def good_scrape(extra: str = "", drop: str = "", done: int = 3, ready: int = 1, cpu: int = 1) -> str:
    lines = [
        '# HELP medimg_ai_jobs AI jobs',
        'medimg_ai_jobs{state="queued",model="cxr-multilabel",model_version="0.1.0-xrv"} 0.0',
        'medimg_ai_jobs{state="running",model="cxr-multilabel",model_version="0.1.0-xrv"} 0.0',
        f'medimg_ai_jobs_finished_total{{model="cxr-multilabel",model_version="0.1.0-xrv",outcome="done"}} {done}.0',
        'medimg_ai_jobs_finished_total{model="cxr-multilabel",model_version="0.1.0-xrv",outcome="failed"} 0.0',
        'medimg_ai_job_wait_seconds_bucket{model="cxr-multilabel",model_version="0.1.0-xrv",le="1.0"} 2',
        'medimg_ai_job_wait_seconds_bucket{model="cxr-multilabel",model_version="0.1.0-xrv",le="+Inf"} 3',
        'medimg_ai_job_wait_seconds_count{model="cxr-multilabel",model_version="0.1.0-xrv"} 3',
        'medimg_ai_job_wait_seconds_sum{model="cxr-multilabel",model_version="0.1.0-xrv"} 1.5',
        'medimg_ai_job_duration_seconds_count{model="cxr-multilabel",model_version="0.1.0-xrv",outcome="done"} 3',
        'medimg_ai_job_duration_seconds_max{model="cxr-multilabel",model_version="0.1.0-xrv",outcome="done"} 4.0',
        'medimg_ingest_jobs{state="waiting"} 0.0',
        'medimg_ingest_jobs{state="processing"} 0.0',
        f'medimg_ingest_jobs_finished_total{{outcome="ready"}} {ready}.0',
        'medimg_ingest_duration_seconds_count{outcome="ready"} 1',
        'medimg_stream_backlog{stream="ai.jobs.cpu",group="ai-workers",state="pending"} 0.0',
        'medimg_stream_backlog{stream="ai.results",group="core",state="undelivered"} NaN',
        f'medimg_workers_alive{{kind="cpu"}} {cpu}.0',
        'medimg_workers_alive{kind="gpu"} 0.0',
        'medimg_workers_alive{kind="ingest"} 1.0',
        'medimg_outbox_pending 0.0',
        'medimg_workers_paused{queue="ai"} 0.0',
        'http_server_requests_seconds_count{method="GET",uri="/api/v1/patients/{id}",status="200"} 4',
        'jvm_info{runtime="OpenJDK Runtime Environment",version="21.0.5+11-LTS"} 1.0',
    ] + [f'medimg_stream_length{{stream="{s}"}} 7.0' for s in sorted(STREAMS)]
    lines = [line for line in lines if not drop or drop not in line]
    return "\n".join(lines + ([extra] if extra else [])) + "\n"


def self_test() -> int:
    fails = 0

    def expect(name: str, want_ok: bool, text: str, seconds: float = 0.1, size: int | None = None,
               seeds: list[str] | None = None, model: str | None = None, mention: str = "") -> None:
        nonlocal fails
        _, hard, pending = check(text, seconds, size, seeds, model)
        problems = hard + pending
        ok = not problems
        hit = not mention or any(mention in p for p in problems)
        if ok == want_ok and (ok or hit):
            print(f"ok   {name}")
        else:
            print(f"FAIL {name} (wanted {'pass' if want_ok else 'fail'}, problems: {problems[:3]})")
            fails += 1

    expect("a complete scrape passes", True, good_scrape(), seeds=["PAT-0001-demo"], model="cxr-multilabel")
    expect("a UUID in a label fails", False,
           good_scrape('medimg_ai_jobs{state="queued",model="cxr-multilabel",model_version="v",job_id='
                       '"6f9a3c1e-0b1d-4c55-9a51-7c2f1e0a0001"} 1'), mention="uuid")
    expect("a UUID in a default meter's label fails", False,
           good_scrape('http_server_requests_seconds_count{uri="/api/v1/patients/6f9a3c1e-0b1d-4c55-9a51-7c2f1e0a0001"} 1'),
           mention="uuid")
    expect("an IPv4 address in a label fails", False,
           good_scrape('lettuce_command_seconds_count{net_sock_peer_addr="172.18.0.3"} 1'), mention="ipv4")
    expect("an IPv6 address in a label fails", False,
           good_scrape('x_total{peer="fe80::42:acff:fe12:3"} 1'), mention="ipv6")
    expect("an e-mail address in a label fails", False, good_scrape('x_total{who="person@example.org"} 1'),
           mention="email")
    expect("a seeded value in a label fails", False, good_scrape('x_total{code="PAT-0001-demo"} 1'),
           seeds=["PAT-0001-demo"], mention="seed")
    expect("a short seed is not matched", True, good_scrape('x_total{code="ab"} 1'), seeds=["ab"])
    expect("an escaped quote in a label parses", True, good_scrape('x_total{a="say \\"hi\\""} 1'))
    expect("a label name outside the allow-list fails", False,
           good_scrape('medimg_ai_jobs{state="queued",model="m",model_version="v",case="x"} 1'), mention="not allowed")
    expect("a value outside its closed set fails", False, good_scrape('medimg_workers_alive{kind="tpu"} 1'),
           mention="closed set")
    expect("an unknown stream fails", False, good_scrape('medimg_stream_length{stream="other.stream"} 1'),
           mention="closed set")
    expect("a model code with a space fails", False,
           good_scrape('medimg_ai_jobs{state="queued",model="a b",model_version="v"} 1'), mention="plain model")
    expect("a missing stream fails", False, good_scrape(drop='stream="imaging.results.dlq"'), mention="imaging.results.dlq")
    expect("no finished AI job fails", False, good_scrape(done=0), mention="done")
    expect("a finished job of another model fails", False, good_scrape(), model="other-model", mention="other-model")
    expect("no ready upload fails", False, good_scrape(ready=0), mention="ready")
    expect("no live cpu worker fails", False, good_scrape(cpu=0), mention="cpu")
    expect("a missing metric fails", False, good_scrape(drop="medimg_ingest_duration_seconds_count"), mention="medimg_ingest_duration")
    expect("a scrape over the size limit fails", False, good_scrape(), size=MAX_BYTES + 1, mention="bytes")
    expect("a scrape over the series limit fails", False,
           good_scrape("\n".join(f'extra_total{{n="{i}"}} 1' for i in range(MAX_SERIES))), mention="series")
    expect("a slow scrape fails", False, good_scrape(), seconds=0.5, mention="not under")
    expect("a line that is not exposition text fails", False, good_scrape("<html>"), mention="not a sample")
    expect("a missing outbox gauge fails", False, good_scrape(drop="medimg_outbox_pending"), mention="outbox_pending")
    expect("a missing paused gauge fails", False, good_scrape(drop="medimg_workers_paused"), mention="workers_paused")

    def code(text: str, **kwargs) -> int:
        _, hard, pending = check(text, kwargs.pop("seconds", 0.1), None, kwargs.pop("seeds", None))
        return exit_code(hard, pending)

    def expect_code(name: str, want: int, got: int) -> None:
        nonlocal fails
        print(f"{'ok  ' if got == want else 'FAIL'} {name} (exit {got})")
        fails += got != want

    expect_code("a complete scrape exits 0", 0, code(good_scrape()))
    expect_code("a counter not there yet exits 3", 3, code(good_scrape(done=0)))
    expect_code("a worker not there yet exits 3", 3, code(good_scrape(cpu=0)))
    expect_code("a slow scrape exits 1", 1, code(good_scrape(), seconds=0.9))
    expect_code("a leaked label exits 1", 1, code(good_scrape('x_total{who="person@example.org"} 1')))
    expect_code("a leak with a counter not there yet exits 1", 1,
                code(good_scrape('x_total{who="person@example.org"} 1', done=0)))

    leaked = "person@example.org"
    _, hard, _ = check(good_scrape(f'x_total{{who="{leaked}"}} 1'), 0.1)
    expect_code("a leaked value is not printed", 0, int(any(leaked in p for p in hard)))
    _, hard, _ = check(good_scrape('x_total{code="PAT-0001-demo"} 1'), 0.1, None, ["PAT-0001-demo"])
    expect_code("a leaked seed is not printed", 0, int(any("PAT-0001-demo" in p for p in hard)))
    print("self-test failed" if fails else "self-test passed")
    return 1 if fails else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scrape", nargs="?", help="file with the scrape")
    parser.add_argument("--seconds", type=float, help="time the scrape took")
    parser.add_argument("--bytes", type=int, dest="size", help="size of the response (default: the file's size)")
    parser.add_argument("--seeds", help="file with values that must not appear in a label, one per line")
    parser.add_argument("--model", help="model code that must have a finished AI job")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    if not args.scrape or args.seconds is None:
        parser.error("a scrape file and --seconds are required")
    seeds = Path(args.seeds).read_text(encoding="utf-8").splitlines() if args.seeds else []
    summary, problems, pending = check(Path(args.scrape).read_text(encoding="utf-8"), args.seconds, args.size,
                                       [s.strip() for s in seeds if s.strip()], args.model)
    print(summary)
    for problem in problems + pending:
        print(f"  {problem}")
    return exit_code(problems, pending)


if __name__ == "__main__":
    sys.exit(main())
