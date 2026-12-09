// MERSCOPE (Vizgen) region folder -> mosaic stains (or a density background) + a cells expression layer +
// the molecules layer, as prepare.py merscope + merscope.py + flatfiles.py (reference/soda-main).
//
//   const plan = await planMerscope({ tree, readers, z, cellsDir, images, noCells, noTranscripts, backgroundUm,
//                                     openImage, scratch, log })
//     plan.pixelSizeUm, plan.frame (2x3), plan.z, plan.image:
//       { kind: 'mosaic', inputs: [ByteSource], names: [...] }   -> src/tiff openImage(inputs, { names }) -> tiler
//       { kind: 'density', source: ImageSource (uint8), background, color: '#b4b4b4' }   -> tiler
//   const r = await finishMerscope(plan, { width, height })      after the image size is known
//     r.layers = [ExprLayer 'cells'], r.molecules = MoleculeWriter (not finished: exportExpr finishes it),
//     r.moleculesMeta, r.manifest = { pixelSizeUm, frame, image: { background? }, channel0Color? }
//
// readers (docs/contracts/layer.md): readers.csv(source) for .csv / .csv.gz tables, readers.parquet(source)
// for .parquet copies. Outlines (cell_boundaries*) are found (findBoundaries) but drawn by the shapes hook.

import { createCsrBuilder } from '../expr/csr.js';
import { FileProblem } from '../input/errors.js';
import { buildCellLayer } from '../expr/layer.js';
import { MoleculeWriter } from '../expr/molecules.js';
import { F, cmpCodepoint, median, percentileSorted } from '../expr/num.js';
import { pyFloat } from '../expr/pyjson.js';

export const PLATFORM = 'merscope';
const MOSAIC = /^mosaic_(.+)_z(\d+)\.tiff?$/i;
export const TRANSFORM = 'micron_to_mosaic_pixel_transform.csv';
const STAIN_ORDER = ['dapi', 'polyt'];
export const BACKGROUND_UM = 1.0;
export const BACKGROUND_MAX_PX = 250e6;

export const isControl = (name) => String(name).trim().toLowerCase().startsWith('blank');

// ---------------------------------------------------------------- file tree helpers (flatfiles.find_table)
function treeIndex(tree) {
  const files = new Map(), dirs = new Map();   // dir -> { files: [names], dirs: [names] }
  const ensure = (d) => { if (!dirs.has(d)) dirs.set(d, { files: [], dirs: [] }); return dirs.get(d); };
  ensure('');
  for (const e of tree) {
    const p = e.path.replace(/\\/g, '/');
    files.set(p, e);
    const parts = p.split('/');
    for (let i = 0; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const node = ensure(parent);
      if (i === parts.length - 1) node.files.push(parts[i]);
      else { const d = parts[i]; if (!node.dirs.includes(d)) node.dirs.push(d); ensure(parts.slice(0, i + 1).join('/')); }
    }
  }
  return { files, dirs };
}
const join = (a, b) => (a ? `${a}/${b}` : b);
const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const lowerCmp = (a, b) => cmpCodepoint(a.toLowerCase(), b.toLowerCase());

/** flatfiles.find_table: first <pattern>.parquet|.csv.gz|.csv under `folder`, breadth-first to `depth`. */
export function findTable(T, folder, pattern, depth = 2, skipDirs = []) {
  const rx = new RegExp(`(?:${pattern})\\.(?:parquet|csv\\.gz|csv)$`, 'i');
  let level = [folder];
  for (let k = 0; k <= depth; k++) {
    const nxt = [];
    for (const d of level) {
      const node = T.dirs.get(d);
      if (!node) continue;
      const entries = [...node.files.map((n) => [n, false]), ...node.dirs.map((n) => [n, true])].sort((a, b) => lowerCmp(a[0], b[0]));
      const hits = entries.filter(([n, isDir]) => !isDir && rx.test(n)).map(([n]) => n);
      if (hits.length) {
        const rank = (n) => { const s = n.slice(n.lastIndexOf('.')).toLowerCase(); return s === '.parquet' ? 0 : s === '.gz' ? 1 : s === '.csv' ? 2 : 3; };
        hits.sort((a, b) => rank(a) - rank(b) || lowerCmp(a, b));
        return join(d, hits[0]);
      }
      for (const [n, isDir] of entries) if (isDir && !skipDirs.includes(n.toLowerCase())) nxt.push(join(d, n));
    }
    level = nxt;
  }
  return null;
}

