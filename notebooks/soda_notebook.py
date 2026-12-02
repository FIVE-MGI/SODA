"""The code behind notebooks/SODA_pipeline.ipynb: one function per step, so the notebook itself is
only the settings you edit and one call per section.

    import soda_notebook as soda
    soda.setup()                             # 0. the repository, Python and the packages
    soda.set_work(WORK)                      # 0. the work folder
    soda.advanced(...)                       # 0. the optional settings (all have defaults)
    soda.list_inputs()                       # 1. what is in WORK/inputs
    soda.check_inputs(OPTIONS)               # 2. what each dataset is (batch.find_datasets)
    soda.run_all()                           # 3. prepare, export and datasets.json: batch.py
    soda.sizes(); soda.preview(); soda.stop_preview()   # 4. look before you upload

Section 3 is `prepare.py batch` (batch.py) with the notebook's settings; Section 2 uses its
finder (batch.find_datasets) and detect.py. Only the standard library is imported at the top,
so this module loads before setup() has checked the packages.
"""
import atexit
import html
import importlib
import json
import socket
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

REPO = Path(__file__).resolve().parent.parent
SV = REPO / "web" / "SpatialViewer"          # the scripts: prepare.py, catalog.py, static_serve.py
PY = sys.executable                          # the same Python this notebook runs on
if not (SV / "prepare.py").exists():
    raise FileNotFoundError("soda_notebook.py must stay in the notebooks/ folder of the SODA repository "
                            "(the folder that has web/SpatialViewer/prepare.py).")
if str(SV) not in sys.path:
    sys.path.insert(0, str(SV))

# The settings (the notebook's Section 0 sets them) and what each step leaves for the next.
state = SimpleNamespace(
    work=None, inputs=None, cache=None, export=None, title="",
    tile_format="jpg", visium_bins="008um,016um", markers={"visium": "", "proteomics": ""},
    rebuild=False, include_ids=True,
    options={}, datasets=None, ready=None, servers=[])

HOW_SURE = {"certain": "certain", "ambiguous": "NOT SURE: pick one (see To do)",
            "incomplete": "recognised, but something is missing", "unknown": "not recognised"}
# batch.py's messages speak of its command line; here the same things are OPTIONS, inputs/ and VISIUM_BINS
WORDS = (("(options file)", "(OPTIONS)"), ("the options file", "OPTIONS"), ("under --src", "under inputs/"),
         ("--bins asks", "VISIUM_BINS asks"))


def _need(value, message):
    if value is None:
        raise RuntimeError(message)
    return value


def _need_work():
    _need(state.work, "Run the Settings cell (Section 0) first: it sets WORK.")


# ---------------------------------------------------------------------------------------------
# 0. Setup
# ---------------------------------------------------------------------------------------------
def check_packages():
    """Print ok / MISSING for every package SODA needs, then any version problem (tools/check_install.py)."""
    sys.path.insert(0, str(REPO / "tools"))
    try:
        from check_install import check
    finally:
        sys.path.pop(0)
    problems = check(show=True)
    for p in problems:
        print("  PROBLEM:", p)
    if problems:
        print("\nThis Python is not set up for SODA. Run the installer above and run this notebook with the soda-env"
              "\nkernel (SODA). Stop here until this cell shows no MISSING or PROBLEM line.")


def setup():
    """Section 0: where the repository is, which Python runs, and its packages."""
    print("repository:", REPO)
    print("python:    ", PY, sys.version.split()[0])
    check_packages()


def _make_folders():
    state.inputs, state.cache, state.export = state.work / "inputs", state.work / "cache", state.work / "export"
    for d in (state.inputs, state.cache, state.export):
        d.mkdir(parents=True, exist_ok=True)


def set_work(work):
    """Section 0, Settings: WORK (inputs/, cache/ and export/ go inside)."""
    state.work = Path(work)
    _make_folders()
    print("work folder: ", state.work)


def advanced(TITLE="", TILE_FORMAT="jpg", VISIUM_BINS="008um,016um", MARKERS=None, REBUILD=False, INCLUDE_IDS=True):
    """Section 0, Advanced settings (optional). The defaults here are the notebook's defaults; see
    docs/ADVANCED.md, "Every notebook setting"."""
    _need_work()
    state.title = TITLE
    state.tile_format, state.visium_bins = TILE_FORMAT, VISIUM_BINS
    state.markers = dict(MARKERS) if MARKERS is not None else {"visium": "", "proteomics": ""}
    state.rebuild, state.include_ids = REBUILD, INCLUDE_IDS
    _make_folders()


