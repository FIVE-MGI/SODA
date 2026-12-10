# SODA reference

How to use each control, plus requirements and browsers. New to SODA? Start with
[SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md). Each section in the page also has a **?** with help.

## Controls

**Over the picture**

- **Dataset picker:** pick a dataset; **Open a folder on this computer** is at the bottom of the list.
- **Tissue | Side by side | UMAP:** show the tissue, its UMAP, or both linked. **▶ Play** (behind **…**) flies between them.
- **Show on slide** frames the current selection, or the drawn shapes, on the tissue; **Clear selection** (or Esc) clears the selection.
- **Fit** (or R) shows the whole slide. Scroll to zoom, drag to pan.

**View tab**

- **Markers / stains:** tick a stain to show it, click its colour to change it, drag the handles under its histogram to set the display window. **All stains on** / **All stains off**.
- **Genes:** pick the layer, type a gene and press Enter. Up to 8 genes at once. What is drawn follows the data: cells as each cell (**Cell shapes:** Outlines or Dots), grid bins (Visium HD, Stereo-seq) as touching squares coloured by how much each holds, round spots (Visium) as dots. Untick **Show cells** to see only the image.
    - Under More options: **Tissue: opacity** and **size** (named cells, squares or spots), and **UMAP dots: opacity** and **size**. The tissue and the UMAP each have their own pair.
- **Molecules:** pick genes to show each molecule as a dot (up to 12 genes).
- **Outlines:** tick a set of outlines (regions, cells, ROIs) to show it; hover one to read its name.
- **Gene expression (UMAP)** (single-cell RNA-seq): add a gene for a UMAP coloured by it (up to 12). **Show cells as:** a dot per cell, or Density (a smoothed map). **Clear genes** removes them.

**Analyze tab**

