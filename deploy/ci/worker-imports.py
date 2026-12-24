#!/usr/bin/env python3
"""Checks, inside the AI worker image, that the models and compiled libraries load and run.

Usage: worker-imports.py
       worker-imports.py --self-test

Meant to run in the image with the network off, so that it also shows that the weights are baked
in. It uses the image's own Python and the image's libraries. In order, it:
  1. imports every module the worker needs and prints "<module> <version> <machine>" for each;
  2. loads the densenet121-res224-all weights of torchxrayvision;
  3. finds the nnU-Net Dataset 297 folder the way the worker does and loads its checkpoint on
     the CPU;
  4. runs one tiny operation per compiled library: a matrix product, a SimpleITK resample, a
     marching cubes and a mesh decimation.
Every failure is printed on stderr with the name of the module or step; the exit code is 1 when
there is at least one.
"""

import importlib
import io
import platform
import sys
import types
from contextlib import redirect_stderr, redirect_stdout
from importlib import metadata
from pathlib import Path

MODULES = (
    "torch",
    "torchvision",
    "torchxrayvision",
    "totalsegmentator",
    "nnunetv2",
    "SimpleITK",
    "gdcm",
    "pydicom",
    "fast_simplification",
    "scipy",
    "skimage",
    "trimesh",
    "nibabel",
    "numpy",
    "PIL",
)
DISTRIBUTIONS = {"gdcm": "python-gdcm", "skimage": "scikit-image", "PIL": "pillow"}
XRV_WEIGHTS = "densenet121-res224-all"
DATASET_ID = 297


def module_version(module, name):
    version = getattr(module, "__version__", None)
    if version:
        return str(version)
    try:
        return metadata.version(DISTRIBUTIONS.get(name, name))
    except metadata.PackageNotFoundError:
        return "n/a"


def find_checkpoint(folder):
    """The first checkpoint_final.pth under folder, or None."""
    found = sorted(Path(folder).rglob("checkpoint_final.pth"))
    return found[0] if found else None


def load_xrv_weights():
    import torchxrayvision as xrv

    model = xrv.models.DenseNet(weights=XRV_WEIGHTS)
    if not model.pathologies:
        raise RuntimeError("the model has no pathologies")


def load_checkpoint():
    import torch
    from totalsegmentator.config import get_weights_dir
    from totalsegmentator.map_tasks_config import TASK_ID_WEIGHTS_CONFIGS

    folder = get_weights_dir() / TASK_ID_WEIGHTS_CONFIGS[DATASET_ID]["foldername"]
    checkpoint = find_checkpoint(folder)
    if checkpoint is None:
        raise RuntimeError(f"no checkpoint_final.pth under {folder}")
    state = torch.load(checkpoint, map_location="cpu", weights_only=False)
    if "network_weights" not in state:
        raise RuntimeError("the checkpoint has no network_weights")


def sphere_mesh():
    import numpy
    from skimage.measure import marching_cubes

    axis = numpy.arange(24, dtype=numpy.float32) - 11.5
    x, y, z = numpy.meshgrid(axis, axis, axis, indexing="ij")
    volume = 10.0 - numpy.sqrt(x * x + y * y + z * z)
    points, faces, _, _ = marching_cubes(volume, level=0.0)
    return points, faces


def run_matrix_product():
    import numpy
    import torch

    if float((torch.ones(4, 4) @ torch.ones(4, 4)).sum()) != 64.0:
        raise RuntimeError("torch gave a wrong matrix product")
    if float((numpy.ones((4, 4)) @ numpy.ones((4, 4))).sum()) != 64.0:
        raise RuntimeError("numpy gave a wrong matrix product")


def run_resample():
    import SimpleITK as sitk

    image = sitk.Image(8, 8, 8, sitk.sitkFloat32)
    out = sitk.Resample(
        image,
        [4, 4, 4],
        sitk.Transform(),
        sitk.sitkLinear,
        image.GetOrigin(),
        [2.0, 2.0, 2.0],
        image.GetDirection(),
        0.0,
        image.GetPixelID(),
    )
    if out.GetSize() != (4, 4, 4):
        raise RuntimeError(f"resampled to {out.GetSize()}")


def run_marching_cubes():
    points, faces = sphere_mesh()
    if len(points) == 0 or len(faces) == 0:
        raise RuntimeError("the mesh is empty")


