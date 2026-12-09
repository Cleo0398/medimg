"""Fails when a model card, the About page facts and the code disagree.

Run from anywhere: python tools/check_model_cards.py (standard library only). Each card in
ai/model-cards/*.md (except README.md) starts with flat `key: value` front matter. Its code and
version must match the Flyway seed and the worker, its pins the pyproject dependencies, its input
check values input_check.py, and all of it the About page's modelCards.json. The page's counts are
checked too: against the seeds and constants in the worker, and `upstreamClassCount` only against
the card's `upstream_class_count`. Locale files must not
repeat any version (prose takes them from the JSON), and the card sections must keep their order.
Prints one line per mismatch and exits 1, or prints "model cards consistent" and exits 0.
"""

from __future__ import annotations

import ast
import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SECTIONS = [
    "Model",
    "Intended use",
    "Out of scope uses",
    "Inputs",
    "Outputs",
    "Training data",
    "Licences",
    "Performance",
    "Known limits",
    "Versioning",
    "References",
]
SEED = re.compile(
    r"INSERT INTO ai_model .*?VALUES \('[^']*', '([^']+)', '([^']+)',"
    r".*?'(\[[^\]]*\])',\s*'?\w+'?\);",
    re.S,
)


def front_matter(text: str) -> dict[str, str]:
    block = re.match(r"---\n(.*?)\n---\n", text, re.S)
    lines = block.group(1).splitlines() if block else []
    pairs = (line.split(":", 1) for line in lines if ":" in line)
    return {k.strip(): v.strip().strip('"') for k, v in pairs}


def seed_models(root: Path) -> dict[str, tuple[str, int]]:
    """code -> (version, number of labels) from the Flyway seed."""
    found = {}
    migrations = root / "backend/core-service/src/main/resources/db/migration"
    for sql in sorted(migrations.glob("V*.sql")):
        for code, version, labels in SEED.findall(sql.read_text(encoding="utf-8")):
            found[code] = (version, len(json.loads(labels)))
    return found


def module_constants(tree: ast.Module) -> dict[str, str]:
    return {
        t.id: n.value.value
        for n in tree.body
        if isinstance(n, ast.Assign)
        and isinstance(n.value, ast.Constant)
        and isinstance(n.value.value, str)
        for t in n.targets
        if isinstance(t, ast.Name)
    }


def worker_models(root: Path) -> dict[str, str]:
    """code -> model_version, f-strings resolved through module-level string constants."""
    trees = [
        ast.parse(p.read_text(encoding="utf-8"))
        for p in sorted((root / "ai/inference/worker/pipelines").glob("*.py"))
    ]
    consts: dict[str, str] = {}
    for tree in trees:
        consts.update(module_constants(tree))

    def text(node: ast.expr) -> str | None:
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value
        if isinstance(node, ast.JoinedStr):
            parts = [
                consts.get(v.value.id)
                if isinstance(v, ast.FormattedValue) and isinstance(v.value, ast.Name)
                else text(v)
                for v in node.values
            ]
            return None if None in parts else "".join(parts)
        return None

    found = {}
    for tree in trees:
        for cls in (n for n in ast.walk(tree) if isinstance(n, ast.ClassDef)):
            attrs = {
                t.id: text(n.value)
                for n in cls.body
                if isinstance(n, ast.Assign)
                for t in n.targets
                if isinstance(t, ast.Name)
            }
            if attrs.get("model_code") and attrs.get("model_version"):
                found[attrs["model_code"]] = attrs["model_version"]
    return found


def input_check_constants(root: Path) -> dict[str, str]:
    tree = ast.parse((root / "ai/inference/worker/pipelines/input_check.py").read_text("utf-8"))
    return {
        t.id: str(ast.literal_eval(n.value))
        for n in tree.body
        if isinstance(n, ast.Assign)
        for t in n.targets
        if isinstance(t, ast.Name) and t.id in ("INPUT_CHECK_VERSION", "FEAT_DIST_MAX")
    }


def numeric_constants(root: Path) -> dict[str, float]:
    """Module-level numbers the page shows, plus `LABELS_COUNT` (length of `LABELS`)."""
    wanted = {"DEFAULT_THRESHOLD", "MAX_HEATMAPS", "MIN_VOLUME_ML"}
    found: dict[str, float] = {}
    for path in sorted((root / "ai/inference/worker/pipelines").glob("*.py")):
        for node in ast.parse(path.read_text(encoding="utf-8")).body:
            targets = node.targets if isinstance(node, ast.Assign) else []
            if isinstance(node, ast.AnnAssign):
                targets = [node.target]
            for target in (t for t in targets if isinstance(t, ast.Name)):
                value = node.value
                if target.id in wanted and isinstance(value, ast.Constant):
                    found[target.id] = float(value.value)
                if target.id == "LABELS" and isinstance(value, ast.Tuple):
                    found["LABELS_COUNT"] = float(len(value.elts))
    return found


INGEST_FORMATS = ("dicom", "nifti", "image_stack")


def min_slices(root: Path) -> dict[str, float]:
    """`MIN_SLICES` of each ingest format that has one (file name -> value)."""
    found: dict[str, float] = {}
    for name in INGEST_FORMATS:
        path = root / f"ai/inference/worker/ingest/{name}.py"
        if not path.exists():
            continue
        for node in ast.parse(path.read_text(encoding="utf-8")).body:
            if (
                isinstance(node, ast.Assign)
                and isinstance(node.value, ast.Constant)
                and any(isinstance(t, ast.Name) and t.id == "MIN_SLICES" for t in node.targets)
            ):
                found[f"{name}.py"] = float(node.value.value)
    return found


