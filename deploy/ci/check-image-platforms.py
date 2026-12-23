#!/usr/bin/env python3
"""Checks that every base image and compose image is published for linux/amd64 and linux/arm64.

Usage: check-image-platforms.py [--compose FILE]... [--dockerfile FILE]...
       check-image-platforms.py --self-test

Reads the `image:` lines of the compose files (images named medimg-* are built by CI and skipped)
and the FROM and `# syntax=` lines of the Dockerfiles, then asks the registry for each manifest
list with `docker buildx imagetools inspect --raw`. The table goes to stdout and, when
GITHUB_STEP_SUMMARY is set, is appended to that file. Exits 1 when a tag lacks a platform or
cannot be read. Standard library only; every path comes from the arguments.
"""
import json
import os
import re
import subprocess
import sys

REQUIRED = ("linux/amd64", "linux/arm64")
INSPECT_TIMEOUT_SECONDS = 60

FROM_RE = re.compile(r"^\s*FROM\s+(?P<flags>(?:--\S+\s+)*)(?P<image>\S+)(?:\s+AS\s+(?P<stage>\S+))?\s*$", re.I)
SYNTAX_RE = re.compile(r"^\s*#\s*syntax\s*=\s*(?P<image>\S+)\s*$", re.I)
COMPOSE_IMAGE_RE = re.compile(r"""^\s*image:\s*["']?(?P<image>[^\s"'#]+)["']?\s*(?:#.*)?$""")


def dockerfile_images(text):
    """Images a Dockerfile pulls: the syntax frontend and every FROM that is not an earlier stage."""
    images = []
    stages = set()
    for line in text.splitlines():
        m = SYNTAX_RE.match(line)
        if m:
            images.append(m.group("image"))
            continue
        m = FROM_RE.match(line)
        if not m:
            continue
        image = m.group("image")
        if image.lower() not in stages and image.lower() != "scratch":
            images.append(image)
        if m.group("stage"):
            stages.add(m.group("stage").lower())
    return images


def compose_images(text):
    """Images named by `image:` lines, except the ones CI builds itself (medimg-*)."""
    images = []
    for line in text.splitlines():
        m = COMPOSE_IMAGE_RE.match(line)
        if m and not m.group("image").startswith("medimg-"):
            images.append(m.group("image"))
    return images


def platforms(raw):
    """Platforms listed by a manifest list; None for a single-platform manifest."""
    doc = json.loads(raw)
    if not isinstance(doc.get("manifests"), list):
        return None
    found = set()
    for entry in doc["manifests"]:
        p = entry.get("platform") or {}
        if p.get("os") and p.get("architecture") and p["os"] != "unknown":
            found.add(f"{p['os']}/{p['architecture']}")
    return found


def judge(ref, raw):
    """(platforms found, problem or None) for one image reference."""
    try:
        found = platforms(raw)
    except (ValueError, AttributeError):
        return set(), "the registry answer is not a manifest list"
    if found is None:
        return set(), "a single-platform manifest, no platform list"
    missing = [p for p in REQUIRED if p not in found]
    if missing:
        return found, "missing " + ", ".join(missing)
    return found, None


def inspect(ref):
    result = subprocess.run(["docker", "buildx", "imagetools", "inspect", "--raw", ref],
                            capture_output=True, text=True, timeout=INSPECT_TIMEOUT_SECONDS)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or f"exit code {result.returncode}")
    return result.stdout


def check(uses, fetch):
    """uses maps image reference to the files that name it. Returns (report text, failure count)."""
    rows = ["| Image | Used by | linux/amd64 | linux/arm64 | Result |", "|---|---|---|---|---|"]
    failures = []
    for ref in sorted(uses):
        try:
            found, problem = judge(ref, fetch(ref))
        except (RuntimeError, OSError, subprocess.SubprocessError) as e:
            found, problem = set(), f"cannot read the manifest: {e}"
        cells = ["yes" if p in found else "no" for p in REQUIRED]
        rows.append(f"| `{ref}` | {', '.join(sorted(uses[ref]))} | {cells[0]} | {cells[1]} | {problem or 'ok'} |")
        if problem:
            failures.append(f"::error::{ref} is not published for both platforms: {problem}")
    return "\n".join(rows + failures), len(failures)


def collect(compose_files, dockerfiles, read):
    uses = {}
    for path in compose_files:
        for ref in compose_images(read(path)):
            uses.setdefault(ref, set()).add(os.path.basename(path))
    for path in dockerfiles:
        label = os.path.basename(os.path.dirname(os.path.abspath(path))) or os.path.basename(path)
        for ref in dockerfile_images(read(path)):
            uses.setdefault(ref, set()).add(f"{label} Dockerfile")
    return uses


def empty_dockerfiles(dockerfiles, read):
    """The Dockerfiles that name no image: a check over them would pass with nothing checked."""
    return [path for path in dockerfiles if not dockerfile_images(read(path))]


