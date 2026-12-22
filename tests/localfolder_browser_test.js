#!/usr/bin/env node
// Open a folder on this computer (web/SpatialViewer/localdata.js), in Playwright's Chromium, Firefox and WebKit.
// The page is served with no data (the "No data connected yet" start screen), and a tiny export made by SODA's own
// Python from made-up numbers (tests/fixtures/localfolder/export.zip, unpacked into a temporary folder by
// tests/fixture_zip.js; rebuilt by make_tiny_export.py there) is opened from
// the disk, as a person would, through the page's own file inputs (Playwright's directory upload on the
// webkitdirectory input; the folder button uses showDirectoryPicker in Chrome and Edge, which a test cannot drive).
// In each browser:
//   folder     one dataset's export folder: the image tiles are read from the files and drawn, the cells layer
//              loads, a marker picked from the search arrives as ONE ranged read of exactly its bytes out of the
//              gene pack (never the whole pack), its values are right (the pack's own bytes), the cell outlines are
//              read when zoomed in, the UMAP opens, nothing is fetched from the network for the data, no error
//   link       Copy link to this view says plainly why a folder on this computer cannot be linked
//   compare    Compare side by side: the new window gets the same folder from this one and opens the dataset
//   reload     a reload says the folder was forgotten and offers to pick it again
//   several    a folder with datasets.json (catalog.py) and one with two dataset folders and no datasets.json
//   zip        a .zip of the export saved without compression (stored) and one deflated: the dataset opens and the
//              marker's values are the same as from the folder
//   handle     a folder handle (the browser's own private folder, OPFS, stands in for showDirectoryPicker's):
//              opens, and a reload opens it again by itself (the handle kept in IndexedDB)
//   hook       SodaLocal.open (what the Prepare tab will call) from a same-origin iframe, with that frame's own Files
//   nomanifest a folder with no manifest.json: a plain message that names manifest.json
//
//   node tests/localfolder_browser_test.js [--browsers chromium,firefox,webkit] [--shots <dir>] [--ports 8870]
//                                          [--fixture <export folder or .zip>] [--playwright <node_modules>] [--gpu]
//
// Playwright is not a dependency of this repo. Install it anywhere (npm i playwright; npx playwright install
// chromium firefox webkit) and point NODE_PATH or --playwright at its node_modules. Without it the test says
// SKIPPED and exits 0; a browser that is not installed is SKIPPED on its own line.
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { sendFile } = require("./test_data");
const { unpacked } = require("./fixture_zip");

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const REPO = path.resolve(__dirname, "..");
const PAGE = path.resolve(arg("--page", path.join(REPO, "web", "SpatialViewer")));
const FIX = unpacked(path.resolve(arg("--fixture", path.join(__dirname, "fixtures", "localfolder", "export.zip"))), "soda_localfolder_fix_");
const DS = "tiny_local";
const SHOTS = arg("--shots", "");
const PORT = Number(arg("--ports", "0").split(",")[0]) || 0;
const GPU = process.argv.includes("--gpu");
const BROWSERS = arg("--browsers", "chromium,firefox,webkit").split(",").map((s) => s.trim()).filter(Boolean);
const FIREFOX_QUIET = [/integrity attribute match the content of the subresource at .[^ ]*\/vendor\//,
  /Content-Security-Policy: .*blocked WebAssembly .*Missing 'wasm-unsafe-eval'/];
const SOFT_ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
const GPU_ARGS = ["--use-angle=d3d11", "--ignore-gpu-blocklist", "--enable-gpu"];

let pw = null;
for (const base of [arg("--playwright", ""), ...(process.env.NODE_PATH || "").split(path.delimiter), path.join(REPO, "node_modules")].filter(Boolean)) {
  try { pw = require(path.join(base, "playwright")); break; } catch (e) { /* next */ }
}
if (!pw) { try { pw = require("playwright"); } catch (e) { /* none */ } }
if (!pw) { console.log("SKIPPED: playwright is not installed (see the top of this file)"); process.exit(0); }
if (!fs.existsSync(path.join(FIX, DS, "manifest.json"))) { console.log(`SKIPPED: no fixture export at ${FIX} (tests/fixtures/localfolder/make_tiny_export.py makes it)`); process.exit(0); }

