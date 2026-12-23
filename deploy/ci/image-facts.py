#!/usr/bin/env python3
"""Reads the facts of one built image and prints them as a single JSON line for the report job.

Usage: image-facts.py --image TAG --kind core|web|worker --build-seconds N
                      [--min-jars N, required for core] [--packages-script FILE] [--output-name NAME]
       image-facts.py --self-test

The facts are the platform and size from `docker image inspect`, `uname -m` run inside the image,
the storage driver of the runner and a list that tells whether two builds are the same:
  core    name and sha256 of every jar under /app/BOOT-INF/lib
  web     path and sha256 of every file under /usr/share/nginx/html
  worker  name, version and wheel kind of every installed package, printed by --packages-script
          (run inside the image with the network off)
The script fails, naming the image, when a list is below its floor: an empty list would otherwise
compare equal to another empty list. The JSON goes to stdout and, when GITHUB_OUTPUT is set, to
`<output-name>=<json>` in that file (default name: facts); a summary block goes to
GITHUB_STEP_SUMMARY. Standard library only; every path comes from the arguments.
"""
import fnmatch
import json
import os
import re
import subprocess
import sys

NAMES = {"core": "core-service", "web": "web", "worker": "ai-worker"}
REQUIRED_PACKAGES = ("torch", "torchxrayvision", "totalsegmentator", "nnunetv2")
MAX_OUTPUT_BYTES = 900_000
DOCKER_TIMEOUT_SECONDS = 600
JAR_DIR = "/app/BOOT-INF/lib"
WEB_ROOT = "/usr/share/nginx/html"