- **Colour and clusters → Colour bins by:** one menu: **Genes** (picked in View), **Clusters**, **Suggested cell type**, **A value per bin**, **Two genes** or **Gene set score**. What the choice needs appears under it. **Clustering** picks which clustering.
- **A value per bin:** pick the value (total counts, genes detected, % mitochondrial ...). **Auto** sets the colour range; **Scale → Log** spreads out low values.
- **Two genes:** type a gene in **A** and in **B** and press Enter.
- **Gene set score:** type or paste genes, then press **Score** (or Ctrl+Enter), or pick a **Cell type** to use its marker genes.
- Click a cluster to light it up; the pencil renames it; the tick box hides it; **Show all** shows every cluster again.
- **Draw a region:** pick **Box**, **Circle** or **Freehand** and draw. On the slide each drawing is a shape; on the UMAP a drawing selects dots. **+** (or hold **Shift**) adds to the selection. Esc stops drawing.
- **Clear** removes the shapes and the selection; **Run UMAP** makes a UMAP and clusters of the bins inside the shapes.
- **Volcano plot:** pick group A and group B (a shape, a cluster, or the rest), press **Volcano**, click a dot to show that gene.
- **Heatmap and violin:** pick the grouping and the genes (or each group's top markers), then **Draw plots**. **+ shown genes** adds the genes on the picture. Click a gene or group to show it on the slide; save PNG, SVG or CSV.
- **More options → Your own results:** load a CSV of your own clusters or UMAP ([how](ADVANCED.md#load-your-own-results-in-the-viewer-no-new-export)).
- **More options → Quality filter:** move a slider to set a minimum or maximum for counts, genes detected or % mitochondrial. **Reset (keep all)** turns it off. It shows only when the export has a `binqc/` folder.

**Share tab**

- **Save image:** saves the map as a PNG with legend and scale bar, at 1x, 2x or 4x, on black, white or transparent.
- **Save and load:** **Save JSON** saves the view, drawn shapes and settings (seed included) to a file; **Load JSON** puts it back.
- **Save CSV** saves the Draw a region UMAP: one row per bin with its shape, UMAP position and cluster.
- **Shapes:** tick shapes (none ticked: all), then **Save GeoJSON**, **Load GeoJSON** or **Save barcodes (CSV)** ([barcode lists](ADVANCED.md#barcode-and-cell-id-lists)).
- **Copy link to this view** copies an address that opens this view.
- **Compare side by side:** opens another dataset in a second window. **Link views** moves them together; **Link from here** keeps the current offset; **Line up centres** matches the middles. Up to four windows.
- **Dataset details:** image size, pixel size, bins and genes per layer.

**Prepare tab:** [PREPARING_DATA.md](PREPARING_DATA.md#prepare-in-the-browser-the-prepare-tab).

**Prompts you may see**

- Heatmap and violin asks before downloading more than 30 MB of gene files on a phone (150 MB on a computer). The volcano asks above 40 MB on a phone (300 MB on a computer).
- A link is kept to about 2,000 characters; the message under **Copy link to this view** says what was left out.

## Clustering and the whole-section UMAP

The export makes a UMAP and Leiden clusters for every layer with bins of 8 µm or more (and
classic spots). It needs the optional packages:

```bash
pip install -r web/SpatialViewer/requirements.txt
```

To turn parts off, add to `prepare.py export`:

| Switch | Skips |
|---|---|
| `--no-umap` | the UMAP and Leiden clusters (and so the suggested names) |

To compute it again, delete `expr/<layer>/umap/` and export again.

## Suggested cluster names (marker lists)

- **✓ Accept** takes one suggestion; **Accept all high** takes every high-confidence one; a name
  typed with ✎ always wins.
- Check each suggestion against the cluster's own marker genes and where it sits in the tissue.
- The "marker lists" link shows which genes were found.
- Other lists, or your own: [ADVANCED.md, section 6](ADVANCED.md#6-marker-lists-for-suggested-names).

## The circle → UMAP tool

Limits of **Draw a region**:

- Bins with fewer than 10 UMI are dropped. "One per bin" needs at least 50 bins; "One per shape
  (summed)" needs at least 3 shapes.
- Above 20,000 bins it runs on a sample; **Run on every bin** (in the note) runs on all.
- At most 50,000 bins (20,000 on a phone).
- Leiden resolution 0 = no clusters.
- A bin inside two shapes belongs to the one drawn last.
- **Load GeoJSON** from QuPath lines up only when QuPath opened the same full-resolution image
  (no `--crop` or `--flip`).

## Region overlays

Add one with `--geojson "Cortex regions=path/to/regions.geojson"` when you prepare.

- Coordinates in full-resolution pixels of the image you gave `prepare.py`. Micrometres: divide
  by the pixel size first.
- `--crop` and `--flip` are **not** applied to overlays: give them in the cropped / flipped frame.
- Name each region in QuPath's `classification.name`, or a `name` / `label` / `region` / `id` property.

<a id="try-it-in-5-minutes"></a>

## Run the public examples from your own copy of the code

This opens the public examples in your own copy of the code. You do not need it to share your data.

1. Install as in [ADVANCED.md, Steps 1 to 3](ADVANCED.md#install-once-about-15-minutes).
2. In the `soda` folder, activate the environment: `source soda-env/bin/activate` (macOS / Linux)
   or `soda-env\Scripts\Activate.ps1` (Windows PowerShell).
3. Run:

   ```bash
   python -m http.server 8766 --directory web/SpatialViewer
   ```

4. Open this address in Chrome:

   ```
   http://localhost:8766/index.html?data=https://fivestore.blob.core.windows.net/soda/examples/
   ```

5. Pick a dataset, open **Genes** in the View tab and search a gene.
6. Press Ctrl+C in the terminal to stop.

Your own export the same way: [ADVANCED.md, Your own computer](ADVANCED.md#your-own-computer).
To test the code: `python tests/smoke_test.py`
([REPRODUCE.md, section 6](../REPRODUCE.md#6-the-smoke-test)).

## Look at an export on your own computer

1. Open a SODA page.
2. Click **Open a folder on this computer** (on the "No data connected yet" screen, or at the
   bottom of the dataset list).
3. Pick the folder the export or Prepare tab made, a folder of several, or one with
   `datasets.json`. For a `.zip`, click **Open a .zip**.

- Nothing is uploaded. Firefox and Safari may say "upload": nothing leaves your computer.
- After a reload: Chrome and Edge, click **Open ... again**; Firefox and Safari, pick the folder again.
- Phones: use a `.zip`.
- **Copy link to this view** does not work for a folder on your computer. **Compare side by side** does.

**Rather not set it up yourself?** We can prepare and host your datasets for you. Please
email wbuchser@wustl.edu with any questions about hosting.

## Requirements

- **The Prepare tab:** a computer with a current Google Chrome or Microsoft Edge (Firefox and
  Safari save one `.zip` file; phones and tablets do not work).
- **The Python way:** Python 3.12 or 3.13 (64-bit). Install:
  [ADVANCED.md, Install](ADVANCED.md#install-once-about-15-minutes). Intel Macs, Linux on ARM
  and Python 3.14 need the install by hand.
- **Memory (RAM):** a few GB for most datasets; up to 8.5 GB for a whole Stereo-seq chip;
  Visium HD's 2 µm layer needs more.
- **Disk space:** the cache and the export each hold a copy of every image. Times and sizes:
  [PERFORMANCE.md](PERFORMANCE.md).
- **Viewing:** only a browser.

## Browser support

The viewer needs **WebGL2**. Use **Google Chrome** on a computer. Edge, Firefox and Safari
usually work.

**Phones and tablets:**

- Upright phone: tap a tab at the bottom to open it, tap it again to close it, drag its handle for more or less.
- Pinch to zoom, drag to pan, tap a spot to read it.
- While drawing: one finger draws, two fingers move the picture. **+** stands
  in for Shift and **✓ Done drawing** for Esc.
- Limits on a phone: Draw a region samples 20,000 bins; a heatmap takes up to 40 genes.

**If the image does not appear,** read the status line. Then add `&diag=1` to the address
(`.../index.html?ds=<id>&diag=1`) and press **Copy** to copy the report (it holds no password).
`&decode=img` (or `&decode=plain`) tries another way to decode tiles.