const results = [];
const check = (cond, what, got) => { results.push({ ok: !!cond, what }); console.log(`  ${cond ? "ok  " : "FAIL"} ${what}${cond || got === undefined ? "" : "  got " + JSON.stringify(got).slice(0, 300)}`); return !!cond; };

// ---- the folders the test opens (a temporary folder, removed at the end) -----------------------------------------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "soda_localfolder_"));
const copyDir = (a, b) => fs.cpSync(a, b, { recursive: true });
const ONE = path.join(TMP, "one", "my_export"); copyDir(path.join(FIX, DS), ONE);                // one dataset's own folder
const CAT = path.join(TMP, "catalog", "exports"); copyDir(FIX, CAT);                              // datasets.json + tiny_local/
const TWO = path.join(TMP, "two", "both");                                                         // two datasets, no datasets.json
copyDir(path.join(FIX, DS), path.join(TWO, "first")); copyDir(path.join(FIX, DS), path.join(TWO, "second"));
const NONE = path.join(TMP, "none", "raw_stuff");                                                   // no manifest.json anywhere
fs.mkdirSync(path.join(NONE, "outs"), { recursive: true });
fs.writeFileSync(path.join(NONE, "notes.txt"), "not an export\n");
fs.writeFileSync(path.join(NONE, "outs", "filtered.h5"), "x");

// a zip of the export as one top folder "tiny_export/...": stored (method 0) or deflated (method 8)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function walk(dir, rel = "") { const out = []; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), r)); else out.push(r); } return out; }
function makeZip(dir, top, deflate) {
  const parts = [], cen = [];
  let off = 0;
  for (const rel of walk(dir)) {
    const raw = fs.readFileSync(path.join(dir, rel)), data = deflate ? zlib.deflateRawSync(raw) : raw, name = Buffer.from(`${top}/${rel}`, "utf8");
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc32(raw), 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc32(raw), 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    cen.push(ch, name);
    off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(cen), e = Buffer.alloc(22), n = cen.length / 2;
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(n, 8); e.writeUInt16LE(n, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}
const ZIP_STORED = path.join(TMP, "tiny_export.zip"); fs.writeFileSync(ZIP_STORED, makeZip(path.join(FIX, DS), "tiny_export", false));
const ZIP_DEFLATED = path.join(TMP, "tiny_export_deflated.zip"); fs.writeFileSync(ZIP_DEFLATED, makeZip(FIX, "exports", true));

// the marker the test picks, and its bytes in the gene pack (what a ranged read must return)
const LAYER = "cells", MARKER = "CD3";
const genes = JSON.parse(fs.readFileSync(path.join(FIX, DS, "expr", LAYER, "genes.json"), "utf8"));
const man = JSON.parse(fs.readFileSync(path.join(FIX, DS, "manifest.json"), "utf8"));
const GE = genes.find((g) => g.n === MARKER);
const packInfo = (man.expr.find((e) => e.key === LAYER) || {}).genePack;
const SHARD = packInfo && packInfo.shards[GE.s];
const packBytes = fs.readFileSync(path.join(FIX, DS, "expr", LAYER, packInfo.dir || "genepack", SHARD.file));
const want = new Float32Array(packBytes.buffer.slice(packBytes.byteOffset + GE.o, packBytes.byteOffset + GE.o + GE.b));
const wantSum = Array.from(want).reduce((a, x, i) => a + (i % 3 === 2 ? x : 0), 0);

// ---- the page: served as it is, with a config.js that names no data (the start screen) -------------------------------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".bin": "application/octet-stream" };
const asked = [];
function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split("?")[0]);
      asked.push(rel);
      if (rel === "/config.js") { res.writeHead(200, { "Content-Type": "text/javascript" }); res.end("window.SpatialViewerConfig = { tokenEndpoint: \"\", data: \"\" };"); return; }
      if (rel.startsWith("/__fixture/")) {                      // the export, for writing it into the browser's private folder (OPFS)
        const file = path.join(FIX, DS, rel.slice("/__fixture/".length));
        if (!file.startsWith(path.join(FIX, DS)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
        sendFile(req, res, file, TYPES[path.extname(file)]); return;
      }
      if (rel === "/__fixture_list.json") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(walk(path.join(FIX, DS)))); return; }
      const file = path.join(PAGE, rel === "/" ? "index.html" : rel);
      if (!file.startsWith(PAGE) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end("not found"); return; }
      sendFile(req, res, file, TYPES[path.extname(file)]);
    });
    srv.listen(PORT, "127.0.0.1", () => resolve(srv));
  });
}

