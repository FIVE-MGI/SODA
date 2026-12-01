#!/usr/bin/env node
// The Prepare tab (web/SpatialViewer/preparetab.js, the preparer in web/SpatialViewer/prepare/) in a real browser:
//
//   files      prepare/ is what browser-tiler's tools/sync_to_soda.mjs wrote: every file matches prepare/SOURCE.json
//              (a file edited by hand in SODA, or one missing or extra, fails here)
//   tab        the page with no data connected: the "No data connected yet" card has a button for the Prepare tab and
//              nothing of prepare/ is fetched before it is pressed; then the Prepare tab is on the rail, the preparer
//              opens over the map in SODA's look, its page and workers start without an error, and the card steps aside;
//              View brings the card back and hides the preparer, which stays loaded (opened again: not reloaded)
//   prepare    two tiny datasets the test makes itself, run by the preparer's own worker (the one its Start button
//              uses) into memory: a two-channel 16-bit TIFF (image only) and a MERSCOPE folder of three CSV tables
//              (cells, genes, molecules; the background is the transcript density). Every output file is compared
//              with what SODA's own Python (prepare.py, then prepare.py export) writes for the same files: PNG tiles by
//              their decoded pixels, .gz files by their unpacked bytes, JSON by value (manifest "created" left out),
//              the rest byte for byte. HDF5's reader (h5wasm, 4 MB) is never fetched for these.
//   viewer     the TIFF's export opened in the viewer, the view moved, Prepare opened and View chosen again: the same
//              dataset, the same view (needs deck.gl from the CDN: SKIPPED with a line when it cannot load)
//   phone      a phone-sized page: the Prepare tab says preparing needs a computer, and loads no preparer
//   others     WebKit / Firefox (with --browsers): the tab and the preparer say the result can only be a .zip there
//
// The expected digests: tests/fixtures/prepare_expected.json, made by SODA's Python on the same fixtures. With
// --python <python that has SODA's requirements> the test runs prepare.py itself, compares the browser with that,
// and checks the stored file still matches (--write-expected rewrites it).
//
//   node tests/prepare_browser_test.js [--browsers chromium,msedge,webkit,firefox] [--python <python>] [--write-expected]
//                                      [--work <dir>] [--shots <dir>] [--playwright <node_modules>] [--ports 0,0]
//
// Playwright is not a dependency of this repo (see tests/phone_browser_test.js): install it anywhere and point NODE_PATH
// or --playwright at its node_modules. Without it the browser part says SKIPPED (the files check still runs).
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { sendFile, preflight } = require("./static_files");

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const REPO = path.resolve(__dirname, "..");
const PAGE = path.join(REPO, "web", "SpatialViewer");
const PREP = path.join(PAGE, "prepare");
const EXPECTED = path.join(__dirname, "fixtures", "prepare_expected.json");
const PYTHON = arg("--python", "");
const WRITE = process.argv.includes("--write-expected");
const SHOTS = arg("--shots", "");
const WORK = path.resolve(arg("--work", fs.mkdtempSync(path.join(os.tmpdir(), "soda-prepare-"))));
const PORTS = arg("--ports", "0,0").split(",").map(Number);
const BROWSERS = arg("--browsers", "chromium").split(",").map((s) => s.trim()).filter(Boolean);
const CREATED = "2026-12-01T00:00:00";

const results = [];
let TAG = "";
const check = (cond, what, got) => { what = TAG + what; results.push({ ok: !!cond, what }); console.log(`  ${cond ? "ok  " : "FAIL"} ${what}${cond || got === undefined ? "" : "  got " + JSON.stringify(got).slice(0, 600)}`); return !!cond; };
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

