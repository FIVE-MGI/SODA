# Hosting on Azure with a password

**Needs your IT or cloud administrator** (or someone at ease with the Azure portal and GitHub).
For public data the simple way is [docs/SHARE_YOUR_DATA.md](../../docs/SHARE_YOUR_DATA.md).

You will make an **Azure Static Web App** for the page (free plan), a **private** blob
container for the data, and the `/api/token` function that checks one shared password.

Before you start you need:

- An Azure subscription where you may create a storage account and a Static Web App.
- A GitHub account. The Static Web App deploys from your fork of this repository.
- Exported datasets (made by the Prepare tab or `prepare.py export`) that you have read through
  for patient and sample identifiers (see
  [docs/SHARE_YOUR_DATA.md](../../docs/SHARE_YOUR_DATA.md#before-you-start-who-may-see-the-data)).
- One upload tool: Azure Storage Explorer or AzCopy
  ([docs/SHARE_YOUR_DATA.md, Step 4](../../docs/SHARE_YOUR_DATA.md#step-4-upload-the-folder-to-your-cloud-storage)).
- Optional: the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) (`az`).
  Every step below can also be done in the Azure portal.

Placeholders used below. Replace them everywhere, including the angle brackets:

| Placeholder | Meaning | Example |
|---|---|---|
| `<rg>` | resource group | `soda-rg` |
| `<account>` | storage account name: 3-24 lowercase letters/digits, globally unique | `mylabsodadata` |
| `<container>` | container name: lowercase letters, digits, hyphens | `soda-data` |
| `<app-name>` | the Static Web App resource name | `soda-mylab` |
| `<site>` | your Static Web App host name, shown in the portal after step 4; if you add a custom domain, please include `soda` (e.g. `soda.yourlab.org`) | `nice-pond-0123.azurestaticapps.net` |

---

## 1. Create the storage account and a private container

**Portal:** Create a resource → Storage account. Pick your subscription, a resource group,
a name, a region near your users, performance *Standard*, redundancy *LRS*. On the
*Advanced* tab, leave **Allow enabling anonymous access on individual containers** off.
Create it. Then open it → Data storage → Containers → **+ Container**, give it a name,
and keep **Anonymous access level: Private (no anonymous access)**.

**CLI (same thing):**

```bash
az group create --name <rg> --location eastus
az storage account create --name <account> --resource-group <rg> --location eastus \
    --sku Standard_LRS --kind StorageV2 --allow-blob-public-access false --min-tls-version TLS1_2
az storage container create --account-name <account> --name <container> --auth-mode login
```

`--auth-mode login` needs the *Storage Blob Data Contributor* role on the account. If it fails,
use `--auth-mode key`. On Windows PowerShell, put each command on one line.

## 2. Allow the site to read from the container (CORS)

Set the CORS rule as in
[docs/SHARE_YOUR_DATA.md, Step 5](../../docs/SHARE_YOUR_DATA.md#step-5-let-anyone-read-it-and-let-your-site-read-it-once)
(the **CORS** part only: skip **Public read**, the container stays private), with
`https://<site>` as the allowed origin (add your custom domain too if you use one). Do not use
`*` for origins on a private container. You only know `<site>` after step 4. Come back and fill
it in then.

## 3. Upload your exported datasets

Upload as in [docs/SHARE_YOUR_DATA.md, Step 4](../../docs/SHARE_YOUR_DATA.md#step-4-upload-the-folder-to-your-cloud-storage),
with one difference: each `<id>` folder must end up at the **top of the container**,
`https://<account>.blob.core.windows.net/<container>/<id>/manifest.json`. So upload the dataset
folders inside `export`, not `export` itself (AzCopy: `azcopy copy "export/*"
"https://<account>.blob.core.windows.net/<container>/" --recursive`).

## 4. Create the Static Web App from your fork

1. Fork this repository on GitHub.
2. Azure portal → Create a resource → **Static Web App**. Plan type *Free*.
   Deployment source *GitHub*, then pick your fork and the branch.
3. Build details: Build preset **Custom**, then
   - **App location:** `web/SpatialViewer`
   - **Api location:** `deploy/azure/api`
   - **Output location:** leave empty
4. Create. Azure commits a workflow file to your fork
   (`.github/workflows/azure-static-web-apps-<random>.yml`) and runs it.
5. Edit that workflow file in your fork. Two changes:

   a. Add a step **before** the "Build And Deploy" step:

   ```yaml
         - name: Add the Static Web Apps config
           run: cp deploy/azure/staticwebapp.config.json web/SpatialViewer/
   ```

   b. In the "Build And Deploy" step's `with:` block, make the locations read:

   ```yaml
             app_location: "web/SpatialViewer"
             api_location: "deploy/azure/api"
             output_location: ""
             skip_app_build: true
   ```

6. Commit. The workflow runs again; its log is under the **Actions** tab of your fork.
   When it is green, the portal's Overview page shows the URL, `https://<site>`.
   Go back to step 2 and put that origin into CORS.

## 5. Set the app settings

Portal: Static Web App → Settings → **Environment variables** → *Production*. Add:

| Name | Value | Required |
|---|---|---|
| `VIEWER_PASSWORD` | the shared password people will type | yes |
| `STORAGE_ACCOUNT` | `<account>` | yes |
| `STORAGE_CONTAINER` | `<container>` | yes |
| `STORAGE_KEY` | storage account → Security + networking → **Access keys** → key1 → Key | one of these two |
| `BLOB_SAS` | a read-only (`sp=r`) container SAS, if you may not read account keys. Everybody gets this same SAS, so keep it short-lived | one of these two |
| `TOKEN_HOURS` | lifetime of each token in hours; default 1, at most 24 | no |
| `SESSION_HOURS` | how long a browser may renew without retyping the password; default 1, at most 24 | no |

Click **Apply**. If a required setting is missing, `/api/token` answers `500` and names it.

CLI equivalent (the values end up in your shell history, so the portal is safer for the
password and the key):

```bash
az staticwebapp appsettings set --name <app-name> --resource-group <rg> \
    --setting-names VIEWER_PASSWORD="..." STORAGE_ACCOUNT=<account> STORAGE_CONTAINER=<container> STORAGE_KEY="..."
```

## 6. Write config.js

Edit `web/SpatialViewer/config.js` in your fork (on GitHub: the pencil icon, then **Commit
changes**). Each commit redeploys the site. Every other option is explained in
`config.example.js` next to it. The parts that matter for this setup:

```js
window.SpatialViewerConfig = {
  datasets: {
    my_dataset: { group: "transcriptomics", label: "My dataset" },        // key = folder name in the container
  },
  defaultDataset: "my_dataset",
  tokenEndpoint: "/api/token",
  brand: { title: "SODA", logos: [], byline: "" },
};
```

`config.js` is served to every visitor of the site, before the password. Keep anything
you would not show publicly out of it, including dataset ids and labels that identify
a person. Logo files go next to `config.js`, in `web/SpatialViewer/` (on GitHub: **Add file →
Upload files**).

## 7. Test

**The token endpoint.** macOS / Linux:

```bash
curl -i -X POST "https://<site>/api/token" -H "Content-Type: application/json" -d '{"password":"<your password>"}'
```

Windows (PowerShell):

```powershell
Invoke-RestMethod -Method Post -Uri "https://<site>/api/token" -ContentType "application/json" -Body '{"password":"<your password>"}'
```

| Answer | Meaning |
|---|---|
| `200` with `base`, `sas`, `expires` | working |
| `401 wrong password` | the password differs from `VIEWER_PASSWORD` |
| `429` | 30 wrong passwords from your address in 5 minutes; wait 5 minutes |
| `500 server not configured` with a `missing` list | fix those app settings (step 5) |
| `500 could not create an access token` | rare; the function's log (Static Web App → Functions / Application Insights) has the reason |
| `404` | the API was not deployed: check `api_location` in the workflow |

**One data file.** Paste `<base><id>/manifest.json?<sas>` (from that answer) into a
browser. You should see the JSON. `AuthenticationFailed` means the key or SAS does not
match the account; `BlobNotFound` means the folder is not at the top of the container
or the name differs.

**The page.** Open `https://<site>/index.html?ds=<id>`. It asks for the password, then
shows the image. If it stays blank, open the browser's developer console (F12):

- a "CORS" or "Access-Control-Allow-Origin" message → step 2 (origin must match exactly,
  `https://`, no trailing slash);
- `403` on data files → the token expired or the key changed; reload the page;
- `404` on `manifest.json` → the dataset id in `config.js` does not match the folder name.

## Day-to-day

- **Change the password:** edit `VIEWER_PASSWORD` and apply. Every open session must type the
  new one. A token already handed out works until it expires.
- **Cut off all access immediately:** rotate the storage key in the portal (Access keys →
  Rotate key) and put the new key into `STORAGE_KEY`.
- **Add a dataset:** export it, read its labels, upload the `<id>` folder, add one line
  to `config.js`, commit, push.
- **Project description:** the page's "Read more about this project" box loads
  `about.html` from the top of the container. Upload one if you want it.

## What the function does (for reviewers)

The code is `api/token/index.js`. To replace it with another backend, answer:

```
POST <tokenEndpoint>   body {"password": "..."}   (Content-Type: application/json)
  200  {"base": "https://.../", "sas": "<query string>", "expires": <ms since 1970>}
  401  wrong password          429  too many attempts (the page shows "wait a few minutes")

GET  <tokenEndpoint>   (no body; the browser sends its cookies)
  200  the same JSON, if a session cookie set by an earlier POST is still valid
  401  otherwise (the page then asks for the password)
```

The page fetches `<base><dataset id>/<file>?<sas>` for every file, so `sas` must be one query
string valid for every file under `base`. It calls the endpoint again a few minutes before
`expires`.

---

## Without a server

- Public data: [docs/SHARE_YOUR_DATA.md](../../docs/SHARE_YOUR_DATA.md).
- A private container and a link with a read pass (a SAS):
  [docs/ADVANCED.md, A link with a read pass](../../docs/ADVANCED.md#a-link-with-a-read-pass).
