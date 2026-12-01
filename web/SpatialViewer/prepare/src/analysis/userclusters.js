// Bring your own UMAP and clusters: SODA's userclusters.py (AGPL-3.0, like this project) in the browser.
//
// A lab's Seurat / scanpy results for one layer: an embedding CSV (barcode, two numbers), obs CSVs
// (barcode, one column per clustering) or an h5ad's obs + obsm (read by the input layer into the table
// shape below). Rows are matched by barcode exactly as SODA does (exact, then "-1"-style suffix variants,
// then a sample prefix up to one of the first three separators; stop under 50%). Written into umap/:
//   clusters_user<N>.bin   uint16 per positions.bin row, 0xFFFF = not assigned
//   coords.bin             the user's embedding (else SODA's stays)
//   index.json             user clusterings first, then SODA's (unless replaced), "userImport" report
//   index_soda.json, coords_soda.bin   SODA's own, kept for a later restore
// SODA's de-identification (deid.*) is not ported (docs/DECISIONS.md): names and values pass through.
//
// spec = { umap?: {name, data}, obs?: [{name, data}], h5ad?: Table, columns?: string[], prefix?, suffix?,
//          replace?: boolean }      data: string | Uint8Array (".gz" names are gunzipped)
// Table = { barcodes: string[], columns: Map<name, {values: string[], order: string[] | null}>,
//           colors: {name: {category: "#rrggbb"}}, xy: Float32Array(2n) | null, embName, what }

import { pyRound, bytesOf } from "./numeric.js";
import { rnaMarkers, MIN_PCT } from "./markers.js";
import { manifestEntry, checkNoBarcode, NO_CLUSTER } from "./sectionumap.js";
import { layerBasics } from "./hvg.js";

export const MIN_MATCH = 0.5, MAX_CATEGORIES = 200, MAX_INT_CATEGORIES = 30;
const CLUSTER_NAME = /cluster|leiden|louvain|seurat|ident|snn_res|_res\.|^res\.|celltype|cell_type|annot/i;
const NA = new Set(["", "na", "nan", "none", "null", "<na>"]);
const SUFFIX = /(?:[-_.]\d{1,3})+$/;
const SEPS = /[_:#|]/g;
const HEX = /^#?([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/;
const COLOR_COL = /^(.*?)[._]colou?rs?$/i;
const BC_HEADER = new Set(["barcode", "barcodes", "cell", "cells", "cell_id", "cellid", "spot", "spot_id", "bin", "bin_id"]);

export class UserClustersError extends Error {}
const fail = (m) => { throw new UserClustersError(m); };
const isNA = (v) => NA.has(v.toLowerCase());
// Python str.strip(): whitespace both ends
const strip = (s) => s.replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");

async function toText(name, data) {
  let bytes = typeof data === "string" ? null : data;
  if (bytes && /\.gz$/i.test(name)) {
    const ds = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    bytes = new Uint8Array(await new Response(ds).arrayBuffer());
  }
  let text = bytes ? new TextDecoder("utf-8").decode(bytes) : data;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);          // utf-8-sig
  return text;
}

// Python's csv.reader (excel dialect: quotechar ", doublequote, newline handling) over the whole text
export function parseCsv(text, delim) {
  const rows = [];
  let row = [], field = "", i = 0, inQ = false, sawQ = false;
  const n = text.length;
  const endField = () => { row.push(field); field = ""; sawQ = false; };
  while (i < n) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "" && !sawQ) { inQ = true; sawQ = true; i++; continue; }
    if (ch === delim) { endField(); i++; continue; }
    if (ch === "\r" || ch === "\n") {
      endField(); rows.push(row); row = [];
      if (ch === "\r" && text[i + 1] === "\n") i++;
      i++; continue;
    }
    field += ch; i++;
  }
  if (field !== "" || row.length) { endField(); rows.push(row); }
  return rows;
}