// ---- 1. prepare/ is browser-tiler's copy, unchanged ----------------------------------------------------------------
function checkFiles() {
  console.log("files");
  const srcPath = path.join(PREP, "SOURCE.json");
  if (!check(fs.existsSync(srcPath), "prepare/SOURCE.json is there (written by browser-tiler tools/sync_to_soda.mjs)")) return;
  const src = JSON.parse(fs.readFileSync(srcPath, "utf8"));
  const walk = (d, out = []) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p, out); else out.push(p); } return out; };
  const have = walk(PREP).map((p) => path.relative(PREP, p).split(path.sep).join("/")).filter((r) => r !== "SOURCE.json");
  const want = Object.keys(src.files || {});
  const bad = [];
  for (const r of want) {
    const p = path.join(PREP, r);
    if (!fs.existsSync(p)) { bad.push(`missing ${r}`); continue; }
    let b = fs.readFileSync(p);
    if (!/\.(wasm|png|jpe?g|gif|ico)$/i.test(r)) b = Buffer.from(b.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
    if (sha(b) !== src.files[r]) bad.push(`differs ${r}`);
  }
  for (const r of have) if (!(r in src.files)) bad.push(`extra ${r}`);
  check(!bad.length, `prepare/: ${want.length} files, each as browser-tiler wrote it (${src.from} ${src.commit})`, bad.slice(0, 12));
  const page = want.filter((r) => !r.startsWith("src/"));
  check(["index.html", "app.js", "pipeline-worker.js"].every((f) => page.includes(f)) && !want.some((r) => /(^|\/)(tests?|reference|node_modules)\//.test(r) || /(serve|smoke)\.mjs$|dev-stub\.js$/.test(r)),
    "prepare/: the page, src and vendor only (no tests, reference, node_modules, dev server)", page);
  check(want.some((r) => r === "src/vendor/NOTICES.md") && want.some((r) => /src\/vendor\/h5wasm\/LICENSE/.test(r)), "prepare/src/vendor: the third-party notices and licence files are there");
}

// ---- 2. the fixtures: made here, the same bytes on every computer (integer arithmetic only) ----------------------
function tinyTiff() {
  const W = 1300, H = 900, C = 2;            // two pyramid levels, edge tiles on both sides
  const blobs = [[300, 260, 160], [820, 560, 210], [1150, 180, 90]];
  const pages = [];
  for (let c = 0; c < C; c++) {
    const px = Buffer.alloc(W * H * 2);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let v = 200 + ((x * 31 + y * 17 + c * 101) % 64);
      for (const [cx, cy, r] of blobs) {
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy), r2 = r * r;
        if (d2 < r2) v += Math.floor(((c === 0 ? 3000 : 1500) + cx * 3) * (r2 - d2) / r2);
      }
      px.writeUInt16LE(v, 2 * (y * W + x));
    }
    pages.push(px);
  }
  // little-endian TIFF, one uncompressed strip per page: header, then per page its pixels and its IFD
  const parts = [], N = 10;
  let off = 8;
  const head = Buffer.alloc(8); head.write("II", 0, "ascii"); head.writeUInt16LE(42, 2);
  parts.push(head);
  let prevNext = 4, prevBuf = head;
  for (let c = 0; c < C; c++) {
    const dataOff = off; parts.push(pages[c]); off += pages[c].length;
    const ifdOff = off, ifd = Buffer.alloc(2 + N * 12 + 4);
    prevBuf.writeUInt32LE(ifdOff, prevNext);
    ifd.writeUInt16LE(N, 0);
    const tags = [[256, 4, W], [257, 4, H], [258, 3, 16], [259, 3, 1], [262, 3, 1], [273, 4, dataOff], [277, 3, 1], [278, 4, H], [279, 4, W * H * 2], [339, 3, 1]];
    tags.forEach(([tag, type, val], i) => {
      const o = 2 + i * 12;
      ifd.writeUInt16LE(tag, o); ifd.writeUInt16LE(type, o + 2); ifd.writeUInt32LE(1, o + 4);
      if (type === 3) ifd.writeUInt16LE(val, o + 8); else ifd.writeUInt32LE(val, o + 8);
    });
    parts.push(ifd); off += ifd.length;
    prevBuf = ifd; prevNext = 2 + N * 12;
  }
  return Buffer.concat(parts);
}