/** merscope.find_inputs */
export function findInputs(tree, cellsDir = null) {
  const T = treeIndex(tree);
  const skip = ['images', 'result_tiles', 'cell_boundaries'];
  const cd = cellsDir || '';
  const depth = cellsDir ? 0 : 2;
  const inp = {
    transcripts: findTable(T, '', 'detected_transcripts', 1, skip),
    matrix: findTable(T, cd, 'cell_by_gene', depth, skip),
    cells: findTable(T, cd, 'cell_metadata', depth, skip),
  };
  if (inp.matrix && inp.cells && parentOf(inp.matrix) !== parentOf(inp.cells)) {
    const same = findTable(T, parentOf(inp.matrix), 'cell_metadata', 0);
    if (same) inp.cells = same;
  }
  const mosaics = new Map();
  const idir = ['images', ''].find((d) => T.dirs.has(d) && T.dirs.get(d).files.some((n) => MOSAIC.test(n)));
  if (idir !== undefined) {
    for (const n of [...T.dirs.get(idir).files].sort(lowerCmp)) {
      const m = MOSAIC.exec(n);
      if (!m) continue;
      const z = parseInt(m[2], 10);
      if (!mosaics.has(z)) mosaics.set(z, new Map());
      mosaics.get(z).set(m[1], join(idir, n));
    }
  }
  inp.mosaics = mosaics;
  const tdir = idir !== undefined ? idir : 'images';
  inp.transform = T.files.has(join(tdir, TRANSFORM)) ? join(tdir, TRANSFORM) : null;
  inp.imageManifest = T.files.has(join(tdir, 'manifest.json')) ? join(tdir, 'manifest.json') : null;
  inp.T = T;
  return inp;
}

// ---------------------------------------------------------------- tables (flatfiles.header / pick / read_*)
/** flatfiles.header normalisation: empty names -> _c<i>, repeats -> <name>_<i>. */
export function normHeader(raw) {
  const out = [], seen = new Set();
  raw.forEach((n0, i) => {
    let n = String(n0).trim();
    if (!n) n = `_c${i}`;
    if (seen.has(n)) n = `${n}_${i}`;
    seen.add(n); out.push(n);
  });
  return out;
}
export function pick(names, ...cands) {
  const low = new Map();
  for (const n of names) low.set(n.toLowerCase(), n);   // later names win, as the Python dict comprehension
  for (const c of cands) if (low.has(c.toLowerCase())) return low.get(c.toLowerCase());
  return null;
}
export const isIndexColumn = (name) => /^(_c\d+|unnamed: ?\d+(_\d+)?|index|__index_level_\d+__)$/i.test(name.trim());

async function openTable(entry, readers) {
  const parquet = /\.parquet$/i.test(entry.path);
  const r = parquet ? await readers.parquet(entry.source) : await readers.csv(entry.source);
  const raw = parquet ? await r.columns() : r.header;
  return { r, names: normHeader(raw), parquet };
}
async function* tableBatches(t, cols) {   // cols: [{ name, type }] by normalised name
  const spec = cols.map((c) => ({ ...c, index: t.names.indexOf(c.name) }));
  for await (const b of t.r.batches(spec)) yield b;
}

