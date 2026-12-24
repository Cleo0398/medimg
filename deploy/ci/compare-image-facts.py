#!/usr/bin/env python3
"""Checks the results of the image jobs and compares the facts of each image across platforms.

Usage: compare-image-facts.py --check-results --needs-file FILE
       compare-image-facts.py --compare --needs-file FILE
       compare-image-facts.py --self-test

Both modes read the `needs` context of the report job (toJSON(needs)) from FILE, because the
facts of every image together can be larger than one environment variable may be. --check-results
also reads IMAGES_REQUIRED.

--check-results: every needed job must have succeeded. When IMAGES_REQUIRED is "true" (pushes to
  dev and main, and the manual run of the image builds) a skipped job fails too, because it would
  mean that no arm64 proof ran. Elsewhere a skipped job passes. A failed or cancelled job fails
  everywhere. Every job that does not pass is named.
--compare: reads the facts of every job output named `*facts` (written by image-facts.py) and
  checks, per image, that both linux/amd64 and linux/arm64 are present, that `uname -m` matches
  the platform, that each list meets its floor and that the two lists are equal (a unified diff is
  printed otherwise, and a worker package that is compiled on one platform and pure Python on
  the other is named). The size is the content size, the output of `du -skx /` run inside the
  image, which counts the same files the same way whatever the storage driver; a facts object
  without it is an error. For the ai-worker a gap above 15 % between the platforms warns. The
  size from `docker image inspect` stays in the table and reads "not comparable" when the two
  runners use different storage drivers. Build time only warns. The table goes to stdout and to
  GITHUB_STEP_SUMMARY. Exits 1 on any error. Standard library only.
"""
import difflib
import importlib.util
import json
import os
import sys
import tempfile

PLATFORMS = ("linux/amd64", "linux/arm64")
UNAME = {"linux/amd64": "x86_64", "linux/arm64": "aarch64"}
BUDGET_SECONDS = {"core": 600, "web": 300, "worker": 1800}
SIZE_WARN_RATIO = 0.15
MAX_DIFF_LINES = 80
# The images each kind of job must report once it has succeeded, by job name prefix. A succeeded
# job whose facts are missing would otherwise leave its image out of the comparison unnoticed.
EXPECTED_IMAGES = {"light-images-": ("core-service", "web"), "ai-image-": ("ai-worker",)}


def load_image_facts():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "image-facts.py")
    spec = importlib.util.spec_from_file_location("image_facts", path)
    sys.dont_write_bytecode = True
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read_needs(path):
    """The needs context (a JSON object of jobs) from a file."""
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        raise ValueError(f"cannot read {path}") from None
    try:
        needs = json.loads(text)
    except ValueError:
        needs = None
    if not isinstance(needs, dict):
        raise ValueError(f"{path} does not hold the needs context as JSON")
    return needs


def results_problems(needs, required):
    """One line for each needed job whose result does not pass."""
    if not needs:
        return ["no image job result to check"]
    allowed = {"success"} if required else {"success", "skipped"}
    return [f"{name}: {job.get('result')}" + (" (a skipped job is a failure here)" if job.get("result") == "skipped" else "")
            for name, job in sorted(needs.items()) if job.get("result") not in allowed]


def job_facts(job):
    """The facts objects in the outputs of one job (every output named *facts)."""
    return [json.loads(value) for key, value in (job.get("outputs") or {}).items()
            if key.endswith("facts") and value]


def facts_of(needs):
    """The facts objects of every job output named *facts."""
    return [fact for job in needs.values() for fact in job_facts(job)]


def missing_facts(needs):
    """One error line for each image that a succeeded job must report and did not."""
    errors = []
    for name, job in sorted(needs.items()):
        if job.get("result") != "success":
            continue
        for prefix, images in EXPECTED_IMAGES.items():
            if name.startswith(prefix):
                reported = {fact["image"] for fact in job_facts(job)}
                errors += [f"::error::{name} succeeded but reported no facts for {image}"
                           for image in images if image not in reported]
    return errors


def kind_clashes(amd_items, arm_items):
    """One line for each package whose name and version are on both platforms with a different
    wheel kind (compiled on one, pure Python on the other)."""
    def kinds(items):
        return dict(item.rsplit(" ", 1) for item in items)

    amd, arm = kinds(amd_items), kinds(arm_items)
    return [f"{package} is {amd[package]} on {PLATFORMS[0]} and {arm[package]} on {PLATFORMS[1]}"
            for package in sorted(amd.keys() & arm.keys()) if amd[package] != arm[package]]