def decimation_call(points, faces, numpy):
    """Arguments of the simplify call, typed as the worker's mesh decimation types them."""
    args = (numpy.asarray(points, dtype=numpy.float64), numpy.asarray(faces, dtype=numpy.int32))
    return args, {"target_count": len(faces) // 2}


def run_decimation():
    import fast_simplification
    import numpy

    points, faces = sphere_mesh()
    args, kwargs = decimation_call(points, faces, numpy)
    _, small_faces = fast_simplification.simplify(*args, **kwargs)
    if not 0 < len(small_faces) < len(faces):
        raise RuntimeError(f"{len(faces)} faces became {len(small_faces)}")


STEPS = (
    ("load densenet121-res224-all weights", load_xrv_weights),
    ("load the Dataset 297 checkpoint", load_checkpoint),
    ("matrix product", run_matrix_product),
    ("SimpleITK resample", run_resample),
    ("marching cubes", run_marching_cubes),
    ("mesh decimation", run_decimation),
)


def run_checks(modules, steps, skip_steps=False):
    """Imports each module, then runs each (name, function) step unless skip_steps is set.
    Returns 1 when anything failed, naming it on stderr, else 0."""
    machine = platform.machine()
    failures = 0
    for name in modules:
        try:
            module = importlib.import_module(name)
        except Exception as error:
            failures += 1
            print(f"::error::import {name}: {type(error).__name__}: {error}", file=sys.stderr)
            continue
        print(f"{name} {module_version(module, name)} {machine}")
    if not skip_steps:
        for name, function in steps:
            try:
                function()
            except Exception as error:
                failures += 1
                print(f"::error::{name}: {type(error).__name__}: {error}", file=sys.stderr)
                continue
            print(f"ok {name}")
    return 1 if failures else 0


def self_test():
    stdlib = ("json", "os", "re", "sqlite3")
    calls = []

    def step(name, fails=False):
        def run():
            calls.append(name)
            if fails:
                raise RuntimeError("broken")

        return name, run

    def quiet(*args, **kwargs):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = run_checks(*args, **kwargs)
        return code, out.getvalue(), err.getvalue()

    fake_numpy = types.SimpleNamespace(
        float64="f8", int32="i4", asarray=lambda value, dtype: (value, dtype)
    )
    ok_code, ok_out, ok_err = quiet(stdlib, [], skip_steps=True)
    bad_code, bad_out, bad_err = quiet((*stdlib, "no_such_module_here"), [], skip_steps=True)
    skip_code, _, _ = quiet(stdlib, [step("boom", fails=True)], skip_steps=True)
    called_when_skipped = list(calls)
    run_code, run_out, run_err = quiet(stdlib, [step("fine"), step("boom", fails=True)])
    cases = [
        ("standard-library modules pass", ok_code, 0),
        (
            "every module is printed with its machine",
            [line.split()[0] for line in ok_out.splitlines()],
            list(stdlib),
        ),
        (
            "each line ends with the machine",
            {line.split()[-1] for line in ok_out.splitlines()},
            {platform.machine()},
        ),
        ("a good run prints nothing on stderr", ok_err, ""),
        ("one missing module exits 1", bad_code, 1),
        ("the missing module is named", "no_such_module_here" in bad_err, True),
        ("the modules that exist are still printed", "json " in bad_out, True),
        (
            "the tiny operations are skipped in self-test mode",
            (skip_code, called_when_skipped),
            (0, []),
        ),
        ("the steps run otherwise, in order", calls, ["fine", "boom"]),
        ("a failing step exits 1", run_code, 1),
        ("the failing step is named on stderr", "boom" in run_err, True),
        ("a passing step is named on stdout", "fine" in run_out, True),
        (
            "a module with no version reports n/a",
            module_version(types.ModuleType("no_such_dist_here"), "no_such_dist_here"),
            "n/a",
        ),
        (
            "a module with a version reports it",
            module_version(types.SimpleNamespace(__version__="1.2.3"), "x"),
            "1.2.3",
        ),
        (
            "decimation is called as the worker calls it",
            decimation_call([1, 2], [3, 4, 5, 6], fake_numpy),
            ((([1, 2], "f8"), ([3, 4, 5, 6], "i4")), {"target_count": 2}),
        ),
        (
            "a missing checkpoint folder is reported",
            find_checkpoint(Path("no-such-dir-here")),
            None,
        ),
    ]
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
    return run_checks(MODULES, STEPS)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
