# The advanced way

The [quick start in the README](../README.md#quick-start) and
[SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md) are enough to share your data. This page is for
everything past that: other places for the data and the page, a password, your own names and
colours, the notebook's settings, your own clusters, marker lists, the code, and a batch run
over many datasets. Most people prepare their data in the browser (the **Prepare** tab); the
notebook and the command line here are the Python way, for batches, your own marker files,
the `deid.py` check and the paper's exact numbers.
Each section is short
and links to the full reference.

1. [Other places for your data and the page](#1-other-places-for-your-data-and-the-page)
2. [Private data with a password](#2-private-data-with-a-password)
3. [Your own labels, groups, colours and stains](#3-your-own-labels-groups-colours-and-stains)
4. [Every notebook setting](#4-every-notebook-setting)
5. [Your own clusters and UMAP](#5-your-own-clusters-and-umap)
6. [Marker lists for suggested names](#6-marker-lists-for-suggested-names)
7. [Changing the code](#7-changing-the-code)
8. [Many datasets at once, without the notebook](#8-many-datasets-at-once-without-the-notebook)

---

## 1. Other places for your data and the page

The main way (data in your cloud storage, the page as your own copy of SODA on GitHub Pages) is
[SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md). The other ways:

### Your own computer

To look at an export before anything is uploaded, the easiest way is **Open a folder on this
computer** on any SODA page ([REFERENCE.md](REFERENCE.md#look-at-an-export-on-your-own-computer)):
no Python, nothing uploaded. With Python (the notebook's Section 6 does this for you), from the
repository folder with the environment active:

```bash
python web/SpatialViewer/static_serve.py export 8765
python -m http.server 8766 --directory web/SpatialViewer
```

then open `http://localhost:8766/index.html?static=http://localhost:8765&ds=<dataset id>`.
Details: [HOSTING.md A](HOSTING.md#a-on-your-own-computer).

### A `?data=` link

Any SODA site without a password opens another folder named in its address:
`<SODA site>/?data=<storage folder address>`, for example on the FIVE lab's examples page,
`https://sidolans01.mgifive.org/SODA-examples/?data=https://smithlabsoda.blob.core.windows.net/soda/export/`.
No GitHub needed, but the storage's CORS rule must allow that site's address
(`https://sidolans01.mgifive.org`), and the page's title and settings are that site's, apart
from what your `datasets.json` sets. A password site opens such links only with
`allowDataLinks: true` in its `config.js`.

### A link with a read pass

The folder stays private; the link carries a read-only pass. On Azure: container → **Shared
access tokens** → Permissions **Read** only, an expiry date → **Generate SAS token and URL**.
Put the folder address with the pass after `?data=` (the notebook's `READ_PASS` setting builds
the link for you). The page adds the pass to every file it reads. **Anyone with the link can
read the folder until the pass expires**, so send it like a password, never put it in a paper,
and never in `config.js` (it is public). **Copy link to this view** keeps the pass, so that
link is as private as the one you were given.

### Any web server

Copy the page (`web/SpatialViewer/`) and the export to a lab or department web server, or a
static host (Netlify, Cloudflare Pages): [HOSTING.md B](HOSTING.md#b-any-static-web-host-public-data),
with the nginx and IIS settings in [Host notes](HOSTING.md#host-notes) and
[what the host must do](HOSTING.md#what-the-host-must-do) (Range requests, CORS).

### Getting SODA's later fixes

Your copy does not change when SODA does. The easiest way to a newer SODA: rename your old
copy (**Settings → General → Repository name**), make a new copy with the old name (**Use this
template** again, so the address stays the same), paste your `config.js` into it, upload your
logos, turn on its Pages as before, then archive the old copy. With git on your own computer
you can instead merge SODA into your copy:

```bash
git remote add soda https://github.com/FIVE-MGI/SODA.git            # once
git pull soda main --allow-unrelated-histories                       # the first time; later: git pull soda main
```

A copy made with "Use this template" starts its own history, hence that option the first time;
git then asks you to pick wherever SODA and you changed the same file (at least `config.js`).

Please put `soda` in your site's name, for example `yourlab-soda`.

## 2. Private data with a password

| Way | How it works | Steps |
|---|---|---|
| **Password site on Azure** (what runs in production; needs your IT or cloud administrator) | The data stays in a private blob container. A small function, `/api/token`, checks one shared password and gives the browser a read-only pass that expires after an hour by default (`TOKEN_HOURS`, at most 24). The storage key stays on the server. In `config.js`: `tokenEndpoint: "/api/token"`. | [HOSTING.md C](HOSTING.md#c-azure-private-data-with-a-password), then [deploy/azure/README.md](../deploy/azure/README.md) |
| **A link with a read pass** | The folder stays private; the link carries a read-only pass (an Azure SAS). In the notebook: `READ_PASS`. Anyone holding the link can read the data until the pass expires, so treat the link like a password. | [A link with a read pass](#a-link-with-a-read-pass) |

Keep in mind:

- On a password site (`tokenEndpoint` set) the page does not open `?data=` links from
  outside, unless `config.js` sets `allowDataLinks: true`.
- `config.js` is sent to every visitor before the password is asked. Put no name in it that
  identifies a person.
- Before any upload, go through the [checklist in HOSTING.md](HOSTING.md#before-you-upload-checklist).

## 3. Your own labels, groups, colours and stains

There are two places for these settings:

- **`datasets.json`**, next to your data (written by the Prepare tab when **Also add it to the
  list of datasets** is ticked, or by `catalog.py` or the notebook). It works
  on the shared SODA page and on your own copy. Edit it in any text editor and upload only
  that file again.
- **`web/SpatialViewer/config.js`**, in your own copy only (edit it on GitHub with the pencil
  icon). `config.example.js` next to it explains every option; copy the lines you need. If
  `config.js` has `data:`, the dataset list, names and groups come from that folder's
  `datasets.json`, so set them there.

| What | In `datasets.json` | In `config.js` |
|---|---|---|
| title at the top of the page | `title` | `brand.title` |
| line under the title | `byline` | `brand.byline` |
| "Link to paper" | `paper` | `paperUrl` |
| logos | (none) | `brand.logos`; put the image files next to `config.js`, in `web/SpatialViewer/` |
| dataset opened first | `default` | `defaultDataset` |
| a dataset's name in the list | `label` | `datasets.<id>.label` |
| the heading it sits under | `group`: the heading text; headings appear in the order they first occur | `datasets.<id>.group`: a key of `groups`, whose order sets the order of the headings |
| stains left out | `hideChannels` (exact names, per dataset) | `datasets.<id>.hideChannels`; the top-level `hideChannels` is one pattern for every dataset (default: open, blank, empty, unused, none) |
| stains on when a dataset opens | `defaultChannels` (part of a name is enough) | `datasets.<id>.defaultChannels`, or `defaultChannels` for every dataset |
| UMAP cluster label positions | `labelPositions` | `labelPositions`, keyed by dataset id; made with `tools/label_editor.html` |
| gene colours | (none) | `geneColors` |
| molecule colours | (none) | `moleculeColors` |
| cluster colours | come with your own clusters (see [section 5](#5-your-own-clusters-and-umap)) | `catMinLuminance` and `labelMinLuminance` set how dark a colour may be |

The full `datasets.json` example is in
[SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md#what-you-can-change-in-datasetsjson). Never change a
dataset's `id`: it is its folder's name. An `about.html` next to `datasets.json` is shown
under "About".

Stain colours and display windows are picked in the page (View tab) and are not saved in
either file. The other `config.js` options (how many genes at once, the window slider, the
tile cache, how many molecules are drawn) are explained one by one in
[`config.example.js`](../web/SpatialViewer/config.example.js).

## 4. Every notebook setting

All in [`notebooks/SODA_pipeline.ipynb`](../notebooks/SODA_pipeline.ipynb) (the code behind its cells is
[`notebooks/soda_notebook.py`](../notebooks/soda_notebook.py)). Only the first
two need filling in; the rest have defaults, in the "Advanced settings (optional)" cell of
Section 0. Run that cell even if you change nothing.

| Setting | Default | What it does |
|---|---|---|
| `WORK` | `D:\SODA_work` | one folder on a big disk; `inputs/`, `cache/` and `export/` go inside. Plan for 2-3 times the size of your raw files |
| `CLOUD_URL` | empty | your cloud folder's address, without any key or `?sv=...` pass. Needed before Section 7 |
| `KEY_FILE` | the file named by the `SPATIALVIZ_KEY` environment variable, else `sample_id_key.csv` in `private/soda/` in your home folder | the de-identification key. Keep it outside `WORK` and the repository; never upload it. Section 5 checks for sample IDs only when it exists |
| `ALWAYS_CHECK_IDS` | `False` | `True` runs the sample ID check even without a key file |
| `SODA_PAGE` | `"https://sidolans01.mgifive.org/SODA-examples/"` | the address of the SODA page your link opens and `test_link()` tests against: your own site's address (`https://<you>.github.io/<copy>/SODA/`), or the FIVE lab's examples page for a `?data=` link. Section 7 builds the link from it |
| `TITLE` | empty | the name of the whole collection at the top of the page (passed to `catalog.py`); empty keeps the title already in `datasets.json` |
| `READ_PASS` | empty | private folder only: a read-only pass (Azure SAS, starts with `sv=`), added to the link. Never a write pass |
| `TILE_FORMAT` | `"jpg"` | image tiles as JPEG (several times smaller) or `"png"` (lossless, for exact intensities) |
| `VISIUM_BINS` | `"008um,016um"` | the Visium HD bin sizes to keep. Add `002um` for the 2 µm layer (very large) |
| `WORKERS` | `8` | how many tile writers run at once during the export |
| `MARKERS` | `{"visium": "", "proteomics": ""}` | marker lists for suggested cluster names (see [section 6](#6-marker-lists-for-suggested-names)); empty uses the general list. `"visium"` is the gene list (Visium, Xenium, CosMx, MERSCOPE, Stereo-seq, GeoMx), `"proteomics"` the protein list (multichannel protein images) |
| `INCLUDE_IDS` | `True` | the barcode / cell id lists (`expr/<layer>/ids.txt.gz`) in the export, checked for sample IDs; `False` passes `--no-ids` and writes none (see [below](#barcode-and-cell-id-lists)) |
| `REBUILD` | `False` | `True` prepares datasets again even when `cache/<id>/` has them; also delete `export/<id>/`, or old tiles stay |

Two more, outside Section 0:

- **`OPTIONS`** (Section 2): settings per dataset, such as `label`, `pixel_size`, `crop`,
  `flip`, `channels` or `user_layer`. Every key:
  [PREPARING_DATA.md, Settings per dataset](PREPARING_DATA.md#settings-per-dataset-options). For the
  standard formats (spatial AnnData, OME-Zarr, SpatialData) there are also `library`,
  `matrix`, `spatial_key`, `image_res`, `layer_kind`, `coords_um`, `series`, `table`,
  `region`, `coordinate_system`, `image_element`, `points` and `no_user_clusters`, the
  `prepare.py` options of the same names
  ([PREPARING_DATA.md](PREPARING_DATA.md#standard-formats-spatial-anndata-ome-zarr-spatialdata)).
- **`IS_THIS_DATA_PUBLIC`** (Section 7): `"yes"` or `"no"`. The cell stops until you answer.

The same steps without the notebook, one command each:
[PREPARING_DATA.md](PREPARING_DATA.md). All of them for a whole folder in one command:
[section 8](#8-many-datasets-at-once-without-the-notebook).

### Barcode and cell id lists

**Included by default**, as Loupe Browser, Xenium Explorer and Vitessce keep them: every export
holds each layer's barcodes or cell ids in `expr/<layer>/ids.txt.gz` (one per bin or cell, in
row order), which the viewer's *Save barcodes (CSV)* reads. This holds for the Prepare tab,
`prepare.py export`, `prepare.py batch` and the notebook.

- **They are checked for sample IDs.** Before a list is written, `deid.py`'s sample-ID patterns run
  over every id; for Visium / Visium HD, Xenium, CosMx, MERSCOPE and Stereo-seq each id must also
  match the instrument's own id format in full (so a merge prefix such as `S1_`, or a sample name
  glued to a barcode, fails). A layer that fails gets no list, a `***` line in the export log says
  why (the layer, the reason and how many ids, never an id), and the export goes on. AnnData and
  SpatialData ids (obs names) have no format check: only the sample-ID patterns guard them.
  The Prepare tab checks the instrument's id format only, not `deid.py`'s patterns.
- **You are responsible for what you publish.** The checks know only the ID patterns in
  `deid.py` (edit `_ID` there for your lab, [DEIDENTIFICATION.md](DEIDENTIFICATION.md)) and the
  formats above. Read your ids before you share a public link.
- **To turn them off:** `prepare.py export ... --no-ids`, `prepare.py batch ... --no-ids` (also
  `SODA prepare ... --no-ids`), `INCLUDE_IDS = False` in the notebook's advanced settings, or
  **Barcode / cell id files**: **off** under **More options** in the Prepare tab. An export made without
  them can get them later with `prepare.py ids --id <id> --out <cache> --dest <export folder>`.
- `--ids` is still accepted (old commands work). It asks for the lists explicitly: then a failed
  check stops the export and nothing is written, instead of leaving one list out.
- To hold another platform's ids to a format, add a regular expression that matches the whole id
  to `FORMATS` in `web/SpatialViewer/layerids.py` (and its name to `platform_of` if the cache
  calls it something else).

## 5. Your own clusters and UMAP

If you already clustered a Visium HD or Visium dataset in Seurat or scanpy, SODA can show
your clusters, with your names and colours, next to its own (or instead of them). In the
notebook, put `my_umap.csv` and `my_clusters.csv` (or one `my_analysis.h5ad`) next to
`outs/` and set `user_layer` for that dataset in `OPTIONS`. On the command line, use the
`--user-*` options of `prepare.py export`, or `prepare.py userclusters` on an export that
already exists. A column `<name>_color` with `#rrggbb` values (or the `.h5ad` palettes) sets
the colours.

File formats, how barcodes are matched and how to write the files from R or Python:
[PREPARING_DATA.md, "Your own UMAP and clusters"](PREPARING_DATA.md#your-own-umap-and-clusters-seurat-scanpy).

### Load your own results in the viewer (no new export)

A reader can also bring results to a page that is already shared, with no new export:
**Analyze tab, More options, Your own results, Load your own results...** (or drop the file anywhere on
the page). The file is read in the browser and never uploaded.

**The file.** A CSV or TSV, gzipped or not (`.csv`, `.tsv`, `.txt`, `.gz`), one row per bin
or cell, with:

- a **barcode / cell id** column (or R row names, as `write.csv` writes them);
- any of: two **UMAP** columns (also tSNE, PCA, PHATE ...: `UMAP_1`/`UMAP_2`, `umap_1`,
  `X_umap1`, `tSNE_1`, `PC_1` ...), **groupings** (`seurat_clusters`, `leiden`, `louvain`,
  `cell_type`, `sample` ..., text or whole numbers), **numbers** (scores, QC), and a
  **colour per group**: a column named `<grouping>_color` (or `_colour`, `.colors`) holding
  `#rrggbb`.

Each column's use is guessed from its name and values. The section lists every column with a
drop-down to change it (Not used, Barcode / cell id, Row number, UMAP x, UMAP y, Groups, Value,
Colours of a grouping). Under a grouping you can paste a colour list in group order, as scanpy
keeps it in `uns["<grouping>_colors"]`. Groups are ordered numerically, then alphabetically.

**Matching.** Rows are matched to the bins through the export's barcode list
(`expr/<layer>/ids.txt.gz`; see [DATA_FORMAT.md](DATA_FORMAT.md)). Matching is by exact id, then
with a `-1` style ending set aside (Seurat, scanpy `concat`), then with a sample prefix set aside
(`sampleA_` from Seurat `merge`). The section shows how many rows matched, for example "9,812 of
10,000 rows matched", and counts unmatched rows; it never lists them or any id. Below half
matched, nothing is applied until you press **Use anyway**. When a merged object holds several
samples, type the start or ending of the ids to keep ("Ids starting with", "Ids ending with"). An export without a barcode list says so, with the
command that adds one: `prepare.py ids --id <id> --out <cache> --dest <export root>`.

Without a barcode list there are two other ways. Each needs its own clear statement:

- a column `soda_row` (or `bin_row`) holding each bin's row number in the export (the order of
  `positions.bin`); or
- a first line `# soda row order`, then exactly one row per bin, in the export's order. A file
  with any other number of rows is refused.

Both show a warning, because nothing checks that the rows really belong to those bins.

**What you get.** The groupings appear first under **Clustering**, named `<column> (your
file)`. The first one is shown with its colours on the tissue and the UMAP, and works with
names and the volcano plot, as SODA's own clusterings do. Numbers
appear in **View, Colour by a value**. If the file has a UMAP, **UMAP shown** picks between
yours and SODA's. A layer with no SODA UMAP uses yours. The results belong to one layer; each
layer can have its own.

**Saving and links.** **Save JSON** can keep the matched table (no ids and no file name, one
entry per matched bin). Its size is shown before you tick it, and Load JSON brings it back. A
**view link** never holds the table: it keeps a short fingerprint of the file and the grouping
or value on show. Whoever opens the link is asked to load the same file, and a different file is
reported, and the link's view is not applied until the right file is loaded.

**From Seurat (R).** Writes the cell metadata you choose, the UMAP and a colour per cell type:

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

**From scanpy (Python).** Writes `obs` columns, the UMAP and the colours scanpy keeps in `uns`:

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

An `.h5ad` or `.rds` can't be read in the browser; write the CSV as above, or use
`--user-h5ad` when you export. Limits: 1 GB per file (512 MB unpacked) and 200 groups per
grouping. A column of whole numbers with more than 30 different values is taken as a value unless its
name says it is a grouping (`seurat_clusters`, `leiden` ...).

## 6. Marker lists for suggested names

Each cluster gets a suggested name from a list of marker genes (or proteins). The lists are
plain JSON files in [`web/SpatialViewer/markers/`](../web/SpatialViewer/markers/):

| File | For |
|---|---|
| `rna_generic.json` | genes, any tissue (the default for Visium and the other sequencing data) |
| `protein_generic.json` | protein panels, any tissue (the default for fluorescence images), with a table of marker-name aliases |
| `nerve.json` | genes, peripheral nerve |
| `brain.json` | genes, brain (mouse or human): excitatory and inhibitory neurons, astrocytes, oligodendrocytes, OPCs, microglia, border macrophages, vascular, meningeal, ependymal and choroid plexus cells |
| `akoya_nerve.json` | protein panel, peripheral nerve |

To write your own, copy one and edit it: a `name`, and a list of `types`, each with a
`name` and its `genes`. Gene names are matched without regard to case. Then use it:

- Prepare tab: **Marker list for the cell types** under **More options** picks one of the lists
  above (not your own file);
- notebook: `MARKERS` in the advanced settings;
- command line: `prepare.py export --markers my_markers.json`;
- in the browser, for Draw a region on gene data: `markerSet` in `config.js`. Without that
  line the page uses `markers/rna_generic.json` (`config.example.js` shows
  `markers/nerve.json` as an example).

How a name is scored, and the confidence shown:
[PREPARING_DATA.md, "Suggested cluster names"](PREPARING_DATA.md#suggested-cluster-names-marker-lists).

## 7. Changing the code

In your own copy you can change anything. Start with the table in
[SHARE_YOUR_DATA.md, Changing things later](SHARE_YOUR_DATA.md#changing-things-later). The page is
plain HTML, CSS and JavaScript with no build step: edit a file, reload the page.

The page, in `web/SpatialViewer/`:

| File | What it does |
|---|---|
| `index.html` | every control, with its id; loads the scripts and styles below |
| `config.js` | your settings: the data folder, title, logos (every option is explained in `config.example.js`) |
| `site.js` | what the page does when nothing names any data: the "No data connected yet" panel |
| `viewer.js` | the main viewer: opens datasets, draws image tiles, genes, molecules and clusters with deck.gl, the password and `?data=` links, the UMAP view |
| `layout.js` | the three tabs, folding sections, each tab's and section's "More options", the "?" notes, the phone layout. It moves controls; it makes none |
| `dspicker.js` | the searchable dataset list |
| `localdata.js` | Open a folder on this computer: reads an export (a folder or a `.zip`) from the reader's own disk, for `viewer.js`'s `local://` addresses; `SodaLocal.open()` for other pages of the site |
| `compare.js`, `compare.css` | Compare side by side: a second, linked window on another dataset |
| `qc.js` | the quality filter: per-bin histograms and thresholds |
| `roi.js` | what differs for GeoMx ROI layers: words, drawing, notes |
| `plots.js`, `plots_worker.js` | heatmap, dot plot and violin plots; the worker does the numbers |
| `volcano.js`, `de_worker.js` | the volcano plot; the worker runs the differential expression test |
| `lasso_worker.js` | Draw a region (circle → UMAP): PCA, UMAP, Leiden and markers in the browser; fast mode above 20,000 bins |
| `umapfit.js` | umap-js's fit (nearest neighbours, fuzzy graph, layout) over typed arrays, the same numbers as umap-js; used by `lasso_worker.js` |
| `leiden.js`, `leiden_worker.js` | Leiden clustering, used by `lasso_worker.js`; the worker runs the stability sweep's Leiden runs on spare cores |
| `diag.js` | the `&diag=1` diagnostic panel |
| `styles.css`, `layout.css`, `dspicker.css`, `plots.css`, `volcano.css` | how the page looks; each `.css` belongs to the `.js` of the same name, `styles.css` to the rest |

The Python tools that write the data are in the same folder. `prepare.py` is the entry
point (one subcommand per input type, plus `export`, `userclusters`, `inspect`, `detect`, `auto` and
`batch`, which is `batch.py`); each
other `.py` file starts with a note on what it does. The standard formats are four of them:
`stdformats.py` (the `anndata`, `omezarr` and `spatialdata` subcommands), `annstore.py` (reads an
AnnData's groups from `.h5ad` or zarr with h5py / zarr, without the anndata package), `ngff.py`
(OME-NGFF images and coordinate transformations) and `zarrv3.py` (a small reader for zarr v3
stores: `zarr.json`, sharding and the common codecs, since SODA's zarr stays at version 2). What
they write, file by file:
[DATA_FORMAT.md](DATA_FORMAT.md). The password function is
`deploy/azure/api/token/index.js`.

When you change the page:

- `index.html` loads each file with `?v=...` after its name (a date and a letter). Change
  that part when you change the file, so browsers fetch the new copy instead of an old one.
- Use only unsigned typed arrays in the page code. `deid.py check` reads the names of the
  signed ones as sample IDs and stops the upload.
- `index.html` allows scripts only from the page's own site and `cdn.jsdelivr.net` (its
  Content-Security-Policy line). A library from anywhere else needs that line changed. The two
  outside libraries are pinned by version and SHA-384 in `libs.js`.
- Name a new worker the way the others are named, `"name.js?v=..."`, so a new publish is never
  mixed with an old cached copy.
- Test before you share: `python tests/smoke_test.py` checks the tools and the public example
  exports ([REPRODUCE.md, section 6](../REPRODUCE.md#6-the-smoke-test); and `tests/diag_test.js`
  when Node is installed). Then open your own data.

## 8. Many datasets at once, without the notebook

`prepare.py batch` does what the notebook's Sections 2 to 5 do, for a whole folder, in one
command. Use it on a server, in a scheduled job, or for a folder of many datasets.

```bash
python web/SpatialViewer/prepare.py batch --src D:/SODA_work/inputs --out D:/SODA_work/cache --dest D:/SODA_work/export
```

- `--src` holds one folder per dataset, as the notebook's `inputs/`, and the folder's name
  becomes the dataset id. Each folder is checked as `prepare.py detect` does. Only a
  **certain** one is run. Any other is skipped, and the log says why and what to add.
- `--options options.json` is the notebook's `OPTIONS` as JSON, with the same keys (and
  `markers`, a marker list for that dataset only). Relative paths are read from the options
  file's folder.
- A dataset can also be a single `.h5ad` file or `.zarr` folder (spatial AnnData, OME-Zarr,
  SpatialData) directly in `--src`: its id is the name without `.h5ad`, `.zarr` or `.ome.zarr`.
  A choice the file leaves open (which library, table or coordinate system) makes it
  skipped, with the option to add (`library`, `table`, `region`, `coordinate_system`,
  `image_element`) for `options.json`. A zipped Xenium output (`.zip`) works the same way: its
  id is the name without `.zip`, and it is read as it is (the stain images are copied out into
  `<out>/_unzipped/<id>/` while it is prepared, then removed; see
  [PREPARING_DATA.md, Xenium](PREPARING_DATA.md#xenium)). A zip next to a dataset folder of the
  same name (`run1.zip` beside `run1/`) is prepared too, as a second dataset with the id
  `run1_zip`, and the log warns that the two may be the same data (keep one); a zip beside its
  folder that cannot be read as it is (any other kind) is left out with a warning. A zip that
  fails the zip-slip / zip-bomb checks is skipped with the reason. A Xenium transcripts store on
  its own, `<name>_transcripts.zarr.zip`, is a dataset too (id `<name>_transcripts`): its
  molecules on a transcript-density background, no images and no cells.
- Names starting with `_` or `.` are left out (a place for what is not a dataset), and the log
  says how many `_` names there were. The notebook's Section 2 finds the datasets with this
  same code (`batch.find_datasets`).

  ```json
  {"nerve_section1": {"label": "Normal nerve"},
   "two_runs": {"kind": "merscope", "cells_dir": "D:/SODA_work/inputs/two_runs/vpt-run-a"}}
  ```

- Each dataset is prepared (`prepare.py auto`) and exported (`prepare.py export`) in its own
  process, so one that fails or runs out of memory does not stop the others.
- Run the same command again after a fix. A dataset already in the export folder is skipped,
  and one already in the cache is not prepared again. `--rebuild` does them again (delete
  `export/<id>/` first, or old tiles stay). `--only id1,id2` runs just those. `--dry-run`
  shows what would run and writes nothing.
- At the end it writes `datasets.json` (`catalog.py`; `--title` names the collection) and runs
  the sample ID check on the export and on its own logs. With a key file (`--key`,
  `SPATIALVIZ_KEY`, or the notebook's default place) the check is a gate, as in the notebook.
  Without one it only warns.
- The notebook's export settings: `--fmt` (default `jpg`), `--bins`, `--workers`,
  `--markers-genes`, `--markers-proteins`.

**The log** goes to `logs/` next to the export folder (`--logs` to change it; never inside
the export, as it holds local paths): `batch_<date>_<time>.md`, a table to read, and the same
as `.json` and `.csv`. One row per dataset, then the last lines of each failure's error and
what to add for each skipped one. Each step's full output is in `<id>_prepare.log` and
`<id>_export.log`. Anything that looks like a sample ID is written as `[sample ID]`, and a
folder whose name looks like one is skipped (rename it). A failed dataset's note is the last error
line of its step; one that ran out of memory says so ("ran out of memory - try fewer datasets at
once, or a computer with more RAM"). A dataset is only taken as done when its `manifest.json` is
there, and prepare and export remove the old one when they start, so one that fails part-way is
done again on the next run.

| id | kind | status | time | peak memory | export size | note |
|---|---|---|---|---|---|---|
| bx_broken | xenium (molecules) | failed | 12 s | 0.08 GB |  | prepare failed (exit 1): [xenium] no positions to draw a background from |
| bx_cosmx | cosmx (molecules) | ok | 31 s | 0.12 GB | 17 files, 0.2 MB |  |
| bx_two_runs | merscope (cells+molecules) | skipped |  |  |  | not sure: ... a choice is open: 2 folders hold cell_by_gene + cell_metadata (segmentation runs); which one? |

**Exit code:** 0 when nothing failed (skipped datasets are listed, not errors), 1 when a
dataset or `catalog.py` failed, 2 when there was nothing to do or an option was wrong, 3 when
the sample ID check is a gate and found something.

**Memory.** `--jobs` (default 1) runs that many datasets at once, and each needs its own
memory: small datasets under 1 GB (a CosMx slide's counts 0.76 GB), whole-section data such
as a big Visium HD section or a whole Stereo-seq chip about 8.5 GB (the largest measured, see
[REFERENCE.md](REFERENCE.md#requirements)). Keep `--jobs 1` for whole sections unless the computer
has the number of jobs times 8.5 GB free. The batch prints the free memory at the start and
warns. With more than one job the BLAS threads are split between them (`--threads` sets them).