def compare(facts, image_facts):
    """(table and messages, error count)."""
    by_image = {}
    for f in facts:
        by_image.setdefault(f["image"], {})[f["platform"]] = f
    rows = ["| Image | Platform | Build (s) | Budget (s) | Size (MiB) | Inspect (MiB) | uname -m "
            "| Lists equal | Driver |",
            "|---|---|---|---|---|---|---|---|---|"]
    messages, errors = [], 0

    def error(text):
        nonlocal errors
        errors += 1
        messages.append(f"::error::{text}")

    for image in sorted(by_image):
        got = by_image[image]
        for p in PLATFORMS:
            if p not in got:
                error(f"{image}: no {p} facts, so the image was not proven on that platform")
        if any(p not in got for p in PLATFORMS):
            continue
        floors_ok = True
        for p in PLATFORMS:
            f = got[p]
            if f["uname"] != UNAME[p]:
                error(f"{image} {p}: uname -m is {f['uname']}, expected {UNAME[p]}")
            problem = image_facts.check_floor(f["kind"], f["items"], f["min_jars"])
            if problem:
                floors_ok = False
                error(f"{image} {p}: {f['kind']} list: {problem}")
        if got[PLATFORMS[0]]["min_jars"] != got[PLATFORMS[1]]["min_jars"]:
            error(f"{image}: min_jars is {got[PLATFORMS[0]]['min_jars']} on {PLATFORMS[0]} "
                  f"and {got[PLATFORMS[1]]['min_jars']} on {PLATFORMS[1]}")
        equal = "not checked"
        if floors_ok:
            a, b = (got[p]["items"] for p in PLATFORMS)
            equal = "yes" if a == b else "NO"
            if a != b:
                diff = list(difflib.unified_diff(a, b, "linux/amd64", "linux/arm64", lineterm="", n=0))
                error(f"{image}: the lists differ between linux/amd64 and linux/arm64")
                if got[PLATFORMS[0]]["kind"] == "worker":
                    for clash in kind_clashes(a, b):
                        error(f"{image}: {clash}")
                messages.extend(diff[:MAX_DIFF_LINES])
                if len(diff) > MAX_DIFF_LINES:
                    messages.append(f"... {len(diff) - MAX_DIFF_LINES} more diff lines")
        arm, amd = got["linux/arm64"], got["linux/amd64"]
        same_driver = arm["driver"] == amd["driver"]
        sized = True
        for p in PLATFORMS:
            content = got[p].get("content_kib")
            if not isinstance(content, int) or content <= 0:
                sized = False
                error(f"{image} {p}: no content size in the facts")
        if sized and arm["kind"] == "worker":
            gap = abs(arm["content_kib"] - amd["content_kib"]) / max(arm["content_kib"],
                                                                     amd["content_kib"])
            if gap > SIZE_WARN_RATIO:
                messages.append(f"::warning::{image}: the sizes differ by {gap:.0%}, "
                                f"above {SIZE_WARN_RATIO:.0%}")
        if not same_driver:
            messages.append(f"::notice::{image}: the runners use different storage drivers "
                            f"({amd['driver']}, {arm['driver']}), so the inspect sizes are not "
                            "comparable")
        if amd.get("data_fs") != arm.get("data_fs"):
            messages.append(f"::notice::{image}: the Docker data is on {amd.get('data_fs')} "
                            f"({PLATFORMS[0]}) and {arm.get('data_fs')} ({PLATFORMS[1]}), so the "
                            "block counts may differ")
        budget = BUDGET_SECONDS[arm["kind"]]
        over = arm["build_seconds"] > budget
        if over:
            messages.append(f"::warning::{image} linux/arm64: the build took {arm['build_seconds']} s, "
                            f"over the budget of {budget} s")
        for p in PLATFORMS:
            f = got[p]
            budget_cell = f"{budget}" if p == "linux/arm64" else "-"
            time_cell = f"{f['build_seconds']}" + (" (over budget)" if over and p == "linux/arm64" else "")
            content = f.get("content_kib")
            size_cell = f"{content / 1024:.0f}" if isinstance(content, int) and content > 0 else "-"
            inspect_cell = f"{f['size'] / 1048576:.0f}"
            if not same_driver:
                inspect_cell += " (not comparable)"
            rows.append(f"| {image} | {p} | {time_cell} | {budget_cell} | {size_cell} | "
                        f"{inspect_cell} | {f['uname']} | {equal} | {f['driver']} |")
    if not by_image:
        error("no image facts to compare")
    return "\n".join(rows + messages), errors