const um = (milli) => `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, "0")}`;   // 12345 -> "12.345"
function tinyMerscope() {
  const NC = 120, genes = ["Pdk4", "Ccl26", "Cx3cl1", "Cd4", "Snai2", "Icam3", "Fap", "Lag3", "Mmp11", "Xbp1", "Gzmb", "Nkg7", "Acta2", "Col1a1", "Egr1", "Sox9", "Blank-0001", "Blank-0002"];
  const cells = [], byGene = [["cell", ...genes].join(",")], meta = [",fov,volume,center_x,center_y,min_x,min_y,max_x,max_y"];
  const tx = [",barcode_id,global_x,global_y,global_z,x,y,fov,gene,transcript_id,cell_id"];
  let row = 0;
  for (let i = 0; i < NC; i++) {
    const id = 1000000000 + i, cx = 20000 + ((i * 37013) % 360000), cy = 15000 + ((i * 53017) % 270000), fov = i % 4;
    cells.push({ id, cx, cy });
    meta.push([id, fov, 100 + ((i * 13) % 400), um(cx), um(cy), um(cx - 5000), um(cy - 5000), um(cx + 5000), um(cy + 5000)].join(","));
    const counts = genes.map((g, k) => {
      if (/^Blank/.test(g)) return i % 13 === k % 13 ? 1 : 0;
      return Math.max(0, ((i * (k + 3) + k * k) % 11) - 5) + (i % 3 === k % 3 ? 4 : 0);
    });
    byGene.push([id, ...counts].join(","));
    counts.forEach((n, k) => {
      for (let j = 0; j < n; j++) {
        const gx = cx + (((j * 7 + k * 3) % 9) - 4) * 500, gy = cy + (((j * 5 + k * 11) % 9) - 4) * 500;
        tx.push([row, k, um(gx), um(gy), "0.0", um((gx % 200000)), um((gy % 200000)), fov, genes[k], `ENST${String(100000 + k).padStart(11, "0")}`, id].join(","));
        row++;
      }
    });
  }
  return { "cell_by_gene.csv": byGene.join("\n") + "\n", "cell_metadata.csv": meta.join("\n") + "\n", "detected_transcripts.csv": tx.join("\n") + "\n" };
}

const CASES = [
  { id: "tiny_tif", kind: "tiff", what: "a two-channel 16-bit TIFF (image only)",
    files: () => ({ "tiny.tif": tinyTiff() }), src: "tiny.tif",
    options: { fmt: "png", gridUm: 0, noUmap: true }, prepare: (src) => ["tiff", "--src", src] },
  { id: "merscope_tiny", kind: "merscope", what: "a MERSCOPE folder of three CSV tables (cells, genes, molecules)",
    files: () => Object.fromEntries(Object.entries(tinyMerscope()).map(([k, v]) => [`merscope_tiny/${k}`, Buffer.from(v)])), src: "merscope_tiny",
    options: { fmt: "png", gridUm: 0, noUmap: true }, prepare: (src) => ["merscope", "--src", src] },
];

