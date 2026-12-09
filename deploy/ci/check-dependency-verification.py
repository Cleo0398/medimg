#!/usr/bin/env python3
"""Fails when Gradle dependency verification is turned down, or its files are not well formed.

Usage: check-dependency-verification.py [--self-test]   (run from anywhere; standard library only)

Checks:
- no tracked file turns verification off or lenient, or runs Gradle in write mode (write mode accepts any
  bytes, so it is verification off); the regeneration program is the one place that may use write mode;
- backend/core-service/gradle/verification-metadata.xml: metadata checks on, signatures off, only the two
  trust rules for sources and javadoc jars, SHA-256 only, and enough components to be a real list;
- gradle-wrapper.properties: exactly one distributionSha256Sum of 64 hex characters.
"""

import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
METADATA = "backend/core-service/gradle/verification-metadata.xml"
WRAPPER = "backend/core-service/gradle/wrapper/gradle-wrapper.properties"
REGENERATOR = "backend/core-service/scripts/RegenerateVerificationMetadata.java"
SELF = "deploy/ci/check-dependency-verification.py"
REGENERATE_HINT = "use `java scripts/RegenerateVerificationMetadata.java` (from backend/core-service)"
# About half of the components in the list on the day it was generated (445): a nearly empty file fails.
COMPONENT_FLOOR = 220
NS = "{https://schema.gradle.org/dependency-verification}"

# Case-sensitive and exact. The write-mode patterns are the only ones the regeneration program may use.
TURN_DOWN = [
    (re.compile(r"--dependency-verification[= ]+(lenient|off)\b"), "turns dependency verification down"),
    (re.compile(r"(?<![\w-])-F[= ]?(lenient|off)\b"), "turns dependency verification down"),
    (re.compile(r"org\.gradle\.dependency\.verification"), "sets the dependency verification property"),
]
WRITE_MODE = [
    (re.compile(r"--write-verification-metadata"), "runs Gradle in write mode (verification off)"),
    (re.compile(r"(?<![\w-])-M ?(sha\d+|md5|pgp)\b"), "runs Gradle in write mode (verification off)"),
]
TRUSTS = {".*-javadoc[.]jar", ".*-sources[.]jar"}


def scan_text(path: str, text: str) -> list[str]:
    """Problems in one tracked file's text, as `path:line: message`."""
    if path == SELF:
        return []
    rules = [(p, m, "") for p, m in TURN_DOWN]
    if path != REGENERATOR:
        rules += [(p, m, f"; {REGENERATE_HINT}") for p, m in WRITE_MODE]
    return [f"{path}:{number}: {message}{hint}"
            for number, line in enumerate(text.splitlines(), 1)
            for pattern, message, hint in rules if pattern.search(line)]


def check_metadata(xml_text: str, floor: int = COMPONENT_FLOOR) -> list[str]:
    where, problems = METADATA, []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as error:
        return [f"{where}: not well formed XML ({error})"]

    config = root.find(f"{NS}configuration")
    if config is None:
        return [f"{where}: no <configuration> block"]
    flags = {key: config.findtext(f"{NS}{key}") for key in ("verify-metadata", "verify-signatures")}
    if flags["verify-metadata"] != "true":
        problems.append(f"{where}: verify-metadata must be true")
    if flags["verify-signatures"] != "false":
        problems.append(f"{where}: verify-signatures must be false")
    trusted = config.find(f"{NS}trusted-artifacts")
    trusts = [] if trusted is None else list(trusted)
    if {t.get("file") for t in trusts} != TRUSTS or len(trusts) != len(TRUSTS):
        problems.append(f"{where}: trusted-artifacts must hold exactly the sources and javadoc rules")
    for trust in trusts:
        if trust.get("regex") != "true" or {"group", "name", "version"} & set(trust.attrib):
            problems.append(f"{where}: a trust rule is wider or different than the file pattern")
    if config.find(f"{NS}trusted-keys") is not None or config.find(f"{NS}ignored-keys") is not None:
        problems.append(f"{where}: trusted or ignored keys are not allowed")
    components = root.findall(f"{NS}components/{NS}component")
    if len(components) < floor:
        problems.append(f"{where}: only {len(components)} components, at least {floor} expected")
    for component in components:
        name = f"{component.get('group')}:{component.get('name')}:{component.get('version')}"
        for artifact in component.findall(f"{NS}artifact"):
            kinds = {child.tag.removeprefix(NS) for child in artifact}
            if "sha256" not in kinds or kinds - {"sha256"}:
                problems.append(f"{where}: {name} {artifact.get('name')}: needs a sha256 and nothing else, "
                                f"found {sorted(kinds)}")
            for sha in artifact.findall(f"{NS}sha256"):
                # A server may send other bytes for a file than another one does (the plugin portal and
                # Maven Central, for plugin marker POMs): the regeneration records both as also-trust.
                hashes = [sha.get("value")] + [c.get("value") for c in sha if c.tag == f"{NS}also-trust"]
                strangers = {c.tag.removeprefix(NS) for c in sha} - {"also-trust"}
                if strangers or not all(re.fullmatch(r"[0-9a-f]{64}", h or "") for h in hashes):
                    problems.append(f"{where}: {name} {artifact.get('name')}: a sha256 needs 64 hex "
                                    "characters, and only also-trust sha256 values may sit inside it")
                if len(hashes) > 1 and not (component.get("name", "").endswith(".gradle.plugin")
                                            and artifact.get("name", "").endswith(".pom")):
                    problems.append(f"{where}: {name} {artifact.get('name')}: also-trust is only expected on "
                                    "plugin marker POMs; if another file really differs between servers, "
                                    "widen this rule on purpose")
    return problems


