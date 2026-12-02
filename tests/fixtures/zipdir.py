r"""Pack a folder into one fixture .zip, the same bytes on every computer (sorted paths, fixed dates, deflated).

The tests unpack it into a temporary folder first (tests/fixture_zip.js). Used by
old_exports/make_old_exports.py and localfolder/make_tiny_export.py:

    python tests/fixtures/zipdir.py <folder> <file.zip>
"""
from __future__ import annotations

import sys
import zipfile
from pathlib import Path


def write_zip(dest: Path, files: dict[str, bytes]) -> None:
    """`files` = {path inside the zip (with /): bytes}."""
    with zipfile.ZipFile(dest, "w") as z:
        for name in sorted(files):
            zi = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.create_system = 3                                  # the same header on Windows, macOS and Linux
            zi.external_attr = 0o644 << 16
            z.writestr(zi, files[name], compresslevel=9)


def zip_folder(src: Path, dest: Path) -> int:
    """Every file under `src`, at its path relative to `src`. Returns the number of files."""
    files = {p.relative_to(src).as_posix(): p.read_bytes() for p in Path(src).rglob("*") if p.is_file()}
    write_zip(Path(dest), files)
    return len(files)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    print(f"{sys.argv[2]}: {zip_folder(Path(sys.argv[1]), Path(sys.argv[2]))} files")
