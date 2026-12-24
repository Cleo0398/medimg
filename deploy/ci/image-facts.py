#!/usr/bin/env python3
"""Reads the facts of one built image and prints them as a single JSON line for the report job.

Usage: image-facts.py --image TAG --kind core|web|worker --build-seconds N
                      [--min-jars N, required for core] [--packages-script FILE] [--output-name NAME]
       image-facts.py --self-test

The facts are the platform and size from `docker image inspect`, `uname -m` run inside the image,
the content size (`du -skx /` run inside the image as root, which counts the same files the same
way whatever the storage driver, in KiB), the storage driver of the runner, the type and block
size of the file system that holds its Docker data (printed on stderr too, because `du` counts
allocated blocks) and a list that tells whether two builds are the same:
  core    name and sha256 of every jar under /app/BOOT-INF/lib
  web     path and sha256 of every file under /usr/share/nginx/html
  worker  name, version and wheel kind of every installed package, printed by --packages-script
          (run inside the image with the network off)
The script fails, naming the image, when a list is below its floor: an empty list would otherwise
compare equal to another empty list. The JSON goes to stdout and, when GITHUB_OUTPUT is set, to
`<output-name>=<json>` in that file (default name: facts); a summary block goes to
GITHUB_STEP_SUMMARY. Standard library only; every path comes from the arguments.
"""
import contextlib
import fnmatch
import io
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


def parse_du(text):
    """KiB from the output of `du -skx /`: exactly one '<kib><whitespace>/' line."""
    lines = [line for line in text.splitlines() if line.strip()]
    match = re.fullmatch(r"(\d+)\s+/", lines[0].strip()) if len(lines) == 1 else None
    if not match:
        raise ValueError("du printed no size for /")
    kib = int(match.group(1))
    if kib <= 0:
        raise ValueError("du printed an empty size for /")
    return kib


def parse_stat_fs(text):
    """'<type> <block size>' from `stat -f -c '%T %S'`."""
    words = text.split()
    if len(words) < 2 or not words[-1].isdigit():
        raise ValueError(f"no block size in '{text.strip()}'")
    return " ".join(words)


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


