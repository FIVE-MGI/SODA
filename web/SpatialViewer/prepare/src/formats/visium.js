// Visium (classic spots) and Visium HD bins: Space Ranger outs -> expression layers, as prepare.py visium
// + expr.find_visium_layers / build_expr (reference/soda-main). The image goes through src/tiff + the tiler;
// this file only needs its size (for --flip) and its pixel size (for the manifest's pixelSizeUm).
//
//   const layers = findVisiumLayers(tree)                 tree: [{ path, size, source }] ('/'-separated). The
//                                                         outs folder may sit anywhere in the tree (a dropped
//                                                         parent folder, or the members of a .tar.gz): it is
//                                                         found by its binned_outputs/ or filtered matrix
//   const chosen = selectVisiumLayers(layers, bins, log)
//   const layer = await buildVisiumLayer(desc, { readers, imageScale, cropBox, flip, imageSize, scratch, log })
//   const { layers, pixelSizeUm } = await prepareVisium({ tree, readers, bins, ... })   all of the above
//
// Visium HD as downloaded (Visium_HD_*_binned_outputs.tar.gz, 16 GB): `await expandVisiumArchives(inputTree,
// { bins })` before treeEntries(inputTree). One streaming pass over each .tar.gz spills only the files of the
// layers that will be built (filtered_feature_bc_matrix.h5 + spatial/tissue_positions.parquet +
// scalefactors_json.json) to the scratch store; a second pass runs only when the default bins are absent.
//
// Size rules (prepare.py): HD layers default to 008um + 016um ('all' or a comma list overrides; when neither
// exists every HD layer is built); 2 µm is off by default. Large layers: the gene-major transpose goes
// through the CSR builder's scratch buckets once nnz * 8 B exceeds budgetBytes (8 µm colon: 2.2e8 nnz).
//
// readers (docs/contracts/layer.md): readers.h5(source) for the matrix, readers.parquet(source) for
// tissue_positions.parquet (Visium HD). The CSV positions files are small and parsed here.

import { createCsrBuilder } from '../expr/csr.js';
import { makeLayer, moveXy } from '../expr/layer.js';
import { pyFloat, num } from '../expr/pyjson.js';

export const VISIUM_DEFAULT_BINS = ['008um', '016um'];
const DEFAULT_BUDGET = 256 << 20;   // the CSR builder's default

const norm = (p) => p.replace(/\\/g, '/');

/** The outs folder inside a file list: '' or a prefix ending in '/'. HD (binned_outputs/) wins over classic. */
export function findOutsPrefix(paths) {
  let best = null;
  const consider = (pre) => { if (best === null || pre.split('/').length < best.split('/').length || (pre.split('/').length === best.split('/').length && pre < best)) best = pre; };
  for (const p0 of paths) {
    const p = norm(p0);
    const i = p.lastIndexOf('binned_outputs/square_');
    if (i >= 0 && /^binned_outputs\/square_\d+um\/filtered_feature_bc_matrix\.h5$/.test(p.slice(i)) && (i === 0 || p[i - 1] === '/')) consider(p.slice(0, i));
  }
  if (best !== null) return best;
  const set = new Set(paths.map(norm));
  for (const p of set) {
    const m = /^(.*\/)?([^/]*_)?filtered_feature_bc_matrix\.h5$/.exec(p);
    if (!m || p.includes('binned_outputs/')) continue;
    const pre = m[1] || '';
    if (['tissue_positions.parquet', 'tissue_positions.csv', 'tissue_positions_list.csv'].some((f) => set.has(`${pre}spatial/${f}`))) consider(pre);
  }
  return best ?? '';
}