/** merscope.read_cell_table */
async function readCellTable(entry, readers) {
  const t = await openTable(entry, readers);
  const idc = pick(t.names, 'EntityID', 'cell', 'cell_id') || t.names[0];
  const cols = {};
  for (const k of ['center_x', 'center_y', 'min_x', 'max_x', 'min_y', 'max_y', 'volume']) cols[k] = pick(t.names, k);
  if (!(cols.center_x && cols.center_y)) throw new FileProblem(`${baseOf(entry.path)} has no center_x and center_y columns, so the cells cannot be placed. Use the cell_metadata.csv that MERSCOPE made.`);
  const floats = Object.values(cols).filter(Boolean);
  const parts = Object.fromEntries(floats.map((c) => [c, []]));
  const ids = [];
  for await (const b of tableBatches(t, [...floats.map((name) => ({ name, type: 'float64' })), { name: idc, type: 'string' }])) {
    for (const c of floats) parts[c].push(b.data[c]);
    for (let i = 0; i < b.n; i++) ids.push(String(b.data[idc][i]).trim());
  }
  const cat = (arrs) => { let n = 0; for (const a of arrs) n += a.length; const o = new Float64Array(n); let k = 0; for (const a of arrs) { o.set(a, k); k += a.length; } return o; };
  const out = { id: ids };
  for (const [k, v] of Object.entries(cols)) if (v) out[k] = cat(parts[v]);
  return out;
}

/** merscope.cell_diameter_um: median sqrt(bbox w x h) of the cells with a positive finite value. */
export function cellDiameterUm(tab) {
  if (['min_x', 'max_x', 'min_y', 'max_y'].every((k) => k in tab)) {
    const d = [];
    for (let i = 0; i < tab.min_x.length; i++) {
      const w = tab.max_x[i] - tab.min_x[i], h = tab.max_y[i] - tab.min_y[i];
      const v = Math.sqrt((w < 0 ? 0 : w) * (h < 0 ? 0 : h));   // np.clip(w, 0, None): NaN stays NaN
      if (Number.isFinite(v) && v > 0) d.push(v);
    }
    if (d.length) return median(Float64Array.from(d));
  }
  return null;
}

const FLT_MAX = 3.4028234663852886e38;
/** merscope.read_cells: centroids (µm) in count-matrix order + the gene-major matrix (Blank-* dropped). */
export async function readCells(inp, entries, readers, { scratch = null, budgetBytes, log = () => {} } = {}) {
  if (!inp.matrix || !inp.cells) {
    const missing = [...(inp.matrix ? [] : ['cell_by_gene.csv']), ...(inp.cells ? [] : ['cell_metadata.csv'])];
    log(`[merscope] no cells layer: ${missing.join(' and ')} not found`);
    return null;
  }
  const t = await openTable(entries.get(inp.matrix), readers);
  const idc = pick(t.names, 'cell', 'EntityID', 'cell_id') || t.names[0];
  const feats = t.names.filter((n) => n !== idc && !isIndexColumn(n));
  const keepCol = feats.map((g) => !isControl(g));
  const geneOf = new Int32Array(feats.length).fill(-1);
  const genes = [];
  feats.forEach((g, j) => { if (keepCol[j]) { geneOf[j] = genes.length; genes.push(g); } });
  const bld = createCsrBuilder({ nMajor: genes.length, nMinor: 0, scratch, budgetBytes, name: 'merscope-cells' });
  const bc = [];
  let row = 0;
  const gm = new Int32Array(genes.length), val = new Float32Array(genes.length);
  for await (const b of tableBatches(t, [{ name: idc, type: 'string' }, ...feats.map((name) => ({ name, type: 'float32' }))])) {
    const cols = feats.map((f) => b.data[f]);
    for (let i = 0; i < b.n; i++) {
      bc.push(String(b.data[idc][i]).trim());
      let n = 0;
      for (let j = 0; j < feats.length; j++) {
        if (geneOf[j] < 0) continue;
        let v = F(cols[j][i]);
        if (v !== v) v = 0; else if (v === Infinity) v = FLT_MAX; else if (v === -Infinity) v = -FLT_MAX;   // np.nan_to_num
        if (v !== 0) { gm[n] = geneOf[j]; val[n] = v; n++; }
      }
      await bld.add(row++, gm, val, n);
    }
  }
  bld.nMinor = row;
  const matrix = await bld.finish();
  const tab = await readCellTable(entries.get(inp.cells), readers);
  const rowOf = new Map();
  tab.id.forEach((c, i) => rowOf.set(c, i));
  const xy = new Float64Array(2 * bc.length).fill(NaN);
  let matched = 0;
  bc.forEach((b, i) => { const h = rowOf.get(b); if (h !== undefined) { xy[2 * i] = tab.center_x[h]; xy[2 * i + 1] = tab.center_y[h]; matched++; } });
  const diam = cellDiameterUm(tab);
  log(`[merscope] cells: ${bc.length} in ${baseOf(inp.matrix)}, ${tab.id.length} in ${baseOf(inp.cells)}, ${matched} matched; ${genes.length} genes (${feats.length - genes.length} Blank barcodes left out), nnz ${matrix.nnz}`);
  if (bc.length - matched) log(`[merscope]   WARNING ${bc.length - matched} cells in ${baseOf(inp.matrix)} are missing from ${baseOf(inp.cells)}, so they are left off the map: check ${baseOf(inp.cells)} is complete`);
  return { matrix, genes, xyUm: xy, barcodes: bc, nCellsTable: tab.id.length, diameterUm: diam };
}

