# De-identification

Anything you upload can end up being seen by people you did not plan for. Sample or
patient identifiers must not be in it: not in dataset ids, labels, folder names, column
names, category values or `config.js`.

SODA cannot know what counts as an identifier in your lab, so this page is a list of things
to look at yourself, and the one tool that replaces names with numbers.

## Read these before you upload

- the dataset labels and groups in `config.js`
- the `label` and channel names in each `manifest.json`
- overlay and region names
- RNA-seq category values (the groups in the legend)
- `about.html`, and the address of the site itself
- the folder and file names in your export

Names, initials, dates of birth, medical record or accession numbers, study codes and
free-text notes are all things to look for.

## Images

Look at the whole slide at low zoom before you upload. A slide label, barcode sticker or
handwriting that is visible in the scanned image is published with the tiles. Crop it out
with `--crop` when you prepare the dataset.

## Barcode and cell id lists

An export holds each layer's barcodes or cell ids by default (`expr/<key>/ids.txt.gz`).
For the instruments SODA knows, every id must match the instrument's own id format in full
(see `ids.txt.gz` in [DATA_FORMAT.md](DATA_FORMAT.md)). AnnData and SpatialData ids have no
format check. To leave the lists out, use `--no-ids` (the notebook's `INCLUDE_IDS = False`; in
the Prepare tab, **Barcode / cell id files**: **off**). You are responsible for what you
publish.

## Replacing names with numbers (the key file)

When you prepare RNA-seq data with Python (`prepare.py rnaseq`), a column that *is* the
sample identity (named `sample`, `sample_id`, `donor`, `patient`, `subject`, `individual`,
`orig.ident`, `library`, `batch`, `specimen` and similar) has every value replaced by a
number (`Sample 1`, `Sample 2`, ...), the same number for the same name every time. The
mapping is kept in one private CSV file, the key file. The Prepare tab in the browser
replaces no names and keeps no key file.

The key file has the columns `number, original_id, first_seen, context`. New names are
appended the first time they are seen, so numbering stays consistent across datasets and
runs.

**This file re-identifies your data.** Treat it like the source data:

- keep it **outside** the repository and outside every export folder;
- never upload it, commit it or paste it into a ticket;
- back it up privately: if it is lost, the next run numbers everything afresh and the
  numbers will no longer match what you published before.

Its location comes from the `SPATIALVIZ_KEY` environment variable. **If that is not set,
the file is `sample_id_key.csv` in whatever folder you run the command from**, which is
easy to commit by accident. Set it before running `prepare.py`.

macOS / Linux (add the line to `~/.bashrc` or `~/.zshrc` to keep it):

```bash
export SPATIALVIZ_KEY="$HOME/private/spatial-viewer/sample_id_key.csv"
```

Windows PowerShell (current window only):

```powershell
$env:SPATIALVIZ_KEY = "$HOME\private\spatial-viewer\sample_id_key.csv"
```

Windows, permanently for new terminal windows:

```powershell
setx SPATIALVIZ_KEY "$HOME\private\spatial-viewer\sample_id_key.csv"
```

Use a folder only you (or your project's approved staff) can read.

## Who decides

Whether a dataset may be shared, and how, is decided by your IRB, data-use agreements and
institutional policy.
