# The advanced way

[SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md) is enough to share your data. This page is for
everything past that.

- [Prepare with Python: the notebook](#prepare-with-python-the-notebook)

1. [Other places for your data and the page](#1-other-places-for-your-data-and-the-page)
2. [Private data with a password](#2-private-data-with-a-password)
3. [Your own labels, groups, colours and stains](#3-your-own-labels-groups-colours-and-stains)
4. [Every notebook setting](#4-every-notebook-setting)
5. [Your own clusters and UMAP](#5-your-own-clusters-and-umap)
6. [Marker lists for suggested names](#6-marker-lists-for-suggested-names)
7. [Changing the code](#7-changing-the-code)
8. [Many datasets at once, without the notebook](#8-many-datasets-at-once-without-the-notebook)

---

## Prepare with Python: the notebook

Most people use the **Prepare** tab instead. Use the notebook (`notebooks/SODA_pipeline.ipynb`)
to prepare a whole folder of datasets in one run, to use your own marker list, or to get the
paper's exact numbers. Then put the export online as in [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md),
Steps 4 to 7.

| Word | Meaning |
|---|---|
| **Terminal** | a window where you type commands. Windows: Start menu → type `PowerShell` → open it. Mac: Spotlight (⌘ Space) → type `Terminal` → open it. Paste with right-click (Windows) or ⌘ V (Mac); press Enter to run. |
| **Notebook** | a page in your browser made of boxes ("cells"). Each box runs one step; its answer appears under it. |
| **Run a cell** | click inside the box and press **Shift + Enter**. `[*]` beside it means "working"; a number means "done". |

**Memory:** most datasets need a few GB; the largest need 8 to 16 GB
([REFERENCE.md, Requirements](REFERENCE.md#requirements)).

### Install (once, about 15 minutes)

#### Step 1. Install Python

SODA needs **Python 3.13** (3.12 also works).

- **Windows:** go to https://www.python.org/downloads/windows/, download the latest
  **Python 3.13** "Windows installer (64-bit)", run it, tick **Add python.exe to PATH** on the
  first screen, then **Install Now**.
- **Mac:** go to https://www.python.org/downloads/macos/, download the latest **Python 3.13**
  "macOS 64-bit universal2 installer", open it and click through.

#### Step 2. Get SODA

1. On https://github.com/FIVE-MGI/SODA click the green **Code** button → **Download ZIP**.
2. Unzip it to a short path.
3. Rename the folder to `soda`: `C:\soda` (Windows) or `~/soda` (Mac).

With Git: `git clone https://github.com/FIVE-MGI/SODA.git soda` does the same.

#### Step 3. Install SODA's packages

Open a terminal and paste these lines one at a time (Enter after each).

**Windows (PowerShell):**
```powershell
cd C:\soda
```
```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

**Mac (Terminal):**
```bash
cd ~/soda
```
```bash
bash install.sh
```

Check: the second line ends with **`SODA is installed`**.

Where the script stops (Intel Macs, Linux on ARM, Python 3.10 or 3.11): make and activate a
virtual environment yourself, then run
`pip install -r web/SpatialViewer/requirements.txt jupyter`.

### Prepare your data (on your computer)

#### Step 4. Open the SODA notebook

1. In the same terminal, run `soda-env\Scripts\jupyter lab` (Windows) or
   `soda-env/bin/jupyter lab` (Mac). A browser tab called **JupyterLab** opens. Keep the
   terminal open.
2. On the left, double-click **notebooks** → **SODA_pipeline.ipynb**.
3. Run the first code cell (under **0. Setup**). Check: no line says `MISSING` or `PROBLEM`.

In VS Code instead: open the `soda` folder, open `notebooks/SODA_pipeline.ipynb`, and pick the
kernel **`soda-env`** (top right, **Select Kernel**).

Commands that start with `powershell`, `bash` or `soda-env` go in a **terminal**, never in the
notebook.

#### Step 5. Make a work folder and put your data in it

1. Make a folder on a disk with plenty of space, e.g. `D:\SODA_work` (Windows) or `~/SODA_work` (Mac).
2. Inside it, make a folder **`inputs`**.
3. Inside `inputs`, make **one folder per dataset** ([One folder per dataset](#one-folder-per-dataset)).
4. Copy (don't move) your instrument's files into them.

```
SODA_work/
  inputs/
    mouse_brain_hd/        ← a Space Ranger outs/ folder + the full-resolution microscope image
    tumour_xenium/         ← a Xenium output folder, unzipped
```

The folder name is shown on the website: use a plain name such as `mouse_brain_hd`, never a
patient ID, a sample number or a date.

#### Step 6. Settings

1. In the cell that starts with `WORK =` (under **Settings: edit this cell**), put your work folder:
   ```python
   WORK = r"D:\SODA_work"      # Mac: WORK = "/Users/<you>/SODA_work"
   ```
2. Run it.
3. Run the **Advanced settings** cell. You may change nothing. Every setting:
   [section 4](#4-every-notebook-setting).

#### Step 7. Check, prepare, export, look

Run these sections in order; each says when it is done.

1. **1. Put your files here**: it lists your dataset folders.
2. **2. Check the inputs**: each dataset's table should say **certain**.
   - **NOT SURE: pick one**: copy the printed line into the `OPTIONS` cell, then run it again.
   - **missing**: add the file the table names to the folder.
   - A nicer name: add `"mouse_brain_hd": {"label": "Mouse brain, Visium HD"},` to `OPTIONS`.
3. **3. Prepare and export**: minutes to an hour per dataset. Check: no `FAILED`.
   `SODA_work/export/` now holds one folder per dataset and a `datasets.json`.
4. **4. Look before you upload**: run `sizes()`, then `preview()`, and click the **first link**.
   Check every dataset.
5. Delete the `#` before `stop_preview()` and run it.

Then put `SODA_work/export` online as in
[SHARE_YOUR_DATA.md, Step 4](SHARE_YOUR_DATA.md#step-4-upload-the-folder-to-your-cloud-storage)
onwards.

**Adding datasets later:** put the new folder with the others, run the notebook again, and
upload the `export` folder again (replace existing files).

### If something goes wrong with the notebook

| What you see | What to do |
|---|---|
| Step 3: "SODA needs 64-bit Python 3.12 or 3.13", or no suitable Python was found | install Python 3.13 (Step 1), open a new terminal, run Step 3 again. Python 3.14 does not work yet |
| Step 3: red text, no `SODA is installed` | run the same line again; if it fails again, copy the last 20 lines into a [GitHub issue](https://github.com/FIVE-MGI/SODA/issues) |
| a package is missing or has the wrong version | run `python tools/check_install.py`; it says which |
| Step 4: `jupyter` not found | run Step 3 again |
| Step 7.2: NOT SURE / missing | follow what the table says; what each instrument needs: [PREPARING_DATA.md](PREPARING_DATA.md) |
| Step 7.3: "ran out of memory" | prepare one dataset at a time, or use a computer with more memory ([how much](REFERENCE.md#requirements)) |

### The command line

Run these from the `soda` folder with the environment active: `source soda-env/bin/activate`
(Mac, Linux) or `soda-env\Scripts\Activate.ps1` (Windows).

1. `python web/SpatialViewer/prepare.py <kind> ...` reads the instrument output into a cache folder.
2. `python web/SpatialViewer/prepare.py export ...` writes the export folder you upload.

Single-cell RNA-seq has only one step: `prepare.py rnaseq ... --dest export`. Each kind's command:
[PREPARING_DATA.md](PREPARING_DATA.md).

**Unzip every zipped instrument output into a folder first.** The Python tools do not read a
zipped output. (The browser Prepare tab does.)

#### Not sure what you have? Let SODA look

1. See what a folder holds (writes nothing):
   ```bash
   python web/SpatialViewer/prepare.py detect path/to/folder
   ```
2. Prepare it:
   ```bash
   python web/SpatialViewer/prepare.py auto --src path/to/folder --id my_dataset --out cache
   ```

`auto` passes on the kind's own options (`--label`, `--pixel-size`, `--bins`, `--no-transcripts` ...).
For single-cell RNA-seq give `--dest export` instead of `--out cache`.

| Verdict | What to do |
|---|---|
| certain | nothing: `auto` runs it |
| ambiguous (exit code 3) | add one of the printed options, e.g. `--kind visium --image "path/to/he.tif"` |
| incomplete (exit code 4) | add the file it names, or unzip the output |
| unknown (exit code 5) | check the path; give `--kind` |

`--kind` is one of `visium`, `xenium`, `cosmx`, `merscope`, `stereoseq`, `geomx`, `tiff`,
`akoya`, `rnaseq`, `anndata`, `omezarr`, `spatialdata`. File options such as `--image`, `--gef`
or `--cells-dir` settle an open choice. A folder holding several datasets: run `auto` once per
dataset, or use `prepare.py batch` ([section 8](#8-many-datasets-at-once-without-the-notebook)).
`detect path --json` prints the report for scripts.

#### Export

```bash
python web/SpatialViewer/prepare.py export --id mouse_brain_hd --out cache --dest export
```

| Option | Meaning |
|---|---|
| `--id` | the dataset to export |
| `--out` | the cache folder `prepare.py` wrote into |
| `--dest` | where to write `<dest>/<id>/` |
| `--fmt jpg\|png` | tile format. `jpg` (default) is smaller. `png` keeps exact intensities. |
| `--threads` | threads for maths, default 8 (`SODA_THREADS` does the same) |
| `--no-umap` | skip the UMAP, clusters and suggested cell types ([REFERENCE.md](REFERENCE.md#clustering-and-the-whole-section-umap)) |

- An interrupted export: run the same command again.
- After you prepare a dataset again (new crop, new image): delete `<dest>/<id>/` before exporting again.
- Then write the list of datasets: `python web/SpatialViewer/catalog.py <export folder>`.

---

## 1. Other places for your data and the page

The main way is [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md). The other ways:

### Your own computer

Click **Open a folder on this computer** on any SODA page
([REFERENCE.md](REFERENCE.md#look-at-an-export-on-your-own-computer)). Nothing is uploaded.

With Python instead, from the `soda` folder with the environment active:

1. In one terminal: `python web/SpatialViewer/static_serve.py export 8765`
2. In a second terminal: `python -m http.server 8766 --directory web/SpatialViewer`
3. Open `http://localhost:8766/index.html?static=http://localhost:8765&ds=<dataset id>`.
4. Press Ctrl+C in each terminal to stop.

Serve the export folder with `static_serve.py`, not `python -m http.server`. On Windows, if
`python` is not found, try `py`.

### A `?data=` link

Any SODA site without a password opens another folder named in its address:
`<SODA site>/?data=<storage folder address>`, for example
`https://sidolans01.mgifive.org/SODA-examples/?data=https://smithlabsoda.blob.core.windows.net/soda/export/`.

- The storage's CORS rule must allow that site's address (here `https://sidolans01.mgifive.org`).
- The page title and settings are that site's, apart from what your `datasets.json` sets.
- A password site opens such links only with `allowDataLinks: true` in its `config.js`.

### A link with a read pass

The folder stays private; the link carries a read-only pass. On Azure:

1. Open the container → **Shared access tokens**.
2. Set Permissions to **Read** only, and an expiry date.
3. Click **Generate SAS token and URL**.
4. Put the storage folder address with the pass after `?data=`.

**Anyone with the link can read the folder until the pass expires.** Send it like a password.
Never put it in a paper or in `config.js`. **Copy link to this view** keeps the pass.

### Any web server

Only for data that may be public: anyone who has the address can download the files.

1. Copy the whole `web/SpatialViewer/` folder (with `prepare/`) to the server.
2. Copy the export folder to the server. Never the prepare cache.
3. Put the address of the export folder (the one holding `datasets.json`) in `config.js`, as
   in [SHARE_YOUR_DATA.md, Step 6](SHARE_YOUR_DATA.md#step-6-connect-your-data). A relative
   address such as `data: "data/"` works.

#### What the host must do

- **Serve files by exact name**, case-sensitive, unchanged.
- **Answer HTTP Range requests** with `206 Partial Content`. Do not compress the `.pack` files.
  A host without Range fails for gene packs over 160 MB (`packWholeMaxMB` in `config.js`).
- **Allow cross-origin reads, if the data is on a different site than the page**:
  `Access-Control-Allow-Origin: <page origin>` (or `*` for public data),
  `Access-Control-Allow-Headers: Range` and
  `Access-Control-Expose-Headers: Content-Range, Content-Length`.
- **Content types:** tiles as `image/png` or `image/jpeg`; `.json`, `.bin` and `.pack` may be
  `application/octet-stream`.
- **Many files:** check your host's limits on file count, file size and total size first
  ([checklist](#before-you-upload-checklist), step 4).

#### Host notes

- **GitHub Pages:** at most 1 GB.
- **nginx**, when data and page are on different host names:

  ```nginx
  location /viewer-data/ {
      add_header Access-Control-Allow-Origin "https://viewer.example.org" always;
      add_header Access-Control-Expose-Headers "Content-Range, Content-Length" always;
      add_header Access-Control-Allow-Headers "Range" always;
      types { application/json json geojson; application/octet-stream bin pack; image/png png; image/jpeg jpg; }
      gzip off;
  }
  ```

- **IIS:** add MIME maps for `.bin` and `.pack` (`application/octet-stream`) and `.geojson`
  (`application/json`).
- **Blob storage (Azure, AWS S3, Google Cloud Storage):**
  [SHARE_YOUR_DATA.md, Steps 4 and 5](SHARE_YOUR_DATA.md#step-4-upload-the-folder-to-your-cloud-storage).

### Getting SODA's later fixes

Your copy does not change when SODA does. To get a newer SODA:

1. Rename your old copy (**Settings → General → Repository name**).
2. Make a new copy with the old name (**Use this template** again).
3. Paste your `config.js` into it.
4. Upload your logos.
5. Turn on its Pages as before.
6. Archive the old copy.

With git instead: `git remote add soda https://github.com/FIVE-MGI/SODA.git` once, then
`git pull soda main --allow-unrelated-histories` (later: `git pull soda main`), and resolve
the conflicts (at least `config.js`).

## 2. Private data with a password

- **Password site on Azure** (needs your IT or cloud administrator):
  [deploy/azure/README.md](../deploy/azure/README.md).
- **A link with a read pass:** [above](#a-link-with-a-read-pass).

Keep in mind:

- A password site does not open `?data=` links unless `config.js` sets `allowDataLinks: true`.
- `config.js` is sent to every visitor before the password is asked. Put no name in it that
  identifies a person.
- Whoever opens a **Copy link to this view** link is asked for the password.
- Another cloud needs its own password function that answers like the Azure one
  ([deploy/azure/README.md](../deploy/azure/README.md#what-the-function-does-for-reviewers)).

### Before you upload: checklist

1. **Read the labels yourself** for patient or sample identifiers: dataset labels in
   `config.js` and `manifest.json`, channel names, overlay and region names, and RNA-seq
   colour-by values. See
   [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md#before-you-start-who-may-see-the-data).
2. **No local paths.** Run this; no output is the good result.

   ```bash
   grep -rl -e "C:\\\\" -e "/Users/" -e "/home/" export/my_dataset --include=*.json
   ```

   Windows PowerShell:

   ```powershell
   Get-ChildItem export\my_dataset -Recurse -Include *.json | Select-String -SimpleMatch -Pattern ':\\', '/Users/', '/home/' | Select-Object -First 5
   ```

3. **Export finished cleanly.** The export log says `[export] verified N channel(s) against
   the pyramid` and has no line starting with `***`. If it has one, do what that line says.
4. **Count files and size** against your host's limits.

   macOS / Linux:

   ```bash
   find export/my_dataset -type f | wc -l
   du -sh export/my_dataset
   ```

   Windows PowerShell (`Count` is the number of files, `Sum` the bytes):

   ```powershell
   Get-ChildItem export\my_dataset -Recurse -File | Measure-Object -Property Length -Sum
   ```

5. **Open the exact folder on your computer** ([your own computer](#your-own-computer)) and click
   through every layer, gene panel and the UMAP view.
6. **Upload only the export.** Not the cache folder, not the raw instrument output.
7. **Permission.** Make sure your data-use agreement, consent and IRB approval allow
   sharing in the form you chose (public link or password).

## 3. Your own labels, groups, colours and stains

Dataset names, headings, the dataset opened first and which stains show are set in
**`datasets.json`**, next to your data. Edit it in any text editor and upload only that file
again. Every setting: [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md#what-you-can-change-in-datasetsjson-optional).

The rest is in **`web/SpatialViewer/config.js`**, in your own copy (on GitHub: the pencil icon).
Copy the lines you need from [`config.example.js`](../web/SpatialViewer/config.example.js).

| What | In `config.js` |
|---|---|
| title at the top of the page | `brand.title` |
| line under the title | `brand.byline` |
| "Link to paper" | `paperUrl` |
| logos | `brand.logos`; put the image files next to `config.js` |
| stains left out of every dataset | `hideChannels`, one pattern (default: open, blank, empty, unused, none) |
| UMAP cluster label positions | `labelPositions` |
| gene colours | `geneColors` |
| molecule colours | `moleculeColors` |
| cluster colours | come with your own clusters ([section 5](#5-your-own-clusters-and-umap)); `catMinLuminance` and `labelMinLuminance` set how dark a colour may be |

Stain colours and display windows are set in the page (View tab) and are not saved in either file.

## 4. Every notebook setting

In the "Advanced settings (optional)" cell of
[`notebooks/SODA_pipeline.ipynb`](../notebooks/SODA_pipeline.ipynb), Section 0. Only `WORK`
needs filling in. Run the cell even if you change nothing.

| Setting | Default | What it does |
|---|---|---|
| `WORK` | `D:\SODA_work` | one folder on a big disk; `inputs/`, `cache/` and `export/` go inside. Plan for 2-3 times the size of your raw files |
| `TITLE` | empty | the name of the collection at the top of the page; empty keeps the title in `datasets.json` |
| `TILE_FORMAT` | `"jpg"` | image tiles as JPEG (smaller) or `"png"` (exact intensities) |
| `VISIUM_BINS` | `"008um,016um"` | the Visium HD bin sizes to keep. Add `002um` for the 2 µm layer (very large) |
| `MARKERS` | `{"visium": "", "proteomics": ""}` | marker lists for suggested cluster names ([section 6](#6-marker-lists-for-suggested-names)); empty uses the general list. `"visium"` is for all gene data, `"proteomics"` for protein images |
| `INCLUDE_IDS` | `True` | the barcode / cell id lists in the export; `False` writes none ([below](#barcode-and-cell-id-lists)) |
| `REBUILD` | `False` | `True` prepares and exports datasets again; also delete `export/<id>/` first |

One more, outside Section 0: **`OPTIONS`** (Section 2), settings per dataset, [below](#settings-per-dataset-options).

### One folder per dataset

```
inputs/
  nerve_section1/      <- for example a Space Ranger outs/ folder + the microscope image
  tumour_xenium/       <- a Xenium output folder, unzipped
  slide_07.qptiff      <- one image file (QPTIFF, OME-TIFF) or one .h5ad can sit here on its own
```

- The folder name becomes the dataset id (letters, digits, `_` and `-`). No patient or sample
  identifiers.
- A name starting with `_` or `.` is skipped: keep things that are not datasets there.
- What each folder must hold: [PREPARING_DATA.md](PREPARING_DATA.md). For Visium: Space Ranger's
  `outs/` folder **and the full-resolution image you gave `spaceranger count --image`** (not
  `tissue_hires_image.png`).
- **Unzip every zipped output first.** A `run1.zip` next to its unzipped folder `run1/` is skipped.
- Big files you do not want to copy: set `src` in `OPTIONS` to where they are.
- Your own UMAP and clusters: put `my_umap.csv`, `my_clusters.csv` or `my_analysis.h5ad` in the
  dataset folder and set `user_layer` (e.g. `"008um"`) in `OPTIONS`
  ([Your own UMAP and clusters](#your-own-umap-and-clusters-seurat-scanpy)).

### Settings per dataset (OPTIONS)

`OPTIONS` (Section 2) is keyed by dataset id (the folder's name). Leave a dataset out to use
the defaults. `prepare.py batch --options options.json` takes the same keys as JSON.

```python
OPTIONS = {
    "my_folder":     {"kind": "xenium"},
    "my_visium":     {"kind": "visium", "image": r"E:\scans\he_fullres.tif"},
    "neuroma_panel": {"label": "Painful neuroma", "pixel_size": 0.5},
    "big_scan":      {"src": r"E:\scans\slide_07.qptiff", "label": "Whole slide"},
}
```

Each key is the command option of the same name in [PREPARING_DATA.md](PREPARING_DATA.md)
(`pixel_size` is `--pixel-size`, and so on).

| Key | Meaning |
|---|---|
| `kind` | what the folder is: `"visium"`, `"xenium"`, `"cosmx"`, `"merscope"`, `"stereoseq"`, `"geomx"`, `"tiff"` (one image file), `"akoya"` (one TIFF per marker), `"rnaseq"`, `"anndata"`, `"omezarr"` or `"spatialdata"` |
| `label` | the name the picker shows, e.g. `"Normal nerve"` (no sample IDs) |
| `group` | picker heading: `"proteomics"`, `"transcriptomics"` or `"scrnaseq"` (set automatically) |
| `src` | use files from another place instead of the `inputs/` subfolder |
| `markers` | a marker list for this dataset only |
| `outs` | Visium: Space Ranger's `outs/` folder, when it is somewhere else |
| `image` | Visium: the full-resolution image, when it is not next to `outs/` or several TIFFs are. Stereo-seq: the registered image. GeoMx: a scan, or a list of scans |
| `pixel_size` | µm per full-resolution pixel, when the file does not carry it |
| `channels` | `tiff` and `omezarr`: channel names in order, comma-separated |
| `crop`, `flip` | `tiff`, `akoya`, `visium`: `"x0,y0,x1,y1"` / `"h"`, `"v"` or `"hv"` |
| `image_scale` | Visium and spatial AnnData: your image width ÷ the width of the image the positions belong to |
| `cells`, `nuclei`, `cells_units` | protein images: your own segmentation, full path ([Your own cell segmentation](PREPARING_DATA.md#your-own-cell-segmentation-a-cells-layer)) |
| `gef`, `gem`, `cellbin`, `tissue_mask`, `bins` | Stereo-seq: files instead of the ones picked; bin sizes (default `"20,50,100"`) |
| `dcc`, `pkc`, `annotation`, `sheet`, `layout`, `keep_slide_names` | GeoMx: files instead of the ones found (`pkc` and `annotation` may be lists); the annotation sheet; `"grid"`; `True` keeps slide names |
| `no_cells` | Xenium, CosMx, MERSCOPE: `True` skips the cells layer |
| `no_transcripts` | Xenium, CosMx, MERSCOPE, SpatialData: `True` skips the molecules |
| `qv_min` | Xenium only: lowest transcript quality value kept (default 20) |
| `images` | CosMx: `"morphology"`, `"composite"` or `"none"`; MERSCOPE: `"none"` |
| `z` | CosMx, MERSCOPE, OME-Zarr, SpatialData: the image plane (default the middle one) |
| `cells_dir` | MERSCOPE only: the segmentation run's folder when there are several |
| `h5ad`, `embedding` | single-cell RNA-seq: the `.h5ad` file; which `obsm` key is the map (default `X_umap`) |
| `mtx`, `umap`, `obs` | single-cell RNA-seq from a 10x matrix folder: the matrix folder, the UMAP CSV, and a list of colour-by CSVs |
| `library`, `matrix`, `spatial_key`, `image_res`, `layer_kind`, `coords_um`, `no_user_clusters` | spatial AnnData ([PREPARING_DATA.md](PREPARING_DATA.md#standard-formats-spatial-anndata-ome-zarr-spatialdata)) |
| `table`, `region`, `coordinate_system`, `image_element`, `points` | SpatialData: which element to read when the store leaves a choice open |
| `series` | OME-Zarr written by bioformats2raw: the series to read (default 0) |
| `user_layer` | the layer your own UMAP / clusters belong to, e.g. `"008um"`, `"016um"`, `"spots"` or `"cells"` (needed when you give them) |
| `user_umap`, `user_obs`, `user_h5ad` | your files; defaults `my_umap.csv`, `my_clusters.csv` (and `my_clusters_*.csv`), `my_analysis.h5ad` in the dataset folder |
| `user_embedding`, `user_columns`, `user_barcode_prefix`, `user_barcode_suffix`, `user_replace` | as the `--user-*` options in [section 5](#your-own-umap-and-clusters-seurat-scanpy) |

### Barcode and cell id lists

Every export holds each layer's barcodes or cell ids by default. *Save barcodes (CSV)* and
[your own results](#load-your-own-results-in-the-viewer-no-new-export) need them.

- **To leave them out:** `--no-ids` (export or batch) or `INCLUDE_IDS = False` (notebook). The
  Prepare tab has no switch for this.
- **To add them later:** export again without `--no-ids`.
- A layer whose ids do not match the instrument's own format (e.g. a merge prefix such as `S1_`)
  gets no list and a `***` line in the export log.
- Another platform's id format: add a regular expression to `FORMATS` in
  `web/SpatialViewer/layerids.py`.
- Ids of other data are not checked: read them before you share a public link.

## 5. Your own clusters and UMAP

Two ways:

- **At export** (everyone who opens the export sees them): below.
- **In the page** (no new export): [Load your own results in the viewer](#load-your-own-results-in-the-viewer-no-new-export).

### Your own UMAP and clusters (Seurat, scanpy)

In the notebook: put `my_umap.csv` and `my_clusters.csv` (or one `my_analysis.h5ad`) in the
dataset folder and set `user_layer` in `OPTIONS`. On the command line:

```bash
python web/SpatialViewer/prepare.py export --id sample1 --out <cache> --dest <export> \
    --user-layer 008um --user-umap my_umap.csv --user-obs my_clusters.csv
```

| Option | File |
|---|---|
| `--user-layer` | the layer: e.g. `008um`, `016um`, `spots` or `cells`. The barcodes must be that layer's |
| `--user-umap umap.csv` | `barcode,UMAP_1,UMAP_2` |
| `--user-obs clusters.csv` | `barcode,<column>,...`, repeatable. A column `<name>_color` with `#rrggbb` values gives the colours of `<name>` |
| `--user-h5ad analysis.h5ad` | instead of the CSVs: obs columns, `obsm/X_umap` (or `--user-embedding <key>`) and the `uns/<column>_colors` palettes |
| `--user-columns a,b` | only these columns (default: every usable one) |
| `--user-barcode-prefix S1_` / `--user-barcode-suffix _2` | a merged object holding several sections: keep this section's barcodes |
| `--user-replace` | leave SODA's Leiden clusterings out |

- An export that already exists: export again with the `--user-*` options.
- Cells: the barcode column is the platform's cell id (`barcode`, `cell_id` or `cell`).
- To take them out: export again without the `--user-*` options.

**From Seurat** (R):

```r
emb <- Embeddings(obj, "umap"); write.csv(emb, "my_umap.csv")
meta <- obj@meta.data[, c("seurat_clusters", "cell_type")]; write.csv(meta, "my_clusters.csv")
# colours (optional): meta$cell_type_color <- my_palette[as.character(meta$cell_type)]
```

**From scanpy** (Python):

```python
import pandas as pd
pd.DataFrame(adata.obsm["X_umap"][:, :2], index=adata.obs_names, columns=["UMAP_1", "UMAP_2"]).to_csv("my_umap.csv")
adata.obs[["leiden", "cell_type"]].to_csv("my_clusters.csv")      # or pass the .h5ad itself with --user-h5ad
```

**Messages you may see:**

- The export stops when under 50 % of your barcodes are found. It shows examples of both: usually
  the wrong `--user-layer`.
- A warning when some are not found. The rest is imported; the others show as "not assigned".
- Two sections whose barcodes clash: pick one with `--user-barcode-prefix` / `-suffix`.
- Older Visium caches read the barcodes from the Space Ranger `outs` folder: keep it reachable,
  or run `prepare.py visium` again.

### Load your own results in the viewer (no new export)

1. Open **Analyze** → **More options** → **Your own results**.
2. Click **Load your own results...** (or drop the file on the page). The file is not uploaded.
3. Check the use of each column in its drop-down.
4. Check how many rows matched. Below half, press **Use anyway** to apply it.

**The file:** a CSV or TSV (also `.gz`), one row per bin or cell, with:

- a **barcode / cell id** column (or R row names);
- any of: two **UMAP** columns (`UMAP_1`/`UMAP_2`, `X_umap1`, `tSNE_1`, `PC_1` ...),
  **groupings** (`seurat_clusters`, `leiden`, `cell_type` ...), **numbers**, and a
  **colour per group** in a column `<grouping>_color` holding `#rrggbb`.

Limits: 1 GB per file (512 MB unpacked, 150 MB on a phone) and 200 groups per grouping. A
column of whole numbers with more than 30 values is a number unless its name says grouping
(`seurat_clusters`, `leiden` ...). `.h5ad` and `.rds` files cannot be loaded here: write a CSV.

- A merged object: type the start or end of the ids to keep ("Ids starting with", "Ids ending with").
- An export without a barcode list: export again without `--no-ids`, or add a column `soda_row`
  with each bin's row number in the export.
- Groupings appear under **Clustering**, named `<column> (your file)`. Numbers appear in
  **Analyze → Colour bins by → A value per bin**. **UMAP shown** picks your UMAP or SODA's.
- A view link does not hold the table: whoever opens it is asked to load the same file.

**From Seurat (R):**

```r
library(Seurat)
obj <- readRDS("my_object.rds")                     # your analysed object
df  <- obj@meta.data[, c("seurat_clusters", "nCount_Spatial")]   # any columns you want
df$cell_type <- Idents(obj)                         # or a metadata column of names
umap <- Embeddings(obj, reduction = "umap")[, 1:2]
colnames(umap) <- c("UMAP_1", "UMAP_2")
df <- cbind(df, umap[rownames(df), ])
# optional: your colours, one per cell type
pal <- setNames(scales::hue_pal()(nlevels(df$cell_type)), levels(df$cell_type))
df$cell_type_color <- unname(pal[as.character(df$cell_type)])
write.csv(df, gzfile("my_results.csv.gz"))          # row names = barcodes
```

**From scanpy (Python):**

```python
import scanpy as sc

adata = sc.read_h5ad("my_analysis.h5ad")            # your analysed object
df = adata.obs[["leiden", "total_counts"]].copy()   # any columns you want
df["X_umap1"] = adata.obsm["X_umap"][:, 0]
df["X_umap2"] = adata.obsm["X_umap"][:, 1]
# optional: your colours, one per group
if "leiden_colors" in adata.uns:
    pal = dict(zip(adata.obs["leiden"].cat.categories, adata.uns["leiden_colors"]))
    df["leiden_color"] = adata.obs["leiden"].map(pal).astype(str)
df.to_csv("my_results.tsv.gz", sep="	")            # index = barcodes; gzipped from the name
```

## 6. Marker lists for suggested names

The lists are JSON files in [`web/SpatialViewer/markers/`](../web/SpatialViewer/markers/):

| File | For |
|---|---|
| `rna_generic.json` | genes, any tissue (the default for gene data) |
| `protein_generic.json` | protein panels, any tissue (the default for fluorescence images) |
| `nerve.json` | genes, peripheral nerve |
| `brain.json` | genes, brain (mouse or human) |
| `akoya_nerve.json` | protein panel, peripheral nerve |

**Your own list:** copy one and edit it: a `name`, and a list of `types`, each with a `name` and
its `genes` (any case).

Where to choose a list:

- notebook: `MARKERS` in the advanced settings;
- command line: `prepare.py export --markers my_markers.json`;
- Draw a region on gene data: `markerSet` in `config.js` (default `markers/rna_generic.json`).

## 7. Changing the code

The page is plain HTML, CSS and JavaScript in `web/SpatialViewer/` with no build step: edit a
file and reload the page. Start with `index.html` (every control) and `viewer.js`; each other
`.js` file starts with a note on what it does. The data tools are `prepare.py` and the other
`.py` files beside it. The password function is `deploy/azure/api/token/index.js`.

- Do not edit `web/SpatialViewer/prepare/`: it is generated (`prepare/SOURCE.json`).
- When you change a file, change the `?v=...` after its name in `index.html`.
- A library from a site other than `cdn.jsdelivr.net` needs the Content-Security-Policy line in `index.html` changed.
- Test: `python tests/smoke_test.py` ([REPRODUCE.md, section 6](../REPRODUCE.md#6-the-smoke-test)).

## 8. Many datasets at once, without the notebook

```bash
python web/SpatialViewer/prepare.py batch --src D:/SODA_work/inputs --out D:/SODA_work/cache --dest D:/SODA_work/export
```

- `--src` holds one folder per dataset ([One folder per dataset](#one-folder-per-dataset)).
  Only a **certain** dataset is run; the log says what to add for the others.
- `--options options.json`: the notebook's `OPTIONS` as JSON, same keys. Relative paths are read
  from the options file's folder.

  ```json
  {"nerve_section1": {"label": "Normal nerve"},
   "two_runs": {"kind": "merscope", "cells_dir": "D:/SODA_work/inputs/two_runs/vpt-run-a"}}
  ```

- After a fix, run the same command again: finished datasets are skipped.
- `--rebuild` does them again (delete `export/<id>/` first). `--only id1,id2` runs only those.
  `--dry-run` shows what would run.
- `--title` names the collection in `datasets.json`.
- Export settings: `--fmt` (default `jpg`), `--bins`, `--markers-genes`,
  `--markers-proteins`, `--no-ids`, `--threads`.
- `--jobs` (default 1) runs that many datasets at once. Keep `--jobs 1` for whole sections unless
  the computer has the number of jobs times 8.5 GB free.

**The log** is in `logs/` next to the export folder (`--logs` to change it):
`batch_<date>_<time>.md`, one row per dataset with a note on what failed or what to add. Each
step's full output is in `<id>_prepare.log` and `<id>_export.log`.

**Exit code:** 0 when nothing failed, 1 when a dataset failed, 2 when there was nothing to do or
an option was wrong.