// userclusters.read_table: (barcodes, column names, columns)
export async function readTable(name, data) {
  const text = await toText(name, data);
  const nl = text.search(/\r\n|\n|\r/);
  const first = nl < 0 ? text : text.slice(0, nl);
  const count = (s, c) => s.split(c).length - 1;
  const delim = count(first, "\t") > count(first, ",") ? "\t" : ",";
  let rows = parseCsv(text, delim).filter((r) => r.length && r.some((x) => strip(x)));
  if (rows.length < 2) fail(`[userclusters] ${name}: no data rows`);
  let header = rows[0].map(strip);
  const body = rows.slice(1);
  if (body.slice(0, 100).every((r) => r.length === header.length + 1)) header = ["", ...header];
  let bi = header.findIndex((h) => BC_HEADER.has(h.toLowerCase()));
  if (bi < 0) bi = 0;
  const width = header.length;
  const bad = body.filter((r) => r.length !== width).length;
  if (bad) fail(`[userclusters] ${name}: ${bad} rows do not have ${width} fields`);
  const bcs = body.map((r) => strip(r[bi]));
  const names = header.filter((h, i) => i !== bi);
  const cols = [];
  for (let i = 0; i < width; i++) if (i !== bi) cols.push(body.map((r) => strip(r[i])));
  noDuplicates(bcs, name);
  return { barcodes: bcs, names, cols };
}

function noDuplicates(bcs, what) {
  const n = new Set(bcs).size;
  if (n !== bcs.length) fail(`[userclusters] ${what}: ${bcs.length - n} barcodes appear more than once. One row per barcode: ` +
    "for a merged object pick one sample with --user-barcode-prefix / --user-barcode-suffix or export that sample alone.");
}

// Python float(): sign, digits with single underscores, fraction, exponent, inf / infinity / nan
const DIG = "\\d(?:_?\\d)*";
const PYFLOAT = new RegExp(`^[+-]?(?:(?:${DIG}\\.(?:${DIG})?|\\.${DIG}|${DIG})(?:[eE][+-]?${DIG})?|inf(?:inity)?|nan)$`, "i");
function pyFloat(s) {
  const t = strip(s);
  if (!PYFLOAT.test(t)) return undefined;
  const l = t.toLowerCase().replace(/^[+]/, "");
  if (/^-?inf/.test(l)) return l[0] === "-" ? -Infinity : Infinity;
  if (/nan$/.test(l)) return NaN;
  return Number(t.replace(/_/g, ""));
}
export function asFloat(v) {
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) {
    if (isNA(v[i])) { out[i] = NaN; continue; }
    const x = pyFloat(v[i]);
    if (x === undefined) return null;
    out[i] = x;
  }
  return out;
}

export async function readEmbeddingCsv(name, data, log = () => {}) {
  const { barcodes, names, cols } = await readTable(name, data);
  const num = [];
  names.forEach((n, i) => { const a = asFloat(cols[i]); if (a) num.push([n, a]); });
  if (num.length < 2) fail(`[userclusters] ${name}: needs two numeric columns after the barcode (found ${JSON.stringify(num.map((x) => x[0]))} among ${JSON.stringify(names)})`);
  const [[n1, x], [n2, y]] = num;
  if (num.length > 2) log(`[userclusters] ${name}: using the first two numeric columns '${n1}', '${n2}' as the embedding`);
  const xy = new Float32Array(2 * barcodes.length);
  for (let i = 0; i < barcodes.length; i++) { xy[2 * i] = x[i]; xy[2 * i + 1] = y[i]; }
  return { barcodes, xy, embName: `${n1} / ${n2}`, what: "embedding CSV" };
}

export async function readObsCsv(name, data) {
  const { barcodes, names, cols } = await readTable(name, data);
  const columns = new Map();
  names.forEach((n, i) => columns.set(n, { values: cols[i], order: null }));
  return { barcodes, columns, colors: {}, what: `obs CSV ${name}` };
}

// userclusters._palettes: colour columns of a CSV (removed from `columns`)
function palettes(columns) {
  const out = {};
  for (const [name, { values }] of [...columns.entries()]) {
    const m = COLOR_COL.exec(name);
    let target = m ? m[1] : null;
    if (!m && ["color", "colour", "colors", "colours"].includes(name.toLowerCase()) && columns.size === 2)
      target = [...columns.keys()].find((k) => k !== name);
    if (target == null || !columns.has(target)) continue;
    const cats = columns.get(target).values, pal = {};
    cats.forEach((c, i) => {
      const h = HEX.exec(strip(values[i]));
      if (h && !isNA(c) && !(c in pal)) pal[c] = "#" + h[1].toLowerCase();
    });
    out[target] = pal;
    columns.delete(name);
  }
  return out;
}

