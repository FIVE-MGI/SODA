# SODA: Spatial Omics Data Annex

SODA shows spatial omics data (a tissue image with genes or proteins measured across it) in a
web browser. Readers zoom into the whole slide like a map, color it by any gene or protein, and
see which cells or spots are alike. They install nothing: they open a link.

![SODA showing the public MERSCOPE sample, its cells coloured by the gene FN1](docs/images/overview.png)

**See it first.** Four public datasets (Xenium, Visium HD, PhenoCycler and MERSCOPE), prepared
with SODA, open in Chrome with nothing to install: **https://sidolans01.mgifive.org/SODA-examples/**
(where each one comes from: [REPRODUCE.md, section 9](REPRODUCE.md#9-the-public-datasets)).

## Your own data

**The steps are in [docs/SHARE_YOUR_DATA.md](docs/SHARE_YOUR_DATA.md)** (7 steps, nothing to
install): make your own free SODA site, prepare your data in your browser, upload it to your
cloud storage, and share the link.

## More

**Using the viewer**

- [docs/REFERENCE.md](docs/REFERENCE.md): how it works, what the viewer does, requirements, browsers and phones.

**Advanced**

- [docs/ADVANCED.md](docs/ADVANCED.md): Python and the notebook, your own computer or web server, what the storage must do, a password, the pre-upload checklist, your own names, colours, clusters and marker lists, batch runs.
- [docs/PREPARING_DATA.md](docs/PREPARING_DATA.md): what each instrument needs, every option, common problems while preparing.

**For developers and the paper**

- [docs/PERFORMANCE.md](docs/PERFORMANCE.md): measured times and memory, and how to measure your own.
- [REPRODUCE.md](REPRODUCE.md): how to reproduce the numbers and figures in the paper.
- [For developers](#for-developers): reporting a problem, asking a question, sending a change.
- [deploy/azure/README.md](deploy/azure/README.md): a password-protected site on Azure, step by step.
- [CHANGELOG.md](CHANGELOG.md): what is in each version.

## For developers

- A problem or a question: open an issue. Never paste sample IDs, patient information, passwords or a read-pass link.
- A change: fork, install (`install.ps1` or `bash install.sh`), run `python tests/smoke_test.py` until it ends with **SMOKE TEST PASSED**, add a line to [CHANGELOG.md](CHANGELOG.md), open a pull request.
- Never commit real data, a cache, an export, your own `config.js` settings, or keys.
- A change you send is licensed AGPL-3.0-or-later, as SODA is.

## Citing

Manuscript in preparation. Until it is published, please cite this repository: GitHub's
**Cite this repository** button reads [CITATION.cff](CITATION.cff) (version 0.10.1; no DOI yet).
<!-- CITATION PLACEHOLDER: replace with the paper reference and DOI once available. -->

## Licence

SODA is free software under the GNU Affero General Public License, version 3 or later
(AGPL-3.0-or-later): see [LICENSE](LICENSE). Copyright (C) 2026 Washington University.
The Prepare tab (`web/SpatialViewer/prepare/`) includes third-party code under its own
licences (h5wasm, hyparquet, fzstd, OpenJPEG); the list is
[NOTICES.md](web/SpatialViewer/prepare/src/vendor/NOTICES.md).

In short: you may use, change and share SODA, including for commercial work. If you share
a changed version, or run a changed version as a website that other people use, you must
make your changed source code available under the same licence. The licence covers SODA's
code, including the viewer page copied into each export; it does not cover your data.