/** expr.find_visium_layers on a file list (paths relative to anything above outs). */
export function findVisiumLayers(tree) {
  const pre = findOutsPrefix(tree.map((e) => e.path));
  const T = new Map();
  for (const e of tree) { const p = norm(e.path); if (p.startsWith(pre)) T.set(p.slice(pre.length), e); }
  const layers = [];
  const dirs = new Set();
  for (const p of T.keys()) {
    const m = /^binned_outputs\/([^/]+)\//.exec(p);
    if (m) dirs.add(m[1]);
  }
  for (const d of [...dirs].sort()) {
    const m = /^square_(\d+)um$/.exec(d);
    if (!m) continue;
    const base = `binned_outputs/${d}`;
    const h5 = T.get(`${base}/filtered_feature_bc_matrix.h5`), pos = T.get(`${base}/spatial/tissue_positions.parquet`);
    const sf = T.get(`${base}/spatial/scalefactors_json.json`) || null;
    if (h5 && pos) {
      const um = parseInt(m[1], 10);
      layers.push({ key: `${String(um).padStart(3, '0')}um`, label: `${um} µm bins`, h5, positions: pos, scalefactors: sf, binSizeUm: um });
    }
  }
  let h5 = T.get('filtered_feature_bc_matrix.h5');
  if (!h5) {   // expr.classic_matrix: exactly one <sample>_filtered_feature_bc_matrix.h5 in outs
    const hits = [...T.keys()].filter((p) => !p.includes('/') && p.endsWith('_filtered_feature_bc_matrix.h5')).sort();
    if (hits.length === 1) h5 = T.get(hits[0]);
  }
  if (h5) {
    const pos = ['spatial/tissue_positions.parquet', 'spatial/tissue_positions.csv', 'spatial/tissue_positions_list.csv'].map((p) => T.get(p)).find(Boolean);
    const sf = T.get('spatial/scalefactors_json.json') || null;
    if (pos) layers.push({ key: 'spots', label: 'Visium spots (55 µm)', h5, positions: pos, scalefactors: sf, binSizeUm: null });
  }
  return layers;
}

/** The layer keys selectVisiumLayers keeps, from the keys present (no logging). */
function chosenKeys(present, bins) {
  const want = (bins || '').trim();
  if (want.toLowerCase() === 'all') return new Set(present.map((p) => p.key));
  if (want) return new Set(want.split(',').map((b) => b.trim()).filter(Boolean));
  const hd = present.filter((L) => L.binSizeUm != null).map((L) => L.key);
  const hit = hd.filter((k) => VISIUM_DEFAULT_BINS.includes(k));
  return new Set([...(hit.length ? hit : hd), ...present.filter((L) => L.binSizeUm == null).map((L) => L.key)]);
}

/** prepare.select_visium_layers */
export function selectVisiumLayers(layers, bins, log = () => {}) {
  const present = layers.map((L) => L.key);
  const want = (bins || '').trim();
  const keep = chosenKeys(layers, bins);
  let how;
  if (want.toLowerCase() === 'all') how = '--bins all';
  else if (want) {
    how = '--bins ' + want;
    const unknown = [...keep].filter((k) => !present.includes(k)).sort();
    if (unknown.length) log(`[visium] WARNING --bins: no layer ${unknown.join(', ')} under outs (present: ${present.join(', ') || 'none'})`);
  } else {
    const hd = layers.filter((L) => L.binSizeUm != null).map((L) => L.key);
    how = hd.some((k) => VISIUM_DEFAULT_BINS.includes(k)) || !hd.length ? 'default' : 'default, but no 8 or 16 µm layer, so all of them';
  }
  const chosen = layers.filter((L) => keep.has(L.key));
  const left = present.filter((k) => !keep.has(k));
  log(`[visium] layers kept (${how}): ${chosen.map((L) => L.key).join(', ') || 'none'}`);
  if (left.length) log(`[visium] left out: ${left.join(', ')}. To build them too: --bins all, or list the ones you want, e.g. --bins ${[...new Set([...left, ...chosen.map((L) => L.key)])].sort().join(',')}`);
  return chosen;
}