const isDigits = (s) => /^\d+$/.test(s);
const pyIntStr = (x) => BigInt(x).toString();

// userclusters.categorical: { cats, codes (Int32Array, -1 = NA), why }
export function categorical(values, order, intsUpTo = MAX_INT_CATEGORIES) {
  const na = values.map(isNA);
  const num = asFloat(values);
  let vals = values;
  if (num) {
    const u = [...new Set(Array.from(num).filter((x) => !Number.isNaN(x)))];
    if (u.length > intsUpTo || !u.every((x) => Number.isFinite(x) && x % 1 === 0)) return { cats: null, codes: null, why: "numeric" };
    vals = Array.from(num, (x) => (Number.isNaN(x) ? "NA" : pyIntStr(x)));
    if (order != null) order = order.filter((o) => !isNA(o)).map((o) => pyIntStr(pyFloat(o)));
  }
  const presentSet = new Set();
  vals.forEach((v, i) => { if (!na[i]) presentSet.add(v); });
  const present = [...presentSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let cats;
  if (order != null) {
    cats = [...new Set(order)].filter((c) => presentSet.has(c));
    const cs = new Set(cats);
    for (const c of present) if (!cs.has(c)) cats.push(c);
  } else {
    const key = (c) => {
      const s = c.replace(/^-+/, ""), d = isDigits(s);
      return [d ? 0 : 1, d ? BigInt(c) : 0n, c.toLowerCase(), c];
    };
    cats = present.slice().sort((a, b) => {
      const ka = key(a), kb = key(b);
      for (let i = 0; i < 4; i++) if (ka[i] < kb[i]) return -1; else if (ka[i] > kb[i]) return 1;
      return 0;
    });
  }
  if (cats.length < 2) return { cats: null, codes: null, why: `${cats.length} value` };
  if (cats.length > MAX_CATEGORIES) return { cats: null, codes: null, why: `${cats.length} values (more than ${MAX_CATEGORIES}: an id column?)` };
  const pos = new Map(cats.map((c, i) => [c, i]));
  const codes = Int32Array.from(vals, (v, i) => (na[i] ? -1 : pos.get(v)));
  return { cats, codes, why: "" };
}

// userclusters.deidentify without deid: colours only (a list when every category has one)
function colorsFor(cats, colors) {
  if (!colors) return null;
  const first = {};
  for (const c of cats) { const h = HEX.exec(strip(String(colors[c] ?? ""))); if (h && !(c in first)) first[c] = "#" + h[1].toLowerCase(); }
  return cats.every((c) => c in first) ? cats.map((c) => first[c]) : null;
}

const pct1 = (x) => `${(x * 100).toFixed(1)}%`;

// userclusters.match_barcodes: positions.bin row per user barcode (-1 not found, -2 off the image)
export function matchBarcodes(user, layerBcs, rowOf, prefix, suffix, what = "", log = () => {}) {
  const exact = new Map();
  layerBcs.forEach((b, i) => exact.set(b, i));
  const core = new Map(), clash = new Set();
  layerBcs.forEach((b, i) => { const c = b.replace(SUFFIX, ""); if (core.has(c)) clash.add(c); core.set(c, i); });
  for (const c of clash) core.delete(c);
  const nu = user.length, idx = new Int32Array(nu).fill(-1), method = new Int8Array(nu), tag = new Array(nu).fill("");
  let ignored = 0;
  for (let k = 0; k < nu; k++) {
    let u = user[k];
    if (prefix) { if (!u.startsWith(prefix)) { method[k] = -1; ignored++; continue; } u = u.slice(prefix.length); }
    if (suffix) { if (!u.endsWith(suffix)) { method[k] = -1; ignored++; continue; } u = u.slice(0, u.length - suffix.length); }
    let j = exact.get(u);
    if (j !== undefined) { idx[k] = j; method[k] = 1; continue; }
    const cu = u.replace(SUFFIX, "");
    j = core.get(cu);
    if (j !== undefined) { idx[k] = j; method[k] = 2; tag[k] = u.slice(cu.length); continue; }
    const seps = [...u.matchAll(SEPS)].slice(0, 3);
    for (const m of seps) {
      const end = m.index + m[0].length, rest = u.slice(end);
      j = exact.get(rest);
      if (j !== undefined) { idx[k] = j; method[k] = 3; tag[k] = u.slice(0, end); break; }
      const cr = rest.replace(SUFFIX, "");
      j = core.get(cr);
      if (j !== undefined) { idx[k] = j; method[k] = 4; tag[k] = u.slice(0, end) + "…" + rest.slice(cr.length); break; }
    }
  }
  const considered = nu - ignored;
  const rows = new Int32Array(nu);
  let nFound = 0, nOff = 0;
  for (let k = 0; k < nu; k++) {
    if (idx[k] >= 0) {
      nFound++;
      rows[k] = rowOf[idx[k]];
      if (rows[k] < 0) { rows[k] = -2; nOff++; }
    } else rows[k] = -1;
  }
  // one row claimed by several barcodes
  const firstOf = new Map(), count = new Map();
  for (let k = 0; k < nu; k++) if (rows[k] >= 0) { if (!firstOf.has(rows[k])) firstOf.set(rows[k], k); count.set(rows[k], (count.get(rows[k]) || 0) + 1); }
  const dupRows = new Set([...count].filter(([, c]) => c > 1).map(([r]) => r));
  if (dupRows.size) {
    let nDup = 0;
    for (const r of dupRows) nDup += count.get(r);
    nDup -= dupRows.size;
    const tags = new Map();
    for (let k = 0; k < nu; k++) if (rows[k] >= 0 && dupRows.has(rows[k])) { const t = tag[k] || "(none)"; tags.set(t, (tags.get(t) || 0) + 1); }
    if (tags.size > 1) {
      const top = [...tags].sort((a, b) => b[1] - a[1]).slice(0, 6);
      fail(`[userclusters] ${what}: ${nDup} barcodes land on a bin another barcode already took, with different sample tags ` +
        `${JSON.stringify(top)}. The file holds several samples (a merged object): keep one with --user-barcode-prefix or ` +
        "--user-barcode-suffix (e.g. the prefix or suffix of this section).");
    }
    for (let k = 0; k < nu; k++) if (rows[k] >= 0 && dupRows.has(rows[k]) && firstOf.get(rows[k]) !== k) rows[k] = -1;
    log(`[userclusters] WARNING ${what}: ${nDup} barcodes matched a bin already matched; the first kept`);
  }
  const rate = considered ? nFound / considered : 0.0;
  const cnt = (m) => method.reduce((a, x) => a + (x === m ? 1 : 0), 0);
  const rep = { inFile: nu, considered, matched: nFound, rate: pyRound(rate, 4), offImage: nOff,
    methods: { exact: cnt(1), suffix: cnt(2), prefix: cnt(3), prefixSuffix: cnt(4) } };
  if (ignored) rep.otherSample = ignored;
  log(`[userclusters] ${what}: ${nFound} of ${considered} barcodes matched (${pct1(rate)})`);
  if (rate < MIN_MATCH) {
    const miss = [];
    for (let k = 0; k < nu && miss.length < 3; k++) if (method[k] === 0) miss.push(user[k]);
    let hint = "";
    const um = (b) => { const m = /s_(\d{3})um_/.exec(b); return m ? m[1] : null; };
    const hd = new Set(user.slice(0, 2000).map(um).filter(Boolean)), lk = new Set(layerBcs.slice(0, 5).map(um).filter(Boolean));
    if (hd.size && lk.size && [...hd].sort().join("/") !== [...lk].sort().join("/"))
      hint = ` Your barcodes look like ${[...hd].sort().join("/")} µm bins, this layer has ${[...lk].sort().join("/")} µm: check --user-layer.`;
    fail(`[userclusters] ${what}: only ${nFound} of ${considered} barcodes (${pct1(rate)}) match this layer (at least 50% needed). ` +
      `Examples not found: ${JSON.stringify(miss)}; the layer's barcodes look like ${JSON.stringify(layerBcs.slice(0, 2))}.${hint}`);
  }
  if (nFound < considered) log(`[userclusters] WARNING ${what}: ${considered - nFound} barcodes (${pct1(1 - rate)}) not found in this layer`);
  return { rows, report: rep };
}

// userclusters.apply. ctx.soda: the result of writeSectionUmap (null when SODA made no UMAP).
// Returns { index, entry, clusterings: [{entry, labels: Uint16Array per row}] } (user's first, then SODA's).
export async function applyUserClusters(layer, sink, spec, ctx = {}) {
  const key = layer.key, log = ctx.log || (() => {}), dir = ctx.dir ?? `expr/${key}/umap/`;
  const basics = (ctx.soda && ctx.soda.state.basics) || await layerBasics(layer);
  const { rowOf, nRows, onImage, lib } = basics;
  if (!layer.barcodes || layer.barcodes.length !== layer.nBins)
    fail(`[userclusters] ${key}: the layer has no barcodes (${layer.barcodes ? layer.barcodes.length : 0} for ${layer.nBins} bins)`);
  const tables = [];
  if (spec.h5ad) tables.push(spec.h5ad);
  if (spec.umap) tables.push(await readEmbeddingCsv(spec.umap.name, spec.umap.data, log));
  for (const o of spec.obs || []) tables.push(await readObsCsv(o.name, o.data));
  for (const t of tables) if (t.columns && t.columns.size) t.colors = { ...palettes(t.columns), ...(t.colors || {}) };
  for (const t of tables) {
    const r = matchBarcodes(t.barcodes, layer.barcodes, rowOf, spec.prefix, spec.suffix, `${key} ${t.what}`, log);
    t.rows = r.rows; t.report = r.report;
  }
  // SODA's own index / coords, kept as index_soda.json / coords_soda.bin
  let base = null, baseCo = null, baseLabels = [];
  if (ctx.soda) {
    base = ctx.soda.index; baseCo = ctx.soda.coords; baseLabels = ctx.soda.rowLabels;
    await sink.write(`${dir}coords_soda.bin`, bytesOf(baseCo));
    await sink.write(`${dir}index_soda.json`, new TextEncoder().encode(JSON.stringify(base)));
  }
  const embT = tables.find((t) => t.xy) || null;
  if (!embT && !base) fail(`[userclusters] ${key}: clusters without an embedding go onto SODA's UMAP, and this layer has none. Give your UMAP too.`);
  const want = spec.columns && spec.columns.length ? spec.columns : null;
  const found = new Map();
  for (const t of tables) {
    for (const [name, col] of (t.columns || new Map())) {
      if (found.has(name)) { log(`[userclusters] ${key}: column '${name}' is in more than one file - the first is used`); continue; }
      found.set(name, { t, ...col });
    }
  }
  if (want) {
    const missing = want.filter((c) => !found.has(c));
    if (missing.length) fail(`[userclusters] ${key}: --user-columns ${JSON.stringify(missing)} not found; columns are ${JSON.stringify([...found.keys()].sort())}`);
  }
  const userCl = [], labels = [];
  for (const name of want || [...found.keys()]) {
    const { t, values, order } = found.get(name);
    const named = !!want || CLUSTER_NAME.test(name);
    const { cats, codes, why } = categorical(values, order, named ? MAX_CATEGORIES : MAX_INT_CATEGORIES);
    if (!cats) {
      const msg = `[userclusters] ${key}: column '${name}' skipped (${why})`;
      if (want) fail(msg + " - it was asked for with --user-columns");
      log(msg);
      continue;
    }
    const colors = colorsFor(cats, (t.colors || {})[name]);
    const lab = new Int32Array(nRows).fill(-1);
    for (let k = 0; k < t.rows.length; k++) if (t.rows[k] >= 0 && codes[k] >= 0) lab[t.rows[k]] = codes[k];
    const i = userCl.length + 1;
    const entry = { id: `user${i}`, name, source: "user", file: `clusters_user${i}.bin`, n: cats.length, categories: cats };
    if (colors) entry.colors = colors;
    userCl.push(entry); labels.push(lab);
  }
  if (!userCl.length && !embT) fail(`[userclusters] ${key}: nothing to import - no usable categorical column and no embedding`);
  if (userCl.length) {
    // markers over the assigned rows with counts (log1p CP10k as userclusters._log_cp10k)
    const binOfRow = new Int32Array(nRows);
    for (let b = 0, r = 0; b < layer.nBins; b++) if (onImage[b]) binOfRow[r++] = b;
    for (const [ci, c] of userCl.entries()) {
      const lab = labels[ci], sizes = new Array(c.n).fill(0);
      let nAssigned = 0;
      for (let r = 0; r < nRows; r++) if (lab[r] >= 0) { sizes[lab[r]]++; nAssigned++; }
      c.sizes = sizes; c.nAssigned = nAssigned;
      const bins = [], la = [];
      for (let r = 0; r < nRows; r++) if (lab[r] >= 0 && lib[binOfRow[r]] > 0) { bins.push(binOfRow[r]); la.push(lab[r]); }
      c.markers = await rnaMarkers(layer, lib, bins, Int32Array.from(la), c.n, "user");
      log(`[userclusters] ${key}: '${c.name}': ${c.n} groups, ${nAssigned} of ${nRows} rows assigned`);
    }
  }
  let coords, embedding;
  if (embT) {
    coords = new Float32Array(2 * nRows).fill(NaN);
    for (let k = 0; k < embT.rows.length; k++) {
      const r = embT.rows[k];
      if (r >= 0) { coords[2 * r] = embT.xy[2 * k]; coords[2 * r + 1] = embT.xy[2 * k + 1]; }
    }
    for (let r = 0; r < nRows; r++) if (!Number.isFinite(coords[2 * r]) || !Number.isFinite(coords[2 * r + 1])) { coords[2 * r] = NaN; coords[2 * r + 1] = NaN; }
    embedding = { source: "user", name: String(embT.embName) };
  } else { coords = baseCo; embedding = { source: "soda" }; }
  let fin = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let r = 0; r < nRows; r++) {
    const x = coords[2 * r], y = coords[2 * r + 1];
    if (Number.isFinite(x) && Number.isFinite(y)) { fin++; if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  }
  if (!fin) fail(`[userclusters] ${key}: no matched row has a place in the embedding`);
  const sodaCl = base && !spec.replace ? base.clusterings.map((c) => ({ ...c, name: c.name || `Leiden ${c.resolution}`, source: "soda" })) : [];
  const index = base ? { ...base } : { nBins: nRows };
  Object.assign(index, {
    nBins: nRows, nEmbedded: fin, bounds: [x0, y0, x1, y1].map((v) => pyRound(v, 4)), embedding,
    clusterings: [...userCl, ...sodaCl], default: userCl.length ? 0 : (base || {}).default || 0,
    userImport: { layer: key, kind: spec.h5ad ? "h5ad" : "csv", barcodes: tables.map((t) => t.report),
      sodaClusterings: spec.replace ? "replaced" : base ? "kept" : "none",
      markers: `as sectionumap: log2 fold change of mean CP10k vs rest, pct >= ${MIN_PCT}, lfc > 0, over the assigned rows with counts` },
  });
  if (!base) { if (!("params" in index)) index.params = {}; }
  if (!index.clusterings.length) fail(`[userclusters] ${key}: no clustering left (SODA's replaced, none of yours usable)`);
  const txt = JSON.stringify(index);
  checkNoBarcode(txt, "index.json");
  await sink.write(`${dir}coords.bin`, bytesOf(coords));
  const outCl = [];
  for (let c = 0; c < userCl.length; c++) {
    const cl = new Uint16Array(nRows);
    for (let r = 0; r < nRows; r++) cl[r] = labels[c][r] >= 0 ? labels[c][r] : NO_CLUSTER;
    await sink.write(`${dir}${userCl[c].file}`, bytesOf(cl));
    outCl.push({ entry: userCl[c], labels: cl });
  }
  if (sodaCl.length) sodaCl.forEach((c, i) => outCl.push({ entry: c, labels: baseLabels[i] }));
  await sink.write(`${dir}index.json`, new TextEncoder().encode(txt));
  log(`[userclusters] ${key}: ${userCl.length} user clustering(s)` + (sodaCl.length ? ` + ${sodaCl.length} of SODA's` : "") +
    `, embedding ${embedding.source} (${fin} rows placed)`);
  return { index, entry: manifestEntry(index), clusterings: outCl };
}
