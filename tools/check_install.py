#!/usr/bin/env python
r"""Quick check that SODA's Python packages import and have the right versions.

    python tools/check_install.py

install.ps1 and install.sh run it at the end. It imports every package the tools need,
prints its version, and checks the version rules the code depends on (zarr 2.x, tifffile
older than 2025, numcodecs older than 0.16, Python 3.12 or 3.13). prepare.py and the notebook
call check() below, so there is one list of rules. It takes about 5-10 seconds, up to a minute right
after a fresh install (Python compiles every package once, and umap-learn some code with
numba). Exit code 0 means everything is fine.
"""
import importlib
import sys
import time

# (module to import, package name people know it by, what it is for)
PACKAGES = [
    ("numpy", "numpy", "core"),
    ("scipy", "scipy", "core"),
    ("tifffile", "tifffile", "core"),
    ("imagecodecs", "imagecodecs", "core"),
    ("zarr", "zarr", "core"),
    ("numcodecs", "numcodecs", "core"),
    ("PIL", "pillow", "core"),
    ("h5py", "h5py", "core"),
    ("pyarrow", "pyarrow", "core"),
    ("sklearn", "scikit-learn", "UMAP and clusters"),
    ("umap", "umap-learn", "UMAP and clusters"),
    ("igraph", "igraph", "UMAP and clusters"),
    ("leidenalg", "leidenalg", "UMAP and clusters"),
]


def _version(v):
    return tuple(int(x) for x in str(v).split(".")[:2] if x.isdigit())


# (module, too new or too old, what SODA needs)
RULES = [
    ("zarr", lambda v: v >= (3,), "zarr 2.x (images cannot be written with zarr 3)"),
    ("tifffile", lambda v: v >= (2025,), "tifffile older than 2025 (newer needs zarr 3)"),
    ("numcodecs", lambda v: v >= (0, 16), "numcodecs older than 0.16 (newer is for zarr 3)"),
    ("numpy", lambda v: v < (2,), "numpy 2.x"),
]


def check(modules=None, show=False):
    """One line per problem with this Python's packages; [] when all is well.
    modules: check only these (prepare.py: the zarr-2 line); default every package and the Python version.
    show: print ok / MISSING per package."""
    problems = []
    py = sys.version_info
    if modules is None and (py.major, py.minor) not in ((3, 12), (3, 13)):
        problems.append(f"Python {py.major}.{py.minor}: the pinned packages are for Python 3.12 or 3.13")
    versions = {}
    for module, name, what in PACKAGES:
        if modules is not None and module not in modules:
            continue
        try:
            m = importlib.import_module(module)
        except Exception as e:  # ImportError, or a broken binary (OSError, ...)
            if show:
                print(f"  MISSING  {name:14s} ({what}): {type(e).__name__}: {e}")
            problems.append(f"{name} does not load ({type(e).__name__}: {e})")
            continue
        versions[module] = getattr(m, "__version__", "")
        if show:
            print(f"  ok       {name:14s} {versions[module]}")
    for module, bad, need in RULES:
        v = versions.get(module)
        if v and bad(_version(v)):
            problems.append(f"{module} {v} is installed; SODA needs {need}")
    return problems


def main():
    t0 = time.time()
    py = sys.version_info
    print(f"Python {py.major}.{py.minor}.{py.micro} at {sys.executable}")
    problems = check(show=True)
    print(f"  ({time.time() - t0:.1f} s)")
    if problems:
        print("\nNOT READY:")
        for p in problems:
            print("  -", p)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
