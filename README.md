# SODA: Spatial Omics Data Annex

## [Get started: your own SODA site, nothing to install](docs/GETTING_STARTED.md)

SODA turns what a spatial biology instrument writes into a website that opens the whole slide
in a web browser. You make your own free copy of SODA on GitHub; its **Prepare** tab turns your
files into web-ready files right in your browser; you upload the result to your own cloud
storage, and your site shows it. Anyone with the link can look, with nothing to install.

**Licence:** GNU Affero General Public License, version 3 or later (AGPL-3.0-or-later), the same licence as SiDoLa-NS. See [Licence](#licence).

<!-- SCREENSHOT PLACEHOLDER: docs/img/overview.png
     Whole-slide multiplex IF view with the channel panel open. Lead adds the image. -->

## Quick start

**See it first.** Four public datasets (Xenium, Visium HD, PhenoCycler and MERSCOPE), prepared
with SODA, open in Chrome with nothing to install: **https://sidolans01.mgifive.org/SODA-examples/**

Pick a dataset, search a gene, then try **Tissue | Side by side | UMAP**. Where each one comes
from: [REPRODUCE.md, section 9](REPRODUCE.md#9-the-public-datasets).

**Your own data, no install, no code.** Nothing leaves your computer until step 4.

1. **Make your site.** On this page click **Use this template** to make your own copy of SODA,
   and turn on GitHub Pages. Your site is `https://<your GitHub name>.github.io/<your copy>/SODA/`.
2. **Prepare.** Open your site in Chrome or Edge on a computer. With no data yet, it offers
   **Prepare your own data in this browser** (the **Prepare** tab). Choose the folder your instrument wrote (what each instrument needs:
   [PREPARING_DATA.md](docs/PREPARING_DATA.md#prepare-in-the-browser-the-prepare-tab)), tick
   **Also add it to the list of datasets**, click **Start** and pick an empty folder to save to.
   Your files are read in the browser; nothing is uploaded.
3. **Check it.** **Open a folder on this computer**, on your site, shows the result from your
   own disk.
4. **Upload** that folder to your own cloud storage (Azure, AWS or Google Cloud; not Box,
   Google Drive or Dropbox), with any upload tool.
5. **Let your site read it:** allow public read, and a CORS rule for your site's address.
6. **Connect it:** paste your storage folder's address into `web/SpatialViewer/config.js` in
   your copy, and commit.
7. **Share.** Open your site, check that your datasets open, and share its address.

Every click: [GETTING_STARTED.md](docs/GETTING_STARTED.md) (steps 1-3) and
[SHARE_YOUR_DATA.md](docs/SHARE_YOUR_DATA.md) (all seven). Quicker, without your own site:
upload the folder and put its address after `?data=` on another SODA page
([SHARE_YOUR_DATA.md, Other ways](docs/SHARE_YOUR_DATA.md#other-ways)).

**Advanced: Python.** For many datasets in one run, your own marker list, the `deid.py`
check, or the paper's exact numbers, `notebooks/SODA_pipeline.ipynb` prepares your data with
Python, with every setting ([GETTING_STARTED.md, Advanced](docs/GETTING_STARTED.md#advanced-the-notebook)).
Installing from the code, the command line and a whole folder of datasets in one command:
[REFERENCE.md](docs/REFERENCE.md).

## Documentation

| Guide | What it covers |
|---|---|
| [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) | the first time, step by step: preparing your data in the browser (the Prepare tab); the notebook as the advanced way |
| [docs/REFERENCE.md](docs/REFERENCE.md) | what the viewer does, installing from the code, the command line, requirements, browsers and phones, the repository |
| [docs/PREPARING_DATA.md](docs/PREPARING_DATA.md) | the Prepare tab; every input type, its command and options; export, clustering, Draw a region; common problems |
| [docs/SHARE_YOUR_DATA.md](docs/SHARE_YOUR_DATA.md) | your own SODA website: copy SODA on GitHub, prepare, upload to your cloud storage, connect your data |
| [docs/HOSTING.md](docs/HOSTING.md) | your own computer or web server; what the storage or host must do; pre-upload checklist |
| [deploy/azure/README.md](deploy/azure/README.md) | Azure, step by step: private container, password, Static Web App |
| [docs/ADVANCED.md](docs/ADVANCED.md) | other places for the data and the page, passwords, names and colours, every notebook setting, your own clusters, marker lists, the code, batch runs |
| [docs/DEIDENTIFICATION.md](docs/DEIDENTIFICATION.md) | `deid.py`, the private key file, the sample ID check before upload, and its limits |
| [docs/DATA_FORMAT.md](docs/DATA_FORMAT.md) | the exported files, byte by byte, for people writing their own tools |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | measured times and memory, the machine they came from, and how to measure your own |
| [REPRODUCE.md](REPRODUCE.md) | how to reproduce the numbers and figures in the paper |
| [CHANGELOG.md](CHANGELOG.md) | what is in each version |
| [CONTRIBUTING.md](CONTRIBUTING.md) | reporting a problem, asking a question, sending a change |

## Troubleshooting

The common failures, and where the fix is written down.

- **The page says "No data connected yet".** Your copy's `web/SpatialViewer/config.js` does
  not name your storage folder yet: [SHARE_YOUR_DATA.md, Step 6](docs/SHARE_YOUR_DATA.md#step-6-connect-your-data).
- **The page says it "could not reach" your folder, or genes do not load.** Your storage
  does not yet let your site read it. Set the CORS rule once, and allow the `Range`
  header: [SHARE_YOUR_DATA.md, Step 5](docs/SHARE_YOUR_DATA.md#step-5-let-anyone-read-it-and-let-your-site-read-it-once).
  (Advanced: the notebook's last cell tests this and prints the fix for your storage.) A host that does
  not answer Range requests at all: [HOSTING.md, What the host must do](docs/HOSTING.md#what-the-host-must-do).
- **A Box, Google Drive, Dropbox or OneDrive link does not work.** Their share links open a
  preview page, not the files, and other sites may not read them. Use Azure, AWS or Google
  Cloud: [SHARE_YOUR_DATA.md, Step 4](docs/SHARE_YOUR_DATA.md#step-4-upload-the-folder-to-your-cloud-storage).
- **A `?data=` link opens nothing on a password-protected site.** A site with a password
  (`tokenEndpoint` in `config.js`) does not open `?data=` links from outside, unless
  `config.js` sets `allowDataLinks: true`: [ADVANCED.md, section 2](docs/ADVANCED.md#2-private-data-with-a-password).
- **The Prepare tab stopped, or says "Something went wrong".** Keep the browser tab open while
  it works; start again with the same folder and the work already done is kept. More:
  [GETTING_STARTED.md, If something goes wrong](docs/GETTING_STARTED.md#if-something-goes-wrong).
- **Advanced (Python): the install stops, or says no suitable Python was found.** The install
  script needs Python 3.12 or 3.13, 64-bit. On Intel Macs, Linux on ARM, or with Python 3.10 or 3.11, use
  the manual install in [REFERENCE.md, Try it in 5 minutes](docs/REFERENCE.md#try-it-in-5-minutes). Python 3.14 is not
  covered yet ([Requirements](docs/REFERENCE.md#requirements)). The Prepare tab needs no Python. `python tools/check_install.py` says which
  package is missing or has the wrong version.
- **The image does not appear (often on a phone).** The status line says why; add `&diag=1`
  to the address for a full report: [Browser support](docs/REFERENCE.md#browser-support).
- **Bins do not line up, out of memory, `[deid] REFUSING to publish`, and other messages
  while preparing:** [PREPARING_DATA.md, Common problems](docs/PREPARING_DATA.md#common-problems).

## How it works

Each slide is converted once (in the browser by the Prepare tab, or by the Python tools) into a
pyramid of small image tiles plus compact per-gene data.
For the image, the browser fetches only the tiles on screen, so a 30-channel whole slide
opens in seconds and pans without downloading the rest. Genes are different: picking a gene
downloads all of that gene (its value in every bin or cell of the section, or every molecule
of it), as one HTTP Range request into a pack that holds a layer's genes in a few large
files. The output is plain static files: you can look at it on your own computer, put it on
any web host for public data, or keep it in a private cloud container behind a password. No
database and no always-on server are needed. By default the page loads its two libraries
(deck.gl and umap-js) from a public CDN; `prepare.py vendor` puts them on your own site
instead.

SODA reads multiplexed immunofluorescence (OME-TIFF, QPTIFF, Akoya), H&E, Visium and Visium
HD, Xenium, CosMx, MERSCOPE, Stereo-seq, GeoMx DSP, single-cell RNA-seq, and the standard
formats: spatial AnnData, OME-Zarr and SpatialData.

## Citing

Manuscript in preparation. Until it is published, please cite this repository: GitHub's
**Cite this repository** button reads [CITATION.cff](CITATION.cff) (version 0.10.1; no DOI yet).
<!-- CITATION PLACEHOLDER: replace with the paper reference and DOI once available. -->

## Licence

SODA is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License as published by the Free Software Foundation, either
version 3 of the License, or (at your option) any later version. See [LICENSE](LICENSE).
Copyright (C) 2026 Washington University.

The Prepare tab (`web/SpatialViewer/prepare/`, from the browser-tiler project, also AGPL-3.0)
includes third-party code under its own licences: h5wasm (NIST notice; HDF5 BSD-style licence),
hyparquet (MIT), fzstd (MIT) and OpenJPEG built by cornerstonejs (MIT and BSD 2-clause). Each
licence file is next to the code in `web/SpatialViewer/prepare/src/vendor/`; the list is
[NOTICES.md](web/SpatialViewer/prepare/src/vendor/NOTICES.md).

In short: you may use, change and share SODA, including for commercial work. If you share
a changed version, or run a changed version as a website that other people use, you must
make your changed source code available under the same licence. The licence covers SODA's
code, including the viewer page copied into each export; it does not cover your data.
