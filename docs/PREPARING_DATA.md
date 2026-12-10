# Preparing your data

**Most people: use the Prepare tab** of any SODA page, in the browser, with nothing to install
([below](#prepare-in-the-browser-the-prepare-tab)). The commands on the rest of this page are
the advanced way, with Python: for a batch of many datasets, your own marker file, or the paper's
exact numbers. What each instrument needs is the same either way.

Run the commands from the `soda` folder with the environment active
([ADVANCED.md, Install](ADVANCED.md#install-once-about-15-minutes);
[The command line](ADVANCED.md#the-command-line)). Each command is one line; paste it as is.
Forward slashes in paths work on Windows too. **For these commands, unzip a zipped output into a folder first** (the Prepare tab takes a
`.zip` as it is).

## Prepare in the browser (the Prepare tab)

1. Open your SODA page and click the **Prepare** tab. (A page with no data yet: click
   **Prepare your own data in this browser**.)
2. Drop the files or the folder your instrument wrote, or click **Choose a folder...**. A `.zip`,
   `.tar` or `.tar.gz` download works as it is.
3. Check **What we found**. If it says **Not found:**, do what **Do this:** says, or click
   **Add more files...**.
4. Under **Name it and start**, check **Dataset name** and click **Start**.
5. Choose the folder to save in. Do not close or reload the browser tab until it says **All done**.
   The folder's `datasets.json` lists every dataset saved there, so one link opens them all.
6. Upload the folder you saved to, then open it in SODA:
   [SHARE_YOUR_DATA.md, Steps 4 to 7](SHARE_YOUR_DATA.md#step-4-upload-the-folder-to-your-cloud-storage).

To look at it first on this computer: **Open a folder on this computer** (bottom of the dataset
list) → pick the folder you saved to ([REFERENCE.md](REFERENCE.md#look-at-an-export-on-your-own-computer)).

- **Browsers:** use Google Chrome or Microsoft Edge on a computer. Firefox and Safari save one
  `.zip` file: unzip it before uploading. Phones and tablets do not work.
- **Speed:** keep your data and the folder you save to on a drive inside the computer, not a network drive.
- **Space:** the page says how much temporary space it needs before you start.
- **A run that stopped** (Chrome, Edge): start again with the same folder; it carries on.
- **Only with Python:** a batch of many datasets in one run, your own marker file, and a UMAP and
  clusters identical to the paper's.

## Options shared by every image kind

| Option | Meaning |
|---|---|
| `--id` | dataset id: the folder name in the cache and the export. Letters, digits, `_` and `-`. No sample or patient identifiers. |
| `--out` | the cache folder (created if needed). Many datasets can share one. |
| `--label` | the name the dataset picker shows. |
| `--pixel-size` | µm per full-resolution pixel, for the scale bar. Give it when the file does not carry it. |
| `--geojson "Label=path.geojson"` | add an overlay (regions, annotations). Repeatable. [Region overlays](REFERENCE.md#region-overlays). |
| `--flip h\|v\|hv` | `akoya`, `tiff`, `visium`: mirror the image (and the Visium bins with it). |
| `--crop x0,y0,x1,y1` | `akoya`, `tiff`, `visium`: keep only that rectangle, in full-resolution pixels. To split one slide into several samples, run once per rectangle with a different `--id`. |

It prints `[done] ...manifest.json` when it finishes.

---

## Visium HD

You need Space Ranger's `outs/` folder and **the same full-resolution microscope image you gave
`spaceranger count --image`** (H&E or immunofluorescence).

```bash
python web/SpatialViewer/prepare.py visium --id mouse_brain_hd --label "Mouse brain" --image path/to/microscope_image.tif --outs path/to/spaceranger/outs --out cache
```

- By default only the 8 µm and 16 µm layers are built.
- `--bins all` builds every layer; `--bins 002um,008um,016um` (any list) builds exactly those.
  The 2 µm layer is very large.

## Visium (classic, 55 µm spots)

Same command. It needs `outs/filtered_feature_bc_matrix.h5` and
`outs/spatial/tissue_positions.parquet` (or `tissue_positions.csv` / `tissue_positions_list.csv`).

```bash
python web/SpatialViewer/prepare.py visium --id lymph_node --image path/to/fullres_image.tif --outs path/to/spaceranger/outs --out cache
```

- Give the full-resolution image, not `tissue_hires_image.png`. If you only have a smaller
  image, see `--image-scale` under [Common problems](#common-problems).
- Two or more matrices in `outs/`: name the one to use `filtered_feature_bc_matrix.h5`.
- `--pixel-size` overrides the pixel size from the scale factors.

## Xenium

```bash
python web/SpatialViewer/prepare.py xenium --src path/to/xenium_output_folder --id my_xenium --out cache
```

`--src` is the Xenium Onboard Analysis output folder (the one holding `morphology_focus/`, or
the `data/` folder above it). Unzip a zipped output first; the `transcripts.zarr.zip` and
`cells.zarr.zip` inside it stay as they are.

| File | Becomes |
|---|---|
| `morphology_focus/*.ome.tif` | the stain images |
| `experiment.xenium` | the pixel size |
| `cells.parquet` or `cells.csv.gz` | cell centres |
| `cell_feature_matrix.h5` or `cell_feature_matrix/` | counts per cell and gene |
| `transcripts.parquet`, else `transcripts.zarr.zip` | the molecules |
| `cell_boundaries` / `nucleus_boundaries` (`.parquet` or `.csv.gz`), else `cells.zarr.zip` | cell and nucleus outlines |

- `--qv-min` sets the lowest transcript quality value kept (default 20).
- `--no-cells` / `--no-transcripts` skip either part.
- `<src>/Custom_annotation.geojson` (in image pixels) is added as an overlay when you give no `--geojson`.
- No stain images: `--background-um` sets the background's µm per pixel (default about 1).
  Without `experiment.xenium`, give `--pixel-size` if it is not 0.2125.
- `--crop` and `--flip` do not work for `xenium`.

## Atera (10x Genomics)

Prepare tab only. Choose the folder of the Atera output (the one holding `experiment.xenium` and
`morphology_focus/`). It is read like a Xenium output, and **What we found** says Atera.

- A whole-transcriptome panel has about 18,000 genes: preparing takes longer and needs more disk
  than a Xenium panel.
- Atera's own newer format (an `experiment.spatial` file, no `experiment.xenium`) is not read yet.

## Element AVITI24 (cell profiling)

Prepare tab only. Choose the run's output folder, or the `.tar` Element sends, as it is.

| File | Becomes |
|---|---|
| `visualization/multiscale_flowcell.zarr` | the stain images |
| `visualization/cyto.viz` | where each tile sits, and the pixel size |
| `RawCellStats.parquet` | the cells: counts per protein, wells |
| `visualization/cells/` | cell and nucleus outlines |
| `visualization/locations/` | the protein dots (one dot per read) |

- The wells, the well labels and the guide gene (CRISPR runs) become groups to colour the cells by,
  next to SODA's own clusters.
- `Unassigned` reads and the per-nucleus counts are left out.

## GeoMx DSP

```bash
python web/SpatialViewer/prepare.py geomx --dcc path/to/dcc_folder --pkc path/to/panel.pkc --annotation path/to/annotations.xlsx --image path/to/scan1.ome.tiff --image path/to/scan2.ome.tiff --id my_geomx --out cache
```

| Option | File | Where it comes from |
|---|---|---|
| `--dcc` | a folder or `.zip` of `*.dcc` files; the file name is the `Sample_ID` | the GeoMx NGS Pipeline |
| `--pkc` | the `*.pkc` probe kit file of each panel (a folder or `.zip` works) | the vendor's GeoMx "PKC files" page, for the panel and version used |
| `--annotation` | one row per segment: `Sample_ID`, `slide name`, `scan name`, `panel`, `roi`, `segment`, `aoi`, `area`, then your own columns. `.xlsx`, `.csv` / `.tsv`; `--sheet NAME` picks a sheet. | your GeomxTools workbook, or the readout package's `<readout group>_<date>_LabWorksheet.txt` |
| `--annotation` (again) | more files, joined by `Sample_ID` or by scan + ROI + segment (e.g. a `SegmentProperties` sheet) | DSP Data Analysis suite: the dataset's Excel export |
| `--image` (optional, repeatable) | the scan as an **OME-TIFF** with the ROIs in it | exported from the instrument with the ROIs. If its scan name is not the annotation's `scan name`, write `--image "ScanName=path/to/file.ome.tiff"`. |

- Several scans must have the same pixel size and number of channels. Otherwise prepare one
  dataset per scan.
- Your annotation columns with 2 to 200 values are the groups: pick one in **Analyze** →
  **Colour bins by** → **Groups (annotation)**.
- **Normalise** (in Heatmap and violin, and in the volcano) switches from Q3 to log1p counts per
  10,000. A cache from an older version has no Q3: run `prepare.py geomx` again.
- In the QC panel, use "targets above LOQ", not "targets detected".
- ROI data gets no UMAP, Leiden clusters or suggested names. **Draw a region** still makes
  groups of ROIs for the volcano. Read the volcano's fold changes; its p-values treat every
  segment as independent.
- No image, or `--layout grid`: the segments are drawn on a grid, one block per slide.
- Slide and scan names become "Slide 1", "Slide 2" ...; `--keep-slide-names` keeps them.
- Check these log lines: `[geomx] N AOIs to read` (N must be your segment count),
  `... % on probes of the PKC(s)` (close to 100), `scan X: N ROIs in the OME-XML` (must match the slide).

## CosMx SMI

```bash
python web/SpatialViewer/prepare.py cosmx --src path/to/flat_file_folder --id my_cosmx --out cache
```

`--src` is the folder of one slide's flat files as exported from AtoMx.

| File | Becomes |
|---|---|
| `*_exprMat_file.csv` (`.csv.gz`, `.parquet`) | counts per cell |
| `*_metadata_file.csv` | cell centres |
| `*_fov_positions_file.csv` | where each FOV sits |
| `*_tx_file.csv` | the molecules |
| `Morphology2D/*_F<fov>.TIF` (or `RawMorphologyImages/` / `ResegmentationImages/` `*_F<fov>_Z<z>.TIF`, plane `--z`) | raw stain images |
| `CellComposite/CellComposite_F<fov>.jpg` | colour picture of each FOV |
| `CellLabels/CellLabels_F<fov>.tif` | orientation, and cell outlines |
| `*polygons.csv` | cell outlines |

- `--images morphology|composite|none` picks the image. `--channels A,B,C` names the channels.
- `--fov-y up|down` forces the orientation. Check a new instrument or software version by eye:
  cell centres must sit on nuclei in every FOV.
- `--pixel-size` overrides the pixel size.
- No images: `--background-um` sets the background's µm per pixel (default 1).
- `--no-cells` / `--no-transcripts` skip either part.
- `--crop` and `--flip` do not work for `cosmx`.

## MERSCOPE

```bash
python web/SpatialViewer/prepare.py merscope --src path/to/region_0 --id my_merscope --out cache
```

`--src` is one region folder of a MERSCOPE run.

| File | Becomes |
|---|---|
| `images/mosaic_<stain>_z<k>.tif` | the stain images: one z-plane, the middle one unless `--z k`. Copy only that plane to save disk. |
| `images/micron_to_mosaic_pixel_transform.csv` | needed for the stain images |
| `cell_by_gene.csv` (`.csv.gz`, `.parquet`) | counts per cell |
| `cell_metadata.csv` | cell centres |
| `detected_transcripts.csv` (`.csv.gz`, `.parquet`) | the molecules |
| `cell_boundaries.parquet`, a VPT run's `*_micron_space.parquet`, or `cell_boundaries/*.hdf5` | cell outlines |

- Several segmentation runs: `--cells-dir` picks the run's folder.
- `--images none` leaves the images out.
- `--no-cells` / `--no-transcripts` skip either part.
- `--crop` and `--flip` do not work for `merscope`.

## Stereo-seq (STOmics SAW)

```bash
python web/SpatialViewer/prepare.py stereoseq --id my_stereoseq --image path/to/SN_HE_regist.tif --gef path/to/SN.raw.gef --cellbin path/to/SN.cellbin.gef --out cache
```

`<SN>` is the chip serial number. Give each path.

| Option | SAW file | Becomes |
|---|---|---|
| `--image` (required) | `<SN>_HE_regist.tif`, or `<SN>_ssDNA_regist.tif` / `<SN>_DAPI_regist.tif` | the image. It must be the **registered** image. |
| `--gef` | `<SN>.tissue.gef`, `<SN>.raw.gef` or `<SN>.gef` | the bin layers |
| `--gem` | `<SN>.tissue.gem.gz` or `<SN>.gem.gz` | the bin layers when there is no `--gef` |
| `--cellbin` | `<SN>.cellbin.gef` (or `<SN>.adjusted.cellbin.gef`) | the cells layer, with outlines |
| `--tissue-mask` | `<SN>_<stain>_tissue_cut.tif` | which spots count as tissue |

- Not needed: the report, `visualization.tar.gz`, `*.barcodeToPos.h5`, the image `.tar.gz`, FASTQ files.
- `--bins 20,50,100` is the default (bin20 = 10 µm). Add `200` for 100 µm bins. `--bins 50,100`
  leaves out the largest layer.
- `--tissue contour` cuts to the tissue outline; `--tissue none` keeps the whole chip.
- `--dnb-um` (default 0.5), `--offset X,Y` and `--image-scale` are only for an image that is not
  the registered one. A warning that records fall outside the image means a wrong image.
- Your own clusters: use `--user-layer bin050` (or `bin020`, `bin100`, `cells`)
  ([Your own UMAP and clusters](ADVANCED.md#your-own-umap-and-clusters-seurat-scanpy)).
  `--barcodes stereopy` names bins as Stereopy does, so a Stereopy object's `obs_names` match.
- `--crop` and `--flip` do not work for `stereoseq`.

## Cell outlines (segmentation boundaries)

For Xenium, MERSCOPE, CosMx and Stereo-seq the instrument's outlines are read automatically.

- `--no-outlines` skips them.
- `--outline-tolerance-um` (default 0.1): larger saves space; 0 keeps every corner.
- A warning when under 90 % of cell centres lie inside their outline. Under 50 % the outlines
  are not written (wrong units, wrong way up or another run).

**Add outlines to a dataset that is already prepared:**

```bash
python web/SpatialViewer/prepare.py outlines --id my_xenium --out cache --dest export
```

- `--src` gives the Xenium or MERSCOPE folder, or the Stereo-seq cell bin GEF, if it moved.
- Without `--dest`, the next `prepare.py export` adds them.
- CosMx: prepare the dataset again instead.

**Your own segmentation** (Cellpose, Baysor, QuPath ...), when its cells are the cells of the
count matrix:

```bash
python web/SpatialViewer/prepare.py outlines --id my_xenium --out cache --dest export --boundaries my_cells.geojson --nuclei my_nuclei.parquet --boundary-units um
```

| File type | What it must hold |
|---|---|
| `.geojson` / `.json` | Polygon or MultiPolygon features; the cell id in `properties.cell_id` (or `cell`, `EntityID`, `id`, `label`, `name`, or the feature's own `id`; `--boundary-id` names another property) |
| `.csv`, `.csv.gz`, `.parquet` vertex table | one row per corner, in order: `cell_id`, `vertex_x`, `vertex_y` (also read: `cell` / `EntityID` / `id`; `x` / `y`), optionally `label_id` for several polygons of one cell |
| `.parquet` with a WKB column | `Geometry` (or `geometry`) and an id column (`EntityID`, `cell_id` ...) |

- The ids must be the dataset's cell ids (Xenium `cell_id`, MERSCOPE `EntityID`, CosMx
  `<cell_ID>_<fov>` or `cell`, Stereo-seq cell `id`).
- `--boundary-units`: `px` (full-resolution image pixels, the default), `um` (µm from the
  image's top-left corner) or `frame` (CosMx global pixels, MERSCOPE global µm).

## Multiplexed immunofluorescence

### One multichannel file (OME-TIFF, QPTIFF, ImageJ or other TIFF stack)

1. Look inside (size, levels, channel names; builds nothing):
   ```bash
   python web/SpatialViewer/prepare.py detect path/to/slide.ome.tif
   ```
2. Prepare it:
   ```bash
   python web/SpatialViewer/prepare.py tiff --id tonsil_panel --src path/to/slide.ome.tif --out cache
   ```

- Missing or wrong channel names: `--channels "DAPI,CD3,CD8,CD20,PanCK,Ki67"` (in order).
- Channels whose names start with `open`, `blank`, `empty`, `unused` or `none` are hidden
  (`hideChannels` in `config.js` changes this).

### A folder with one TIFF per marker (Akoya-style export)

```bash
python web/SpatialViewer/prepare.py akoya --id tonsil_panel --src path/to/marker_folder --out cache --pixel-size 0.5
```

- Files must be named like `NN_Marker_<folder name>_gray.tif`.
- All files must have the same width and height.

### The marker grid layer

On `export`, a fluorescence image with a pixel size gets a layer of 16 µm squares with a UMAP and clusters.

| Option | Default | Meaning |
|---|---|---|
| `--grid-um` | 16 | square size in µm; 8 gives about four times the squares and files |

A cluster suggested as "Artefact? (fold / edge)" is mostly folds.

### Your own cell segmentation (a cells layer)

SODA does not segment cells. Give your own segmentation to `tiff`, `akoya` or `omezarr` with `--cells`:

```bash
python web/SpatialViewer/prepare.py tiff --id tonsil_panel --src slide.qptiff --out cache --cells slide_cp_masks.tif
```

| Tool | What to give `--cells` |
|---|---|
| Cellpose | the label mask TIFF (`*_cp_masks.tif`, `--save_tif`) |
| Mesmer / DeepCell | the whole-cell label image as a 2-D TIFF (nuclei go to `--nuclei`) |
| StarDist | the label image TIFF (give it as `--cells`) |
| QuPath | Export objects as GeoJSON, or a labelled-image export as TIFF |

- **Label mask:** one whole number per cell, 0 = background, at the image's full size or a
  whole-number downscale (2x, 3x ...). Colour, yes / no and multi-page masks are refused.
- **GeoJSON:** in full-resolution pixels (`--cells-units um` for µm from the top-left corner).
- `--nuclei` (optional) adds nucleus outlines.
- The image needs its pixel size.
- The viewer opens on the "Cells (own segmentation)" layer; pick the grid in **Layer**.

## H&E or other brightfield image on its own

```bash
python web/SpatialViewer/prepare.py tiff --id he_section --src path/to/he_image.tif --out cache --pixel-size 0.25
```

## Single-cell / single-nucleus RNA-seq

The UMAP and clusters must already exist. Output goes straight to the export folder (`--dest`);
there is no `export` step.

From an AnnData file (scanpy; or Seurat converted with SeuratDisk or sceasy):

```bash
python web/SpatialViewer/prepare.py rnaseq --id pbmc_cells --label "All cells" --h5ad path/to/cells.h5ad --dest export
```

- The map is `obsm["X_umap"]`. Without it SODA picks another 2-D map, and the log says which.
  To choose: `--embedding X_tsne` (notebook: `OPTIONS["<id>"] = {"embedding": "X_tsne"}`).
- `obs` columns with 2-200 values become colour-by choices. `rnaColorBy` in `config.js` sets
  the first one shown.
- Files over 2 GB need free disk of about 8 bytes per non-zero value; `--tmp path` puts the
  temporary files elsewhere.

From a 10x matrix folder plus CSV files:

```bash
python web/SpatialViewer/prepare.py rnaseq --id pbmc_cells --mtx path/to/filtered_feature_bc_matrix --umap path/to/umap.csv --obs path/to/clusters.csv --dest export
```

- `--mtx`: folder with `matrix.mtx`, `features.tsv` (or `genes.tsv`) and `barcodes.tsv`.
- `--umap`: CSV with a header row, then `barcode,UMAP1,UMAP2`. Cell Ranger's
  `analysis/umap/gene_expression_2_components/projection.csv` works.
- `--obs`: CSV with a header, then `barcode,<column>,...`. Repeatable.

Keep patient and sample identifiers out of the dataset id, label, column names and values.

## Standard formats: spatial AnnData, OME-Zarr, SpatialData

```bash
python web/SpatialViewer/prepare.py anndata     --id section1 --src path/to/section1.h5ad --out cache
python web/SpatialViewer/prepare.py omezarr     --id panel1   --src path/to/panel1.ome.zarr --out cache
python web/SpatialViewer/prepare.py spatialdata --id run1     --src path/to/run1.zarr --out cache --pixel-size 0.2125
```

- The page cannot open these files directly; prepare them first.
- A store that uses a codec SODA does not read (such as `zfp`) is refused with the codec named.
  Write it again without that codec (or as zarr v2: `anndata.settings.zarr_write_format = 2`
  before `write_zarr`), or give the data as `.h5ad` / OME-TIFF.

### Spatial AnnData (`.h5ad`, or an AnnData `.zarr` folder)

It needs `obsm["spatial"]`. (Without it the file is single-cell RNA-seq, above.)

| Option | What it does |
|---|---|
| `--spatial-key` | another key than `obsm["spatial"]` for the positions |
| `--matrix X\|raw\|<layer>` | which counts to read (default `layers["counts"]`, then `raw/X`, then `X`) |
| `--image-res lowres` | the low-resolution image instead of `hires` |
| `--image`, `--image-scale` | a full-resolution image instead; its scale against the positions |
| `--pixel-size` | when the scale factors do not give it |
| `--layer-kind` | spots or cells |
| `--coords-um` | µm per unit of `obsm["spatial"]`, for a scale bar without an image |
| `--no-user-clusters` | leave out the file's own clusters and UMAP |
| `--library <number>` | several sections in one file: which one |

An `.h5ad` written by anndata older than 0.7 is refused: open and save it again with a current anndata.

### OME-Zarr images

- `--series` picks a `bioformats2raw` series (default 0).
- `--z` picks a z-plane (default the middle).
- `--channels` and `--pixel-size` work as for `tiff`.
- Refused: plates and wells (point at one field's image folder), label images, more than one time point.

### SpatialData stores

| Option | What it picks |
|---|---|
| `--table` | one table only. A table on several regions needs `--region` |
| `--image-element` | another image than the largest |
| `--points` | the molecules (default: the only points element, or `transcripts`). Needs the pixel size |
| `--coordinate-system` | default `global` |
| `--pixel-size` / `--coords-um` | µm per image pixel / per coordinate unit |

Refused, with the fix:

- a table on a **labels** element: save the cells as shapes (`spatialdata.to_polygons`);
- a store with no table: prepare its image with `--kind omezarr --src <store>/images/<name>`;
- shapes format 0.1: save the store again with a current spatialdata.

### Privacy

Ids of a SpatialData table or an AnnData of cells go into the export: read them before you
publish, or use `--no-ids`.

---

## How big and how long

Measured times and sizes: [PERFORMANCE.md](PERFORMANCE.md). Count your export's files and bytes
with the [checklist in ADVANCED.md](ADVANCED.md#before-you-upload-checklist) before you upload.

## Common problems

Problems with the Prepare tab itself:
[SHARE_YOUR_DATA.md, If something goes wrong](SHARE_YOUR_DATA.md#if-something-goes-wrong). The
options below (for example `--image-scale`, `--flip` and `--crop`) are on the command line only.

**Bins do not line up with the tissue.** Check, in this order:

| What you see | Fix |
|---|---|
| The bins are right but too large or too small | `--image-scale <your image width ÷ Space Ranger's image width>`, e.g. `0.5` for an image downsampled by 2 |
| The bins are a mirror image of the tissue | `--flip h` (left-right) or `--flip v` (top-bottom) |
| You only want part of the slide, or the image has a margin | `--crop x0,y0,x1,y1` |
| Close but not matching, or rotated | use the exact file Space Ranger was given. Rotation is not supported. |

**GeoMx: "no annotation row has the scan name of the image(s)".** Give the right scan name from
the message with `--image "ScanName=path"`.

**GeoMx: "N of M annotation rows have no <Sample_ID>.dcc".** Use the DCC folder of the same run.
The `Sample_ID` must be the DCC file name without `.dcc`.

**GeoMx: "only N % of the DCC counts are on probes of the PKC file(s)".** Use the PKC of the
slide's panel and species; a slide with two panels needs both PKC files.

**Windows: `FileNotFoundError` while the UMAP starts.** Keep the environment at a short path
such as `C:\soda\soda-env`, or enable long paths in Windows.

**`[umap] ...: skipped - umap is not installed`.** Run the installer again, then run the export again.

**`[export] *** N channel(s) do not match the pyramid`.** Delete `<dest>/<id>/tiles/` and export again.

**`[visium] WARNING: no count layers found`.** Point `--outs` at the `outs` folder itself.

**`does not match` (akoya).** The marker files must all be the same size, from the same export.

**Wrong or missing channel names.** Run `prepare.py detect` on the file, then use `--channels`.

**No scale bar.** Give `--pixel-size`.

**Running out of memory** on Visium HD: leave out the 2 µm layer (`--bins 008um,016um`).
