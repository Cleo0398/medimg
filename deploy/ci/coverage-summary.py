#!/usr/bin/env python3
"""Prints the core-service coverage next to the coverage gate, for the CI job summary.

Usage: coverage-summary.py <jacocoTestReport.xml> <gate.properties>
       coverage-summary.py --self-test

The line goes to stdout and, when GITHUB_STEP_SUMMARY is set, is appended to that file. The
script always exits 0 on missing files, so it never hides the real build failure. Standard library only.
"""
import os
import sys
import xml.etree.ElementTree as ET

SAMPLE_REPORT = """<?xml version="1.0" encoding="UTF-8"?>
<report name="core-service"><package name="a"><counter type="LINE" missed="1" covered="2"/></package>
<counter type="INSTRUCTION" missed="773" covered="22398"/><counter type="BRANCH" missed="193" covered="1255"/>
<counter type="LINE" missed="138" covered="3615"/><counter type="METHOD" missed="31" covered="1128"/></report>"""


def counters(xml_text):
    """The report-level (direct children of <report>) covered and total of LINE and BRANCH."""
    root = ET.fromstring(xml_text)
    found = {}
    for c in root.findall("counter"):
        if c.get("type") in ("LINE", "BRANCH"):
            covered = int(c.get("covered"))
            found[c.get("type")] = (covered, covered + int(c.get("missed")))
    return found


def percent(covered, total):
    """Rounded to one decimal, but a whole number is shown only when it is really reached:
    89.97 % prints as 89.9 %, never as 90.0 %, so a red run cannot look like it met a gate of 90."""
    if total == 0:
        return 0.0
    tenths = (covered * 2000 // total + 1) // 2  # nearest tenth of a percent, half up
    if tenths % 10 == 0 and covered * 1000 < tenths * total:
        tenths -= 1
    return tenths / 10


def gate_text(properties_text):
    """'90 % / 80 %' from the LINE=0.90 and BRANCH=0.80 lines."""
    values = {}
    for line in properties_text.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = float(value)
    return " / ".join(f"{round(values[k] * 100):g} %" for k in ("LINE", "BRANCH"))


def summary(report_text, gate_properties_text):
    """report_text or gate_properties_text is None when that file does not exist."""
    if report_text is None:
        return "Coverage report not produced (the build failed before the report)"
    c = counters(report_text)
    (lc, lt), (bc, bt) = c["LINE"], c["BRANCH"]
    line = (f"Coverage: lines {percent(lc, lt):.1f} % ({lc}/{lt}), "
            f"branches {percent(bc, bt):.1f} % ({bc}/{bt}); ")
    if gate_properties_text is None:
        return line + "gate not evaluated"
    return line + f"gate {gate_text(gate_properties_text)}"


def read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except FileNotFoundError:
        return None


def self_test():
    gate = "LINE=0.90\nBRANCH=0.80"
    expected = "Coverage: lines 96.3 % (3615/3753), branches 86.7 % (1255/1448); gate 90 % / 80 %"
    cases = [
        ("both files", summary(SAMPLE_REPORT, gate), expected),
        ("gate file missing", summary(SAMPLE_REPORT, None),
         "Coverage: lines 96.3 % (3615/3753), branches 86.7 % (1255/1448); gate not evaluated"),
        ("report missing", summary(None, gate),
         "Coverage report not produced (the build failed before the report)"),
        ("both missing", summary(None, None),
         "Coverage report not produced (the build failed before the report)"),
        ("never shows an unreached whole number", f"{percent(8997, 10000):.1f}", "89.9"),
        ("rounds to nearest", f"{percent(1255, 1448):.1f}", "86.7"),
        ("100 only when complete", f"{percent(9996, 10000):.1f}", "99.9"),
        ("exact", f"{percent(9, 10):.1f}", "90.0"),
        ("no lines", f"{percent(0, 0):.1f}", "0.0"),
        ("package counters ignored", f"{counters(SAMPLE_REPORT)['LINE']}", "(3615, 3753)"),
        ("other gate values", gate_text("LINE=0.99\nBRANCH=0.95"), "99 % / 95 %"),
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
    if len(argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    text = summary(read(argv[1]), read(argv[2]))
    print(text)
    out = os.environ.get("GITHUB_STEP_SUMMARY")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(text + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