// ---------------------------------------------------------------- frame + transform
export function readTransform(text) {
  const rows = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.trim().split(/[\s,]+/).filter(Boolean).map(Number));
  if (rows.length !== 3 || rows.some((r) => r.length !== 3)) throw new Error(`[merscope] ${TRANSFORM}: expected a 3 x 3 matrix`);
  return rows;
}
export class Frame {
  constructor(A) { this.A = [A[0].slice(0, 3).map(Number), A[1].slice(0, 3).map(Number)]; }
  toPx(x, y) { const a = this.A; return [a[0][0] * x + a[0][1] * y + a[0][2], a[1][0] * x + a[1][1] * y + a[1][2]]; }
  affine() { return this.A.map((r) => r.map((v) => pyFloat(v))); }
}

// ---------------------------------------------------------------- transcripts (flatfiles.scan_transcripts / write_molecules)
async function txColumns(entry, readers) {
  const t = await openTable(entry, readers);
  const g = pick(t.names, 'gene'), x = pick(t.names, 'global_x'), y = pick(t.names, 'global_y');
  if (!(g && x && y)) throw new Error(`[merscope] ${baseOf(entry.path)}: needs gene, global_x and global_y columns (found ${t.names})`);
  return { t, g, x, y };
}

/** Pass 1: every feature name with its row count, and the extent. */
export async function scanTranscripts(entry, readers, log = () => {}) {
  const { t, g, x, y } = await txColumns(entry, readers);
  const counts = new Map();
  let n = 0;
  const lim = [Infinity, -Infinity, Infinity, -Infinity];
  for await (const b of tableBatches(t, [{ name: x, type: 'float64' }, { name: y, type: 'float64' }, { name: g, type: 'string' }])) {
    const gs = b.data[g], xs = b.data[x], ys = b.data[y];
    for (let i = 0; i < b.n; i++) { const k = gs[i] ?? ''; counts.set(k, (counts.get(k) || 0) + 1); }
    if (b.n) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < b.n; i++) {
        const xv = xs[i], yv = ys[i];
        if (xv < x0) x0 = xv; if (xv > x1) x1 = xv; if (yv < y0) y0 = yv; if (yv > y1) y1 = yv;
      }
      lim[0] = Math.min(lim[0], x0); lim[1] = Math.max(lim[1], x1); lim[2] = Math.min(lim[2], y0); lim[3] = Math.max(lim[3], y1);
    }
    n += b.n;
  }
  log(`[merscope] transcripts, pass 1: ${n} rows, ${counts.size} features`);
  return { names: [...counts.keys()].sort(cmpCodepoint), counts, n, xlim: lim.slice(0, 2), ylim: lim.slice(2) };
}