def build_facts(kind, platform_info, uname, driver, build_seconds, items, min_jars, content_kib,
                data_fs):
    return {
        "image": NAMES[kind], "kind": kind,
        "platform": f"{platform_info['os']}/{platform_info['arch']}",
        "variant": platform_info["variant"], "uname": uname, "size": platform_info["size"],
        "driver": driver, "build_seconds": build_seconds, "min_jars": min_jars, "items": items,
        "content_kib": content_kib, "data_fs": data_fs,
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
        raise RuntimeError(f"docker {' '.join(args)} failed: {result.stderr.strip()}")
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    return result.stdout


def measure_content(image):
    """Size in KiB of the files in the image, from `du -skx /` run as root with no network (a
    non-root user cannot read every folder and `du` would undercount). A failing run or output
    that is not one size line is an error that names the image."""
    out = docker("run", "--rm", "--user", "0", "--network", "none", "--entrypoint", "du",
                 image, "-skx", "/")
    try:
        return parse_du(out)
    except ValueError as e:
        raise ValueError(f"{image}: {e}") from None


def data_fs():
    """Type and block size of the file system that holds the runner's Docker data."""
    root = docker("info", "-f", "{{.DockerRootDir}}").strip()
    result = subprocess.run(["stat", "-f", "-c", "%T %S", root], capture_output=True, text=True,
                            timeout=DOCKER_TIMEOUT_SECONDS)
    if result.returncode != 0:
        raise RuntimeError(f"stat -f {root} failed: {result.stderr.strip()}")
    return parse_stat_fs(result.stdout)


def collect(image, kind, packages_script):
    info = parse_inspect(docker("image", "inspect", "--format",
                                "{{.Os}}|{{.Architecture}}|{{.Variant}}|{{.Size}}", image))
    uname = docker("run", "--rm", "--network", "none", "--entrypoint", "uname", image, "-m").strip()
    driver = docker("info", "-f", "{{.Driver}}").strip()
    content_kib = measure_content(image)
    fs_text = data_fs()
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
    return info, uname, driver, items, content_kib, fs_text


def summary_block(facts):
    mib = facts["size"] / 1048576
    content = facts["content_kib"] / 1024
    return (f"### {facts['image']} {facts['platform']}\n\n"
            f"- uname -m: {facts['uname']}\n- content: {content:.0f} MiB\n"
            f"- inspect size: {mib:.0f} MiB\n- storage driver: {facts['driver']}\n"
            f"- docker data: {facts['data_fs']}\n"
            f"- build: {facts['build_seconds']} s\n- list entries: {len(facts['items'])}\n")


def self_test():
    jars = [f"lib-{n}.jar {n:064x}" for n in range(60)] + ["spring-boot-4.0.0.jar " + "a" * 64]
    wheels = ["torch==2.14.1 binary", "torchxrayvision==1.4.0 pure", "totalsegmentator==2.5.0 pure",
              "nnunetv2==2.6.0 pure", "numpy==2.2.0 binary"]
    info = {"os": "linux", "arch": "arm64", "variant": "", "size": 123456789}
    sha = "0" * 64
    big = {"image": "x", "items": ["a" * 100] * 10000}
    disk = (2048, "ext2/ext3 4096")  # content KiB and the data file system

    def facts_for(kind, driver, seconds, items, floor):
        return build_facts(kind, info, "aarch64", driver, seconds, items, floor, *disk)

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
         (lambda f: (f["image"], f["platform"]))(facts_for("core", "overlayfs", 90, jars, 50)),
         ("core-service", "linux/arm64")),
        ("the JSON is one line", "\n" in encode(facts_for("web", "overlayfs", 5, jars, 0)), False),
        ("a small output is accepted",
         len(encode(facts_for("web", "d", 5, jars, 0))) < 900000, True),
    ]
    try:
        encode(big)
        too_big = "accepted"
    except ValueError as e:
        too_big = str(e)
    cases.append(("an output above 900 kB is refused", too_big,
                  "the facts of x are larger than 900000 bytes"))

    def measure_text(text):
        """parse_du() of the text, or the message of the error it raises."""
        try:
            return parse_du(text)
        except ValueError as e:
            return str(e)

    def parse_fs(text):
        try:
            return parse_stat_fs(text)
        except ValueError as e:
            return str(e)

    def measured(output=None, failure=None):
        """measure_content() with `docker` replaced by one that answers with `output` or fails."""
        calls = []

        def fake(*args):
            calls.append(args)
            if failure:
                raise RuntimeError(failure)
            return output

        real = globals()["docker"]
        globals()["docker"] = fake
        try:
            return measure_content("img:dev"), calls
        except (RuntimeError, ValueError) as e:
            return str(e), calls
        finally:
            globals()["docker"] = real

    def docker_exit(code):
        """The message of docker() when the command exits with `code`."""
        class Done:
            returncode = code
            stdout = ""
            stderr = "boom" if code else ""

        real = subprocess.run
        subprocess.run = lambda *a, **k: Done()
        try:
            return docker("run", "--rm", "--entrypoint", "du", "img:dev", "-skx", "/")
        except RuntimeError as e:
            return str(e)
        finally:
            subprocess.run = real

    class Done:
        def __init__(self, code=0, out="", err=""):
            self.returncode, self.stdout, self.stderr = code, out, err

    def run_main(collected, args=None):
        """(exit code, stdout, stderr) of main() with `collect` replaced by `collected`."""
        argv = ["image-facts.py", "--image", "img:dev", "--kind", "web", "--build-seconds", "5"]
        out, err = io.StringIO(), io.StringIO()
        real = globals()["collect"]
        globals()["collect"] = collected
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = main(args or argv)
        finally:
            globals()["collect"] = real
        return code, out.getvalue(), err.getvalue()

    def failing(error):
        def collected(*_):
            raise error
        return collected

    def collected_ok(*_):
        return (info, "aarch64", "overlay2", [f"index.html {sha}"], 2048, "ext2/ext3 4096")

    def stderr_of_docker(result):
        """(stdout returned by docker(), what it wrote to stderr) for a finished command."""
        err = io.StringIO()
        real = subprocess.run
        subprocess.run = lambda *a, **k: result
        try:
            with contextlib.redirect_stderr(err):
                return docker("run", "img:dev"), err.getvalue()
        finally:
            subprocess.run = real

    def stat_command():
        """The command data_fs() runs, and what it returns for a stat answer."""
        seen = []

        def fake_run(command, **_):
            seen.append(command)
            return Done(0, "ext2/ext3 4096\n")

        real_run, real_docker = subprocess.run, globals()["docker"]
        subprocess.run = fake_run
        globals()["docker"] = lambda *a: "/var/lib/docker\n"
        try:
            return data_fs(), seen
        finally:
            subprocess.run, globals()["docker"] = real_run, real_docker

    ok_run, ok_calls = measured("2048\t/\n")
    ok_main = run_main(collected_ok)
    stat_result, stat_seen = stat_command()
    quiet = stderr_of_docker(Done(0, "out\n", ""))
    noisy = stderr_of_docker(Done(0, "out\n", "local label stripped: +cpu\n"))
    text = summary_block(facts_for("web", "d", 5, jars, 0))
    cases += [
        ("du output is read in KiB", parse_du("123456\t/\n"), 123456),
        ("du output without a tab is read", parse_du("77 /\n"), 77),
        ("an empty du output fails", measure_text(""), "du printed no size for /"),
        ("du output with a read error fails", measure_text("du: cannot read directory '/root'\n"),
         "du printed no size for /"),
        ("du output for another path fails", measure_text("5\t/tmp\n"), "du printed no size for /"),
        ("two du lines fail", measure_text("5\t/\n6\t/\n"), "du printed no size for /"),
        ("a size of zero fails", measure_text("0\t/\n"), "du printed an empty size for /"),
        ("the image is measured as root, offline, with du", ok_run, 2048),
        ("the measuring run flags",
         ok_calls[0], ("run", "--rm", "--user", "0", "--network", "none", "--entrypoint", "du",
                       "img:dev", "-skx", "/")),
        ("an empty measuring output names the image",
         measured("")[0], "img:dev: du printed no size for /"),
        ("an unreadable measuring output names the image",
         measured("du: cannot read directory '/root': Permission denied\n")[0],
         "img:dev: du printed no size for /"),
        ("a failing measuring run is not caught", measured(failure="docker run --rm failed")[0],
         "docker run --rm failed"),
        ("a non-zero exit names the image", "img:dev" in docker_exit(1), True),
        ("a command that succeeds keeps its stdout", noisy[0], "out\n"),
        ("the stderr of a command that succeeds is passed on", noisy[1],
         "local label stripped: +cpu\n"),
        ("a command with an empty stderr prints nothing", quiet, ("out\n", "")),
        ("a failing measure is an error line and exit 1",
         run_main(failing(ValueError("img:dev: du printed no size for /")))[:2],
         (1, "::error::img:dev: du printed no size for /\n")),
        ("a failing docker run is an error line and exit 1",
         run_main(failing(RuntimeError("docker run --rm failed: boom")))[:2],
         (1, "::error::docker run --rm failed: boom\n")),
        ("a good run exits 0", ok_main[0], 0),
        ("the file system line names the platform, the type and the block size",
         ok_main[2], "linux/arm64: Docker data file system and block size: ext2/ext3 4096\n"),
        ("the facts line is the only stdout", ok_main[1].count("\n"), 1),
        ("the file system is read with stat -f and both the type and the block size",
         stat_seen, [["stat", "-f", "-c", "%T %S", "/var/lib/docker"]]),
        ("the file system is the type and the block size", stat_result, "ext2/ext3 4096"),
        ("a zero exit gives the output", docker_exit(0), ""),
        ("stat output gives the type and the block size", parse_fs("ext2/ext3 4096\n"),
         "ext2/ext3 4096"),
        ("stat output with a name of several words", parse_fs("btrfs 4096"), "btrfs 4096"),
        ("stat output that is not a size fails", parse_fs("ext4 many"),
         "no block size in 'ext4 many'"),
        ("empty stat output fails", parse_fs(""), "no block size in ''"),
        ("the facts hold the content size and the file system",
         (lambda f: (f["content_kib"], f["data_fs"]))(facts_for("web", "d", 5, jars, 0)),
         (2048, "ext2/ext3 4096")),
        ("the summary shows the content size in MiB and the file system",
         ("- content: 2 MiB" in text, "- docker data: ext2/ext3 4096" in text), (True, True)),
    ]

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
    try:
        info, uname, driver, items, content_kib, fs_text = collect(image, kind,
                                                                   opts["--packages-script"])
    except (RuntimeError, ValueError) as e:
        print(f"::error::{e}")
        return 1
    facts = build_facts(kind, info, uname, driver, int(opts["--build-seconds"]), items, min_jars,
                        content_kib, fs_text)
    print(f"{facts['platform']}: Docker data file system and block size: {fs_text}",
          file=sys.stderr)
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
