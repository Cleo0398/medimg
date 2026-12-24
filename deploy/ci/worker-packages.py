#!/usr/bin/env python3
"""Lists the installed Python distributions of an image with the kind of wheel each came from.

Usage: worker-packages.py
       worker-packages.py --self-test

Runs inside the image with the image's own Python (standard library only) and prints one line per
distribution, sorted by canonical name:

    <name> <version> <kind>

The kind comes from the Tag lines of the installed WHEEL file:
  binary   a manylinux or musllinux tag, or a bare linux tag with the none ABI: a prebuilt wheel
  pure     a none-any tag: pure Python
  local    a bare linux_* tag with an interpreter ABI (cp312-cp312, cp312-abi3): built from
           source in this image
  unknown  no WHEEL file, or a tag of none of the kinds above
A local version label such as +cpu is cut from the version and reported on stderr, so it shows in
the log and never counts as a difference between two images. The script exits 1, naming each
package, when any package is local or unknown.
"""

import importlib.util
import re
import sys
from importlib import metadata
from pathlib import Path


def canonical(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def split_local(version):
    """('2.14.1', '+cpu') for '2.14.1+cpu'; the label is empty when there is none."""
    base, plus, label = version.partition("+")
    return base, plus + label


def tag_kind(tag):
    """The kind of one 'python-abi-platform' tag; the platform may hold several dotted names.

    A bare linux platform is a build from source, except with the none ABI: such a wheel holds
    prebuilt libraries that no interpreter ABI ties it to, and an image without a compiler cannot
    have built it. The PyTorch CPU index ships torchvision this way: a manylinux file name,
    py3-none-linux_<arch> inside."""
    parts = tag.strip().split("-")
    platforms = parts[-1].split(".")
    if any(p.startswith(("manylinux", "musllinux")) for p in platforms):
        return "binary"
    if all(p == "any" for p in platforms):
        return "pure"
    if any(p.startswith("linux_") for p in platforms):
        return "binary" if len(parts) >= 3 and parts[-2] == "none" else "local"
    return "unknown"


def wheel_kind(text):
    """binary, pure, local or unknown from the Tag lines of a WHEEL file (None: no file)."""
    kinds = set()
    for line in (text or "").splitlines():
        key, _, value = line.partition(":")
        if key.strip() == "Tag" and value.strip():
            kinds.add(tag_kind(value))
    for kind in ("binary", "pure", "local"):
        if kind in kinds:
            return kind
    return "unknown"


def build_report(entries):
    """(lines, stripped labels, problems) for (name, version, WHEEL text) entries."""
    found = {}
    labels = []
    problems = []
    for name, version, wheel_text in entries:
        key = canonical(name)
        base, label = split_local(version)
        if (key, base) in found:
            continue
        kind = wheel_kind(wheel_text)
        found[(key, base)] = kind
        if label:
            labels.append(f"{key} {base} {label}")
        if kind == "local":
            problems.append(f"{key} {base}: built from source (local)")
        elif kind == "unknown":
            problems.append(f"{key} {base}: no usable WHEEL file (unknown)")
    lines = [f"{key} {base} {kind}" for (key, base), kind in sorted(found.items())]
    return lines, sorted(labels), sorted(problems)


def exit_code(problems):
    return 1 if problems else 0


def self_test():
    wheel_many = (
        "Wheel-Version: 1.0\nRoot-Is-Purelib: false\n"
        "Tag: cp312-cp312-manylinux_2_17_aarch64\n"
        "Tag: cp312-cp312-manylinux2014_aarch64\n"
    )
    wheel_musl = "Wheel-Version: 1.0\nTag: cp312-cp312-musllinux_1_2_x86_64\n"
    wheel_pure = "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    wheel_dotted = "Tag: py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64\n"
    wheel_bare = "Wheel-Version: 1.0\nTag: cp312-cp312-linux_aarch64\n"
    wheel_bare_x86 = "Tag: cp312-cp312-linux_x86_64\n"
    wheel_mac = "Tag: cp312-cp312-macosx_11_0_arm64\n"
    wheel_empty = "Wheel-Version: 1.0\nGenerator: setuptools\n"
    fixtures = [
        ("torch", "2.14.1+cpu", wheel_many),
        ("Scikit_Image", "0.25.0", wheel_many),
        ("typing.extensions", "4.15.0", wheel_pure),
        ("numpy", "2.2.0", wheel_musl),
    ]
    lines, labels, problems = build_report(fixtures)
    cases = [
        ("a manylinux tag is binary", wheel_kind(wheel_many), "binary"),
        ("a musllinux tag is binary", wheel_kind(wheel_musl), "binary"),
        ("a dotted platform tag with manylinux is binary", wheel_kind(wheel_dotted), "binary"),
        ("py3-none-any is pure", wheel_kind(wheel_pure), "pure"),
        (
            "tag py3-none-manylinux_2_28_x86_64 is binary",
            wheel_kind("Tag: py3-none-manylinux_2_28_x86_64\n"),
            "binary",
        ),
        (
            "tag py3-none-manylinux_2_28_aarch64 is binary",
            wheel_kind("Tag: py3-none-manylinux_2_28_aarch64\n"),
            "binary",
        ),
        (
            "tag cp311-abi3-manylinux_2_28_x86_64 is binary",
            wheel_kind("Tag: cp311-abi3-manylinux_2_28_x86_64\n"),
            "binary",
        ),
        (
            "tag cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64 is binary",
            wheel_kind("Tag: cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64\n"),
            "binary",
        ),
        ("tag py3-none-any is pure", wheel_kind("Tag: py3-none-any\n"), "pure"),
        (
            "tag py3-none-linux_x86_64 is binary",
            wheel_kind("Tag: py3-none-linux_x86_64\n"),
            "binary",
        ),
        (
            "tag py3-none-linux_aarch64 is binary",
            wheel_kind("Tag: py3-none-linux_aarch64\n"),
            "binary",
        ),
        (
            "tag cp312-abi3-linux_aarch64 is local",
            wheel_kind("Tag: cp312-abi3-linux_aarch64\n"),
            "local",
        ),
        ("a bare linux_aarch64 tag is local", wheel_kind(wheel_bare), "local"),
        ("a bare linux_x86_64 tag is local", wheel_kind(wheel_bare_x86), "local"),
        ("a tag of another platform is unknown", wheel_kind(wheel_mac), "unknown"),
        ("a WHEEL file without tags is unknown", wheel_kind(wheel_empty), "unknown"),
        ("a missing WHEEL file is unknown", wheel_kind(None), "unknown"),
        (
            "a binary tag wins over a bare linux tag",
            wheel_kind(wheel_bare + "Tag: cp312-cp312-manylinux_2_28_aarch64\n"),
            "binary",
        ),
        ("names are canonical", canonical("Typing.Extensions__X"), "typing-extensions-x"),
        ("a local label is split off", split_local("2.14.1+cpu"), ("2.14.1", "+cpu")),
        ("a version without a label stays whole", split_local("0.25.0"), ("0.25.0", "")),
        (
            "the output is sorted by canonical name",
            [line.split()[0] for line in lines],
            ["numpy", "scikit-image", "torch", "typing-extensions"],
        ),
        ("2.14.1+cpu prints as 2.14.1", lines[2], "torch 2.14.1 binary"),
        ("the stripped label is reported", labels, ["torch 2.14.1 +cpu"]),
        ("good wheels give no problems", problems, []),
        (
            "the same distribution twice is listed once",
            build_report([("numpy", "2.2.0", wheel_musl), ("NumPy", "2.2.0", wheel_musl)])[0],
            ["numpy 2.2.0 binary"],
        ),
        (
            "a source build is reported with its name",
            build_report([("blosc2", "3.0.0", wheel_bare), ("numpy", "2.2.0", wheel_musl)])[2],
            ["blosc2 3.0.0: built from source (local)"],
        ),
        (
            "a package without a WHEEL file is reported with its name",
            build_report([("legacy", "1.0", None)])[2],
            ["legacy 1.0: no usable WHEEL file (unknown)"],
        ),
        (
            "the order of the input does not change the output",
            build_report(list(reversed(fixtures)))[0],
            lines,
        ),
        ("the exit code is 1 on a problem", exit_code(["x 1 local"]), 1),
        ("the exit code is 0 without a problem", exit_code([]), 0),
    ]
    here = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location("image_facts", here / "image-facts.py")
    facts = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(facts)
    text = "\n".join(lines) + "\n"
    expected = [f"{canonical(n)}=={split_local(v)[0]} {wheel_kind(w)}" for n, v, w in fixtures]
    cases.append(
        (
            "parse_packages reads the output back unchanged",
            facts.parse_packages(text),
            sorted(expected),
        )
    )
    cases.append(("the output has no local label", "+" in text, False))
    failed = 0
    for name, got, want in cases:
        ok = got == want
        failed += not ok
        print(
            ("ok   " if ok else "FAIL ") + name + ("" if ok else f"\n  got:  {got}\n  want: {want}")
        )
    print(f"self-test: {len(cases) - failed} ok" if not failed else f"self-test: {failed} failed")
    return 1 if failed else 0


def main(argv):
    if argv[1:] == ["--self-test"]:
        return self_test()
    if len(argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    entries = []
    for dist in metadata.distributions():
        name = dist.metadata.get("Name")
        if name:
            entries.append((name, dist.version, dist.read_text("WHEEL")))
        else:
            entries.append(("unnamed", "0", None))
    lines, labels, problems = build_report(entries)
    print("\n".join(lines))
    for label in labels:
        print(f"local label stripped: {label}", file=sys.stderr)
    for problem in problems:
        print(f"::error::{problem}", file=sys.stderr)
    return exit_code(problems)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