/** Pass 2: stream the transcripts into a MoleculeWriter (+ density counts). */
export async function streamMolecules(entry, readers, names, keep, frame, imageSize, pixelSizeUm, { density = null, scratch = null, budgetBytes, log = () => {} } = {}) {
  const { t, g, x, y } = await txColumns(entry, readers);
  const index = new Map(names.map((n, i) => [n, i]));
  const w = new MoleculeWriter(names, imageSize, pixelSizeUm, { keep, scratch, budgetBytes, log });
  const um = pixelSizeUm;
  let n = 0;
  for await (const b of tableBatches(t, [{ name: x, type: 'float64' }, { name: y, type: 'float64' }, { name: g, type: 'string' }])) {
    const gs = b.data[g], xs = b.data[x], ys = b.data[y];
    const gid = new Int32Array(b.n), xu = new Float64Array(b.n), yu = new Float64Array(b.n);
    let k = 0;
    for (let i = 0; i < b.n; i++) {
      const [px, py] = frame.toPx(xs[i], ys[i]);
      if (!(Number.isFinite(px) && Number.isFinite(py))) continue;
      const gi = index.has(gs[i]) ? index.get(gs[i]) : -1;
      gid[k] = gi; xu[k] = px * um; yu[k] = py * um; k++;
      if (density && gi >= 0 && keep[gi]) density.add(px, py);
    }
    await w.add(gid, xu, yu, k);
    n += b.n;
  }
  w.rowsRead = n;
  return w;
}

// ---------------------------------------------------------------- density background (flatfiles.Density / background_grid)
export function backgroundGrid(xlim, ylim, unitsPerUm, marginUm = 10.0, bgUm = BACKGROUND_UM) {
  const wUm = (xlim[1] - xlim[0]) / unitsPerUm + 2 * marginUm;
  const hUm = (ylim[1] - ylim[0]) / unitsPerUm + 2 * marginUm;
  if (!(Number.isFinite(wUm) && Number.isFinite(hUm)) || wUm <= 0 || hUm <= 0) throw new Error('no finite coordinates to build a background from');
  while ((wUm / bgUm) * (hUm / bgUm) > BACKGROUND_MAX_PX) bgUm *= 2;
  const width = Math.ceil(wUm / bgUm), height = Math.ceil(hUm / bgUm);
  return [Math.max(width, 2), Math.max(height, 2), bgUm, xlim[0] - marginUm * unitsPerUm, ylim[0] - marginUm * unitsPerUm];
}

export class Density {
  constructor(width, height) { this.W = width; this.H = height; this.a = new Uint32Array(width * height); this.n = 0; }
  add(x, y) {
    const ix = Math.floor(x), iy = Math.floor(y);
    if (ix >= 0 && ix < this.W && iy >= 0 && iy < this.H) { this.a[iy * this.W + ix]++; this.n++; }
  }
  /** uint8 (H, W): scipy.ndimage.gaussian_filter (float32, reflect, truncate 4), 255 = p99.9 of the non-empty pixels. */
  image(sigma) {
    const { W, H } = this;
    const d = new Float32Array(W * H);
    for (let i = 0; i < d.length; i++) d[i] = this.a[i];
    gaussian2d(d, W, H, sigma);
    let nz = 0;
    for (let i = 0; i < d.length; i++) if (d[i] > 0) nz++;
    const v = new Float32Array(nz);
    for (let i = 0, k = 0; i < d.length; i++) if (d[i] > 0) v[k++] = d[i];
    v.sort();
    const top = nz ? percentileF32(v, 99.9) : 1.0;
    const s = F(255.0 / Math.max(top, 1e-12));
    const out = new Uint8Array(W * H);
    for (let i = 0; i < d.length; i++) { let x = F(d[i] * s); x = x < 0 ? 0 : x > 255 ? 255 : x; out[i] = x; }
    return out;
  }
}

/** np.percentile(float32 array, python float q): numpy's _lerp with a weak Python-float gamma, in float32. */
function percentileF32(sorted, q) {
  const n = sorted.length;
  const virt = (n - 1) * (q / 100);
  if (virt >= n - 1) return sorted[n - 1];
  const prev = Math.floor(virt), g = virt - prev;
  const a = sorted[prev], b = sorted[prev + 1];
  const diff = F(b - a);
  return g >= 0.5 ? F(b - F(diff * F(1 - g))) : F(a + F(diff * F(g)));
}

