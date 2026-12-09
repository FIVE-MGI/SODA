# Changelog

What is in each version of SODA, in plain words. The details are in the [docs](README.md#more).

## 0.12.2 (9 December 2026): Prepare copes with messy input

- **Visium HD as 10x ships it** (`..._binned_outputs.tar.gz` plus the microscope image) is found as one Visium HD dataset and read with its gene data. Before, Prepare called it incomplete and offered the image on its own.
- **A file cut short** (a download or copy that stopped early) stops the run with its name and "Download or copy it again", instead of finishing with part of the data.
- **Warnings show on the All done card** ("Check these before you share it"), in plain words, for example cells left off the map because the cell table is missing them.
- A single Xenium or Space Ranger file on its own: Prepare says it is one file from inside the output and to choose the whole folder.
- The suggested dataset name drops `_binned_outputs` / `_outs` from a download's name.
- All done card: upload the whole folder you saved to (the one with `datasets.json`), not just the dataset folder inside it; its guide links go to Steps 4 and 6.
- README: five public example datasets (Atera added). Phone test: checks a drop-down in a View/Analyze panel, not Prepare.

## 0.12.1 (8 December 2026): older Xenium output

- **Prepare reads Xenium output from Xenium Onboard Analysis 1.x**: the stain image kept as one file (`morphology_focus.ome.tif`) is now found, and a `transcripts.parquet` that stores gene names without a dictionary no longer stops with `Map maximum size exceeded`.

## 0.12.0 (7 December 2026): Atera and Element

- **Prepare reads 10x Atera** output (the Xenium-style output folder; whole transcriptome works, it is just slower) and labels it Atera.
- **Prepare reads Element AVITI24** cell profiling output (Cells2Stats): the stain image, cells with their protein counts, cell and nucleus outlines, and the polonies of each protein. Wells, well labels and guide genes become cell groups. Unassigned polonies and per-nucleus counts are left out.
- A `.zip`, `.tar` or `.tar.gz` download can go into Prepare as it is.
- New example dataset: Atera whole transcriptome preview, human breast cancer (10x Genomics, CC BY 4.0).
- Safer hosted pages: a `?static=` link only works on this computer (localhost), so a link cannot point a hosted page at another data folder; names from a dataset (genes, channels, clusters) are shown as text, never run as page code; deck.gl and umap-js now load from the page's own folder instead of a CDN.
- **Prepare** is the first tab, above View.
- The UMAP has its own dot size and opacity sliders, apart from the tissue's; each slider says which it changes.
- No View: Normal / Density menu: the shape follows the data. Cells are each cell (Cell shapes: Outlines or Dots; before, they could show up as grid squares), grid bins (Visium HD, Stereo-seq) are squares, Visium spots are dots.
- Clearer menus: Show cells as (single-cell UMAP); Viridis, bin size and the volcano's y axis say what they do.
- Guide: if a GitHub run fails at first, re-run it; the `export` folder can go anywhere (this computer's own drive is fastest).
- No **Compare** button in the top bar. Compare side by side is in the Share tab.

## 0.11.1 (2 December 2026): tidier pages

- Prepare tab: the left panel no longer repeats the page; it keeps the browser note, the progress
  and the link to what each format needs.
- Share → Save and load: Save CSV, Save GeoJSON and Save barcodes appear once there is something
  to save, instead of sitting greyed out.
- Going back from Side by side to Tissue keeps the zoom you had.
- The example datasets are now at https://gliaportal.mgifive.org/SODA-examples/ (the old address stopped working).
- The beginner guide says where to click in a few more places, and which steps are for looking at
  your data yourself (1 to 3) and which are for sharing it (4 to 7).

## 0.11.0 (2 December 2026): prepare your data in the browser, simpler pages

### Added

- **Show cells** (View tab, under Genes): untick it to see only the image; the cells or bins on the
  slide (gene colours, clusters, outlines) come back when you tick it. Kept in view links.
- **Prepare tab** (fourth tab, after Share): prepares your own data in the browser, with no
  install and nothing uploaded. Pick the files or the folder your instrument wrote, check what
  was found, choose where to save, Start. It writes the same files as `prepare.py` and
  `prepare.py export` (every format SODA reads), opens over the map, and keeps running while you
  look at the other tabs. It is there before any dataset is open too: the "No data connected yet"
  panel has a button for it. Google Chrome or Microsoft Edge on a computer save into a folder;
  Firefox and Safari save one .zip file; on a phone the tab says it needs a computer. Its code is
  in `web/SpatialViewer/prepare/` (generated: do not edit it there).
  How: [PREPARING_DATA.md](docs/PREPARING_DATA.md#prepare-in-the-browser-the-prepare-tab).
- **Open a folder on this computer.** The start screen ("No data connected yet") and the dataset
  list have a button that shows an export (the folder SODA's export or Prepare tab made, with
  `manifest.json` in it, a folder of several, one with `datasets.json`, or a `.zip` of any of
  them) straight from your own disk. Nothing is uploaded: the files are read in the browser tab
  only, and a gene is read as just its bytes out of the gene pack. Chrome and Edge use their
  folder picker and remember the folder after a reload (one click to open it again); Firefox
  and Safari use the browser's folder dialog (which may say "upload": nothing leaves the
  computer) and ask for the folder again after a reload. Compare side by side works with it.
  Copy link to this view says why it cannot link a folder on your computer.
  See [REFERENCE.md](docs/REFERENCE.md#look-at-an-export-on-your-own-computer).

### Changed

- The docs now start from the Prepare tab: README, GETTING_STARTED and SHARE_YOUR_DATA prepare in
  the browser, and Python (the notebook, the command line) moved to the advanced path.
- Docs: one beginner guide, SHARE_YOUR_DATA.md (GETTING_STARTED.md merged into it and ADVANCED.md).
- Docs: fewer, shorter guides (HOSTING merged into ADVANCED; PREPARING_DATA shortened).
- Removed docs/DATA_FORMAT.md (the byte-by-byte file description); the code that writes each file is the reference.
- Prepare tab: shorter page (choose, check what was found, name it, Start). It finds the right files
  in more cases (copies named "(1)", upper case, a folder one level too deep) and every message
  says Found / Not found / Do this.
- Viewer: one "Colour bins by" menu (the second Colour by is merged into it), one drawing toolbar
  for the tissue and the UMAP (Box, Circle, Freehand, +), one Save and load section.
- Clear messages instead of crashes for damaged or incomplete files, in the Prepare tab, the
  viewer and the Python pipeline.
- The notebook runs `batch.py` (one "run all" cell); its sharing section is gone (the guide covers it).
- Every sidebar section starts closed. What you open or close is remembered in your browser, as
  before. A tab with only one section still opens it.

### Removed

- Removed the desktop app (app/, its build workflows and docs): SODA now prepares data in the browser.
- Removed `prepare.py inspect` (`detect` lists the channels), `prepare.py ids`, `prepare.py userclusters`,
  `prepare.py vendor`, the genepack command line and options nobody changed (`--tile`, `--rgb-split`,
  `--workers`, `--tissue-smooth-um`, `--umap-sample`, `--no-hvg`, `--no-celltypes`).
- Two requirements files instead of four; tools/label_editor.html and CONTRIBUTING.md removed.
- **Show all in-tissue bins / cells / squares** (under the genes' More options). It drew a faint
  grey dot for every bin under the coloured ones, which the image already shows. Links and Save
  JSON files that had it ticked still open; the setting is ignored.

## 0.10.1 (23 November 2026): your own SODA site, fewer ways to crash

- Sharing: upload the `export` folder to your cloud storage, copy SODA on GitHub (**Use this template**), turn on GitHub Pages and put the folder's address in `config.js` ([SHARE_YOUR_DATA.md](docs/SHARE_YOUR_DATA.md)).
- `web/SpatialViewer/config.js` is in git with `data: ""`; edit your own copy on GitHub. A page with no data shows "No data connected yet".
- **Compare side by side** is back: **Compare** in the top bar or the Share tab.
- The page says when part of a dataset fails to load, gives up on a request after 60 seconds (`fetchTimeoutS`), and asks before a volcano reads more than 300 MB.
- Your own results files up to 150 MB on phones.
- A failed re-run no longer looks finished; a wrong zarr, tifffile or numcodecs version stops with a plain message.
- Removed from the page: the flight Speed menu, Use selection as a shape, Measure, and Cell sets. Old links still open.

## 0.10.0 (22 November 2026): simpler

- Three tabs: **View**, **Analyze** and **Share**. Rarely used tools are under **More options**.
- Exports make JPEG tiles by default; `--fmt png` for lossless.
- Unzip a zipped dataset folder before preparing it.
- Exports always use gene packs: the host must answer HTTP Range requests.
- Put each dataset's folder straight in the inputs folder (no folder per kind).
- Removed: encrypted link files (`links.py`, `linkPath`), `--seam-correct`, `--gene-files`, `--shard-mb`, the live tile server (`server.py`, `?api=`, `apiBase`), and offline use.
- Removed from the page: % positive and other counting tools, Compare side by side, Combine / Overlap / Subtract shapes, Merge clusters, Compare with slide, the Slide QC box. Old links still open.

## 0.9.0 (19 November 2026)

The first release, frozen for the bioRxiv preprint. It is what the paper describes.

- Reads multiplexed immunofluorescence (OME-TIFF, QPTIFF, Akoya), H&E, Visium and Visium HD, Xenium, CosMx, MERSCOPE, Stereo-seq, GeoMx DSP, single-cell RNA-seq, spatial AnnData, OME-Zarr and SpatialData.
- `prepare.py detect` / `auto` say what a folder holds; `prepare.py batch` prepares a whole folder.
- One notebook (`notebooks/SODA_pipeline.ipynb`) from instrument folders to one link; one-command install (`install.sh`, `install.ps1`).
- Share with a `?data=` link or your own copy of SODA; a password site on Azure.
- In the page: stains, up to eight genes, molecules, outlines, Tissue | Side by side | UMAP, suggested cluster names, your own clusters, Draw a region, quality filter, volcano, heatmap and violin, Save image, view links.
- A desktop app for Windows and Mac.