# ---------------------------------------------------------------------------------------------
# 1. Put your files here
# ---------------------------------------------------------------------------------------------
def list_inputs():
    """Section 1: write inputs/README.txt once and list what is in inputs/."""
    _need_work()
    inputs = state.inputs
    readme = inputs / "README.txt"
    if not readme.exists():
        readme.write_text("Put each dataset in its own folder here. Any name works; the name becomes the dataset id.\n"
                          "SODA works out what each folder holds: run Section 2 of notebooks/SODA_pipeline.ipynb.\n"
                          "What each instrument's folder should contain: docs/PREPARING_DATA.md.\n", encoding="utf-8")
    here = sorted(p.name + ("/" if p.is_dir() else "") for p in inputs.iterdir() if p.name != "README.txt")
    print(f"{inputs}:")
    print("  " + ("\n  ".join(here) if here else "empty. Put one folder per dataset in it, then run Section 2."))


# ---------------------------------------------------------------------------------------------
# 2. Check the inputs
# ---------------------------------------------------------------------------------------------
def nb_text(s):
    for a, b in WORDS:
        s = s.replace(a, b)
    return s


def nb_row(r):
    # One dataset as batch.py found it, in this notebook's words: its kind name, the files found (d["found"],
    # also your own UMAP / clusters as found["user"]), batch.py's own row (d["row"], which the commands are built from)
    # and the To do list.
    import detect
    rep = r["report"]
    c = rep["candidates"][0] if rep["candidates"] else {"args": {}, "variant": "", "notes": []}
    found = {k: [Path(x) for x in v] if isinstance(v, list) else Path(v) for k, v in c["args"].items()}
    if r["user"]:
        found["user"] = r["user"]
    if rep["verdict"] != "certain":       # what detection says, then the OPTIONS line(s) that would settle it
        todo = [rep["message"]] + detect.option_lines(rep, r["id"]) + r["problems"][1:]
        notes = list(c["notes"]) + list(rep["extras"])
    else:
        todo, notes = r["problems"], r["notes"]
    return dict(id=r["id"], src=r["src"], report=rep, kind=rep["kind"] or "?",
                variant=c["variant"], found=found, row=r,
                problems=[nb_text(p) for p in todo], notes=[nb_text(n) for n in notes])


def find_datasets():
    # Every dataset under inputs/: batch.find_datasets, the one finder that `prepare.py batch` uses too. Names starting with _ or . are left out; x.zip beside a folder x/ is left out.
    import batch
    rows, warnings = batch.find_datasets(state.inputs, state.options, state.visium_bins)
    for w in warnings:
        print("Note:", nb_text(w))
    return [nb_row(r) for r in rows]


def _in_ipython():
    try:
        from IPython import get_ipython
        return get_ipython() is not None
    except Exception:
        return False


def show(d):
    """One dataset's table: what it is, how sure, what was found, what to do."""
    rep = d["report"]
    c = rep["candidates"][0] if rep["candidates"] else None
    found = [f"{e['what']}: {e['where']}" + (f" ({e['detail']})" if e["detail"] else "") for e in (c["evidence"] if c else [])]
    rows = [("Dataset id", d["id"]), ("Folder", str(d["src"])),
            ("Detected", rep["label"] or ", ".join(x["label"] for x in rep["candidates"]) or "-"),
            ("How sure", HOW_SURE[rep["verdict"]]), ("Found", found or ["-"]),
            ("To do", d["problems"] or ["nothing: ready"]), ("Notes", d["notes"] or ["-"])]
    if _in_ipython():
        from IPython.display import display, HTML
        cell = lambda v: "<br>".join(html.escape(str(x)) for x in (v if isinstance(v, list) else [v]))  # noqa: E731
        display(HTML("<table>" + "".join(
            f"<tr><th style='text-align:left;vertical-align:top;white-space:nowrap'>{k}</th>"
            f"<td style='text-align:left'>{cell(v)}</td></tr>" for k, v in rows) + "</table>"))
    else:
        for k, v in rows:
            for i, x in enumerate(v if isinstance(v, list) else [v]):
                print(f"  {k if i == 0 else '':11s} {x}")
        print()