def same_number(expected: object, found: object) -> bool:
    try:
        return float(expected) == float(found)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False


def about_facts(root: Path) -> dict[str, dict] | None:
    path = root / "frontend/src/features/about/modelCards.json"
    if not path.exists():
        return None
    cards = json.loads(path.read_text("utf-8"))["cards"]
    return {entry["code"]: entry for entry in cards}


def check(root: Path = ROOT) -> list[str]:
    errors: list[str] = []
    seed, worker = seed_models(root), worker_models(root)
    consts = input_check_constants(root)
    numbers = numeric_constants(root)
    slices = min_slices(root)
    if len(set(slices.values())) > 1:
        shown = ", ".join(f"{k}={v:g}" for k, v in slices.items())
        errors.append(
            f"ai/inference/worker/ingest: MIN_SLICES differs between ingest formats: {shown}"
        )
    deps = set(
        tomllib.loads((root / "ai/inference/pyproject.toml").read_text("utf-8"))["project"][
            "dependencies"
        ]
    )
    facts = about_facts(root)
    facts_missing = facts is None
    if facts is None:
        errors.append("frontend/src/features/about/modelCards.json: file is missing")
        facts = {}
    cards = sorted(p for p in (root / "ai/model-cards").glob("*.md") if p.name != "README.md")
    banned: list[str] = []

    def expect(where: str, field: str, expected: object, found: object) -> None:
        if str(expected) != str(found):
            errors.append(f"{where}: {field}: expected {expected!r}, found {found!r}")

    for card in cards:
        where, text = f"ai/model-cards/{card.name}", card.read_text(encoding="utf-8")
        meta = front_matter(text)
        code, version = meta.get("code", ""), meta.get("version", "")
        pins = [p.strip() for p in meta.get("pins", "").split(",") if p.strip()]
        for key in ("code", "version", "pins"):
            if not meta.get(key):
                errors.append(f"{where}: front matter: {key} is missing")
        expect(where, "version vs Flyway seed", seed.get(code, ("not seeded",))[0], version)
        expect(where, "version vs worker model_version", worker.get(code, "no worker"), version)
        errors += [
            f"{where}: pins: {p!r} is not in ai/inference/pyproject.toml"
            for p in pins
            if p not in deps
        ]
        has_check = "input_check_version" in meta
        if has_check:
            for key, const in (
                ("input_check_version", "INPUT_CHECK_VERSION"),
                ("feat_dist_max", "FEAT_DIST_MAX"),
            ):
                expect(where, f"{key} vs {const}", consts.get(const), meta.get(key))
        sections = re.findall(r"^## (.+?)\s*$", text, re.M)
        wanted = [*SECTIONS[:5], *(["Input check"] if has_check else []), *SECTIONS[5:]]
        if sections != wanted:
            errors.append(f"{where}: sections: expected {wanted}, found {sections}")
        entry = facts.get(code)
        if entry is None:
            if not facts_missing:
                errors.append(f"modelCards.json: {code}: missing")
        else:
            expect("modelCards.json", f"{code} version", version, entry.get("version"))
            expect(
                "modelCards.json",
                f"{code} pins",
                sorted(pins),
                sorted(p.strip() for p in (entry.get("pins") or [])),
            )
            expect(
                "modelCards.json",
                f"{code} card path",
                f"ai/model-cards/{card.name}",
                entry.get("card"),
            )
            if has_check:
                shown = entry.get("inputCheck") or {}
                expect(
                    "modelCards.json",
                    f"{code} inputCheck.version",
                    meta["input_check_version"],
                    shown.get("version"),
                )
                expect(
                    "modelCards.json",
                    f"{code} inputCheck.featDistMax",
                    meta.get("feat_dist_max"),
                    shown.get("featDistMax"),
                )
            for field, source, expected in (
                ("labelCount", "Flyway seed labels", seed.get(code, (0, "no seed"))[1]),
                ("structureCount", "Flyway seed labels", seed.get(code, (0, "no seed"))[1]),
                ("structureCount", "LABELS in ct_labels.py", numbers.get("LABELS_COUNT")),
                ("minVolumeMl", "MIN_VOLUME_ML", numbers.get("MIN_VOLUME_ML")),
                ("minSlices", "MIN_SLICES", next(iter(slices.values()), None)),
                ("maxHeatmaps", "MAX_HEATMAPS", numbers.get("MAX_HEATMAPS")),
                ("threshold", "DEFAULT_THRESHOLD", numbers.get("DEFAULT_THRESHOLD")),
                ("upstreamClassCount", "the card", meta.get("upstream_class_count")),
            ):
                if field in entry and not same_number(expected, entry[field]):
                    errors.append(
                        f"modelCards.json: {code} {field} vs {source}: "
                        f"expected {expected!r}, found {entry[field]!r}"
                    )
        banned += [version] + pins + [p.split("==")[-1] for p in pins]
    errors += [
        f"modelCards.json: {code}: has no card"
        for code in facts
        if code not in {front_matter(c.read_text("utf-8")).get("code") for c in cards}
    ]
    if not cards:
        errors.append("ai/model-cards: no card found")
    for locale in sorted((root / "frontend/src/i18n/locales").glob("*.ts")):
        text = locale.read_text(encoding="utf-8")
        for value in sorted({b for b in banned if b}):
            if re.search(rf"(?<![\d.]){re.escape(value)}(?!\d|\.\d)", text):
                errors.append(
                    f"{locale.relative_to(root)}: version {value!r} must come from "
                    "modelCards.json, not from prose"
                )
    return errors


def main() -> int:
    errors = check()
    print("\n".join(errors) if errors else "model cards consistent")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