def check_wrapper(text: str) -> list[str]:
    sums = re.findall(r"^distributionSha256Sum=(.*?)\s*$", text, re.M)
    if len(sums) != 1 or not re.fullmatch(r"[0-9a-f]{64}", sums[0]):
        return [f"{WRAPPER}: needs exactly one distributionSha256Sum of 64 hex characters, "
                "which the regeneration program writes"]
    return []


def tracked_files() -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True).stdout
    return [name for name in out.decode("utf-8").split("\0") if name]


def check_repo() -> list[str]:
    problems = []
    for name in tracked_files():
        try:
            text = (ROOT / name).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        problems += scan_text(name, text)
    for name, check in ((METADATA, check_metadata), (WRAPPER, check_wrapper)):
        path = ROOT / name
        problems += check(path.read_text(encoding="utf-8")) if path.exists() else [f"{name}: missing"]
    return problems


GOOD_XML = """<?xml version="1.0" encoding="UTF-8"?>
<verification-metadata xmlns="https://schema.gradle.org/dependency-verification">
   <configuration>
      <verify-metadata>true</verify-metadata>
      <verify-signatures>false</verify-signatures>
      <trusted-artifacts>
         <trust file=".*-javadoc[.]jar" regex="true"/>
         <trust file=".*-sources[.]jar" regex="true"/>
      </trusted-artifacts>
   </configuration>
   <components>
      <component group="a" name="b" version="1">
         <artifact name="b-1.jar"><sha256 value="0000000000000000000000000000000000000000000000000000000000000000" origin="Generated by Gradle"/></artifact>
      </component>
      <component group="c" name="d" version="2">
         <artifact name="d-2.pom"><sha256 value="1111111111111111111111111111111111111111111111111111111111111111" origin="Generated by Gradle"/></artifact>
      </component>
   </components>
</verification-metadata>
"""