function gaussKernel(sigma, truncate = 4.0) {
  const radius = Math.trunc(truncate * sigma + 0.5);
  const s2 = sigma * sigma;
  const phi = new Float64Array(2 * radius + 1);
  for (let i = -radius; i <= radius; i++) phi[i + radius] = Math.exp((-0.5 / s2) * (i * i));
  // phi_x.sum(): numpy pairwise sum in float64 (n < 8: sequential; else 8 accumulators)
  const n = phi.length;
  let sum;
  if (n < 8) { sum = -0; for (const v of phi) sum += v; }
  else {
    const r = Array.from(phi.subarray(0, 8));
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j] += phi[i + j];
    sum = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
    for (; i < n; i++) sum += phi[i];
  }
  sum = 0 + sum;
  for (let i = 0; i < n; i++) phi[i] /= sum;
  return { w: phi, radius };
}

/** scipy.ndimage.gaussian_filter on a float32 (H, W) image, mode 'reflect': axis 0, then axis 1, in place. */
export function gaussian2d(d, W, H, sigma) {
  const { w, radius: r } = gaussKernel(sigma);
  const line = (len) => new Float64Array(len + 2 * r);
  const reflect = (buf, len) => { for (let k = 1; k <= r; k++) { buf[r - k] = buf[r + reflIdx(-k, len)]; buf[r + len - 1 + k] = buf[r + reflIdx(len - 1 + k, len)]; } };
  const conv = (buf, len, put) => {
    for (let i = 0; i < len; i++) {
      const c = r + i;
      let acc = buf[c] * w[r];
      for (let j = -r; j < 0; j++) acc += (buf[c + j] + buf[c - j]) * w[r + j];
      put(i, acc);
    }
  };
  let buf = line(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) buf[r + y] = d[y * W + x];
    reflect(buf, H);
    conv(buf, H, (y, v) => { d[y * W + x] = v; });
  }
  buf = line(W);
  for (let y = 0; y < H; y++) {
    const o = y * W;
    for (let x = 0; x < W; x++) buf[r + x] = d[o + x];
    reflect(buf, W);
    conv(buf, W, (x, v) => { d[o + x] = v; });
  }
}
function reflIdx(i, len) {   // 'reflect' (d c b a | a b c d | d c b a), any distance
  if (len === 1) return 0;
  const p = 2 * len;
  let k = ((i % p) + p) % p;
  return k < len ? k : p - 1 - k;
}

/** An in-memory 1-channel uint8 ImageSource (SPEC.md) over a density image. */
export function arraySource(name, data, width, height, pixelSizeUm) {
  return {
    kind: 'merscope', width, height, nchannels: 1, names: [name], dtype: 'uint8', isRgb: false, pixelSizeUm,
    async readBand(c, y0, y1) { return data.subarray(y0 * width, y1 * width); },
    release() {}, async close() {}, describe() { return { layout: 'memory', note: 'density background' }; },
  };
}