def check_inputs(options=None):
    """Section 2: look at every folder under inputs/ (nothing is converted), one table per dataset,
    then the READY / FIX list. `options` is the notebook's OPTIONS dictionary."""
    _need(state.inputs, "Run the Settings cell (Section 0) first: it sets WORK.")
    import batch
    import detect
    importlib.reload(detect)
    importlib.reload(batch)
    state.options = dict(options or {})
    state.datasets = datasets = find_datasets()
    if not datasets:
        print(f"No datasets yet. Put one folder per dataset under {state.inputs} (Section 1), then run this cell again.")
    for d in datasets:
        show(d)
    state.ready = ready = [d for d in datasets if not d["problems"]]
    for d in datasets:
        print(f"{'READY' if not d['problems'] else 'FIX  '} {d['kind']:19s} {d['id']}")
    print(f"\n{len(ready)} of {len(datasets)} dataset(s) ready." + ("" if len(ready) == len(datasets)
          else " For the others: see To do in their table, change the folder or OPTIONS, and run this cell again."))


def _ready():
    return _need(state.ready, "Run Section 2 (Check the inputs) first.")


# ---------------------------------------------------------------------------------------------
# 3. Prepare and export
# ---------------------------------------------------------------------------------------------
def run_all():
    """Section 3: prepare and export every ready dataset, then export/datasets.json: `prepare.py batch`
    (batch.py) with this notebook's settings. Datasets already exported are skipped unless REBUILD = True."""
    _ready()
    import batch
    importlib.reload(batch)
    argv = ["--src", state.inputs, "--out", state.cache, "--dest", state.export, "--logs", state.work / "logs",
            "--fmt", state.tile_format, "--bins", state.visium_bins or "all"]
    if state.options:
        opts = state.work / "options.json"          # OPTIONS as batch.py's options file
        opts.write_text(json.dumps(state.options, indent=1), encoding="utf-8")
        argv += ["--options", opts]
    for flag, path in (("--markers-genes", state.markers.get("visium")),
                       ("--markers-proteins", state.markers.get("proteomics"))):
        if path:
            argv += [flag, path]
    argv += ["--title", state.title] if state.title.strip() else []
    argv += ["--rebuild"] if state.rebuild else []
    argv += ["--no-ids"] if not state.include_ids else []
    code = batch.main([str(a) for a in argv])
    print("\nDone." if code == 0 else f"\nNot everything worked (exit code {code}): read the FAILED and skipped lines above.")


# ---------------------------------------------------------------------------------------------
# 4. Look before you upload
# ---------------------------------------------------------------------------------------------
def folder_size(p):
    n = b = 0
    for f in p.rglob("*"):
        if f.is_file():
            n += 1
            b += f.stat().st_size
    return n, b


def sizes():
    """Section 4: files and GB per dataset in export/ (many hosts limit both)."""
    _need_work()
    tot_n = tot_b = 0
    for ds in sorted(p for p in state.export.iterdir() if p.is_dir()):
        n, b = folder_size(ds)
        tot_n += n
        tot_b += b
        print(f"{ds.name:40s} {n:>9,d} files {b / 1e9:8.2f} GB")
    print(f"{'TOTAL':40s} {tot_n:>9,d} files {tot_b / 1e9:8.2f} GB")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def preview():
    """Section 4: two small local servers, one for export/ (static_serve.py) and one for the viewer page,
    and the links that open them. stop_preview() stops them."""
    _need_work()
    export = state.export
    stop_preview(quiet=True)                     # a second run replaces the servers of the first
    data_port, page_port = free_port(), free_port()
    state.servers = [
        subprocess.Popen([PY, str(SV / "static_serve.py"), str(export), str(data_port)], cwd=str(SV)),
        subprocess.Popen([PY, "-m", "http.server", str(page_port), "--bind", "127.0.0.1", "--directory", str(SV)]),
    ]
    atexit.register(stop_preview, True)         # the servers end with the notebook's kernel
    time.sleep(1.5)
    local_folder = f"http://127.0.0.1:{data_port}/"
    print("All datasets, the way your shared link will open them:")
    print(f"  http://127.0.0.1:{page_port}/index.html?data={quote(local_folder, safe='')}")
    if not (export / "datasets.json").exists():
        print("  (no datasets.json yet: run Section 3 first)")
    print("\nOne dataset at a time (also works when your config.js sets a password):")
    for ds in sorted(p.name for p in export.iterdir() if p.is_dir()):
        print(f"  http://127.0.0.1:{page_port}/index.html?static=http://127.0.0.1:{data_port}&ds={ds}")
    print("\nOpen a link and click through every dataset. The servers run until the notebook stops "
          "(or soda.stop_preview()).")


def stop_preview(quiet=False):
    """Section 4: stop the servers preview() started."""
    for s in state.servers:
        s.terminate()
    state.servers = []
    if not quiet:
        print("servers stopped")