// ---- digests: what "the same output" means (as browser-tiler's tests/pipeline/compare.py) --------------------------
function pngPixels(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let o = 8, w = 0, h = 0, depth = 8, ctype = 0; const idat = [];
  while (o < buf.length) {
    const n = buf.readUInt32BE(o), type = buf.toString("ascii", o + 4, o + 8), d = buf.subarray(o + 8, o + 8 + n);
    if (type === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; ctype = d[9]; if (d[12]) throw new Error("interlaced PNG"); }
    else if (type === "IDAT") idat.push(d);
    else if (type === "IEND") break;
    o += 12 + n;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype], bpp = Math.max(1, (ch * depth) >> 3), stride = (w * ch * depth + 7) >> 3;
  const raw = zlib.inflateSync(Buffer.concat(idat)), out = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), cur = out.subarray(y * stride, (y + 1) * stride);
    const up = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = up ? up[i] : 0, c = up && i >= bpp ? up[i - bpp] : 0;
      let p;
      if (f === 0) p = 0; else if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
      else { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = (src[i] + p) & 255;
    }
  }
  return Buffer.concat([Buffer.from(`${w}x${h}:${ctype}:${depth}:`), out]);
}
function canonical(rel, v) {
  if (Array.isArray(v)) return v.map((x) => canonical(rel, x));
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) {
      if (rel === "manifest.json" && k === "created") continue;           // the time it was made
      if (k === "bytes" && v.file && /ids/.test(String(v.file))) continue;  // a gzip size (compare.py: ids.bytes)
      o[k] = canonical(rel, v[k]);
    }
    return o;
  }
  return v;
}
function digest(rel, bytes) {
  if (/^tiles\/.*\.png$/.test(rel)) return "px:" + sha(pngPixels(bytes));
  if (/\.gz$/.test(rel)) return "gz:" + sha(zlib.gunzipSync(bytes));
  if (/\.(geo)?json$/.test(rel)) return "json:" + sha(JSON.stringify(canonical(rel, JSON.parse(bytes.toString("utf8")))));
  return "raw:" + sha(bytes);
}
const digestTree = (files) => Object.fromEntries(Object.keys(files).sort().map((r) => [r, digest(r, files[r])]));
function readTree(dir) {
  const out = {};
  const walk = (d) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else if (!n.endsWith(".part")) out[path.relative(dir, p).split(path.sep).join("/")] = fs.readFileSync(p); } };
  walk(dir);
  return out;
}
function compareTrees(what, got, want) {
  const keys = [...new Set([...Object.keys(got), ...Object.keys(want)])].sort();
  const bad = keys.filter((k) => got[k] !== want[k]).map((k) => `${k}: ${!(k in got) ? "missing" : !(k in want) ? "extra" : "differs"}`);
  return check(!bad.length, `${what}: ${Object.keys(want).length} files, all the same`, bad.slice(0, 12));
}

// ---- 3. SODA's own Python on the fixtures (with --python) ---------------------------------------------------------
function pythonReference() {
  const out = {};
  for (const C of CASES) {
    const cache = path.join(WORK, "py-cache"), dest = path.join(WORK, "py-export");
    fs.rmSync(path.join(cache, C.id), { recursive: true, force: true }); fs.rmSync(path.join(dest, C.id), { recursive: true, force: true });
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" };
    const steps = [[...C.prepare(path.join(WORK, "in", C.src)), "--id", C.id, "--out", cache],
      ["export", "--id", C.id, "--out", cache, "--dest", dest, "--fmt", "png", "--grid-um", "0", "--no-umap", "--workers", "1"]];
    for (const a of steps) {
      const r = spawnSync(PYTHON, ["-B", path.join(PAGE, "prepare.py"), ...a], { encoding: "utf8", env, cwd: WORK, maxBuffer: 64 << 20 });
      fs.appendFileSync(path.join(WORK, `py-${C.id}.log`), `$ prepare.py ${a.join(" ")}\n${r.stdout}\n${r.stderr}\n`);
      if (r.status !== 0) throw new Error(`SODA's prepare.py ${a[0]} failed for ${C.id} (exit ${r.status}): ${(r.stderr || "").trim().split("\n").slice(-3).join(" | ")}`);
    }
    out[C.id] = digestTree(readTree(path.join(dest, C.id)));
  }
  return out;
}

// ---- servers -----------------------------------------------------------------------------------------------------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".wasm": "application/wasm", ".bin": "application/octet-stream", ".svg": "image/svg+xml", ".md": "text/plain" };
function serve(root, port, opts = {}) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split("?")[0]);
      if (opts.log) opts.log.push(rel);
      if (req.method === "OPTIONS") { preflight(req, res); return; }
      // no data connected (no config.js data, no ?data=): the page shows site.js's "No data connected yet" card
      if (opts.page && rel === "/config.js") { res.writeHead(200, { "Content-Type": "text/javascript" }); res.end("window.SpatialViewerConfig = { tokenEndpoint: \"\" };"); return; }
      const file = path.join(root, rel === "/" ? "index.html" : rel);
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, { "Access-Control-Allow-Origin": "*" }); res.end("not found"); return; }
      sendFile(req, res, file, TYPES[path.extname(file).toLowerCase()]);
    });
    srv.listen(port || 0, "127.0.0.1", () => resolve(srv));
  });
}