// ---- .tar.gz downloads -----------------------------------------------------------------------------------
const HD_FILE = /(?:^|\/)binned_outputs\/square_(\d+)um\/(filtered_feature_bc_matrix\.h5|spatial\/tissue_positions\.parquet|spatial\/scalefactors_json\.json)$/;
const CLASSIC_FILE = /(?:^|\/)(?:[^/]*_)?filtered_feature_bc_matrix\.h5$|(?:^|\/)spatial\/(?:tissue_positions(?:_list)?\.(?:csv|parquet)|scalefactors_json\.json)$/;

/** The .tar.gz members a Visium import needs (bins: null = default, 'all', or '008um,016um'). keys: HD keys to keep. */
export function visiumWanted(keys = null) {
  return (p) => {
    p = norm(p);
    const m = HD_FILE.exec(p);
    if (m) return m[2].endsWith('.json') || keys === null || keys.has(`${String(parseInt(m[1], 10)).padStart(3, '0')}um`);
    return !p.includes('binned_outputs/') && CLASSIC_FILE.test(p);
  };
}

/**
 * Index every .tar.gz in a src/input Tree and spill the Visium files the import will read (needs the tree's
 * scratch store for the big ones). inputTree: the object openInputs() returned. Returns the member infos.
 */
export async function expandVisiumArchives(inputTree, { bins = null, onProgress, signal, log = () => {} } = {}) {
  const all = inputTree.list();
  // count layers already readable outside archives (an outs folder that also holds the download): no pass
  if (findVisiumLayers(all.filter((i) => i.type === 'file' || !i.type).map((i) => ({ path: i.path, size: i.size, source: null }))).length) return all;
  const tgzs = all.filter((i) => i.type === 'tgz');
  for (const t of tgzs) {
    // first pass: HD layers of the default / asked bins (002um is skipped by default: 0.6 GB of spill saved)
    const want = (bins || '').trim();
    const first = want && want.toLowerCase() !== 'all' ? new Set(want.split(',').map((b) => b.trim())) : (want ? null : new Set(VISIUM_DEFAULT_BINS));
    const t0 = Date.now();
    await inputTree.expand(t.path, { wanted: visiumWanted(first), onProgress, signal });
    log(`[visium] ${t.path}: indexed in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    // the layers actually present may need more (no 8/16 µm layer: all HD layers)
    const members = inputTree.list(`${t.path}/**`).map((i) => ({ path: i.path, size: i.size, source: null }));
    const present = findVisiumLayers(members).map((L) => ({ key: L.key, binSizeUm: L.binSizeUm }));
    const keys = chosenKeys(present, bins);
    const missing = inputTree.list(`${t.path}/**`).filter((i) => !i.available && visiumWanted(keys)(i.path.slice(t.path.length + 1)));
    if (missing.length) {
      log(`[visium] ${t.path}: second pass for ${missing.length} file(s) of layers ${[...keys].join(', ')}`);
      await inputTree.expand(t.path, { wanted: visiumWanted(keys), onProgress, signal });
    }
  }
  return inputTree.list();
}

// ---- positions -------------------------------------------------------------------------------------------
async function readText(source) { return new TextDecoder('utf-8').decode(await source.read(0, source.size)); }

function csvRows(text) {   // Python csv.reader for the small positions files (quotes, CRLF)
  const rows = [];
  for (let line of text.split('\n')) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.length) continue;
    if (line.indexOf('"') < 0) { rows.push(line.split(',')); continue; }
    const f = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { f.push(cur); cur = ''; } else cur += c;
    }
    f.push(cur); rows.push(f);
  }
  return rows;
}

const HD_BC = /^s_(\d{3})um_(\d{5})_(\d{5})-1$/;

/**
 * barcode -> position lookup (expr._read_positions' dict, last row wins). Visium HD barcodes
 * (s_008um_RRRRR_CCCCC-1) are kept as sorted numeric keys (16 B per bin, no string per row: a 2 µm layer
 * has ~10^7 bins); anything else goes into a Map.
 */
class Positions {
  constructor() { this.map = new Map(); this.kx = []; this.ky = []; this.kk = []; this.n = 0; this.numeric = true; this.um = null; }
  _key(bc) {
    const m = HD_BC.exec(bc);
    if (!m || (this.um !== null && m[1] !== this.um)) return -1;
    return Number(m[2]) * 100000 + Number(m[3]);
  }
  add(bc, x, y) {
    if (this.numeric) {
      const m = HD_BC.exec(bc);
      if (m && (this.um === null || this.um === m[1])) {
        this.um = m[1];
        this.kk.push(Number(m[2]) * 100000 + Number(m[3])); this.kx.push(x); this.ky.push(y); this.n++;
        return;
      }
      this._toMap();
    }
    this.map.set(bc, [x, y]);
  }
  _toMap() {
    this.numeric = false;
    for (let i = 0; i < this.kk.length; i++) {
      const k = this.kk[i], r = Math.floor(k / 100000), c = k % 100000;
      this.map.set(`s_${this.um}um_${String(r).padStart(5, '0')}_${String(c).padStart(5, '0')}-1`, [this.kx[i], this.ky[i]]);
    }
    this.kk = this.kx = this.ky = null;
  }
  addBatch(bcs, xs, ys, n) {
    // fast path for a batch of HD barcodes: typed arrays, one push per column
    for (let i = 0; i < n; i++) this.add(bcs[i], xs[i], ys[i]);
  }
  finish() {
    if (!this.numeric) return this;
    const n = this.kk.length;
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    const kk = Float64Array.from(this.kk);
    // stable sort by key: a later duplicate must win, so among equal keys keep the last index
    order.sort((a, b) => kk[a] - kk[b] || a - b);
    const keys = new Float64Array(n), x = new Float64Array(n), y = new Float64Array(n);
    let m = 0;
    for (let j = 0; j < n; j++) {
      const i = order[j];
      if (m > 0 && keys[m - 1] === kk[i]) { x[m - 1] = this.kx[i]; y[m - 1] = this.ky[i]; continue; }
      keys[m] = kk[i]; x[m] = this.kx[i]; y[m] = this.ky[i]; m++;
    }
    this.keys = keys.subarray(0, m); this.x = x; this.y = y; this.size = m;
    this.kk = this.kx = this.ky = null;
    return this;
  }
  /** [x, y] or undefined */
  get(bc) {
    if (!this.numeric) return this.map.get(bc);
    const k = this._key(bc);
    if (k < 0) return undefined;
    let lo = 0, hi = this.size;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (this.keys[mid] < k) lo = mid + 1; else hi = mid; }
    return lo < this.size && this.keys[lo] === k ? [this.x[lo], this.y[lo]] : undefined;
  }
}

/** expr._read_positions: a lookup with get(barcode) -> [x, y] (full-res pixels) or undefined. */
export async function readPositions(entry, readers) {
  const out = new Positions();
  if (/\.parquet$/i.test(entry.path)) {
    if (!readers || !readers.parquet) throw new Error('tissue_positions.parquet needs a parquet reader (readers.parquet)');
    const pq = await readers.parquet(entry.source);
    const cols = [{ name: 'barcode', type: 'string' }, { name: 'pxl_col_in_fullres', type: 'float64' }, { name: 'pxl_row_in_fullres', type: 'float64' }];
    for await (const b of pq.batches(cols)) out.addBatch(b.data.barcode, b.data.pxl_col_in_fullres, b.data.pxl_row_in_fullres, b.n);
    return out.finish();
  }
  const rows = csvRows(await readText(entry.source));
  if (!rows.length) return out.finish();
  const first = rows[0];
  let ix, iy, start;
  if (first.length && first[0].toLowerCase() === 'barcode') {
    const cols = new Map(first.map((n, i) => [n, i]));
    ix = cols.get('pxl_col_in_fullres'); iy = cols.get('pxl_row_in_fullres'); start = 1;
  } else { ix = 5; iy = 4; start = 0; }
  for (let r = start; r < rows.length; r++) out.add(rows[r][0], pyFloatParse(rows[r][ix]), pyFloatParse(rows[r][iy]));
  return out.finish();
}
function pyFloatParse(s) {
  const t = s.trim();
  const v = Number(t);
  if (t === '' || v !== v && !/^[+-]?nan$/i.test(t)) {
    if (/^[+-]?inf(inity)?$/i.test(t)) return t.startsWith('-') ? -Infinity : Infinity;
    throw new Error(`could not convert string to float: '${s}'`);
  }
  return v;
}

// ---- one layer -------------------------------------------------------------------------------------------
/** expr.build_expr: one count layer -> ExprLayer (gene-major, float32). */
export async function buildVisiumLayer(layer, { readers, imageScale = 1.0, cropBox = null, flip = '', imageSize = null, scratch = null, budgetBytes, log = () => {} }) {
  const key = layer.key;
  const t0 = Date.now();
  const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
  const f = await readers.h5(layer.h5.source);
  const ds = async (p) => { const d = await f.get(p); if (!d) throw new Error(`${layer.h5.path}: no ${p}`); return d; };
  const shape = await (await ds('matrix/shape')).read();
  const G = Number(shape[0]), B = Number(shape[1]);
  const indptrRaw = await (await ds('matrix/indptr')).read();
  const indptr = indptrRaw instanceof Float64Array ? indptrRaw : Float64Array.from(indptrRaw, Number);
  const names0 = await (await ds('matrix/features/name')).read();
  const ftype = await (await ds('matrix/features/feature_type')).read();
  const newIdx = new Int32Array(G).fill(-1);
  const names = [];
  for (let g = 0; g < G; g++) if (ftype[g] === 'Gene Expression') { newIdx[g] = names.length; names.push(names0[g]); }
  const dIdx = await ds('matrix/indices'), dVal = await ds('matrix/data');
  const nnz = indptr[B];
  const BLOCK = 1 << 22;
  const budget = budgetBytes ?? DEFAULT_BUDGET;
  // The builder scatters straight into the final arrays when it knows the counts per gene and they fit the
  // budget: then one counting pass over `indices` pays. Over the budget (with a scratch store) it spills to
  // buckets anyway, so the counting pass (a full decompression of the int64 indices) is skipped.
  let counts = null;
  if (nnz * 8 <= budget || !scratch) {
    counts = new Float64Array(names.length);
    for (let a = 0; a < nnz; a += BLOCK) {
      const ix = await dIdx.read(a, Math.min(BLOCK, nnz - a));
      for (let k = 0; k < ix.length; k++) { const g = newIdx[ix[k]]; if (g >= 0) counts[g]++; }
    }
  }
  // barcode by barcode (CSC columns = rows of the layer, ascending) into the gene-major builder
  const bld = createCsrBuilder({ nMajor: names.length, nMinor: B, scratch, budgetBytes, majorCounts: counts, expectedNnz: nnz, name: `visium-${key}` });
  let b = 0;
  let gm = new Int32Array(0), val = new Float32Array(0);
  for (let a = 0; a < nnz;) {
    let b1 = b;   // whole barcodes per block
    while (b1 < B && indptr[b1 + 1] - a <= BLOCK) b1++;
    if (b1 === b) b1 = b + 1;
    const e = indptr[b1];
    const ix = await dIdx.read(a, e - a), vv = await dVal.read(a, e - a);
    if (gm.length < ix.length) { gm = new Int32Array(ix.length); val = new Float32Array(ix.length); }
    for (; b < b1; b++) {
      let n = 0;
      for (let k = indptr[b] - a, k1 = indptr[b + 1] - a; k < k1; k++) { const g = newIdx[ix[k]]; if (g >= 0) { gm[n] = g; val[n] = vv[k]; n++; } }
      await bld.add(b, gm, val, n);
    }
    a = e;
  }
  while (b < B) { await bld.add(b, gm, val, 0); b++; }
  const matrix = await bld.finish();
  log(`[expr] ${key}: ${names.length} genes x ${B} bins, nnz ${matrix.nnz}` + (matrix.inMemory ? '' : ' (spilled to scratch)') + ` (${secs()}s)`);
  const barcodes = await (await ds('matrix/barcodes')).read();
  if (f.close) await f.close();

  const pos = await readPositions(layer.positions, readers);
  const xy = new Float32Array(2 * B).fill(NaN);
  let miss = 0;
  for (let i = 0; i < B; i++) {
    const p = pos.get(barcodes[i]);
    if (!p) { miss++; continue; }
    xy[2 * i] = p[0] * imageScale; xy[2 * i + 1] = p[1] * imageScale;
  }
  if (miss) log(`[expr]   WARNING ${miss} barcodes have no position`);
  moveXy(xy, cropBox, flip, imageSize, log);

  let sf = {};
  if (layer.scalefactors) sf = JSON.parse(await readText(layer.scalefactors.source));
  let spotPx = Number(sf.spot_diameter_fullres || 0) * imageScale;
  if (!spotPx && layer.binSizeUm && sf.microns_per_pixel) spotPx = layer.binSizeUm / Number(sf.microns_per_pixel) * imageScale;
  const meta = {
    key, label: layer.label, nBins: B, nGenes: names.length,
    binSizeUm: layer.binSizeUm == null ? null : pyFloat(layer.binSizeUm), spotDiameterPx: pyFloat(spotPx),
    micronsPerPixel: sf.microns_per_pixel ? pyFloat(Number(sf.microns_per_pixel) / imageScale) : null,
    imageScale: pyFloat(imageScale),
  };
  const out = await makeLayer({ meta, xy, barcodes: Array.isArray(barcodes) ? barcodes : Array.from(barcodes, String), genes: names, matrix });
  log(`[expr] ${key}: written (${secs()}s)`);
  return out;
}

/**
 * prepare.py visium (expression part). imagePixelSizeUm: the pixel size the TIFF reader found (or null);
 * pixelSize: the user's --pixel-size (or null). Returns the layers and the manifest's pixelSizeUm.
 */
export async function prepareVisium({ tree, readers, bins = null, imageScale = 1.0, cropBox = null, flip = '', imageSize = null,
  imagePixelSizeUm = null, pixelSize = null, scratch = null, budgetBytes, log = () => {} }) {
  const found = findVisiumLayers(tree);
  let pixelSizeUm = pixelSize ?? null;
  if (pixelSizeUm == null && imagePixelSizeUm) pixelSizeUm = imagePixelSizeUm;
  const layers = [];
  for (const desc of selectVisiumLayers(found, bins, log)) {
    const layer = await buildVisiumLayer(desc, { readers, imageScale, cropBox, flip, imageSize, scratch, budgetBytes, log });
    layers.push(layer);
    const sr = num(layer.meta.micronsPerPixel);
    if (sr && pixelSize == null) {
      if (pixelSizeUm && Math.abs(pixelSizeUm - sr) / sr > 0.05) log(`[visium] pixel size: Space Ranger says ${sr.toFixed(4)} µm/px, the image file ${pixelSizeUm.toFixed(4)}; using Space Ranger's`);
      pixelSizeUm = sr;
    }
  }
  if (!found.length) log('[visium] WARNING: no count layers found under outs');
  const spots = layers.find((l) => l.meta.key === 'spots' && num(l.meta.spotDiameterPx));
  if (pixelSizeUm == null && spots) pixelSizeUm = 55.0 / num(spots.meta.spotDiameterPx);
  return { layers, pixelSizeUm, datasetKind: 'visium' };
}