def compare_needs(needs, image_facts):
    """compare() over the facts of every job, plus an error for each image a succeeded job left out."""
    report, errors = compare(facts_of(needs), image_facts)
    missing = missing_facts(needs)
    return "\n".join([report, *missing]), errors + len(missing)


def self_test():
    sha = "0" * 64
    jars = [f"lib-{n}.jar {n:064x}" for n in range(60)] + ["spring-boot-4.0.0.jar " + "a" * 64]

    def fact(image, kind, platform, items, **kw):
        base = {"image": image, "kind": kind, "platform": platform, "variant": "",
                "uname": "x86_64" if platform == "linux/amd64" else "aarch64", "size": 100_000_000,
                "driver": "overlayfs", "build_seconds": 100, "min_jars": 50, "items": items,
                "content_kib": 100_000, "data_fs": "ext2/ext3 4096"}
        base.update(kw)
        return base

    def needs(*facts_list, results=None):
        out = {}
        for i, fl in enumerate(facts_list):
            out[f"job{i}"] = {"result": (results or {}).get(f"job{i}", "success"),
                              "outputs": {"core-facts": json.dumps(fl)}}
        return out

    web = [f"index.html {sha}", f"assets/a.js {sha}"]
    workers = ["torch==2.14.1 binary", "torchxrayvision==1.4.0 pure", "totalsegmentator==2.5.0 pure",
               "nnunetv2==2.6.0 pure"]
    imf = load_image_facts()

    def run(*facts):
        return compare(list(facts), imf)

    good = run(fact("core-service", "core", "linux/amd64", jars), fact("core-service", "core", "linux/arm64", jars),
               fact("web", "web", "linux/amd64", web), fact("web", "web", "linux/arm64", web))
    empty = run(fact("core-service", "core", "linux/amd64", []), fact("core-service", "core", "linux/arm64", []))
    one_empty = run(fact("web", "web", "linux/amd64", web), fact("web", "web", "linux/arm64", []))
    other_jar = jars[:-2] + ["lib-x.jar " + "f" * 64, jars[-1]]
    differ = run(fact("core-service", "core", "linux/amd64", jars), fact("core-service", "core", "linux/arm64", other_jar))
    no_arm = run(fact("web", "web", "linux/amd64", web))
    bad_uname = run(fact("web", "web", "linux/amd64", web), fact("web", "web", "linux/arm64", web, uname="x86_64"))
    big = run(fact("ai-worker", "worker", "linux/amd64", workers),
              fact("ai-worker", "worker", "linux/arm64", workers, content_kib=120_000))
    same_big = run(fact("ai-worker", "worker", "linux/amd64", workers),
                   fact("ai-worker", "worker", "linux/arm64", workers, content_kib=110_000))
    other_driver = run(fact("ai-worker", "worker", "linux/amd64", workers, driver="overlayfs"),
                       fact("ai-worker", "worker", "linux/arm64", workers, size=300_000_000, driver="overlayfs-snapshotter"))
    big_other_driver = run(fact("ai-worker", "worker", "linux/amd64", workers, driver="overlayfs"),
                           fact("ai-worker", "worker", "linux/arm64", workers, content_kib=120_000,
                                size=300_000_000, driver="overlayfs-snapshotter"))
    big_inspect = run(fact("ai-worker", "worker", "linux/amd64", workers),
                      fact("ai-worker", "worker", "linux/arm64", workers, size=300_000_000))
    light_big = run(fact("web", "web", "linux/amd64", web),
                    fact("web", "web", "linux/arm64", web, content_kib=200_000))
    no_content = run(fact("ai-worker", "worker", "linux/amd64", workers),
                     {k: v for k, v in fact("ai-worker", "worker", "linux/arm64", workers).items()
                      if k != "content_kib"})
    zero_content = run(fact("ai-worker", "worker", "linux/amd64", workers),
                       fact("ai-worker", "worker", "linux/arm64", workers, content_kib=0))
    other_fs = run(fact("web", "web", "linux/amd64", web),
                   fact("web", "web", "linux/arm64", web, data_fs="xfs 4096"))
    slow = run(fact("web", "web", "linux/amd64", web), fact("web", "web", "linux/arm64", web, build_seconds=400))
    def light_needs(arm_result="success", arm_outputs=None):
        def pair(platform):
            return {"core-facts": json.dumps(fact("core-service", "core", platform, jars)),
                    "web-facts": json.dumps(fact("web", "web", platform, web))}
        return {"light-images-amd64": {"result": "success", "outputs": pair("linux/amd64")},
                "light-images-arm64": {"result": arm_result,
                                       "outputs": pair("linux/arm64") if arm_outputs is None else arm_outputs}}

    only_core = {job: {"result": "success", "outputs": {"core-facts": v["outputs"]["core-facts"]}}
                 for job, v in light_needs().items()}

    def ai_needs(arm_outputs=None, arm_result="success", amd_items=workers, arm_items=workers):
        def out(platform, items):
            return {"worker-facts": json.dumps(fact("ai-worker", "worker", platform, items))}

        return {"ai-image-amd64": {"result": "success", "outputs": out("linux/amd64", amd_items)},
                "ai-image-arm64": {"result": arm_result,
                                   "outputs": out("linux/arm64", arm_items)
                                   if arm_outputs is None else arm_outputs}}

    light_arm_core = light_needs()
    light_arm_core["light-images-arm64"]["outputs"] = {
        "core-facts": light_arm_core["light-images-arm64"]["outputs"]["core-facts"]}
    light_one_platform = compare_needs(light_arm_core, imf)
    ai_no_facts = compare_needs(ai_needs(arm_outputs={}), imf)
    ai_only = {"light-images-amd64": {"result": "skipped"},
               "light-images-arm64": {"result": "skipped"}, **ai_needs()}
    ai_only_report = compare_needs(ai_only, imf)
    both = {**light_needs(), **ai_needs()}
    both_report = compare_needs(both, imf)
    kind_clash = compare_needs(
        ai_needs(arm_items=workers[:3] + ["nnunetv2==2.6.0 binary"]), imf)
    web_changed = run(fact("web", "web", "linux/amd64", web),
                      fact("web", "web", "linux/arm64", [web[0], f"assets/a.js {'1' * 64}"]))
    version_clash = compare_needs(
        ai_needs(arm_items=workers[:3] + ["nnunetv2==2.7.0 pure"]), imf)
    web_missing = compare_needs(only_core, imf)
    floors = run(fact("core-service", "core", "linux/amd64", jars), fact("core-service", "core", "linux/arm64", jars, min_jars=1))
    three = needs(fact("web", "web", "linux/arm64", web), fact("web", "web", "linux/amd64", web))
    ok_all = {"a": {"result": "success"}, "b": {"result": "success"}}
    skipped = {"a": {"result": "success"}, "b": {"result": "skipped"}}
    cases = [
        ("equal facts pass", good[1], 0),
        ("the table has a row for each platform", good[0].count("| yes |"), 4),
        ("two empty lists fail", empty[1], 2),
        ("two empty lists name the image and list",
         "::error::core-service linux/arm64: core list: the list is empty" in empty[0], True),
        ("an empty list on one side fails", one_empty[1], 1),
        ("an empty list on one side is not compared", "not checked" in one_empty[0], True),
        ("one different jar fails", differ[1], 1),
        ("the diff shows the jar", "-lib-59.jar" in differ[0] and "+lib-x.jar" in differ[0], True),
        ("a missing arm64 fact fails", no_arm[1], 1),
        ("a missing arm64 fact is named", "web: no linux/arm64 facts" in no_arm[0], True),
        ("a wrong uname fails", bad_uname[1], 1),
        ("a 17 % size gap on the worker warns", "::warning::ai-worker: the sizes differ by 17%" in big[0], True),
        ("a 17 % size gap does not fail", big[1], 0),
        ("a 9 % size gap is quiet", "::warning::ai-worker: the sizes" in same_big[0], False),
        ("two storage drivers mark the inspect sizes", "(not comparable)" in other_driver[0], True),
        ("two storage drivers mark the inspect size of each platform",
         other_driver[0].count("(not comparable)"), 2),
        ("one storage driver leaves the inspect sizes unmarked", "not comparable" in big[0], False),
        ("two storage drivers do not warn when the content sizes agree",
         "::warning::ai-worker: the sizes" in other_driver[0], False),
        ("a 17 % content gap warns whatever the drivers",
         "::warning::ai-worker: the sizes differ by 17%" in big_other_driver[0], True),
        ("an inspect size gap alone does not warn",
         "::warning::ai-worker: the sizes" in big_inspect[0], False),
        ("a content gap on a light image does not warn",
         "::warning::web: the sizes" in light_big[0], False),
        ("the table shows the content size and the inspect size in MiB",
         "| 98 | 95 |" in good[0], True),
        ("a missing content size fails", no_content[1], 1),
        ("a missing content size is named",
         "::error::ai-worker linux/arm64: no content size in the facts" in no_content[0], True),
        ("a content size of zero fails", zero_content[1], 1),
        ("a different file system is reported",
         "::notice::web: the Docker data is on ext2/ext3 4096 (linux/amd64) and xfs 4096 "
         "(linux/arm64)" in other_fs[0], True),
        ("the same file system is not reported", "the Docker data is on" in good[0], False),
        ("a build over budget warns", "over the budget of 300 s" in slow[0], True),
        ("a build over budget does not fail", slow[1], 0),
        ("no facts at all fails", compare([], imf)[1], 1),
        ("facts are read from the job outputs",
         sorted((f["image"], f["platform"]) for f in facts_of(three)),
         [("web", "linux/amd64"), ("web", "linux/arm64")]),
        ("success passes when required", results_problems(ok_all, True), []),
        ("success passes when not required", results_problems(ok_all, False), []),
        ("skipped fails when required", results_problems(skipped, True),
         ["b: skipped (a skipped job is a failure here)"]),
        ("skipped passes when not required", results_problems(skipped, False), []),
        ("failure fails when not required", results_problems({"a": {"result": "failure"}}, False), ["a: failure"]),
        ("cancelled fails when not required", results_problems({"a": {"result": "cancelled"}}, False), ["a: cancelled"]),
        ("cancelled fails when required", results_problems({"a": {"result": "cancelled"}}, True), ["a: cancelled"]),
        ("every failing job is named",
         results_problems({"a": {"result": "failure"}, "b": {"result": "success"}, "c": {"result": "cancelled"}}, False),
         ["a: failure", "c: cancelled"]),
        ("no jobs fails", results_problems({}, False), ["no image job result to check"]),
        ("a complete pair of light jobs passes", compare_needs(light_needs(), imf)[1], 0),
        ("web facts missing on both platforms fails", web_missing[1], 2),
        ("the missing image is named with its job",
         "::error::light-images-arm64 succeeded but reported no facts for web" in web_missing[0]
         and "::error::light-images-amd64 succeeded but reported no facts for web" in web_missing[0], True),
        ("core-service facts are still compared", "| core-service | linux/arm64 |" in web_missing[0], True),
        ("a skipped job adds nothing to the expected set",
         missing_facts(light_needs(arm_result="skipped", arm_outputs={})), []),
        ("two skipped jobs add nothing",
         missing_facts({"light-images-amd64": {"result": "skipped"}, "light-images-arm64": {"result": "skipped"}}), []),
        ("a failed job adds nothing to the expected set",
         missing_facts(light_needs(arm_result="failure", arm_outputs={})), []),
        ("a job outside the map adds nothing",
         missing_facts({"other-job": {"result": "success", "outputs": {}}}), []),
        ("the worker jobs are expected to report the worker",
         EXPECTED_IMAGES.get("ai-image-"), ("ai-worker",)),
        ("a complete pair of worker jobs passes", compare_needs(ai_needs(), imf)[1], 0),
        ("a worker job with no worker facts fails", ai_no_facts[1], 2),
        ("the missing worker facts are named with their job",
         "::error::ai-image-arm64 succeeded but reported no facts for ai-worker" in ai_no_facts[0]
         and "::error::ai-worker: no linux/arm64 facts" in ai_no_facts[0], True),
        ("the other worker job is not blamed", "ai-image-amd64 succeeded but" in ai_no_facts[0],
         False),
        ("a light job with only core facts fails on that platform", light_one_platform[1], 2),
        ("only the light job that lacks the web facts is named",
         "::error::light-images-arm64 succeeded but reported no facts for web"
         in light_one_platform[0]
         and "light-images-amd64 succeeded but" not in light_one_platform[0], True),
        ("a web row for the missing platform is not made up",
         "| web | linux/arm64 |" in light_one_platform[0], False),
        ("a pull request with only the worker jobs passes the result check",
         results_problems(ai_only, False), []),
        ("a pull request with only the worker jobs compares one pair", ai_only_report[1], 0),
        ("that pair is the worker on both platforms",
         ("| ai-worker | linux/amd64 |" in ai_only_report[0]
          and "| ai-worker | linux/arm64 |" in ai_only_report[0]
          and "| web |" not in ai_only_report[0]), True),
        ("a required event fails the two skipped light jobs",
         results_problems(ai_only, True),
         ["light-images-amd64: skipped (a skipped job is a failure here)",
          "light-images-arm64: skipped (a skipped job is a failure here)"]),
        ("a skipped worker job fails a required event",
         results_problems(ai_needs(arm_result="skipped"), True),
         ["ai-image-arm64: skipped (a skipped job is a failure here)"]),
        ("light and worker jobs compare three images", both_report[1], 0),
        ("the table has six rows", both_report[0].count("| yes |"), 6),
        ("a package that is binary on one platform and pure on the other fails", kind_clash[1], 2),
        ("that package is named with both kinds",
         "::error::ai-worker: nnunetv2==2.6.0 is pure on linux/amd64 and binary on linux/arm64"
         in kind_clash[0], True),
        ("a package whose version differs is only a diff", version_clash[1], 1),
        ("a changed file of a light image is a diff and not a kind difference",
         (web_changed[1], "is " in web_changed[0].split("::error::")[-1]), (1, False)),
        ("a version difference is not called a kind difference",
         " is pure on " in version_clash[0], False),
        ("different floors on the two platforms fail", floors[1], 1),
        ("the failure names both floors", "min_jars is 50 on linux/amd64 and 1 on linux/arm64" in floors[0], True),
    ]
    def needs_file_result(text):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "needs.json")
            if text is not None:
                with open(path, "w", encoding="utf-8") as f:
                    f.write(text)
            try:
                return read_needs(path)
            except ValueError as e:
                return str(e).replace(tmp, "<dir>").replace(os.sep, "/")

    cases += [
        ("the needs are read from a file", needs_file_result('{"a": {"result": "success"}}'),
         {"a": {"result": "success"}}),
        ("a file with several lines is read", needs_file_result('{\n  "a": {\n    "result": "success"\n  }\n}\n'),
         {"a": {"result": "success"}}),
        ("a file that is not JSON fails", needs_file_result("not json"),
         "<dir>/needs.json does not hold the needs context as JSON"),
        ("a missing file fails", needs_file_result(None), "cannot read <dir>/needs.json"),
        ("a file with something else than an object fails", needs_file_result("[1]"),
         "<dir>/needs.json does not hold the needs context as JSON"),
    ]
    failed = 0
    for name, got, want in cases:
        ok = got == want
        failed += not ok
        print(("ok   " if ok else "FAIL ") + name + ("" if ok else f"\n  got:  {got}\n  want: {want}"))
    print("self-test passed" if not failed else f"self-test: {failed} failed")
    return 1 if failed else 0


def write_summary(text):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(text + "\n")


def main(argv):
    if argv[1:] == ["--self-test"]:
        return self_test()
    if len(argv) != 4 or argv[1] not in ("--check-results", "--compare") or argv[2] != "--needs-file":
        print(__doc__, file=sys.stderr)
        return 2
    try:
        needs = read_needs(argv[3])
    except ValueError as e:
        print(f"::error::{e}")
        return 1
    if argv[1] == "--check-results":
        required = os.environ.get("IMAGES_REQUIRED") == "true"
        problems = results_problems(needs, required)
        for p in problems:
            print(f"::error::image job did not pass: {p}")
        if not problems:
            print("every image job passed" + (" (none skipped)" if required else ""))
        return 1 if problems else 0
    report, errors = compare_needs(needs, load_image_facts())
    print(report)
    write_summary("### Images per platform\n\n" + report)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