def self_test() -> int:
    failures = []

    def expect(name: str, problems: list[str], needle: str | None) -> None:
        ok = (not problems) if needle is None else any(needle in p for p in problems)
        if not ok:
            failures.append(f"{name}: got {problems}")
        print(("ok   " if ok else "FAIL ") + name)

    scan = scan_text
    # Text rules.
    expect("plain prose passes", scan("README.md", "Gradle verification metadata is checked."), None)
    for near_miss in ("python -m pytest -q", "gradle -Mx", "see -Fresh start", "dependency verification on"):
        expect(f"near miss passes: {near_miss}", scan("a.sh", near_miss), None)
    for bad in ("./gradlew --dependency-verification=lenient build", "./gradlew --dependency-verification off x",
                "./gradlew -F lenient build", "./gradlew -F off build"):
        expect(f"fails: {bad}", scan("ci.yml", bad), "turns dependency verification down")
    expect("fails: the property", scan("g.properties", "org.gradle.dependency.verification=off"), "property")
    for bad in ("./gradlew --write-verification-metadata sha256 help", "./gradlew -M sha256 help",
                "./gradlew -Msha256 help", "./gradlew -M pgp,sha256 help"):
        problems = scan("ci.yml", bad)
        expect(f"fails: {bad}", problems, "write mode")
        expect(f"names the program: {bad}", problems, "RegenerateVerificationMetadata.java")
    expect("hit prints file:line", scan("ci.yml", "x\n./gradlew -F off"), "ci.yml:2:")
    expect("the regeneration program may use write mode", scan(REGENERATOR, "--write-verification-metadata"), None)
    expect("the program may not turn it down", scan(REGENERATOR, "--dependency-verification=off"), "down")
    expect("this script is exempt", scan(SELF, "--write-verification-metadata -F off"), None)
    # The list.
    expect("good list passes", check_metadata(GOOD_XML, floor=2), None)
    other = "f" * 64
    also = GOOD_XML.replace('<sha256 value="0000000000000000000000000000000000000000000000000000000000000000" origin="Generated by Gradle"/>',
                            f'<sha256 value="{"0" * 64}"><also-trust value="{other}"/></sha256>')
    on_jar = GOOD_XML.replace('<sha256 value="' + "0" * 64 + '" origin="Generated by Gradle"/>',
                              f'<sha256 value="{"0" * 64}"><also-trust value="{other}"/></sha256>')
    expect("also-trust on a jar fails", check_metadata(on_jar, floor=2), "only expected on plugin marker POMs")
    marker = GOOD_XML.replace('name="d" version="2"', 'name="d.gradle.plugin" version="2"').replace(
        '<artifact name="d-2.pom"><sha256 value="' + "1" * 64 + '" origin="Generated by Gradle"/>',
        f'<artifact name="d.gradle.plugin-2.pom"><sha256 value="{"1" * 64}"><also-trust value="{other}"/></sha256>')
    expect("also-trust on a plugin marker pom passes", check_metadata(marker, floor=2), None)
    expect("also-trust on a marker jar fails", check_metadata(marker.replace("-2.pom", "-2.jar"), floor=2),
           "only expected on plugin marker POMs")
    expect("also-trust must be 64 hex", check_metadata(also.replace(other, "abc"), floor=2), "64 hex")
    expect("also-trust must not be an md5", check_metadata(also.replace("also-trust", "md5"), floor=2), "64 hex")
    expect("too few components fails", check_metadata(GOOD_XML, floor=3), "components")
    expect("broken XML fails", check_metadata("<a>", floor=0), "not well formed")
    for name, old, new, needle in (
        ("metadata checks off", "<verify-metadata>true", "<verify-metadata>false", "verify-metadata must be true"),
        ("signatures on", "<verify-signatures>false", "<verify-signatures>true", "verify-signatures must be false"),
        ("a trust rule removed", '         <trust file=".*-sources[.]jar" regex="true"/>\n', "", "exactly the sources"),
        ("a wider trust rule", '<trust file=".*-sources[.]jar" regex="true"/>',
         '<trust group="a" file=".*-sources[.]jar" regex="true"/>', "wider"),
        ("a sha1 next to the sha256", '<sha256 value="0000000000000000000000000000000000000000000000000000000000000000" origin="Generated by Gradle"/>',
         '<sha256 value="' + "0" * 64 + '"/><sha1 value="22"/>', "nothing else"),
        ("an artifact without sha256", '<sha256 value="1111111111111111111111111111111111111111111111111111111111111111" origin="Generated by Gradle"/>', "", "needs a sha256"),
    ):
        expect(name, check_metadata(GOOD_XML.replace(old, new), floor=2), needle)
    # The wrapper sum.
    sha = "a" * 64
    expect("wrapper sum passes", check_wrapper(f"x=1\ndistributionSha256Sum={sha}\ny=2\n"), None)
    expect("missing sum fails", check_wrapper("x=1\n"), "exactly one")
    expect("short sum fails", check_wrapper("distributionSha256Sum=abc\n"), "64 hex")
    expect("two sums fail", check_wrapper(f"distributionSha256Sum={sha}\ndistributionSha256Sum={sha}\n"), "exactly one")
    expect("upper case sum fails", check_wrapper(f"distributionSha256Sum={'A' * 64}\n"), "64 hex")
    print("self-test passed" if not failures else "self-test: " + "; ".join(failures))
    return 1 if failures else 0


def main(argv: list[str]) -> int:
    if argv[1:] == ["--self-test"]:
        return self_test()
    problems = check_repo()
    print("\n".join(problems) if problems else "dependency verification is on and its files are well formed")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