// ---- 4. the browser ----------------------------------------------------------------------------------------------
async function inBrowser(pw, B, browser, URL0, log, expected, inputs, dataDir, dataUrl) {
  const chromium = B === "chromium" || B === "msedge";
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 }, serviceWorkers: "block" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error" && !/^Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("response", (r) => { if (r.status() >= 400 && !/favicon|\/vendor\//.test(r.url())) errors.push(`http ${r.status()}: ${r.url()}`); });
  log.length = 0;
  await page.goto(URL0);
  // the blank start: no data connected
  await page.waitForSelector("#sodaNoData button.prep", { timeout: 30000 });
  check(true, "no data connected: the card offers \"Prepare your own data in this browser\"");
  const rail = await page.evaluate(() => [...document.querySelectorAll("#tabList [role=tab]")].map((t) => ({ tab: t.dataset.tab, hidden: t.hidden })));
  check(rail.map((t) => t.tab).join(",") === "view,analyze,share,prepare" && !rail.find((t) => t.tab === "prepare").hidden,
    "the rail has View, Analyze, Share and Prepare, and Prepare shows with no dataset", rail);
  check(!log.some((u) => u.startsWith("/prepare/")), "nothing of prepare/ is fetched before the tab is opened", log.filter((u) => u.startsWith("/prepare/")).slice(0, 5));
  await page.click("#sodaNoData button.prep");
  await page.waitForFunction(() => { const f = document.getElementById("prepareFrame"); return !!(f && f.contentDocument && f.contentDocument.readyState === "complete" && f.contentDocument.getElementById("drop")); }, null, { timeout: 30000 });
  const frame = page.frame({ url: /\/prepare\/index\.html/ });
  await frame.waitForFunction(() => !document.getElementById("app").hidden && document.documentElement.dataset.theme === "soda" && /SODA$/.test(document.title), null, { timeout: 30000 });
  const st = await page.evaluate(() => ({ prep: window.SodaLayout.state().tab, card: document.getElementById("sodaNoData").hidden, host: !document.getElementById("prepareHost").hidden,
    box: (() => { const r = document.getElementById("prepareHost").getBoundingClientRect(); return [r.width, r.height]; })(), note: document.getElementById("prepBrowser").textContent }));
  check(st.prep === "prepare" && st.card && st.host && st.box[0] > 800 && st.box[1] > 700, "Prepare: the preparer fills the main area and the card steps aside", st);
  const inside = await frame.evaluate(() => ({ title: document.getElementById("title").textContent, bg: getComputedStyle(document.body).backgroundColor,
    zipNote: !document.getElementById("browser-note").hidden, folder: typeof window.showDirectoryPicker === "function",
    tip: document.getElementById("speed-tip").textContent.includes("network drive"), opfs: !!(navigator.storage && navigator.storage.getDirectory) }));
  check(inside.title === "Prepare your data" && inside.bg === "rgb(14, 17, 23)", "the preparer has SODA's words and look (its dark background)", inside);
  check(inside.tip, "the local-drive tip is there");
  if (chromium) check(inside.folder && !inside.zipNote && /straight into a folder/.test(st.note), "Chrome / Edge: the folder picker is there inside the frame, no zip-only note", { ...inside, note: st.note });
  else check(!inside.folder && inside.zipNote && /only be saved as one \.zip/.test(st.note), "the tab and the preparer say the result can only be a .zip here", { ...inside, note: st.note });
  // (Playwright's WebKit build for Windows and Linux has no OPFS; Safari has it since 16.4: not checked there)
  if (chromium) check(inside.opfs, "the browser's own storage (OPFS) is there inside the frame");
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `prepare_tab_${B}.png`) }); }
  // a module worker starts inside the frame (the detection runs in it)
  const det = await frame.evaluate(async () => {
    const w = new Worker(new URL("pipeline-worker.js", location.href), { type: "module" });
    const f = new File([new Uint8Array([73, 73, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0])], "nothing.tif");
    const r = await new Promise((res) => { w.onmessage = (e) => { if (["detected", "error"].includes(e.data.type)) res(e.data.type); }; w.onerror = (e) => res("worker error: " + e.message); w.postMessage({ type: "detect", items: [{ path: "nothing.tif", file: f }], kind: null, overrides: {} }); });
    w.terminate(); return r;
  });
  check(det === "detected" || det === "error", "a module worker of the preparer starts inside the frame and answers", det);
  // a run starting and ending (what prepare/app.js tellSoda sends): the section says so, leaving asks first, and a run
  // that ends while another tab is on show puts a dot on the Prepare tab
  await frame.evaluate(() => parent.postMessage({ type: "soda-prepare", running: true, id: "demo" }, location.origin));
  await page.waitForFunction(() => window.SodaPrepare.state().running, null, { timeout: 5000 }).catch(() => {});
  const runSt = await page.evaluate(() => ({ s: window.SodaPrepare.summary(), state: document.getElementById("prepState").textContent }));
  await page.evaluate(() => window.SodaLayout.select("view"));
  await frame.evaluate(() => parent.postMessage({ type: "soda-prepare", running: false, result: "done", id: "demo" }, location.origin));
  await page.waitForFunction(() => !window.SodaPrepare.state().running, null, { timeout: 5000 }).catch(() => {});
  const endSt = await page.evaluate(() => ({ s: window.SodaPrepare.summary(), dot: !document.querySelector("#tabPrepare .tab-dot").hidden }));
  check(runSt.s === "running…" && /Preparing "demo"/.test(runSt.state) && endSt.s === "finished" && endSt.dot,
    "a run: the Prepare section says it is running, and a dot on the tab says when it ended out of sight", { runSt, endSt });
  await page.click("#sodaNoData button.prep");
  // back to View: the card again, the preparer hidden but still loaded
  await page.evaluate(() => { document.getElementById("prepareFrame").contentWindow.__marker = 42; window.SodaLayout.select("view"); });
  const back = await page.evaluate(() => ({ tab: window.SodaLayout.state().tab, card: !document.getElementById("sodaNoData").hidden, host: document.getElementById("prepareHost").hidden, frame: !!document.getElementById("prepareFrame") }));
  check(back.tab === "view" && back.card && back.host && back.frame, "View: the preparer is hidden (still loaded) and the card is back", back);
  await page.click("#sodaNoData button.prep");
  check(await page.evaluate(() => document.getElementById("prepareFrame").contentWindow.__marker === 42), "Prepare again: the same preparer, not loaded again");

  // the runs (Chromium-based only: the other engines get the tab and the note above)
  if (chromium) {
    await frame.goto(new URL("prepare/index.html?embed=soda&test=1", URL0).href);
    await frame.waitForFunction(() => !!window.__tiler, null, { timeout: 30000 });
    log.length = 0;
    for (const C of CASES) {
      const files = inputs[C.id];
      const r = await frame.evaluate(async ({ files, options, kind, created }) => {
        const list = files.map(([p, b64]) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return [p, new File([u], p.split("/").pop())]; });
        const t0 = performance.now();
        const res = await window.__tiler.pipeline(list.map((x) => x[1]), { paths: list.map((x) => x[0]), kind, options: { ...options, id: options.id }, output: "memory", created, workers: 1 });
        if (res.error) return { error: res.error, logs: res.logs.slice(-20) };
        const out = {};
        for (const [p, u] of Object.entries(res.output.files)) { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); out[p] = btoa(s); }
        return { files: out, seconds: (performance.now() - t0) / 1000, kind: res.cand.kind };
      }, { files, options: { ...C.options, id: C.id }, kind: C.kind, created: CREATED });
      if (!check(!r.error, `${C.id}: the preparer runs ${C.what}`, r.error && { error: r.error, logs: r.logs })) continue;
      const got = digestTree(Object.fromEntries(Object.entries(r.files).map(([p, b]) => [p, Buffer.from(b, "base64")])));
      compareTrees(`${C.id} (${r.seconds.toFixed(1)} s): the browser's output against SODA's Python`, got, expected[C.id]);
      if (C.id === "tiny_tif" && dataDir) {
        for (const [p, b] of Object.entries(r.files)) { const f = path.join(dataDir, C.id, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.from(b, "base64")); }
      }
    }
    check(!log.some((u) => /h5wasm/.test(u)), "HDF5's reader (h5wasm) is not fetched for a TIFF or CSV tables", log.filter((u) => /h5wasm/.test(u)));
  }
  check(!errors.length, "no console error, no failed request", errors.slice(0, 8));
  await ctx.close();

  // the viewer's state survives Prepare (a dataset open: the TIFF's export from the run above)
  if (chromium && dataUrl && fs.existsSync(path.join(dataDir, "tiny_tif", "manifest.json"))) {
    const c2 = await browser.newContext({ viewport: { width: 1366, height: 800 }, serviceWorkers: "block" });
    const p2 = await c2.newPage();
    await p2.goto(`${URL0}?static=${encodeURIComponent(dataUrl)}&ds=tiny_tif`);
    let opened = true;
    try { await p2.waitForFunction(() => { const sv = window.__spatialViewer; return !!(sv && sv.state && sv.state.dsId === "tiny_tif" && sv.state.m) && document.getElementById("status").hidden; }, null, { timeout: 60000 }); }
    catch (e) { opened = false; }
    if (!opened) console.log(`  SKIPPED the viewer check: the dataset did not open (deck.gl from the CDN?): ${await p2.evaluate(() => document.getElementById("status").textContent).catch(() => "")}`);
    else {
      await p2.evaluate(() => { const sv = window.__spatialViewer; sv.deck.props.onViewStateChange({ viewState: { ...sv.state.viewState, target: [700, 400, 0], zoom: -0.5 }, viewId: "ortho" }); });
      await p2.waitForTimeout(300);
      const before = await p2.evaluate(() => { const S = window.__spatialViewer.state; return JSON.stringify({ ds: S.dsId, t: S.viewState.target.slice(0, 2), z: S.viewState.zoom, ch: (S.channels || []).map((c) => [c.name, !!c.on]) }); });
      await p2.click("#tabPrepare");
      await p2.waitForFunction(() => { const f = document.getElementById("prepareFrame"); return !!(f && f.contentDocument && f.contentDocument.getElementById("drop")); }, null, { timeout: 30000 });
      const over = await p2.evaluate(() => ({ topBar: getComputedStyle(document.getElementById("topBar")).visibility, host: !document.getElementById("prepareHost").hidden }));
      await p2.click("#tabView");
      await p2.waitForTimeout(300);
      const after = await p2.evaluate(() => { const S = window.__spatialViewer.state; return JSON.stringify({ ds: S.dsId, t: S.viewState.target.slice(0, 2), z: S.viewState.zoom, ch: (S.channels || []).map((c) => [c.name, !!c.on]) }); });
      const gone = await p2.evaluate(() => document.getElementById("prepareHost").hidden);
      check(over.host && gone && before === after, "a dataset open: Prepare and back to View keep the dataset, the view and the stains", { before, after, over, gone });
      if (SHOTS) await p2.screenshot({ path: path.join(SHOTS, `viewer_after_prepare_${B}.png`) });
    }
    await c2.close();
  }

  // a phone: the tab says it needs a computer, and no preparer is loaded
  if (B === "chromium" || B === "webkit") {
    const dev = B === "webkit" ? pw.devices["iPhone 13"] : pw.devices["Pixel 7"];
    const c3 = await browser.newContext({ ...(dev || { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }), serviceWorkers: "block" });
    const p3 = await c3.newPage();
    await p3.goto(URL0);
    await p3.waitForSelector("#sodaNoData button.prep", { timeout: 30000 });
    await p3.click("#sodaNoData button.prep");
    await p3.waitForTimeout(500);
    const ph = await p3.evaluate(() => ({ tab: window.SodaLayout.state().tab, note: document.getElementById("prepBrowser").textContent, frame: !!document.getElementById("prepareFrame"),
      noteShown: (() => { const r = document.getElementById("prepBrowser").getBoundingClientRect(); return r.height > 0; })() }));
    check(ph.tab === "prepare" && !ph.frame && /needs a computer with Google Chrome or Microsoft Edge/.test(ph.note) && ph.noteShown,
      `phone (${B}): the Prepare tab says preparing needs a computer, and loads no preparer`, ph);
    if (SHOTS) await p3.screenshot({ path: path.join(SHOTS, `prepare_phone_${B}.png`) });
    await c3.close();
  }
}