// ---- in the page ------------------------------------------------------------------------------------------------
const opened = (page, id, timeout = 60000) => page.waitForFunction((id) => {
  const sv = window.__spatialViewer, S = sv && sv.state;
  return !!(S && S.dsId === id && S.m && S.exprKey && S.geneIndex && S.geneIndex.length && document.getElementById("status").hidden);
}, id, { timeout });
const localStats = (page) => page.evaluate(() => window.SodaLocal.stats());
async function addMarker(page, name) {
  await page.evaluate((name) => {
    const s = document.getElementById("geneSearch");
    s.value = name; s.dispatchEvent(new Event("input", { bubbles: true }));
    s.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  }, name);
  await page.waitForFunction((name) => window.__spatialViewer.state.genes.some((g) => g.name === name && g.values), name, { timeout: 30000 });
  return page.evaluate((name) => { const g = window.__spatialViewer.state.genes.find((x) => x.name === name); return { n: g.n, sum: Array.from(g.values).reduce((a, x) => a + x, 0) }; }, name);
}
// the map has drawn something other than black (the image tiles)
const drawnShare = (page) => page.evaluate(() => {
  const sv = window.__spatialViewer, cv = sv.deck.getCanvas ? sv.deck.getCanvas() : sv.deck.canvas;
  const c = document.createElement("canvas"); c.width = cv.width; c.height = cv.height;
  const g = c.getContext("2d"); g.fillStyle = "#000"; g.fillRect(0, 0, c.width, c.height); g.drawImage(cv, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data; let lit = 0, n = 0;
  for (let i = 0; i < d.length; i += 4 * 97) { n++; if (d[i] + d[i + 1] + d[i + 2] > 30) lit++; }
  return lit / n;
});

async function runBrowser(B) {
  const type = B === "msedge" ? "chromium" : B;
  let browser;
  try {
    browser = await pw[type].launch({ headless: true, ...(B === "msedge" ? { channel: "msedge" } : {}), ...(type === "chromium" ? { args: GPU ? GPU_ARGS : SOFT_ARGS } : {}) });
  } catch (e) { console.log(`SKIPPED ${B}: ${String(e.message).split("\n")[0]}`); return; }
  console.log(`${B}:`);
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, serviceWorkers: "block" });
  const errors = [];
  const watch = (page) => {
    // "Failed to load resource" is left to the response check below (which knows the address: vendor/ is optional)
    page.on("console", (m) => { if (m.type() === "error" && !/^Failed to load resource/.test(m.text()) && !/\/vendor\//.test((m.location() || {}).url || "") && !(B === "firefox" && FIREFOX_QUIET.some((re) => re.test(m.text())))) errors.push(`console: ${m.text()}`); });
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("response", (r) => { if (r.status() >= 400 && !/favicon|\/vendor\//.test(r.url())) errors.push(`http ${r.status()}: ${r.url()}`); });
  };
  const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${B}_${name}.png`) }); } };
  const fresh = async () => {
    const page = await ctx.newPage(); watch(page);
    await page.goto(URL0);
    await page.waitForSelector("#sodaNoData #sodaOpenFolder", { timeout: 30000 });
    return page;
  };
  const t0 = Date.now();
  try {
    // ---- folder: one dataset's export folder
    let page = await fresh();
    const start = await page.evaluate(() => ({ text: document.getElementById("sodaNoData").innerText, zip: !!document.getElementById("sodaOpenZip") }));
    check(/Open a folder on this computer/.test(start.text) && start.zip && /Nothing is uploaded/.test(start.text), `${B}: the start screen offers "Open a folder on this computer" and a .zip, and says nothing is uploaded`);
    const before = asked.length;
    await page.setInputFiles("#sodaLocalDir", ONE);
    await opened(page, DS);
    const ls = await page.evaluate(() => ({ st: window.SodaLocal.state(), url: location.search, list: window.__spatialViewer.dsPicker.count(), ds: window.__spatialViewer.state.datasets.map((d) => d.id), noData: !!document.getElementById("sodaNoData"), info: document.getElementById("apiInfo").textContent }));
    check(ls.st.open && ls.st.kind === "files" && ls.ds.join() === DS && !ls.noData && /local=[0-9a-f]{16}/.test(ls.url), `${B}: folder: the dataset opens (start screen gone, ?local= in the address)`, ls);
    await page.waitForTimeout(800);
    let st = await localStats(page);
    const tiles = st.reads.filter((r) => /^tiles\//.test(r.path));
    check(tiles.length > 0 && tiles.every((r) => !r.range && r.end === r.size - 1), `${B}: folder: image tiles read from the files (${tiles.length})`, tiles.slice(0, 3));
    const lit = await drawnShare(page);
    check(lit > 0.05, `${B}: folder: the image is drawn (${(lit * 100).toFixed(0)}% of the map lit)`, lit);
    await shot(page, "folder");
    const opening = st.reads.map((r) => r.path);                     // what opening it read (outlines included: drawn at fit)
    await page.evaluate(() => window.SodaLocal.resetStats());
    const g = await addMarker(page, MARKER);
    st = await localStats(page);
    const packs = st.reads.filter((r) => /genepack\/.*\.pack$/.test(r.path));
    check(packs.length === 1 && packs[0].range && packs[0].start === GE.o && packs[0].end === GE.o + GE.b - 1 && packs[0].size === SHARD.bytes,
      `${B}: folder: the marker is one ranged read of its ${GE.b} bytes out of the ${SHARD.bytes}-byte pack (no whole-pack read)`, packs);
    check(st.reads.every((r) => !/\.pack$/.test(r.path) || r.range), `${B}: folder: no read of a whole gene pack`, st.reads.filter((r) => /\.pack$/.test(r.path) && !r.range));
    check(g.n === GE.b / 12 && Math.abs(g.sum - wantSum) < 1e-3 * Math.max(1, Math.abs(wantSum)), `${B}: folder: the marker's ${GE.b / 12} values are the pack's own`, { got: g, wantSum });
    // outlines: zoomed in to ~40 px cells, the shape tiles are read (if they were not already, at fit)
    await page.evaluate(() => {
      const sv = window.__spatialViewer, S = sv.state, e = S.m.expr.find((x) => x.key === S.exprKey);
      const p = S.tissue.positions || (S.umap && S.umap.pos); const r = p ? Math.floor(p.length / 4) : 0;
      const x = p ? p[2 * r] : S.m.image.width / 2, y = p ? p[2 * r + 1] : S.m.image.height / 2;
      sv.deck.props.onViewStateChange({ viewState: { ...S.viewState, target: [x, y, 0], zoom: Math.log2(40 / e.spotDiameterPx) }, viewId: "ortho" });
    });
    await page.waitForFunction(() => { const s = window.__spatialViewer.outlines.stats(); return s.alpha > 0 && !s.busy; }, null, { timeout: 30000 }).catch(() => {});
    st = await localStats(page);
    const ol = await page.evaluate(() => window.__spatialViewer.outlines.stats());
    const shapeReads = [...opening, ...st.reads.map((r) => r.path)].filter((p) => /^expr\/cells\/shapes\/cell\/.+\.bin$/.test(p));
    check(shapeReads.length > 0 && ol.alpha > 0, `${B}: folder: the cell outlines are read from the folder and drawn`, { shapeReads, ol });
    await shot(page, "outlines");
    // UMAP
    await page.evaluate(() => window.__spatialViewer.umapSetView("umap"));
    await page.waitForFunction(() => { const U = window.__spatialViewer.umap(); return U && U.view === "umap" && U.uxy; }, null, { timeout: 30000 }).catch(() => {});
    const um = await page.evaluate(() => { const U = window.__spatialViewer.umap(); return { view: U && U.view, n: U && U.uxy ? U.uxy.length / 2 : 0 }; });
    st = await localStats(page);
    check(um.view === "umap" && um.n > 0 && st.reads.some((r) => /umap\/coords\.bin$/.test(r.path)), `${B}: folder: the UMAP opens (${um.n} cells)`, um);
    await shot(page, "umap");
    await page.evaluate(() => window.__spatialViewer.umapSetView("tissue"));
    const net = asked.slice(before).filter((u) => !/\.(js|css|html|json|png|svg|woff2?)$/.test(u) || /manifest\.json|datasets\.json|genes\.json/.test(u));
    check(net.length === 0, `${B}: folder: no data file was asked of the web server`, net.slice(0, 5));
    // ---- link: Copy link to this view
    const link = await page.evaluate(async () => { const r = await window.SodaViewLink.copy(); return { r, msg: (document.getElementById("saveMsg") || {}).textContent || "" }; });
    check(link.r && link.r.local && !link.r.url && /folder on this computer/.test(link.msg) && /\?data=/.test(link.msg), `${B}: link: Copy link says a folder on this computer cannot be linked, and points to ?data=`, link);
    // ---- compare: the window opened beside gets the same folder from this one
    if (await page.evaluate(() => !!(window.SodaCompare && window.SodaCompare.state().canLink))) {
      const [pop] = await Promise.all([ctx.waitForEvent("page", { timeout: 30000 }), page.evaluate((id) => window.SodaCompare.open(id), DS)]);
      watch(pop);
      let ok = true;
      try { await opened(pop, DS, 60000); } catch (e) { ok = false; }
      const ps = ok ? await pop.evaluate(() => ({ st: window.SodaLocal.state(), reads: window.SodaLocal.stats().reads.filter((r) => /^tiles\//.test(r.path)).length })) : null;
      check(ok && ps.st.open && ps.reads > 0, `${B}: compare: the window opened beside reads the same folder and opens the dataset`, ps);
      if (ok) {
        await pop.waitForFunction(() => window.SodaCompare.state().peers.length > 0, null, { timeout: 15000 }).catch(() => {});
        const linked = await page.waitForFunction(() => window.SodaCompare.state().linked, null, { timeout: 15000 }).then(() => true, () => false);
        check(linked, `${B}: compare: the two windows link up`);
      }
      await shot(pop, "compare");
      await pop.close();
    } else console.log(`  SKIPPED ${B}: compare (no linked windows in this browser)`);
    // ---- reload: forgotten, one click to pick it again
    await page.reload();
    await page.waitForFunction(() => { const b = document.getElementById("sodaNoData"); return b && /pick it again/i.test(b.innerText); }, null, { timeout: 30000 }).catch(() => {});
    const rl = await page.evaluate(() => (document.getElementById("sodaNoData") || {}).innerText || "");
    check(/my_export/.test(rl) && /pick it again/i.test(rl), `${B}: reload: says the folder was forgotten and offers to pick it again`, rl.slice(0, 300));
    await shot(page, "reload");
    await page.close();

    // ---- several: datasets.json, and two folders without one
    page = await fresh();
    await page.setInputFiles("#sodaLocalDir", CAT);
    await opened(page, DS);
    const c1 = await page.evaluate(() => window.__spatialViewer.state.datasets.map((d) => [d.id, d.group]));
    check(c1.length === 1 && c1[0][0] === DS && c1[0][1] === "Protein images", `${B}: several: a folder with datasets.json lists its datasets, with its groups`, c1);
    // the dataset list's own button opens another folder
    const foot = await page.evaluate(() => { const f = document.querySelector("#dsPicker .soda-local-foot"); return f ? f.innerText : ""; });
    check(/Open another folder/.test(foot) && /Close the folder/.test(foot), `${B}: several: the dataset list offers "Open another folder" and "Close the folder"`, foot);
    await page.setInputFiles("#sodaLocalDir", TWO);
    await opened(page, "first");
    const c2 = await page.evaluate(() => ({ ids: window.__spatialViewer.state.datasets.map((d) => d.id), n: window.__spatialViewer.dsPicker.count() }));
    check(c2.ids.join() === "first,second" && c2.n === 2, `${B}: several: a folder of two dataset folders lists both`, c2);
    await page.evaluate(() => window.__spatialViewer.openDataset("second"));
    await opened(page, "second");
    check(true, `${B}: several: the second one opens too`);
    await page.close();

    // ---- zip: stored and deflated
    for (const [file, what, id] of [[ZIP_STORED, "stored", "tiny_export"], [ZIP_DEFLATED, "deflated", DS]]) {
      page = await fresh();
      await page.setInputFiles("#sodaLocalZip", file);
      let ok = true;
      try { await opened(page, id); } catch (e) { ok = false; }
      const zs = await page.evaluate(() => window.SodaLocal.state());
      check(ok && zs.kind === "zip", `${B}: zip (${what}): the dataset opens from the .zip`, zs);
      if (ok) {
        await page.evaluate(() => window.SodaLocal.resetStats());
        const z = await addMarker(page, MARKER);
        const zr = (await localStats(page)).reads.filter((r) => /\.pack$/.test(r.path));
        check(Math.abs(z.sum - wantSum) < 1e-3 * Math.max(1, Math.abs(wantSum)) && zr.length === 1 && zr[0].range && zr[0].end - zr[0].start + 1 === GE.b,
          `${B}: zip (${what}): the marker is one ranged read and its values are the folder's`, { z, zr });
        if (what === "stored") await shot(page, "zip");
      }
      await page.close();
    }

    // ---- handle: a directory handle (OPFS), opened through SodaLocal.open, and again after a reload
    page = await fresh();
    // try/catch: headless WebKit on macOS can refuse to write the test folder into OPFS ("unknown transient reason");
    // Safari has no folder picker, so its users never open a folder handle: SKIPPED there, as without OPFS.
    const made = await page.evaluate(async () => { try {
      if (!navigator.storage || !navigator.storage.getDirectory) return "no OPFS";
      const root = await navigator.storage.getDirectory();
      try { await root.removeEntry("soda_test", { recursive: true }); } catch (e) { /* none */ }
      const top = await root.getDirectoryHandle("soda_test", { create: true });
      const list = await (await fetch("/__fixture_list.json")).json();
      for (const rel of list) {
        const parts = rel.split("/"); let d = top;
        for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
        const fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
        if (typeof fh.createWritable !== "function") return "no createWritable";
        const w = await fh.createWritable(); await w.write(await (await fetch(`/__fixture/${rel}`)).blob()); await w.close();
      }
      return "ok";
    } catch (e) { return `writing the test folder failed: ${e.message}`; } });
    if (made !== "ok") console.log(`  SKIPPED ${B}: handle (${made} in this browser)`);
    else {
      await page.evaluate(async () => { const r = await navigator.storage.getDirectory(); return window.SodaLocal.open(await r.getDirectoryHandle("soda_test")); });
      await opened(page, DS);
      const hs = await page.evaluate(() => window.SodaLocal.state());
      check(hs.kind === "handle", `${B}: handle: a folder handle opens`, hs);
      const hg = await addMarker(page, MARKER);
      check(Math.abs(hg.sum - wantSum) < 1e-3 * Math.max(1, Math.abs(wantSum)), `${B}: handle: the marker's values are right`, hg);
      await page.reload();
      let again = true;
      try { await opened(page, DS, 30000); } catch (e) { again = false; }
      const ha = again ? await page.evaluate(() => window.SodaLocal.state()) : await page.evaluate(() => (document.getElementById("sodaNoData") || document.body).innerText.slice(0, 300));
      check(again && ha.kind === "handle", `${B}: handle: a reload opens the remembered folder again`, ha);
      await page.evaluate(async () => { try { await (await navigator.storage.getDirectory()).removeEntry("soda_test", { recursive: true }); } catch (e) { /* none */ } });
    }
    await page.close();

    // ---- hook: the Prepare tab's way in, a same-origin iframe handing its own File objects to SodaLocal.open
    page = await fresh();
    const hk = await page.evaluate(async () => {
      const fr = document.createElement("iframe"); fr.srcdoc = "<p>prepare</p>"; document.body.appendChild(fr);
      await new Promise((r) => (fr.contentDocument && fr.contentDocument.readyState === "complete" ? r() : fr.addEventListener("load", r)));
      const W = fr.contentWindow, list = await (await fetch("/__fixture_list.json")).json(), files = [];
      for (const rel of list) files.push([`made/${rel}`, new W.File([await (await fetch(`/__fixture/${rel}`)).arrayBuffer()], rel.split("/").pop())]);
      return W.parent.SodaLocal.open({ name: "made", files });
    });
    let hookOk = hk === true;
    if (hookOk) { try { await opened(page, "made"); } catch (e) { hookOk = false; } }   // the dataset is named after its folder
    check(hookOk, `${B}: hook: SodaLocal.open from a same-origin iframe (its own File objects) opens the dataset`, hk);
    await page.close();

    // ---- nomanifest: a plain message
    page = await fresh();
    await page.setInputFiles("#sodaLocalDir", NONE);
    await page.waitForFunction(() => { const m = document.querySelector("#sodaNoData .soda-local-msg"); return m && m.classList.contains("err"); }, null, { timeout: 15000 }).catch(() => {});
    const nm = await page.evaluate(() => { const m = document.querySelector("#sodaNoData .soda-local-msg"); return m ? m.textContent : ""; });
    check(/manifest\.json/.test(nm) && /raw_stuff/.test(nm) && /instrument/.test(nm), `${B}: nomanifest: a plain message naming manifest.json (and that it looks like the instrument's files)`, nm);
    await shot(page, "nomanifest");
    await page.close();
  } catch (e) {
    check(false, `${B}: ran to the end`, String(e && e.stack || e).slice(0, 600));
  }
  const errs = errors.filter((x) => !/favicon/.test(x));
  check(!errs.length, `${B}: no console error, page error or failed request`, errs.slice(0, 5));
  console.log(`  ${B}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await browser.close();
}

let URL0 = "";
(async () => {
  const srv = await serve();
  URL0 = `http://127.0.0.1:${srv.address().port}/`;
  try { for (const B of BROWSERS) await runBrowser(B); }
  finally { srv.close(); fs.rmSync(TMP, { recursive: true, force: true }); }
  const bad = results.filter((r) => !r.ok);
  console.log(`localfolder_browser_test: ${results.length - bad.length} passed, ${bad.length} failed`);
  process.exit(bad.length ? 1 : 0);
})();
