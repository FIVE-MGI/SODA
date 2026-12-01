# Getting started: publish your spatial omics data with SODA

For people who have never used the command line, Python or cloud storage. You install nothing:
everything happens in your web browser. Follow the steps in order. Each one says what to click
and what you should see; if you see something else, stop there and look at
[If something goes wrong](#if-something-goes-wrong).

---

## What SODA does

SODA shows spatial omics data (a tissue image with genes or proteins measured across it) in a
web browser. Readers zoom into the tissue like a map, color it by any gene or protein, and see
which cells or spots are alike (the UMAP and clusters). **Readers install nothing**: they open a
link.

See it before you start: **[the example datasets](https://sidolans01.mgifive.org/SODA-examples/)**.
Pick a dataset from the **Dataset** menu, scroll to zoom, type a gene into **Search gene**, and
try **Tissue | Side by side | UMAP** at the top.

To publish your own data you do three things, once per collection of datasets:

```
1. YOUR SITE  (GitHub, free)        2. PREPARE  (in your browser)        3. UPLOAD  (your cloud storage)
   your own copy of SODA: a   ───►     its Prepare tab turns the   ───►     a folder online that you
   web page anyone can open            files your instrument wrote          own; your site opens it
                                       into web-ready files
```

This guide covers steps 1 and 2 ([Part A](#part-a-prepare-in-your-browser-no-install)). Step 3,
and connecting the folder to your site, are in [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md). Your
data never goes onto GitHub: your site only reads it from **your** storage while someone is
looking.

**What you need**
- A computer (Windows, Mac or Linux, not a phone or tablet) with **Google Chrome** or
  **Microsoft Edge**. Firefox and Safari work too, but they can only save the result as one
  `.zip` file.
- Free disk space for the result. The Prepare tab says how much it needs before you start.
- Your instrument's output folder(s): Visium / Visium HD (Space Ranger `outs` + the microscope
  image), Xenium, CosMx, MERSCOPE, Stereo-seq, GeoMx DSP, PhenoCycler / CODEX / other OME-TIFF
  and QPTIFF images, or single-cell RNA-seq (`.h5ad`). Exactly what each needs:
  [PREPARING_DATA.md](PREPARING_DATA.md#prepare-in-the-browser-the-prepare-tab).
- To publish: cloud storage that can serve files to a web page (Microsoft Azure, Amazon S3 or
  Google Cloud; Box, Google Drive, Dropbox and OneDrive do **not** work) and a free GitHub
  account. Both are explained in [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md).
- About 1 to 2 hours the first time, most of it waiting.

**No data of your own yet?** Practice with a small public dataset: the MERSCOPE human fetal
colon sample (275 MB, Zenodo record 19450420, CC BY 4.0). Download link:
[REPRODUCE.md, section 9](../REPRODUCE.md#9-the-public-datasets) (`merscope_2`). Unzipping it
gives a folder `AAN4`: in Step A2, choose that folder as your data.

**Many datasets at once, or Python?** The Prepare tab does one dataset at a time. For a batch
of many datasets, your own marker list, the `deid.py` check, or the paper's exact numbers, use
the notebook: [Advanced: the notebook](#advanced-the-notebook). Most people do not need it.

## Words you will meet

| Word | Meaning |
|---|---|
| **Prepare tab** | the part of every SODA page that turns your files into web-ready files, in your browser. Nothing is uploaded while it works. |
| **Export** | the web-ready copy of your data that SODA writes. Only this is uploaded. |

## Before you publish: is this data allowed to be public?

Anyone with your link can view **and download** the exported data. Publish only data that may be
public: published or example data, with nothing that identifies a patient or donor. If not, see
[SHARE_YOUR_DATA.md, Before you start](SHARE_YOUR_DATA.md#before-you-start-who-may-see-the-data).

---

## Part A. Prepare in your browser (no install)

### Step A1. Make your own SODA site

Follow [SHARE_YOUR_DATA.md, Step 1](SHARE_YOUR_DATA.md#step-1-make-your-own-copy-of-soda-and-turn-on-its-website):
click **Use this template** on https://github.com/FIVE-MGI/SODA, then turn on GitHub Pages.
It takes about 10 minutes.

✅ You have your site's address, `https://<your GitHub name>.github.io/<your copy>/SODA/`.

### Step A2. Choose your data

1. Make a new, empty folder named `export` on a drive inside your computer, for example in your
   **Documents** folder. SODA saves the result there. (A network drive works, but it is much
   slower.)
2. Open your site in Chrome or Edge. With no data connected yet, it opens on the **Prepare**
   tab. (If it shows **No data connected yet** instead, click **Prepare your own data in this
   browser**.)
3. Under **1 Choose your data**, click **Choose a folder...** and pick the folder your instrument
   wrote. For a single file (an image, an `.h5ad`), click **Choose files...** instead. You can
   also drag the folder or file onto the box. A `.zip` or `.tar.gz` download works as it is.
   Your files are read in this browser tab; nothing is uploaded.

✅ **2 What we found** says what kind of data it is and what it found. If it names a missing
file, or the wrong kind of data, open **Not right? Add files or say what it is**: **Add more
files...** adds the missing file (for example the microscope image for Visium), and **This data
is:** with **Look again** says what the data is.

4. Under **3 Settings**, the usual settings are already filled in, so you can just go on. Look at
   **Dataset name (used in the link)**: **it is shown on the website**, so use a plain name such
   as `mouse_brain_hd`, never a patient ID, a sample number or a date. **Title shown in SODA** is
   the name people see in the dataset list. The rest is under **More options** (what each one
   does: [PREPARING_DATA.md](PREPARING_DATA.md)).

### Step A3. Choose where to save, and start

1. Under **4 Where to save**, keep **A folder on this computer**.
2. Tick **Also add it to the list of datasets in that folder (`datasets.json`)**. Your site
   needs that list.
3. Read the note under it: it says how much room the result and the temporary files need.
4. Click **Start**, and pick the `export` folder you made in Step A2. If the browser asks
   whether this site may see and save files in that folder, allow it.

✅ **Working...** shows a progress bar for **Everything** and one line per step. Large datasets
take a while (minutes to an hour). **Keep this browser tab open**: closing or reloading it
stops the work. You can use other programs, or SODA's other tabs, meanwhile. If it stopped,
start again with the same folder: the work already done is kept.

✅ **All done**, and a **Quick look** at the smallest picture of each channel: if these look
like your image, it worked. Your `export` folder now holds a folder named after your dataset
and a file called `datasets.json`.

More datasets: click **Do another dataset** and save each one into the same `export` folder,
with the box from point 2 ticked each time.

**Firefox or Safari:** **One .zip file** is the only choice there. When it is done, click
**Download** (or find the `.zip` where you chose to save it), and unzip it into your `export`
folder. You get a folder named after your dataset, but no `datasets.json`
([SHARE_YOUR_DATA.md, Step 6](SHARE_YOUR_DATA.md#step-6-connect-your-data) says what to do
instead).

### Step A4. Look at it on your computer

Reload your site's page. It shows **No data connected yet**. Under **Look at data on this
computer**, click **Open a folder on this computer** and pick your `export` folder. The browser
may ask whether the site may view the files, or say it will "upload" them: allow it. Nothing
leaves your computer; the files are read in this browser tab only. (On a page that already
shows data, the same button is at the bottom of the dataset list.)

✅ Your dataset opens. Zoom in, search a gene, try **Tissue | Side by side | UMAP**: every
dataset looks right.

Then go to [Part B](#part-b-put-it-online) with your `export` folder.

---

## Part B. Put it online

Your `export` folder is ready. Follow [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md) from
[Step 4](SHARE_YOUR_DATA.md#step-4-upload-the-folder-to-your-cloud-storage):

- **Step 4-5:** make your cloud storage, upload the `export` folder, allow public read, and set
  the CORS rule that lets your site read it.
- **Step 6-7:** paste your storage folder's address into `web/SpatialViewer/config.js` in your
  copy, then open your site and share its address.

✅ Your site, `https://<your GitHub name>.github.io/<your copy>/SODA/`, lists your datasets and
genes load.

**Adding datasets later:** prepare the new dataset into the same `export` folder (tick the
`datasets.json` box), and upload the `export` folder again (replace existing files). Your site
lists the new dataset by itself.

## If something goes wrong

| What you see | What to do |
|---|---|
| The Prepare tab says it needs a computer with Google Chrome or Microsoft Edge | you are on a phone, a tablet, or a very narrow window: open the page on a computer |
| **2 What we found** names a missing file, or the wrong kind | **Not right? Add files or say what it is** (Step A2); what each instrument needs: [PREPARING_DATA.md](PREPARING_DATA.md#prepare-in-the-browser-the-prepare-tab) |
| The note under **4 Where to save** says there is not enough room | save to a folder on a disk with more free space |
| The work stopped (the tab was closed or reloaded, or the computer slept) | click **Start** again and pick the same folder: the work already done is kept |
| **Something went wrong** | it says why; **Back to settings** lets you change something and start again. If you cannot fix it, open a [GitHub issue](https://github.com/FIVE-MGI/SODA/issues) with the message and what is under **Details for the developers** |
| Your site shows a message, or no data | [SHARE_YOUR_DATA.md, If something goes wrong](SHARE_YOUR_DATA.md#if-something-goes-wrong) |

More: [SHARE_YOUR_DATA.md](SHARE_YOUR_DATA.md) and the [README](../README.md#troubleshooting).

---

## Advanced: the notebook

Most people do not need this part. The notebook (`notebooks/SODA_pipeline.ipynb`) prepares
your data with Python instead of the Prepare tab. Use it to prepare a whole folder of datasets
in one run, to use your own marker list, to run the `deid.py` check with your de-identification
key, or to get the paper's exact numbers (the browser's UMAP and clusters are made the same way,
but do not match Python's to the last digit). It needs Python and about 15 minutes to install.

| Word | Meaning |
|---|---|
| **Terminal** | a window where you type commands. Windows: Start menu → type `PowerShell` → open it. Mac: Spotlight (⌘ Space) → type `Terminal` → open it. Paste with right-click (Windows) or ⌘ V (Mac); press Enter to run. |
| **Repository** | SODA's folder of code, kept on GitHub. |
| **Notebook** | a page in your browser made of boxes ("cells"). Each box runs one step; its answer appears under it. |
| **Run a cell** | click inside the box and press **Shift + Enter**. `[*]` beside it means "working"; a number means "done". |

**How much memory?** Most datasets need a few GB; the largest (Visium HD with 2 µm bins, a 5K
Xenium panel, a whole Stereo-seq chip) need 8 to 16 GB. Measured numbers:
[REFERENCE.md, Requirements](REFERENCE.md#requirements).

## Part 1. The notebook: install (once, about 15 minutes)

### Step 1. Install Python

SODA needs **Python 3.13** (3.12 also works).

- **Windows:** go to https://www.python.org/downloads/windows/, download the latest
  **Python 3.13** "Windows installer (64-bit)", run it, tick **Add python.exe to PATH** on the
  first screen, then **Install Now**.
- **Mac:** go to https://www.python.org/downloads/macos/, download the latest **Python 3.13**
  "macOS 64-bit universal2 installer", open it and click through.

### Step 2. Get SODA

On https://github.com/FIVE-MGI/SODA click the green **Code** button → **Download ZIP**. Unzip it
to a short path, and rename the folder to `soda`:
- Windows: `C:\soda`
- Mac: your home folder, `~/soda`

(If you already use Git: `git clone https://github.com/FIVE-MGI/SODA.git soda` does the same.)

### Step 3. Install SODA's packages

Open a terminal and paste these lines one at a time (Enter after each).

**Windows (PowerShell):**
```powershell
cd C:\soda
```
```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```
```powershell
soda-env\Scripts\python -m pip install jupyter
```

**Mac (Terminal):**
```bash
cd ~/soda
```
```bash
bash install.sh
```
```bash
soda-env/bin/python -m pip install jupyter
```

✅ The second line ends with **`SODA is installed`**; the third ends with `Successfully installed`.
Everything goes into the `soda-env` folder inside `soda`; nothing else on your computer changes.

---

## Part 2. The notebook: prepare your data (on your computer)

### Step 4. Open the SODA notebook

Pick **one** of these two ways.

**A. In your browser (JupyterLab).** In the same terminal:

- **Windows:** `soda-env\Scripts\jupyter lab`
- **Mac:** `soda-env/bin/jupyter lab`

A browser tab called **JupyterLab** opens. (Keep the terminal open; closing it stops the
notebook.) On the left, double-click **notebooks** → **SODA_pipeline.ipynb**.

**B. In VS Code** (if you use it):

1. **File → Open Folder…** → choose the `soda` folder.
2. On the left, open **notebooks** → **SODA_pipeline.ipynb**. If VS Code offers to install
   the **Python** and **Jupyter** extensions, say yes.
3. Top right of the notebook: **Select Kernel** → **Python Environments** → the one marked
   **`soda-env`** (or **Jupyter Kernel** → **SODA**). (Not listed? Close the notebook and open it again.)

Either way: the text cells explain each step; the grey boxes with code are the ones you run.
Commands that start with `powershell`, `bash` or `soda-env` (like Step 3's) go in a **terminal**,
never in the notebook. In VS Code, **Terminal → New Terminal** opens one already in the `soda`
folder.

Run the first code cell (under **0. Setup**): click in it, press **Shift + Enter**.
✅ No line says `MISSING` or `WRONG VERSION`.

### Step 5. Make a work folder and put your data in it

Make a folder on a disk with plenty of space, e.g. `D:\SODA_work` (Windows) or
`~/SODA_work` (Mac). Inside it make a folder **`inputs`**, and inside that **one folder per
dataset**:

```
SODA_work/
  inputs/
    mouse_brain_hd/        ← a Space Ranger outs/ folder + the full-resolution microscope image
    tumour_xenium/         ← a Xenium output folder, exactly as the instrument wrote it
```

Copy (don't move) your instrument's files into them. **The folder name is shown on the website**:
use a plain name such as `mouse_brain_hd`, never a patient ID, a sample number or a date.

### Step 6. Settings

1. In the cell that starts with `WORK =` (under **Settings: edit this cell**), put your work folder:
   ```python
   WORK = r"D:\SODA_work"      # Mac: WORK = "/Users/<you>/SODA_work"
   CLOUD_URL = ""              # leave empty for now (Part B)
   ```
   Run it.
2. Run the **Advanced settings** cell as it is. (Optional: `TITLE = "My lab's atlas"` names
   the collection on the website.)

### Step 7. Check, prepare, export, look

Run these sections in order; each says when it is done.

1. **1. Put your files here**: ✅ lists your dataset folders.
2. **2. Check the inputs**: one table per dataset. ✅ **certain**.
   - **NOT SURE: pick one**: the table prints a line to copy into the `OPTIONS` cell; paste it, run again.
   - **missing**: a file the instrument writes is not in the folder; the table names it.
   - To give a dataset a nicer name, add to `OPTIONS`: `"mouse_brain_hd": {"label": "Mouse brain, Visium HD"},`
3. **3. Prepare**: the slow step (minutes to an hour per dataset). ✅ no `FAILED`.
4. **4. Export**: ✅ `SODA_work/export/` now holds one folder per dataset and a `datasets.json`.
5. **5. De-identification check**: scans the export for anything that looks like a sample ID.
   ✅ ends with `[deid] clean` (or says it was skipped: then read your names yourself). If it lists
   names, rename the folder or label, delete that dataset's folder in `export/` and `cache/`,
   and run 3 to 5 again.
6. **6. Look before you upload**: run `sizes()`, then `preview()`, and click the **first link**.
   Your data opens in your browser, **only on your computer**. ✅ every dataset looks right.
   Then run `stop_preview()` (delete the `#` at its start first).

Then put `SODA_work/export` online as in [Part B](#part-b-put-it-online). Section 7 of the
notebook can print the upload command and test your storage the way a browser would. Put your
storage folder's address in `CLOUD_URL` (Settings cell) and your site's address in `SODA_PAGE`
(Advanced settings), run both cells, then Section 7 and `test_link()`.

**Adding datasets later:** put the new folder with the others, run the notebook again (datasets
already done are skipped), and upload the `export` folder again (replace existing files).

### If something goes wrong with the notebook

| What you see | What to do |
|---|---|
| Step 3: "SODA needs 64-bit Python 3.12 or 3.13" | install Python 3.13 (Step 1), close the terminal, open a new one, run Step 3 again |
| Step 3: red text, no `SODA is installed` | run the same line again (it is safe); if it fails again, copy the last 20 lines into a [GitHub issue](https://github.com/FIVE-MGI/SODA/issues) |
| Step 4: `jupyter` not found | Step 3's third line did not finish: run it again |
| Step 7.2: NOT SURE / missing | follow what the table says; what each instrument needs: [PREPARING_DATA.md](PREPARING_DATA.md) |
| Step 7.3: a dataset failed with "ran out of memory" | prepare one dataset at a time, or use a computer with more memory ([how much](REFERENCE.md#requirements)) |
| Step 7.5: names listed | rename and redo, as Step 7.5 says |
