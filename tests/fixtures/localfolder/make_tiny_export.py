r"""Rebuild tests/fixtures/localfolder/export/: a tiny SODA export for tests/localfolder_browser_test.js.

Everything in it is made up here (random numbers, no lab data): a 5-channel OME-TIFF of 768 x 512 px with a bright
"tissue" block, and about 300 hexagonal cells over it as a GeoJSON. SODA's own Python turns them into an export, as a
person would:

    python prepare.py tiff   --src tiny.ome.tif --cells cells.geojson --id tiny_local --out <cache>
    python prepare.py export --id tiny_local --out <cache> --dest <export> --no-ids
    python catalog.py <export>                (datasets.json)

so the export has image tiles, a cells layer with outlines (expr/cells/shapes/), a 16 um protein grid with its UMAP
and clusters, and every layer's markers in gene packs (read with HTTP Range requests, or File.slice for a folder on
this computer).

    <soda-env python> tests/fixtures/localfolder/make_tiny_export.py [--keep <work folder>]

Run it from anywhere; it writes only tests/fixtures/localfolder/export/ (replaced) and a temporary work folder.
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
APP = REPO / "web" / "SpatialViewer"
DS = "tiny_local"
W, H = 768, 512


def make_inputs(src: Path) -> tuple[Path, Path]:
    import numpy as np
    import tifffile
    src.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(7)
    names = ["DAPI", "CD3", "CD20", "PanCK", "CD68"]
    img = (rng.random((len(names), H, W)) * 2000).astype(np.uint16)
    img[0, 96:416, 128:640] += 22000                          # "nuclei" stain over the tissue block
    yy, xx = np.mgrid[0:H, 0:W]
    # each other marker bright in its own part of the block, so the cells and squares fall into groups (UMAP, clusters)
    for c, (bx, by) in enumerate([(240, 180), (520, 180), (240, 340), (520, 340)], start=1):
        blob = np.exp(-(((xx - bx) / 110.0) ** 2 + ((yy - by) / 80.0) ** 2))
        img[c] += (blob * 40000 * (0.7 + 0.3 * rng.random((H, W)))).astype(np.uint16)
    tif = src / f"{DS}.ome.tif"
    tifffile.imwrite(tif, img, metadata={"axes": "CYX", "Channel": {"Name": names},
                                         "PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5}, ome=True)
    # hexagonal cells of radius 9 px on a grid over the block, in full-resolution pixels
    feats, r = [], 9.0
    ang = np.linspace(0, 2 * np.pi, 7)[:-1] + np.pi / 6
    for j, cy in enumerate(np.arange(110, 405, 16.0)):
        for cx in np.arange(140 + (j % 2) * 9, 630, 18.0):
            ring = [[float(cx + r * np.cos(a)), float(cy + r * np.sin(a))] for a in ang]
            ring.append(ring[0])
            feats.append({"type": "Feature", "properties": {"objectType": "detection"},
                          "geometry": {"type": "Polygon", "coordinates": [ring]}})
    cells = src / "cells.geojson"
    cells.write_text(json.dumps({"type": "FeatureCollection", "features": feats}), encoding="utf-8")
    return tif, cells


def run(args: list[str]) -> None:
    print(">", " ".join(args), flush=True)
    r = subprocess.run([sys.executable, *args], cwd=str(APP))
    if r.returncode:
        raise SystemExit(f"failed ({r.returncode}): {' '.join(args)}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--keep", help="work folder to keep (default: a temporary one, removed)")
    a = ap.parse_args()
    work = Path(a.keep) if a.keep else Path(tempfile.mkdtemp(prefix="soda_localfolder_"))
    try:
        tif, cells = make_inputs(work / "inputs")
        cache, export = work / "cache", work / "export"
        run(["prepare.py", "tiff", "--src", str(tif), "--cells", str(cells), "--pixel-size", "0.5", "--id", DS, "--out", str(cache), "--threads", "2"])
        run(["prepare.py", "export", "--id", DS, "--out", str(cache), "--dest", str(export), "--no-ids", "--threads", "2"])
        run(["catalog.py", str(export)])
        dest = HERE / "export"
        if dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(export, dest)
        n = sum(1 for p in dest.rglob("*") if p.is_file())
        size = sum(p.stat().st_size for p in dest.rglob("*") if p.is_file())
        print(f"wrote {dest}: {n} files, {size / 1024:.0f} kB")
    finally:
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
