#!/usr/bin/env python3
"""Proves that Gradle dependency verification really stops a build.

Usage (from backend/core-service): verification-red-test.py [--source-dir .] --work-dir <dir>
Standard library only. Run it after a green build, so the Gradle cache holds every file and the cases run
--offline. For each case it copies the build files to <work-dir>/<case>/, damages the copy only, runs
`gradlew warmDependencies --offline`, and requires a failure that names `Dependency verification failed` and
spring-core. The build usually stops before that task, while it resolves the plugin classpath, because the
Spring Boot plugin pulls in spring-core too. A case that builds green means verification is off, and the
script exits 1. The committed verification file is never written.
"""

import argparse
import re
import shutil
import subprocess
import sys
from pathlib import Path

METADATA = Path("gradle/verification-metadata.xml")
COMPONENT = re.compile(
    r'[ \t]*<component group="org\.springframework" name="spring-core" version="[^"]+">.*?</component>\r?\n',
    re.S)
JAR_SHA = re.compile(r'(<artifact name="spring-core-[^"]+\.jar">\s*<sha256 value=")[0-9a-f]{64}(")')
FILES = ("settings.gradle.kts", "build.gradle.kts", "gradle.properties", "gradlew", "gradlew.bat")
TIMEOUT_SECONDS = 300


def damage(case: str, xml: str) -> str:
    """The verification file with one defect; fails loudly when the defect could not be applied."""
    if not COMPONENT.search(xml):
        raise SystemExit("no org.springframework:spring-core component in the verification file; "
                         "pick another component in verification-red-test.py")
    if case == "missing-entry":
        changed = COMPONENT.sub("", xml, count=1)
    else:
        block = COMPONENT.search(xml).group(0)
        damaged = JAR_SHA.sub(r"\g<1>" + "0" * 64 + r"\g<2>", block, count=1)
        changed = xml.replace(block, damaged, 1)
    if changed == xml:
        raise SystemExit(f"{case}: the defect changed nothing in the copy")
    return changed


def run_gradle(work: Path) -> tuple[int, str]:
    windows = sys.platform.startswith("win")
    command = ["cmd", "/c", str((work / "gradlew.bat").resolve())] if windows else ["sh", str(work / "gradlew")]
    command += ["--offline", "--no-daemon", "--console=plain", "-Dorg.gradle.jvmargs=-Xmx512m", "warmDependencies"]
    try:
        done = subprocess.run(command, cwd=work, capture_output=True, text=True, timeout=TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        return 124, f"timed out after {TIMEOUT_SECONDS} s"
    return done.returncode, done.stdout + done.stderr


def run_case(case: str, source: Path, work_dir: Path) -> str | None:
    """None when the build failed as expected, otherwise a message."""
    work = work_dir / case
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    for name in FILES:
        if (source / name).exists():
            shutil.copy2(source / name, work / name)
    shutil.copytree(source / "gradle", work / "gradle")
    original = (work / METADATA).read_text(encoding="utf-8", newline="")
    (work / METADATA).write_text(damage(case, original), encoding="utf-8", newline="")
    code, output = run_gradle(work)
    tail = "\n".join(output.splitlines()[-30:])
    if code == 0:
        return f"{case}: the build went green, so verification is not stopping anything\n{tail}"
    if "Dependency verification failed" not in output or "spring-core" not in output:
        return f"{case}: failed, but not with a verification error naming spring-core\n{tail}"
    first = next(line for line in output.splitlines() if "Dependency verification failed" in line)
    print(f"{case}: failed as expected ({first.strip()[:100]})")
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source-dir", type=Path, default=Path("."))
    parser.add_argument("--work-dir", type=Path, required=True)
    args = parser.parse_args()
    messages = [m for case in ("wrong-checksum", "missing-entry")
                if (m := run_case(case, args.source_dir, args.work_dir))]
    print("\n".join(messages))
    return 1 if messages else 0


if __name__ == "__main__":
    sys.exit(main())