def read_file(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def self_test():
    index = lambda *plats: json.dumps({"manifests": [
        {"platform": {"os": o, "architecture": a}} for o, a in (p.split("/", 1) for p in plats)]})
    both = index("linux/amd64", "linux/arm64", "linux/arm/v7")
    with_attestation = index("linux/amd64", "linux/arm64", "unknown/unknown")
    amd_only = index("linux/amd64")
    single = json.dumps({"schemaVersion": 2, "config": {"digest": "sha256:0"}, "layers": []})

    dockerfile = """# syntax=docker/dockerfile:1
# a comment: FROM not-an-image
ARG X=1
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
RUN echo hi
FROM python:3.12-slim AS base
FROM base AS test
FROM base AS runtime
FROM Build
FROM scratch
FROM eclipse-temurin:21-jre
"""
    compose = """services:
  db:
    image: postgres:17-alpine
  cache:
    image: "redis:7-alpine"  # quoted, with a comment
  worker:
    image: medimg-ai-worker:dev
  fs:
    image: chrislusf/seaweedfs:4.58
"""
    files = {"/c/docker-compose.yml": compose, "/svc/a/Dockerfile": dockerfile,
             "/svc/b/Dockerfile": "FROM python:3.12-slim\n",
             "/svc/empty/Dockerfile": "# no image here\nRUN echo hi\n",
             "/svc/stages/Dockerfile": "FROM scratch\n"}
    uses = collect(["/c/docker-compose.yml"], ["/svc/a/Dockerfile", "/svc/b/Dockerfile"], files.__getitem__)

    registry = {
        "postgres:17-alpine": both, "redis:7-alpine": both, "chrislusf/seaweedfs:4.58": both,
        "docker/dockerfile:1": with_attestation, "node:24-alpine": both, "python:3.12-slim": both,
        "eclipse-temurin:21-jre": both,
    }

    def fetch(ref):
        return registry[ref]

    def fetch_without_arm64(ref):
        return amd_only if ref == "chrislusf/seaweedfs:4.58" else registry[ref]

    def fetch_single(ref):
        return single if ref == "redis:7-alpine" else registry[ref]

    def fetch_unreachable(ref):
        raise RuntimeError("unauthorized: rate limit")

    ok_report, ok_failures = check(uses, fetch)
    amd_report, amd_failures = check(uses, fetch_without_arm64)
    single_report, single_failures = check(uses, fetch_single)
    down_report, down_failures = check(uses, fetch_unreachable)
    cases = [
        ("syntax and FROM lines, stages skipped",
         sorted(dockerfile_images(dockerfile)),
         ["docker/dockerfile:1", "eclipse-temurin:21-jre", "node:24-alpine", "python:3.12-slim"]),
        ("a flag before the image is ignored", dockerfile_images("FROM --platform=linux/amd64 a:1\n"), ["a:1"]),
        ("a stage name matches in any case", dockerfile_images("FROM a:1 AS Build\nFROM build\n"), ["a:1"]),
        ("compose image lines, medimg-* skipped",
         compose_images(compose), ["postgres:17-alpine", "redis:7-alpine", "chrislusf/seaweedfs:4.58"]),
        ("every image is collected once", len(uses), 7),
        ("a shared image lists both Dockerfiles", sorted(uses["python:3.12-slim"]), ["a Dockerfile", "b Dockerfile"]),
        ("both platforms pass", ok_failures, 0),
        ("the table lists each image", ok_report.count("| ok |"), 7),
        ("attestation entries are ignored", judge("x", with_attestation), ({"linux/amd64", "linux/arm64"}, None)),
        ("a tag without arm64 fails", amd_failures, 1),
        ("the failure names the tag", "::error::chrislusf/seaweedfs:4.58" in amd_report, True),
        ("the failure names the platform", "missing linux/arm64" in amd_report, True),
        ("the other images still pass", amd_report.count("| ok |"), 6),
        ("a single-platform manifest fails", single_failures, 1),
        ("a single-platform manifest is named", "single-platform manifest" in single_report, True),
        ("a registry error fails every image", down_failures, 7),
        ("a registry error is named", "rate limit" in down_report, True),
        ("a Dockerfile with no FROM image is reported",
         empty_dockerfiles(["/svc/a/Dockerfile", "/svc/empty/Dockerfile"], files.__getitem__), ["/svc/empty/Dockerfile"]),
        ("a Dockerfile of stages only is reported",
         empty_dockerfiles(["/svc/stages/Dockerfile"], files.__getitem__), ["/svc/stages/Dockerfile"]),
        ("Dockerfiles with images are not reported",
         empty_dockerfiles(["/svc/a/Dockerfile", "/svc/b/Dockerfile"], files.__getitem__), []),
        ("a non-JSON answer fails", judge("x", "not json")[1] is not None, True),
        ("an empty platform list fails", judge("x", index())[1], "missing linux/amd64, linux/arm64"),
    ]
    failed = 0
    for name, got, want in cases:
        ok = got == want
        failed += not ok
        print(("ok   " if ok else "FAIL ") + name + ("" if ok else f"\n  got:  {got}\n  want: {want}"))
    print("self-test passed" if not failed else f"self-test: {failed} failed")
    return 1 if failed else 0


def main(argv):
    if argv[1:] == ["--self-test"]:
        return self_test()
    compose_files, dockerfiles = [], []
    args = argv[1:]
    while args:
        if len(args) < 2 or args[0] not in ("--compose", "--dockerfile"):
            print(__doc__, file=sys.stderr)
            return 2
        (compose_files if args[0] == "--compose" else dockerfiles).append(args[1])
        args = args[2:]
    if not compose_files and not dockerfiles:
        print(__doc__, file=sys.stderr)
        return 2
    uses = collect(compose_files, dockerfiles, read_file)
    empty = empty_dockerfiles(dockerfiles, read_file)
    for path in empty:
        print(f"::error::{path} names no base image, so nothing in it can be checked")
    if empty:
        return 1
    if not uses:
        print("::error::no base or compose image found in the given files")
        return 1
    report, failures = check(uses, inspect)
    print(report)
    out = os.environ.get("GITHUB_STEP_SUMMARY")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write("### Image platforms\n\n" + report + "\n")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