def canonical(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def parse_inspect(text):
    """'os|architecture|variant|size' from docker image inspect --format."""
    os_name, arch, variant, size = text.strip().split("|")
    return {"os": os_name, "arch": arch, "variant": variant, "size": int(size)}


def parse_sha_lines(text, prefix):
    """Output of sha256sum: '<hash>  <path>' lines, as sorted '<path relative to prefix> <hash>' items."""
    items = []
    for line in text.splitlines():
        if not line.strip():
            continue
        digest, path = line.split(None, 1)
        path = path.strip()
        if path.startswith(prefix):
            path = path[len(prefix):].lstrip("/")
        items.append(f"{path} {digest}")
    return sorted(items)


def parse_packages(text):
    """Lines '<name> <version> <kind>' as sorted '<canonical name>==<version> <kind>' items."""
    items = []
    for line in text.splitlines():
        if line.strip():
            name, version, kind = line.split()
            items.append(f"{canonical(name)}=={version} {kind}")
    return sorted(items)


def check_floor(kind, items, min_jars):
    """None when the list is big enough to mean something, else why it is not.
    An empty list must never pass: two empty lists would compare equal."""
    if not items:
        return "the list is empty"
    if kind == "core":
        if len(items) < min_jars:
            return f"{len(items)} jars, fewer than the floor of {min_jars}"
        if not any(fnmatch.fnmatch(i.split(" ")[0], "spring-boot-*.jar") for i in items):
            return "no spring-boot-*.jar in the list"
    elif kind == "web":
        if not any(i.split(" ")[0] == "index.html" for i in items):
            return "no index.html at the root"
    elif kind == "worker":
        have = {i.split("==")[0] for i in items}
        missing = [p for p in REQUIRED_PACKAGES if p not in have]
        if missing:
            return "missing packages: " + ", ".join(missing)
    else:
        return f"unknown kind {kind}"
    return None


def resolve_min_jars(kind, value):
    """The jar floor: required for the core kind, unused (0) for the others."""
    if value is None:
        if kind == "core":
            raise ValueError("--min-jars is required for the core kind")
        return 0
    try:
        return int(value)
    except ValueError:
        raise ValueError("--min-jars must be a whole number") from None


def build_facts(kind, platform_info, uname, driver, build_seconds, items, min_jars):
    return {
        "image": NAMES[kind], "kind": kind,
        "platform": f"{platform_info['os']}/{platform_info['arch']}",
        "variant": platform_info["variant"], "uname": uname, "size": platform_info["size"],
        "driver": driver, "build_seconds": build_seconds, "min_jars": min_jars, "items": items,
    }


def encode(facts):
    text = json.dumps(facts, separators=(",", ":"), sort_keys=True)
    if len(text.encode("utf-8")) > MAX_OUTPUT_BYTES:
        raise ValueError(f"the facts of {facts['image']} are larger than {MAX_OUTPUT_BYTES} bytes")
    return text


def docker(*args):
    result = subprocess.run(["docker", *args], capture_output=True, text=True,
                            timeout=DOCKER_TIMEOUT_SECONDS)
    if result.returncode != 0:
        raise RuntimeError(f"docker {' '.join(args[:2])} failed: {result.stderr.strip()}")
    return result.stdout


def collect(image, kind, packages_script):
    info = parse_inspect(docker("image", "inspect", "--format",
                                "{{.Os}}|{{.Architecture}}|{{.Variant}}|{{.Size}}", image))
    uname = docker("run", "--rm", "--network", "none", "--entrypoint", "uname", image, "-m").strip()
    driver = docker("info", "-f", "{{.Driver}}").strip()
    if kind == "core":
        out = docker("run", "--rm", "--network", "none", "--entrypoint", "find", image,
                     JAR_DIR, "-name", "*.jar", "-exec", "sha256sum", "{}", "+")
        items = parse_sha_lines(out, JAR_DIR)
    elif kind == "web":
        out = docker("run", "--rm", "--network", "none", "--entrypoint", "find", image,
                     WEB_ROOT, "-type", "f", "-exec", "sha256sum", "{}", "+")
        items = parse_sha_lines(out, WEB_ROOT)
    else:
        out = docker("run", "--rm", "--network", "none", "-v", f"{packages_script}:/check/packages.py:ro",
                     "--entrypoint", "python", image, "/check/packages.py")
        items = parse_packages(out)
    return info, uname, driver, items


def summary_block(facts):
    mib = facts["size"] / 1048576
    return (f"### {facts['image']} {facts['platform']}\n\n"
            f"- uname -m: {facts['uname']}\n- size: {mib:.0f} MiB\n- storage driver: {facts['driver']}\n"
            f"- build: {facts['build_seconds']} s\n- list entries: {len(facts['items'])}\n")


def self_test():
    jars = [f"lib-{n}.jar {n:064x}" for n in range(60)] + ["spring-boot-4.0.0.jar " + "a" * 64]
    wheels = ["torch==2.14.1 binary", "torchxrayvision==1.4.0 pure", "totalsegmentator==2.5.0 pure",
              "nnunetv2==2.6.0 pure", "numpy==2.2.0 binary"]
    info = {"os": "linux", "arch": "arm64", "variant": "", "size": 123456789}
    sha = "0" * 64
    big = {"image": "x", "items": ["a" * 100] * 10000}
    cases = [
        ("inspect output", parse_inspect("linux|arm64|v8|1234\n"),
         {"os": "linux", "arch": "arm64", "variant": "v8", "size": 1234}),
        ("inspect output without variant", parse_inspect("linux|amd64||5")["variant"], ""),
        ("jar lines are made relative and sorted",
         parse_sha_lines(f"{sha}  /app/BOOT-INF/lib/b.jar\n{sha}  /app/BOOT-INF/lib/a.jar\n", "/app/BOOT-INF/lib"),
         [f"a.jar {sha}", f"b.jar {sha}"]),
        ("file lines keep sub directories",
         parse_sha_lines(f"{sha}  /usr/share/nginx/html/assets/x.js\n\n", "/usr/share/nginx/html"),
         [f"assets/x.js {sha}"]),
        ("package names are canonical and sorted",
         parse_packages("Scikit_Image 0.25.0 binary\ntorch 2.14.1 binary\n"),
         ["scikit-image==0.25.0 binary", "torch==2.14.1 binary"]),
        ("a full jar list passes", check_floor("core", jars, 50), None),
        ("an empty jar list fails", check_floor("core", [], 50), "the list is empty"),
        ("a jar list below the floor fails", check_floor("core", jars[:10] + jars[-1:], 50),
         "11 jars, fewer than the floor of 50"),
        ("a jar list without spring-boot fails", check_floor("core", jars[:-1], 50),
         "no spring-boot-*.jar in the list"),
        ("the floor is a parameter", check_floor("core", jars[:10] + jars[-1:], 11), None),
        ("a web list with index.html passes", check_floor("web", [f"index.html {sha}", f"a.js {sha}"], 0), None),
        ("an empty web list fails", check_floor("web", [], 0), "the list is empty"),
        ("a web list without index.html fails", check_floor("web", [f"assets/index.html {sha}"], 0),
         "no index.html at the root"),
        ("a worker list with the key packages passes", check_floor("worker", wheels, 0), None),
        ("a worker list without nnunetv2 fails", check_floor("worker", wheels[:3] + wheels[4:], 0),
         "missing packages: nnunetv2"),
        ("an empty worker list fails", check_floor("worker", [], 0), "the list is empty"),
        ("an unknown kind fails", check_floor("jre", jars, 50), "unknown kind jre"),
        ("the facts name the image and platform",
         (lambda f: (f["image"], f["platform"]))(build_facts("core", info, "aarch64", "overlayfs", 90, jars, 50)),
         ("core-service", "linux/arm64")),
        ("the JSON is one line", "\n" in encode(build_facts("web", info, "aarch64", "overlayfs", 5, jars, 0)), False),
        ("a small output is accepted", len(encode(build_facts("web", info, "aarch64", "d", 5, jars, 0))) < 900000, True),
    ]
    try:
        encode(big)
        too_big = "accepted"
    except ValueError as e:
        too_big = str(e)
    cases.append(("an output above 900 kB is refused", too_big,
                  "the facts of x are larger than 900000 bytes"))

    def floor_error(kind, value):
        try:
            return resolve_min_jars(kind, value)
        except ValueError as e:
            return str(e)

    cases += [
        ("core needs a jar floor", floor_error("core", None), "--min-jars is required for the core kind"),
        ("core takes the floor it is given", floor_error("core", "63"), 63),
        ("a floor that is not a number is refused", floor_error("core", "many"), "--min-jars must be a whole number"),
        ("web needs no jar floor", floor_error("web", None), 0),
        ("worker needs no jar floor", floor_error("worker", None), 0),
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
    opts = {"--min-jars": None, "--packages-script": None, "--output-name": "facts"}
    args = argv[1:]
    while args:
        if len(args) < 2 or args[0] not in ("--image", "--kind", "--build-seconds", *opts):
            print(__doc__, file=sys.stderr)
            return 2
        opts[args[0]] = args[1]
        args = args[2:]
    if not all(k in opts for k in ("--image", "--kind", "--build-seconds")) or opts["--kind"] not in NAMES:
        print(__doc__, file=sys.stderr)
        return 2
    kind, image = opts["--kind"], opts["--image"]
    if kind == "worker" and not opts["--packages-script"]:
        print("::error::--packages-script is required for the worker kind", file=sys.stderr)
        return 2
    try:
        min_jars = resolve_min_jars(kind, opts["--min-jars"])
    except ValueError as e:
        print(f"::error::{e}", file=sys.stderr)
        return 2
    info, uname, driver, items = collect(image, kind, opts["--packages-script"])
    facts = build_facts(kind, info, uname, driver, int(opts["--build-seconds"]), items, min_jars)
    problem = check_floor(kind, items, facts["min_jars"])
    if problem:
        print(f"::error::{facts['image']} {facts['platform']}: {NAMES[kind]} list: {problem}")
        return 1
    text = encode(facts)
    print(text)
    for var, payload in (("GITHUB_OUTPUT", f"{opts['--output-name']}={text}\n"),
                         ("GITHUB_STEP_SUMMARY", summary_block(facts))):
        path = os.environ.get(var)
        if path:
            with open(path, "a", encoding="utf-8") as f:
                f.write(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