(async () => {
  checkFiles();
  // the fixtures, written where SODA's Python reads them, and the same bytes handed to the browser
  const inputs = {};
  for (const C of CASES) {
    inputs[C.id] = [];
    for (const [rel, bytes] of Object.entries(C.files())) {
      const f = path.join(WORK, "in", rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, bytes);
      inputs[C.id].push([rel, bytes.toString("base64")]);
    }
  }
  console.log(`fixtures in ${path.join(WORK, "in")}`);
  let stored = null;
  try { stored = JSON.parse(fs.readFileSync(EXPECTED, "utf8")); } catch (e) { /* none yet */ }
  let expected = stored && stored.cases;
  if (PYTHON) {
    console.log("SODA's Python on the same files");
    const py = pythonReference();
    if (WRITE || !stored) {
      fs.writeFileSync(EXPECTED, JSON.stringify({ note: "Digests of SODA's own output (prepare.py <kind>, then prepare.py export --fmt png --grid-um 0 --no-umap) for the fixtures tests/prepare_browser_test.js makes. Made with --python --write-expected.",
        fixtures: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, Object.fromEntries(v.map(([p, b]) => [p, sha(Buffer.from(b, "base64"))]))])), cases: py }, null, 1) + "\n");
      console.log(`  wrote ${path.relative(REPO, EXPECTED)}`);
      stored = JSON.parse(fs.readFileSync(EXPECTED, "utf8"));
    } else for (const C of CASES) compareTrees(`${C.id}: SODA's Python now against ${path.basename(EXPECTED)}`, py[C.id], stored.cases[C.id] || {});
    expected = py;
  }
  if (stored && stored.fixtures) {
    const now = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, Object.fromEntries(v.map(([p, b]) => [p, sha(Buffer.from(b, "base64"))]))]));
    check(JSON.stringify(now) === JSON.stringify(stored.fixtures), "the fixtures are the same bytes as when the expected digests were made");
  }
  if (!expected) { check(false, `expected digests: ${path.relative(REPO, EXPECTED)} is missing (run once with --python <python> --write-expected)`); }

  let pw = null;
  for (const base of [arg("--playwright", ""), ...(process.env.NODE_PATH || "").split(path.delimiter), path.join(REPO, "node_modules")].filter(Boolean)) {
    try { pw = require(path.join(base, "playwright")); break; } catch (e) { /* next */ }
  }
  if (!pw) { try { pw = require("playwright"); } catch (e) { /* none */ } }
  if (!pw) console.log("SKIPPED the browser part: playwright is not installed (see the top of this file)");
  else if (expected) {
    const log = [];
    const pageSrv = await serve(PAGE, PORTS[1], { page: true, log });
    const dataDir = path.join(WORK, "served");
    fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
    const dataSrv = await serve(dataDir, PORTS[0]);
    const URL0 = `http://127.0.0.1:${pageSrv.address().port}/index.html`, DATA = `http://127.0.0.1:${dataSrv.address().port}`;
    for (const B of BROWSERS) {
      const type = B === "msedge" ? pw.chromium : pw[B];
      if (!type) { console.log(`SKIPPED ${B}: not a Playwright browser`); continue; }
      let browser;
      try { browser = await type.launch(B === "msedge" ? { channel: "msedge" } : B === "chromium" ? { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] } : {}); }
      catch (e) { if (B === "chromium") throw e; console.log(`SKIPPED ${B}: cannot launch (${String(e.message || e).split("\n")[0]})`); continue; }
      TAG = B === "chromium" ? "" : `${B}: `;
      console.log(`== ${B} ${browser.version()}`);
      try { await inBrowser(pw, B, browser, URL0, log, expected, inputs, dataDir, DATA); }
      catch (e) { check(false, `the run in ${B} finished`, String(e && e.stack || e).split("\n").slice(0, 4).join(" | ")); }
      finally { await browser.close(); }
    }
    pageSrv.close(); dataSrv.close();
  }
  const bad = results.filter((r) => !r.ok);
  console.log(bad.length ? `\nFAILED: ${bad.length} of ${results.length} checks` : `\nPASSED: ${results.length} checks`);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