// ---------------------------------------------------------------- plan / finish (merscope.plan / Plan.finish)
export async function planMerscope({ tree, readers, z = null, cellsDir = null, images = 'auto', noCells = false, noTranscripts = false,
  backgroundUm = null, pixelSize = null, openImage = null, scratch = null, budgetBytes, log = () => {} }) {
  const inp = findInputs(tree, cellsDir);
  const entries = new Map(tree.map((e) => [e.path.replace(/\\/g, '/'), e]));
  const P = { inp, entries, readers, scratch, budgetBytes, log, z: null, noTranscripts, scan: null, writer: null, background: null };
  for (const [k, what] of [['transcripts', 'detected_transcripts'], ['matrix', 'cell_by_gene'], ['cells', 'cell_metadata'], ['transform', TRANSFORM]])
    log(`[merscope] ${what}: ${inp[k] || 'not found'}`);
  P.cells = noCells ? null : await readCells(inp, entries, readers, { scratch, budgetBytes, log });
  const mos = inp.mosaics;
  if (images !== 'none' && mos.size && !inp.transform) log(`[merscope] WARNING mosaic images found but no ${TRANSFORM}: the images cannot be placed and are left out`);
  if (images !== 'none' && mos.size && inp.transform) {
    const zs = [...mos.keys()].sort((a, b) => a - b);
    let zz = z;
    if (zz == null) zz = zs[Math.floor(zs.length / 2)];
    else if (!mos.has(zz)) throw new FileProblem(`There is no stain image for z plane ${zz}. The planes here are ${zs.join(', ')}: pick one of those.`);
    const stains = mos.get(zz);
    const rank = (s) => (STAIN_ORDER.includes(s.toLowerCase()) ? STAIN_ORDER.indexOf(s.toLowerCase()) : STAIN_ORDER.length);
    const order = [...stains.keys()].sort((a, b) => rank(a) - rank(b) || cmpCodepoint(a.toLowerCase(), b.toLowerCase()));
    const tEntry = entries.get(inp.transform);
    const A = readTransform(new TextDecoder().decode(await tEntry.source.read(0, tEntry.size)));
    if (Math.abs(A[0][1]) > 1e-9 || Math.abs(A[1][0]) > 1e-9 || A[0][0] <= 0 || A[1][1] <= 0) log('[merscope] WARNING the transform is not a plain scale + shift: positions use it as given');
    const um = 1.0 / Math.sqrt(Math.abs(A[0][0] * A[1][1] - A[0][1] * A[1][0]));
    if (pixelSize && Math.abs(pixelSize - um) / um > 0.01) log(`[merscope] --pixel-size ${pixelSize} ignored: the transform file says ${um.toFixed(4)} µm per pixel`);
    P.frame = new Frame(A); P.pixelSizeUm = um; P.z = zz;
    P.image = { kind: 'mosaic', names: order, inputs: order.map((s) => entries.get(stains.get(s)).source) };
    if (openImage) {
      const src = await openImage(P.image.inputs, { names: order });
      P.image.source = src; P.width = src.width; P.height = src.height;
      log(`[merscope] image: z-plane ${zz} of [${zs}] (${order.join(', ')}), ${src.width} x ${src.height} px, ${um.toFixed(4)} µm per pixel from ${TRANSFORM}`);
    }
    return P;
  }
  // no images: a neutral background from the transcripts (else the cells)
  const lims = [];
  if (inp.transcripts && !noTranscripts) {
    P.scan = await scanTranscripts(entries.get(inp.transcripts), readers, log);
    if (P.scan.n) lims.push([P.scan.xlim, P.scan.ylim]);
  }
  if (P.cells) {
    const xy = P.cells.xyUm;
    let any = false, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < xy.length; i += 2) {
      const x = xy[i], y = xy[i + 1];
      if (Number.isFinite(x) || Number.isFinite(y)) any = true;
      if (x === x) { if (x < x0) x0 = x; if (x > x1) x1 = x; }
      if (y === y) { if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (any) lims.push([[x0, x1], [y0, y1]]);
  }
  if (!lims.length) throw new Error('[merscope] nothing to import: no mosaic images, no transcripts and no cell positions');
  const xl = [Math.min(...lims.map((l) => l[0][0])), Math.max(...lims.map((l) => l[0][1]))];
  const yl = [Math.min(...lims.map((l) => l[1][0])), Math.max(...lims.map((l) => l[1][1]))];
  const [W, H, bgUm, x0, y0] = backgroundGrid(xl, yl, 1.0, 10.0, backgroundUm || BACKGROUND_UM);
  P.frame = new Frame([[1.0 / bgUm, 0.0, -x0 / bgUm], [0.0, 1.0 / bgUm, -y0 / bgUm]]);
  P.pixelSizeUm = bgUm;
  P.width = W; P.height = H;
  const dens = new Density(W, H);
  let label, sigma;
  if (inp.transcripts && !noTranscripts) {
    P.writer = await streamTx(P, [W, H], bgUm, dens);
    label = 'Transcript density (no image)'; sigma = 1.5 / bgUm; P.background = 'transcript density';
  } else {
    const xy = P.cells.xyUm;
    for (let i = 0; i < xy.length; i += 2) { const [px, py] = P.frame.toPx(xy[i], xy[i + 1]); if (px === px && py === py) dens.add(px, py); }
    label = 'Cell density (no image)'; sigma = 5.0 / bgUm; P.background = 'cell density';
  }
  log(`[merscope] no images${images === 'none' ? ' used (--images none)' : ' found'}: background = ${P.background} at ${bgUm} µm per pixel, ${W} x ${H} px (${dens.n} points)`);
  const img = dens.image(sigma);
  dens.a = null;
  P.image = { kind: 'density', source: arraySource(label, img, W, H, bgUm), data: img, names: [label], background: P.background, color: '#b4b4b4' };
  return P;
}

async function streamTx(P, size, um, density = null) {
  const names = P.scan ? P.scan.names : (P.scan = await scanTranscripts(P.entries.get(P.inp.transcripts), P.readers, P.log)).names;
  const keep = names.map((n) => !!n && !isControl(n));
  P.log(`[merscope] transcripts from ${baseOf(P.inp.transcripts)}: ${keep.filter(Boolean).length} genes, ${keep.filter((k) => !k).length} Blank barcodes left out`);
  return streamMolecules(P.entries.get(P.inp.transcripts), P.readers, names, keep, P.frame, size, um, { density, scratch: P.scratch, budgetBytes: P.budgetBytes, log: P.log });
}

/** merscope.Plan.finish: the cells layer and the molecules writer, once the image size is known. */
export async function finishMerscope(P, { width = P.width, height = P.height, noOutlines = false } = {}) {
  const um = P.pixelSizeUm;
  const manifest = { pixelSizeUm: pyFloat(um), frame: { from: 'global_x, global_y (µm)', affine: P.frame.affine() } };
  if (P.z != null) manifest.frame.zPlane = P.z;
  if (P.background) manifest.background = P.background;    // -> manifest.image.background, channel 0 color '#b4b4b4'
  const layers = [];
  if (P.cells) {
    const c = P.cells, n = c.barcodes.length;
    const xyUm = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) { const [px, py] = P.frame.toPx(c.xyUm[2 * i], c.xyUm[2 * i + 1]); xyUm[2 * i] = px * um; xyUm[2 * i + 1] = py * um; }
    const layer = await buildCellLayer({ xyUm, pixelSizeUm: um, matrix: c.matrix, genes: c.genes, key: 'cells', label: 'Cells',
      cellDiameterUm: c.diameterUm, extra: { platform: PLATFORM }, barcodes: c.barcodes, log: P.log });
    if (!noOutlines) {                       // cellshapes.merscope_sets (src/expr/shapes); export needs hooks.shapes
      const { merscopeSets, attachShapes } = await import('../expr/shapes/index.js');
      const sets = await merscopeSets({ tree: P.entries, inp: P.inp, frame: P.frame, z: P.z, log: P.log });
      attachShapes(layer, sets, um, { log: P.log });
    }
    layers.push(layer);
  }
  let molecules = null, moleculesMeta = null;
  if (!P.noTranscripts) {
    if (!P.writer && P.inp.transcripts) P.writer = await streamTx(P, [width, height], um);
    if (P.writer) {
      molecules = P.writer;
      moleculesMeta = { platform: PLATFORM, source: 'detected_transcripts', read: P.writer.rowsRead };
    } else P.log('[merscope] no molecules layer: detected_transcripts.csv not found');
  }
  return { layers, molecules, moleculesMeta, manifest, datasetKind: 'merscope' };
}

/** cellshapes.merscope_find: the boundary files the shapes hook will read (cell_boundaries*.parquet / hdf5). */
export function findBoundaries(inp) {
  const files = [...inp.T.files.keys()];
  const pq = files.filter((p) => /(^|\/)(cell_boundaries\.parquet|[^/]*micron_space\.parquet)$/i.test(p));
  const h5 = files.filter((p) => /(^|\/)cell_boundaries\/feature_data_[^/]*\.hdf5$/i.test(p));
  return { parquet: pq, hdf5: h5 };
}
