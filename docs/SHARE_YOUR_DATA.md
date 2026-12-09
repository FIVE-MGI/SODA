# Share your data: your own SODA website

At the end of this guide you have **your own SODA website**, at an address such as
`https://smithlab.github.io/smithlab-soda/SODA/` (that is `https://<your GitHub name>.github.io/<repository
name>/SODA/`; a repository is a project folder on GitHub, and you make one in Step 1), that shows
your data to anyone with the link.
Nobody needs to install anything to see your data. You install one free upload program (Step 4).

Follow the steps in order. Each line is one thing to do. **Check:** lines say what you should
see; if you see something else, look at [If something goes wrong](#if-something-goes-wrong).

**Words in `<` `>`** stand for your own details: replace them, including the `<` and `>`.
For example, `https://<your GitHub name>.github.io` becomes `https://smithlab.github.io`.

**To look at your data yourself** (on your computer; nothing is uploaded):

1. [Make your site](#step-1-make-your-own-copy-of-soda-and-turn-on-its-website) on GitHub (no data goes there).
2. [Prepare your data](#step-2-prepare-your-data-in-your-browser) in your browser.
3. [Look at it](#step-3-look-at-it-on-your-computer) on your computer.

**To share it with others** (hosting), also:

4. [Upload it](#step-4-upload-the-folder-to-your-cloud-storage) to your cloud storage.
5. [Let your site read it](#step-5-let-anyone-read-it-and-let-your-site-read-it-once).
6. [Connect it](#step-6-connect-your-data) to your site.
7. [Share the link](#step-7-open-your-site-check-it-and-share-the-link).

Your site lives on GitHub; your data lives in your own cloud storage, never on GitHub.

## What you need

- A computer (not a phone or tablet) with **Google Chrome** or **Microsoft Edge**.
- Your instrument's output folder (Visium, Visium HD, Xenium, Atera, CosMx, MERSCOPE, Stereo-seq,
  GeoMx, Element AVITI24, PhenoCycler and other microscope images, or single-cell `.h5ad`). What each kind
  needs: [PREPARING_DATA.md](PREPARING_DATA.md#prepare-in-the-browser-the-prepare-tab).
- A free GitHub account (Step 1).
- Cloud storage: Microsoft **Azure** (used in this guide; many universities provide it, ask
  your IT), Amazon AWS or Google Cloud. Box, Google Drive, Dropbox and OneDrive do not work.
- **Time:** about an hour the first time. **Cost:** GitHub is free; cloud storage costs a
  little for what you store and what people download.

**No data yet?** Practice with a small public sample (MERSCOPE, human fetal colon, 275 MB):
download https://zenodo.org/records/19450420/files/AAN4.zip and keep it zipped. It has no
microscope image, so SODA shows a grey map of where the molecules are instead.

## Before you start: who may see the data?

Anyone with your site's address can see **and download** your data. Use this guide only for
data that may be public (your IRB, or ethics board, and data-use agreements decide). Before you upload, check
these for names, initials, birth dates, record numbers and study codes:

- the dataset name and title, and the folder and file names;
- channel names and group (cluster) names;
- the whole slide image at low zoom: a slide label or handwriting in the scan is shared too;
- the cell ids (barcodes): they are shared too. Leaving them out needs the Python way
  ([ADVANCED.md](ADVANCED.md#barcode-and-cell-id-lists)).

**Must stay private?** Use a password-protected site instead (needs your IT):
[deploy/azure/README.md](../deploy/azure/README.md). **Only for you?** Do Steps 1 to 3 only:
nothing is uploaded.

---

## Step 1. Make your own copy of SODA and turn on its website

*For: looking at your data and sharing it.*

1. Make a free account at https://github.com/signup. Your GitHub name becomes part of your
   site's address.
2. Open **https://github.com/FIVE-MGI/SODA**.
3. Click the green **Use this template** button, then **Create a new repository** (a
   repository is a project folder on GitHub; this one is your own copy of SODA).

   ![The green Use this template button, then Create a new repository](images/github_use_template.png)

4. Repository name: type a name with `soda` in it, e.g. `smithlab-soda`.
5. Leave **Owner** as your GitHub name.
6. Choose **Public** (free GitHub websites need it).
7. Click **Create repository**.

   Check: you see your copy, with the same files as SODA.

8. Click **Settings** (top).
9. Click **Pages** (left).
10. Under **Build and deployment**, set **Source** to **GitHub Actions**.

    ![Settings, then Pages, then Source: GitHub Actions](images/github_pages_source.png)

11. Click **Actions** (top).
12. Click **pages** (left).
13. Click **Run workflow** (right).
14. Click the green **Run workflow** button in the box that opens.

    ![The Actions tab and the Run workflow button of the pages workflow](images/github_run_workflow.png)

    Check: after a minute or two the run at the top of the list has a green tick. Click the
    run; its **Summary** page says "SODA is
    published" with your site's address:
    `https://<your GitHub name>.github.io/<repository name>/SODA/`

A run with a red ✗ instead? The first run often fails. Click it, then **Re-run jobs** → **Re-run all
jobs** (top right), and wait for the green tick.

A run that says **Turn on GitHub Pages**? Do lines 8 to 10, then lines 11 to 14 again.

## Step 2. Prepare your data in your browser

*For: looking at your data and sharing it.*

1. Make a new, empty folder named `export`. It can go anywhere, but a folder on this computer's own
   drive (for example **Documents** or the **Desktop**) is best: a network or cloud-synced drive works,
   but is several times slower.
2. Open your site (the address from Step 1). It says **No data connected yet**.
3. Click **Prepare your own data in this browser**.

   ![The No data connected yet screen with the Prepare your own data in this browser button](images/soda_empty_prepare.png)

4. Under **1 Choose your data**, click **Choose a folder...** and pick your instrument's
   folder. For a `.zip` file (like the practice file `AAN4.zip`) or a single file, click
   **Choose files...** instead. Nothing is uploaded.

   ![The Choose files and Choose a folder buttons under 1 Choose your data](images/soda_prepare_choose.png)

   Check: **2 What we found** says **Found:** and your kind of data, with a ✓ list. If it
   also says **Not found:**, do what **Do this:** says, or click **Add more files...** and add
   the missing file.

   Practice file: an amber message says **Not found:** the images folder, so there will be no
   stain images. That is expected: you will click **Start** below.

5. Under **3 Name it and start**, look at **Dataset name**. It is taken from your folder's name
   (`AAN4` for the practice file) and is shown on your site: change it if that name should not
   be public.
6. Click **Start**.

   ![2 What we found, and the Start button under 3 Name it and start](images/soda_prepare_start.png)

7. Pick your `export` folder, and allow the browser to save files there if it asks.

   Check: **Working...** shows a progress bar. **Keep this browser tab open** until it ends
   (minutes to an hour for large data). If it stops, click **Back**, then **Start**, and pick
   the same folder.

   Check: **All done**, and a **Quick look** picture that looks like your sample.

   ![All done, What to do next, and the Quick look picture](images/soda_prepare_done.png)

8. Have more datasets? Click **Do another dataset** and repeat lines 4 to 7, saving into the
   same `export` folder.

## Step 3. Look at it on your computer

*For: looking at your data. Only you see it; nothing is uploaded.*

1. Reload your site. It says **No data connected yet**.
2. Click **Open a folder on this computer**.

   ![The Open a folder on this computer button](images/soda_empty_open_folder.png)

3. Pick your `export` folder. If the browser asks to "upload" or view the files, allow it:
   nothing leaves your computer.
4. Click **Genes per cell** (or **Genes**) in the **View** tab.

   ![The dataset open, with Genes per cell in the View tab](images/soda_open_genes.png)

5. (Optional) Type a gene name in **Search gene** and press Enter.
6. (Optional) Click **Side by side**, then **UMAP** (a map where similar cells sit close together), then
   **Tissue**.

   ![The Search gene box, and the Tissue, Side by side and UMAP buttons](images/soda_search_gene.png)

   Check: the gene colours the tissue. If it all looks right, go on to upload.

<a id="step-3-upload-the-export-folder"></a>

## Step 4. Upload the folder to your cloud storage

*For: sharing only. Skip Steps 4 to 7 if you only want to look at your data yourself.*

Using AWS or Google Cloud? Do Steps 4 and 5 with
[Using AWS or Google Cloud instead](#using-aws-or-google-cloud-instead).

**Make your Azure storage (once):**

1. Go to https://portal.azure.com and sign in.
2. Type **Storage accounts** in the search bar at the top and open it.
3. Click **+ Create**.
4. Resource group (a folder for your Azure things): click **Create new**, type `soda`.
5. Storage account name: small letters and digits only, and nobody else may have it, e.g.
   `smithlabsoda`. If Azure says it is taken, add digits.
6. Region: one near you. Performance: **Standard**. Redundancy: **LRS** (the cheapest).
7. Click the **Advanced** tab and tick **Allow enabling anonymous access on individual
   containers**.
8. Click **Review + create**, then **Create**.
9. When it says "Your deployment is complete", click **Go to resource**.
10. In the left menu click **Data storage → Containers**, then **+ Container** (a container
    is a top-level folder in your storage).
11. Name: type `soda`. Click **Create**.

**Upload with Azure Storage Explorer (a free program):**

12. Install it from https://azure.microsoft.com/products/storage/storage-explorer/ and open it.
13. Click **Sign in with Azure** (the person icon, left) and sign in.
14. In the left list open: your subscription (your Azure account) → **Storage Accounts** → your account → **Blob
    Containers** → `soda`.
15. Click **Upload → Upload Folder...**.
16. Choose your `export` folder and click **Upload**.

    Check: the bar at the bottom says the transfer completed, with no failures.

Your **storage folder address** is the address of that uploaded folder. Write it down:

```
https://<storage account name>.blob.core.windows.net/soda/export/
```

(`soda` is the container from line 11; `export` is the folder you uploaded.)

<a id="step-4-let-your-site-read-your-storage-cors-once"></a>

## Step 5. Let anyone read it, and let your site read it (once)

*For: sharing only.*

**Let anyone read the files:**

1. In the Azure portal, open your storage account.
2. Click **Data storage → Containers** (left).
3. Tick `soda`, then click **Change access level**.
4. Choose **Blob (anonymous read access for blobs only)** and click **OK**.

**Let your site read them (this setting is called CORS; copy it exactly):**

5. Click **Settings → Resource sharing (CORS)** (left).
6. Click the **Blob service** tab.
7. Fill one row, then click **Save**:

   | Allowed origins | Allowed methods | Allowed headers | Exposed headers | Max age |
   |---|---|---|---|---|
   | `https://<your GitHub name>.github.io` | `GET`, `HEAD` | `*` | `*` | `3600` |

   The address in the first column (the origin) must be in small letters, with nothing after `.io`
   (no `/SODA/`, no `/` at the end).

   ![The Blob service tab of Resource sharing (CORS), with the allowed origin and methods](images/azure_cors.png)

8. Check it: open your storage folder address followed by `datasets.json` in your browser,
   e.g. `https://smithlabsoda.blob.core.windows.net/soda/export/datasets.json`.

   Check: you see text starting with `{`. An error page means the access level (lines 1 to 4)
   or the address is wrong.

An option greyed out, or "disallowed by policy"? Your university blocks public storage: ask
your IT to allow public read for this one storage account.

<a id="step-7-connect-your-data"></a>

## Step 6. Connect your data

*For: sharing only.*

1. Open `https://github.com/<your GitHub name>/<repository name>`, click the folder **web**,
   then **SpatialViewer**, then the file **config.js**.
2. Click the **pencil** icon (top right, "Edit this file").

   ![config.js on GitHub: the pencil icon, and the line data: ""](images/github_config_edit.png)

3. Find the line `data: "",` and paste your storage folder address between the two quotes:
   ```js
   data: "https://smithlabsoda.blob.core.windows.net/soda/export/",
   ```
4. Click **Commit changes...** (commit is GitHub's word for save).
5. Click **Commit changes** in the box that opens.

   ![The address goes between the quotes on line 17, then Commit changes](images/github_config_commit.png)

## Step 7. Open your site, check it, and share the link

*For: sharing only.*

1. Wait about two minutes (the **Actions** tab shows a green run). A red ✗? Click the run, then
   **Re-run jobs** → **Re-run all jobs**.
2. Reload your site.

   Check: your datasets are in the **Dataset** menu and genes load.

3. Open your site once in a private browser window too (Chrome or Edge: Ctrl+Shift+N; Mac:
   ⌘ Shift N).
4. Share the address: in your paper, on your lab page, by email.

Every later change you commit updates the site by itself.

## Step 8 (optional). Your own address

*For: sharing only.*

For an address like `https://soda.yourlab.org/SODA/`:

1. Ask your IT for a **CNAME record** (a DNS entry that points your name at GitHub): name `soda`, pointing to `<your GitHub name>.github.io`.
2. In your copy: **Settings → Pages → Custom domain**, type `soda.yourlab.org`, click **Save**.
3. When GitHub has checked it (minutes to a day), tick **Enforce HTTPS**.
4. Add `https://soda.yourlab.org` as a second origin in your CORS rule (Step 5).

---

## Using AWS or Google Cloud instead

As on Azure: anyone may read the files, your site may read them (CORS: `GET` and `HEAD`), and
you need the folder's address.

**Amazon AWS S3:**

1. Create a bucket (a top-level folder): open https://console.aws.amazon.com/s3/ and click
   **Create bucket**.
   1. Bucket name: small letters, digits and `-`, and nobody else may have it, e.g.
      `smithlab-soda`. Write down the **AWS Region** shown on the same page, e.g. `us-east-2`.
   2. Under **Block Public Access settings for this bucket**, untick **Block all public
      access**, then tick the box that says you understand the bucket may become public.
   3. Click **Create bucket**.
2. Upload your `export` folder into it: open the bucket, click **Upload → Add folder**, choose
   `export`, then click **Upload**. Or use the command
   `aws s3 sync "<path to>/export" s3://<bucket>/export/`, e.g.
   `aws s3 sync "D:/soda/export" s3://smithlab-soda/export/`.
3. Click the bucket's **Permissions** tab, then **Bucket policy → Edit**. Paste this, replace
   `<bucket>` with your bucket's name, and click **Save changes**:
   ```json
   {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Principal": "*",
     "Action": "s3:GetObject", "Resource": "arn:aws:s3:::<bucket>/*"}]}
   ```
   e.g. `"Resource": "arn:aws:s3:::smithlab-soda/*"` (keep the `/*` at the end).
4. On the same **Permissions** tab, **Cross-origin resource sharing (CORS) → Edit**. Paste this,
   replace `<your GitHub name>`, and click **Save changes**:
   ```json
   [{ "AllowedOrigins": ["https://<your GitHub name>.github.io"], "AllowedMethods": ["GET", "HEAD"],
      "AllowedHeaders": ["*"], "ExposeHeaders": ["Content-Range", "Content-Length"], "MaxAgeSeconds": 3600 }]
   ```
   e.g. `"AllowedOrigins": ["https://smithlab.github.io"]`, in small letters, with nothing after
   `.io` (no `/SODA/`, no `/` at the end).
5. Your storage folder address: `https://<bucket>.s3.<region>.amazonaws.com/export/`, e.g.
   `https://smithlab-soda.s3.us-east-2.amazonaws.com/export/`

**Google Cloud Storage:**

1. Create a bucket with **uniform** access.
2. Upload your `export` folder into it (**Upload folder**).
3. **Permissions → Grant access**: type `allUsers`, role **Storage Object Viewer**, **Save**.
4. Open the Google Cloud console (https://console.cloud.google.com) and click **Activate Cloud
   Shell** (`>_`, top right). A box for typing commands opens at the bottom.
5. Type `cat > cors.json`, press Enter, paste this line, press Enter, then press Ctrl+D:
   ```
   [{"origin": ["https://<your GitHub name>.github.io"], "method": ["GET", "HEAD"], "responseHeader": ["Content-Type", "Range", "Content-Range", "Content-Length"], "maxAgeSeconds": 3600}]
   ```
6. Type this (with your bucket's name) and press Enter:
   `gcloud storage buckets update gs://<bucket> --cors-file=cors.json`
7. Your storage folder address: `https://storage.googleapis.com/<bucket>/export/`

Then go on with Step 5, line 8 (the check), and Step 6.

## Changing things later

- **Add a dataset:** prepare it into the same `export` folder (Step 2), then upload `export`
  again, replacing files (Step 4).
- **The site's title or logos:** edit `config.js` as in Step 6; each setting is explained in
  the file.
- **Dataset names, groups and order:** edit `datasets.json` (below).

<a id="what-you-can-change-in-datasetsjson"></a>

### What you can change in datasets.json (optional)

1. Open `datasets.json` (in your `export` folder) in a text editor such as Notepad.
2. Change it and save.
3. Upload only that file again, replacing the old one (Storage Explorer: **Upload → Upload
   Files**).
4. Reload your site.

Everything is optional:

```json
{
 "soda": 1,
 "title": "Our nerve atlas",
 "byline": "Smith lab, 2026",
 "paper": "https://doi.org/10.1234/example",
 "default": "sciatic_01",
 "datasets": [
  {"id": "sciatic_01", "label": "Sciatic nerve, injured", "group": "Spatial transcriptomics", "kind": "visium",
   "tags": {"tissue": "sciatic nerve", "condition": "injured", "slide": "S12"}},
  {"id": "sciatic_ifx", "label": "Sciatic nerve, 30-plex", "group": "Protein images", "kind": "akoya",
   "hideChannels": ["CD11c test"], "defaultChannels": ["DAPI", "CD3", "CD68"]}
 ]
}
```

| Setting | What it does |
|---|---|
| `title`, `byline` | the name at the top of the page, and the small line under it |
| `paper` | where "Link to paper" goes |
| `default` | the dataset opened first (its `id`) |
| `label`, `group` | the dataset's name in the list, and the heading it sits under |
| `tags` | short labels; the list gets a filter for each |
| `hideChannels`, `defaultChannels` | stains to leave out, and stains switched on at the start |

The list follows the order of `datasets`. Do not change `id`: it is the folder's name.

### Links to one view

In the **Share** tab, open **Save and load** and click **Copy link to this view**. The link
opens your site on the same dataset, place, zoom, genes and colours.

![The Share tab, Save and load, and Copy link to this view](images/soda_share_copy_link.png)

---

## If something goes wrong

The page says what is wrong. The most common problems:

**While preparing (Step 2):**

- "needs a computer with Google Chrome or Microsoft Edge" → use Chrome or Edge on a computer.
- **Not found:** under **2 What we found** → do what **Do this:** says, or click **Add more
  files...** ([what each instrument needs](PREPARING_DATA.md#prepare-in-the-browser-the-prepare-tab)).
- **Not enough room** → click **Back**, then **Start**, and pick a folder on a disk with more
  free space.
- **Something went wrong**, or the work stopped → click **Back**, then **Start**, and pick the
  same folder: finished work is kept.
- Other messages → [PREPARING_DATA.md, Common problems](PREPARING_DATA.md#common-problems).

**On your site (Steps 4 to 7):**

- "No data connected yet" → `config.js` has no address yet, or the change is not published
  yet: wait for the green run in **Actions** (Steps 6 and 7). A red run: open it and click
  **Re-run jobs** → **Re-run all jobs**.
- "Could not reach" your folder → the CORS origin (Step 5, line 7) must be exactly
  `https://<your GitHub name>.github.io`, small letters, no `/` at the end.
- "… is not readable (403)" → the container is not public (Step 5, lines 1 to 4).
- "No datasets.json in …" → the address in `config.js` must end in `/export/`; upload the
  whole `export` folder (Step 2 puts `datasets.json` in it).
- A dataset is missing from the list → upload its folder and the newest `datasets.json`.
- The **pages** run failed (red cross) → click it: the summary says why.

Still stuck: open a [GitHub issue](https://github.com/FIVE-MGI/SODA/issues).

## Other ways

- **No GitHub:** do Steps 2 to 5, but in Step 2 open https://sidolans01.mgifive.org/SODA-examples/
  instead of your site. Then add your storage folder address after `?data=` on that page:
  `https://sidolans01.mgifive.org/SODA-examples/?data=https://smithlabsoda.blob.core.windows.net/soda/export/`.
  Your CORS rule must then also allow `https://sidolans01.mgifive.org`.
- **Your own web server, a link with a read pass, more:**
  [ADVANCED.md, section 1](ADVANCED.md#1-other-places-for-your-data-and-the-page).

## Keep in mind

- **Your copy is public.** Never put a password, a key or data in it.
- **Your copy does not update itself** when SODA does:
  [ADVANCED.md, getting later fixes](ADVANCED.md#getting-sodas-later-fixes).
- **Keep SODA in your site's name** (e.g. `smithlab-soda`) and cite SODA when you publish
  (see the [README](../README.md#citing)).
