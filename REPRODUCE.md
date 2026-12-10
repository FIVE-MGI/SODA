# Reproducing the paper's numbers and figures

This page says how to rebuild what the SODA paper (manuscript in preparation; the tables and
figures named below are in it) reports, with the version of SODA it describes
(0.12.2, see [CHANGELOG.md](CHANGELOG.md)). The times in Supplementary Table 2 were taken with
0.12.0. 0.12.1 adds the Prepare tab's reading of older Xenium output, which the `xenium_pub`
row needed; 0.12.2 only changes how Prepare handles damaged or packed input (a cut-short file,
Visium HD as a `.tar.gz`), which no row uses. Every command below is in this repository, and
every dataset in the paper is public: you need the repository and an internet connection.

Three kinds of result, three kinds of promise:

| Kind | Example | What you should get |
|---|---|---|
| The tests | the smoke test and the browser tests, on the public example exports | the same checks passing, with the same package versions |
| Times and memory | Supplementary Table 2, the tables in [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | the same order of magnitude; they depend on the machine and on the data |
| Results on real datasets | Supplementary Table 2, Figures 2 and 3 | the same commands on the same public datasets (sections [9](#9-the-public-datasets) to [11](#11-the-figures)) |

## 1. Get the version the paper used

```bash
git clone https://github.com/FIVE-MGI/SODA.git soda
cd soda
git checkout v0.12.2
```

## 2. The environment

**Python 3.12 or 3.13, 64-bit.** The install script makes `soda-env` in the repository and
installs every package at one exact version from the lock file:

```bash
bash install.sh                                        # macOS / Linux
powershell -ExecutionPolicy Bypass -File install.ps1   # Windows
```

- To use one particular Python: `bash install.sh --python /path/to/python3.13`, or
  `install.ps1 -Python C:\path\to\python.exe`.
- By hand, the same set: make and activate a venv with Python 3.12 or 3.13, then
  `pip install -r web/SpatialViewer/requirements-lock.txt`.
- Check it: `python tools/check_install.py` imports every package, prints its version and
  checks the version rules the code depends on (zarr 2.x, tifffile older than 2025, Python
  3.12 or 3.13). Exit code 0 means everything is fine.

Where it was run:

| System | Python | How |
|---|---|---|
| Windows 11 x64 | 3.13 | the lock file was made here (pip freeze of a clean 3.13.9 venv) and the smoke test passes |
| Ubuntu (GitHub Actions) | 3.12 | `.github/workflows/smoke.yml` installs with `install.sh` and runs the smoke test on every push to FIVE-MGI/SODA (copies of SODA skip it) |
| macOS 12+ (Apple Silicon), Linux x86_64 | 3.12, 3.13 | every pinned version has a ready-made wheel (checked with a resolver); not run by us on a Mac |

Not covered by the lock file: Python 3.11 or older, Python 3.14, Intel Macs, Linux on ARM.
There the manual install (`requirements.txt`) gets the newest
versions the ranges allow, which may give different numbers.

**Node.js 18 or newer** for the JavaScript tests (the automated test uses Node 22).

## 3. Where the versions are pinned

| What | Where |
|---|---|
| Every Python package, one exact version | `web/SpatialViewer/requirements-lock.txt` (do not edit by hand; its header says how to refresh it) |
| The ranges the lock file is made from | `web/SpatialViewer/requirements.txt` |
| The two browser libraries (deck.gl 9.1.12, umap-js 1.4.0), with SHA-384 hashes | `web/SpatialViewer/libs.js` |
| Python and Node of the automated test | `.github/workflows/smoke.yml` (Python 3.12, Node 22) |
| The analysis settings (genes, PCs, neighbours, resolutions, seed) | constants at the top of `web/SpatialViewer/sectionumap.py` |

Each export records what made its clustering: `expr/<layer>/umap/index.json` holds the
settings (`params`, including the seed) and the versions of umap-learn, leidenalg, igraph and
numpy that ran (written by `web/SpatialViewer/sectionumap.py`).

## 4. Seeds

Everything random is seeded. The default seed is **42**.

| Where | Seed |
|---|---|
| Whole-section UMAP and Leiden at export (`sectionumap.py`: umap-learn, leidenalg, the sample for large layers); the protein squares use the same code | `SEED = 42` |
| The shuffled order each gene's molecules are written in (`molecules.py`) | `SEED = 42` |
| Draw a region in the browser (`lasso_worker.js`, `leiden.js`) | 42; Save JSON stores the seed with the shapes, so Load JSON reruns the same |
| Volcano plot, heatmap / violin sampling (`volcano.js`, `de_worker.js`, `plots.js`, `plots_worker.js`) | 42 |

**Threads do not change the result.** `prepare.py` caps the maths libraries' threads (at
most 8; `--threads <n>` or `SODA_THREADS=<n>` to change it). The thread count changes only the
last bits of some floating-point values; the exported UMAP coordinates and clusters came out
byte-identical with 1, 8 and 24 threads on the datasets compared. The smoke test checks this
(see `web/SpatialViewer/threadcap.py`).

## 5. The public example exports

Five of the datasets of section [9](#9-the-public-datasets) (`xenium_pub`, `visiumhd_pub`,
`phenocycler_pub`, `merscope_2`, `atera_wta_breast`), prepared with SODA's Prepare tab, are
online in one folder with its `datasets.json`:

```
https://fivestore.blob.core.windows.net/soda/examples/
```

Open them on the shared page, or from your own copy as in
[Run the public examples from your own copy of the code](docs/REFERENCE.md#run-the-public-examples-from-your-own-copy-of-the-code) in docs/REFERENCE.md, with
`index.html?data=https://fivestore.blob.core.windows.net/soda/examples/`. The tests open these
exports (sections [6](#6-the-smoke-test) and [7](#7-the-browser-tests)).

The other four (`cosmx_1`, `stereoseq_1`, `geomx_1`, `element_whtf1078`) are not redistributed, for licence
reasons (see the table in section 9): download them from their sources with the commands in
section [9](#9-the-public-datasets).

## 6. The smoke test

```bash
python tests/smoke_test.py
```

From the repository folder, with the environment active. It checks the tools and the public
example exports of section [5](#5-the-public-example-exports), read by default from
https://fivestore.blob.core.windows.net/soda/examples/: the tiles, the gene data,
and much more (the full list is at the top of `tests/smoke_test.py`). To use a
local copy of the exports instead, pass `--exports <folder>` (or set `SODA_TEST_DATA` to the
folder). With `--raw-data <folder>` (or `SODA_RAW_DATA`), the raw files laid out as in section
[9](#9-the-public-datasets), it also runs the pipeline (prepare, export) on them;
without it that part prints SKIPPED. It ends with
**SMOKE TEST PASSED: N checks**.

- `--root <dir>` sets the folder it writes to (default: `soda-smoke` in the temp folder);
  `--reuse` keeps earlier outputs; `--checks-only` runs no commands and only checks the
  outputs already there.
- The log is `smoke_test.log`, the summary `smoke_test_summary.json`, in that folder.
- Exit code 0: every check passed. 1: a check failed. 2: a command failed.
- Without the clustering packages the UMAP checks are skipped, and it says so.
- Without Node.js the JavaScript tests are skipped. Without Playwright the browser tests print
  **SKIPPED** and still pass: for a complete run, install Playwright (below) and make sure no
  line says SKIPPED.

## 7. The browser tests

Playwright is not a dependency of this repository. Install it once, in the repository folder
(it goes into `node_modules/`, which Git ignores), with its browsers:

```bash
npm install --no-save playwright@1.56
npx playwright install chromium webkit firefox
```

The performance numbers used Playwright 1.56. The tests also find Playwright through
`NODE_PATH` or `--playwright <folder holding node_modules>`, and its browsers through
`PLAYWRIGHT_BROWSERS_PATH`. Microsoft Edge is tested only where it is installed; a browser
that cannot be started is reported as SKIPPED on its own.

The browser tests open the public example exports of section
[5](#5-the-public-example-exports), at https://fivestore.blob.core.windows.net/soda/examples/;
to use a local copy, pass `--data-root <folder>` (or set `SODA_TEST_DATA`). The three
restricted datasets (`cosmx_1`, `geomx_1`, `stereoseq_1`) are tested only when
`SODA_TEST_PRIVATE_DATA` (or `--private-data-root`) points at a copy of them; otherwise
those cases print SKIPPED. The smoke test already runs most of
them. To run one by itself:

| Command | What it checks |
|---|---|
| `node tests/browsers_test.js` | the page on every example dataset in Chromium, WebKit (Safari's engine), Firefox and Edge, plus phone-sized windows; pixel comparison with Chromium |
| `node tests/phone_browser_test.js` | the image path in phone browsers (WebKit as an iPhone, Chromium), with each failure injected. Not run by the smoke test |
| `node tests/outlines_browser_test.js` | cell outlines, and what draws a subset of the cells with them |
| `node tests/ownres_browser_test.js` | loading your own results (CSV / TSV) into the page |
| `node tests/stdformats_browser_test.js` | the standard-format exports open |
| `node tests/compat_test.js` | the page opens exports made by older versions |
| `node tests/controls_browser_test.js` | one control for each job (Show on slide, Clear selection, Image opacity, the run buttons) on merscope_2 |
| `node tests/drawregion_test.js` | Draw a region: the UMAP and Leiden worker, its exact path and its fast mode |
| `node tests/prepare_browser_test.js` | the Prepare tab: it opens from the "No data connected yet" card, and its output matches what prepare.py writes for the same files. Run by the browser job of smoke.yml |
| `node tests/localfolder_browser_test.js` | opening an export folder on this computer (Chromium, Firefox, WebKit). Run by the browser job of smoke.yml |
| `node tests/viewlink_test.js`, `node tests/diag_test.js` | the view link and the `?diag=1` panel (Node only, no browser) |

Each file's header lists its options (`--only`, `--shots <dir>`, `--export <dir>` ...).
Playwright's WebKit is the WebKit engine, not Safari on an iPhone or a Mac; see
[Browser support](docs/REFERENCE.md#browser-support) for what was tested on real devices.

## 8. Times and memory

Supplementary Table 2 was measured on one workstation: an Intel Core i7-12700K (20 logical CPUs,
no pinning), 96 GB of memory, an NVIDIA GeForce RTX 4090, Windows 11, Node.js 26, with the data on
its local disk. Preparing ran the Prepare tab's code from the command line with Node.js
(`tools/perf/prepare_run.mjs`), one run per dataset. Opening and Draw a region ran in headless
Chromium (Playwright), the page served by a local server that answers like blob storage, with
Chrome's network emulation for the "home connection" (50 Mbit/s down, 10 up, 20 ms). Section
[10](#10-supplementary-table-2-times-and-memory) has the command for every row. Times depend on
the machine: expect the same order of magnitude.

The scripts are in `tools/perf/`; how to run them on your own data:
[docs/PERFORMANCE.md, Measure your own](docs/PERFORMANCE.md#measure-your-own).

## 9. The public datasets

Every real dataset in the paper is a public download. None of them is in this repository.

| Id | What | Source, licence | Download |
|---|---|---|---|
| `xenium_pub` | 10x Genomics Xenium, human breast cancer, replicate 1 (Janesick et al. 2023), the output bundle (Xenium Onboard Analysis 1.0.1) | 10x Genomics, CC BY 4.0 | 9,861,155,708 B |
| `visiumhd_pub` | 10x Genomics Visium HD, human colorectal cancer (FFPE), Space Ranger 4.0.1 | 10x Genomics, CC BY 4.0 | 15,912,158,814 B (binned outputs) + 11,098,424,743 B (full-resolution H&E) |
| `phenocycler_pub` | HuBMAP HBM274.QXJB.759, human lung, PhenoCycler-Fusion QPTIFF, 46 channels, 36,480 × 37,440 px | HuBMAP, doi:10.35079/HBM274.QXJB.759, CC BY 4.0 | 14,154,986,909 B |
| `cosmx_1` | NanoString CosMx SMI, non-small-cell lung cancer (FFPE), Lung9_Rep1 (2021 release), 20 FOVs | NanoString public data share; no dataset licence stated (Bruker Spatial Biology terms of use, research use only) | 2.95 GB |
| `merscope_2` | Vizgen MERSCOPE, human fetal colon, sample AAN4, one whole region without images | Zenodo 19450420, CC BY 4.0 | 275,238,975 B |
| `stereoseq_1` | STOmics Stereo-seq demo chip C04042E3, mouse whole brain (fresh frozen, H&E) | STOmics demo data (https://www.stomics.tech/col1317); no open licence stated, the site's terms apply (do not redistribute) | 4,497,528,479 B (3 files) |
| `geomx_1` | NanoString GeoMx DSP Spatial Organ Atlas, mouse embryo E11 (2 scans, 84 AOIs, mouse whole transcriptome) | NanoString Spatial Organ Atlas; no licence stated (Bruker Spatial Biology terms of use, research use only) | 3,525,766,712 B (2 files) |
| `atera_wta_breast` | 10x Genomics Atera preview, human breast cancer (FFPE), whole-transcriptome panel | 10x Genomics, CC BY 4.0 (https://www.10xgenomics.com/datasets/atera-wta-ffpe-human-breast-cancer) | 15,819,248,453 B (11 files and folders) |
| `element_whtf1078` | Element Biosciences AVITI24 Teton Atlas, optical pooled screening in A549 cells, run WHTF-1078 | Element Biosciences; no open licence stated (https://www.elementbiosciences.com/resources/teton-atlas-with-direct-in-sample-sequencing-optical-pooled-screening-a549-cells) | 14,193,950,720 B (1 file) |
| `merscope_crop` (Figure 3) | Vizgen MERSCOPE small data sample: a cropped region with its images (500 genes plus 50 blank control probes, 1,179 cells) | Zenodo 7852005, CC BY 4.0 | 129,368,282 B |

The commands below put each dataset in its own folder under `data/`. `curl -C -` resumes a
download that stopped; compare each file's size with the table afterwards. They run in bash
and in the Windows command prompt (Windows 10 and later ship `curl` and `tar`).

**xenium_pub.** Download, then unzip; this gives `data/xenium_pub/outs`:

```bash
curl -fL -C - --create-dirs -o data/xenium_pub/Xenium_FFPE_Human_Breast_Cancer_Rep1_outs.zip https://cf.10xgenomics.com/samples/xenium/1.0.1/Xenium_FFPE_Human_Breast_Cancer_Rep1/Xenium_FFPE_Human_Breast_Cancer_Rep1_outs.zip
```

```bash
python -m zipfile -e data/xenium_pub/Xenium_FFPE_Human_Breast_Cancer_Rep1_outs.zip data/xenium_pub
```

**visiumhd_pub.** The binned outputs and the full-resolution H&E:

```bash
curl -fL -C - --create-dirs -o data/visiumhd_pub/Visium_HD_Human_Colon_Cancer_binned_outputs.tar.gz https://cf.10xgenomics.com/samples/spatial-exp/4.0.1/Visium_HD_Human_Colon_Cancer/Visium_HD_Human_Colon_Cancer_binned_outputs.tar.gz
```

```bash
curl -fL -C - --create-dirs -o data/visiumhd_pub/Visium_HD_Human_Colon_Cancer_tissue_image.btf https://cf.10xgenomics.com/samples/spatial-exp/4.0.1/Visium_HD_Human_Colon_Cancer/Visium_HD_Human_Colon_Cancer_tissue_image.btf
```

Extract only the 8 µm and 16 µm bins (the default layers); this gives
`data/visiumhd_pub/binned_outputs/square_008um` and `square_016um`:

```bash
tar -xzf data/visiumhd_pub/Visium_HD_Human_Colon_Cancer_binned_outputs.tar.gz -C data/visiumhd_pub binned_outputs/square_008um/filtered_feature_bc_matrix.h5 binned_outputs/square_008um/spatial binned_outputs/square_016um/filtered_feature_bc_matrix.h5 binned_outputs/square_016um/spatial
```

**phenocycler_pub.** The HuBMAP server refuses curl's default User-Agent; `-A` sends a client
name instead (any honest name works):

```bash
curl -fL -C - --create-dirs -A "SODA-data-fetch/0.9" -o data/phenocycler_pub/D438-RLL-16B4-17_Scan1.qptiff https://assets.hubmapconsortium.org/be9e06cea900e49292b5668a6f3e1789/raw/images/D438-RLL-16B4-17_Scan1.qptiff
```

**cosmx_1.** From NanoString's public bucket: the flat files, the three per-FOV image folders
(FOVs F001 to F020), and the one raw morphology image the timed folder also held (SODA uses the
CellComposite images unless every FOV has a raw one, so it does not change the export):

```bash
curl -fL --create-dirs -o "data/cosmx_1/#1" "https://nanostring-public-share.s3.us-west-2.amazonaws.com/SMI/Lung9_Rep1/{Lung9_Rep1_exprMat_file.csv,Lung9_Rep1_metadata_file.csv,Lung9_Rep1_fov_positions_file.csv,Lung9_Rep1_tx_file.csv,SMI-ReadMe.html}"
```

```bash
curl -fL --create-dirs -o "data/cosmx_1/CellComposite/CellComposite_F#1.jpg" "https://nanostring-public-share.s3.us-west-2.amazonaws.com/SMI/Lung9_Rep1/CellComposite/CellComposite_F[001-020].jpg"
```

```bash
curl -fL --create-dirs -o "data/cosmx_1/CellLabels/CellLabels_F#1.tif" "https://nanostring-public-share.s3.us-west-2.amazonaws.com/SMI/Lung9_Rep1/CellLabels/CellLabels_F[001-020].tif"
```

```bash
curl -fL --create-dirs -o "data/cosmx_1/CompartmentLabels/CompartmentLabels_F#1.tif" "https://nanostring-public-share.s3.us-west-2.amazonaws.com/SMI/Lung9_Rep1/CompartmentLabels/CompartmentLabels_F[001-020].tif"
```

```bash
curl -fL --create-dirs -o data/cosmx_1/ResegmentationImages/20210706_105344_S1_C902_P99_N99_F001_Z001.TIF https://nanostring-public-share.s3.us-west-2.amazonaws.com/SMI/Lung9_Rep1/ResegmentationImages/20210706_105344_S1_C902_P99_N99_F001_Z001.TIF
```

**merscope_2.** Download, then unzip; this gives `data/merscope_2/AAN4`:

```bash
curl -fL -C - --create-dirs -o data/merscope_2/AAN4.zip https://zenodo.org/records/19450420/files/AAN4.zip
```

```bash
python -m zipfile -e data/merscope_2/AAN4.zip data/merscope_2
```

**stereoseq_1.** The registered H&E, the bin GEF and the cell bin GEF:

```bash
curl -fL --create-dirs -o "data/stereoseq_1/#1" "https://demo.stomicsdb.tech/C04042E3_Mouse_Whole_Brain_Stereo-seq_FF_V1.3_HE/outs/{C04042E3_HE_regist.tif,C04042E3.raw.gef,C04042E3.cellbin.gef}"
```

**geomx_1.** The workflow-and-counts archive and the scan images, from the Spatial Organ Atlas
bucket:

```bash
curl -fL --create-dirs -o "data/geomx_1/#1" "https://external-soa-downloads-p-1.s3.us-west-2.amazonaws.com/{mu_dev_E11_workflow_and_counts_files.tar.gz,mu_dev_E11_image_files.tar.gz}"
```

```bash
tar -xzf data/geomx_1/mu_dev_E11_workflow_and_counts_files.tar.gz -C data/geomx_1
```

```bash
tar -xzf data/geomx_1/mu_dev_E11_image_files.tar.gz -C data/geomx_1
```

The timed run read the DCC archive as it is and the probe kit unzipped:

```bash
python -m zipfile -e data/geomx_1/mu_dev_E11_workflow_and_count_files/workflow/pkc/Mm_R_NGS_WTA_v1.0.zip data/geomx_1/mu_dev_E11_workflow_and_count_files/workflow/pkc/Mm_R_NGS_WTA_v1.0_unzipped
```

**atera_wta_breast.** From the dataset page above, download the output files and put them in
`data/atera_wta_breast`, so that it holds `experiment.xenium`, `cells.parquet`,
`transcripts.parquet`, `cell_feature_matrix.h5`, the `morphology_focus` folder and the other
files of the bundle directly.

**element_whtf1078.** From the Teton Atlas page above, download the run archive
`WHTF-1078_20251112T053054Z.tar` into `data/element_whtf1078` (it stays packed).

**merscope_crop (Figure 3).** Download, then unzip into a folder named `merscope_crop`. That
folder should hold `detected_transcripts.csv`, `images/` and `vpt-run/` directly; if they land
in a subfolder, move them up:

```bash
curl -fL -C - --create-dirs -o data/vizgen_sample.zip https://zenodo.org/records/7852005/files/vizgen_sample.zip
```

```bash
python -m zipfile -e data/vizgen_sample.zip data/merscope_crop
```

## 10. Supplementary Table 2: times and memory

Run every command from the repository folder, with the machine otherwise quiet. You need
Node.js 20 or later and, for the opening times, Playwright as in section
[7](#7-the-browser-tests).

**Prepare.** One run per dataset with the Prepare tab's code and its default settings (JPEG tiles,
the whole-section UMAP and Leiden on). The inputs and options of each dataset are in
`tools/perf/prepare_cases.json`, with the paths of section 9:

```bash
node --max-old-space-size=32768 tools/perf/prepare_run.mjs --case <id> --out export --scratch-root scratch
```

for each of the nine ids `visiumhd_pub`, `xenium_pub`, `cosmx_1`, `merscope_2`, `stereoseq_1`,
`geomx_1`, `phenocycler_pub`, `atera_wta_breast`, `element_whtf1078`. Each run writes the export
folder `export/<id>/` and `export/<id>.run.json`, whose `seconds` is the Prepare time and
`peakRssMb` the peak memory. The export size is the size of `export/<id>/`.

**Opening.** For each of the nine exports, once unthrottled and once on the home connection,
5 runs each:

```bash
node tools/perf/bench_open.js --data-root export --ds <id> --net none --reps 5 --genes top --csv open.csv --out open_logs
```

```bash
node tools/perf/bench_open.js --data-root export --ds <id> --net home --reps 5 --genes top --csv open.csv --out open_logs
```

**Draw a region → Run UMAP**, on the 8 µm bins of `visiumhd_pub`. The regions are three circles
around one centre (the median position of the bins with at least 10 UMI) that hold 1,000,
10,000 and 50,000 such bins, each a 72-point polygon as the page's circle tool draws it, in a
JSON file `{"regions": [{"target": 1000, "points": [[x, y], ...]}, ...]}` (image pixels).
Make it with:

```bash
node tools/perf/select_regions.mjs export/visiumhd_pub 008um regions_visiumhd_pub.json 1000 10000 50000
```

```bash
node tools/perf/bench_open.js --mode region --data-root export --ds visiumhd_pub --layer 008um --regions regions_visiumhd_pub.json --leiden off,on --reps 3 --timeout-s 1800 --csv region.csv --out region_logs
```

**The medians** of the opening and region times:

```bash
python tools/perf/summarize.py open.csv region.csv
```

## 11. The figures

**Figure 2** is the public examples site (section [5](#5-the-public-example-exports)) on
`visiumhd_pub`, in SODA 0.12.2. **Supplementary Figure 2** shows the five example datasets there.
To use your own export, serve it and the page as in
[ADVANCED.md, Your own computer](docs/ADVANCED.md#your-own-computer):

```bash
python web/SpatialViewer/static_serve.py export 8765
```

```bash
python -m http.server 8766 --directory web/SpatialViewer
```

and open `http://localhost:8766/index.html?static=http://localhost:8765&ds=visiumhd_pub`.

**Figure 3** shows the six hosting steps of [SHARE_YOUR_DATA.md](docs/SHARE_YOUR_DATA.md)
on `merscope_crop`: make your own copy of the SODA template and turn on GitHub Pages; open the
site's **Prepare** tab, choose the `merscope_crop` folder and an output folder, and click
**Start** (default settings); upload the export folder to cloud storage (the figure shows
Azure Blob Storage); turn on public read and allow the site's address in the CORS settings;
paste the storage folder's address into `config.js`; open the site and check the dataset.
The panels are screenshots of those steps.

## If your result differs

- Check the versions first: `python tools/check_install.py`, and the `versions` block in
  `expr/<layer>/umap/index.json` of both exports.
- A different Python, operating system or package version may move UMAP coordinates
  slightly and so renumber clusters.
- Open an issue (see [README, For developers](README.md#for-developers)).
