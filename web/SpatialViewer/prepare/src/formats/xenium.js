// Xenium Onboard Analysis output folder -> stains (or a density background) + a cells expression layer +
// cell / nucleus outlines + the molecules layer, as prepare.py xenium + xenium.py (reference/soda-main).
//
//   const P = await planXenium({ tree, src, noCells, noTranscripts, qvMin, backgroundUm, pixelSize, geojson,
//                                openImage, scratch, budgetBytes, log })
//     tree = a src/input Tree (openInputs); src = the folder (or a lone *transcripts.zarr.zip) inside it
//     P.pixelSizeUm, P.width, P.height, P.overlays [{ key, label, file, path, source }] (Custom_annotation.geojson),
//     P.image:
//       { kind: 'stains', names, inputs: [ByteSource], source: ImageSource }       morphology_focus/*.ome.tif
//                                                  (Xenium Onboard Analysis 1.x: morphology_focus.ome.tif, else morphology_mip.ome.tif)
//       { kind: 'density', source: ImageSource (uint8), data, names, background, color: '#b4b4b4' }
//   const r = await finishXenium(P, { width, height, noOutlines, tolUm })   after the image size is known
//     r.layers = [ExprLayer 'cells'] (with meta.shapes when outlines were found: pass
//     hooks.shapes = makeShapesHook(log) to exportExpr), r.molecules = MoleculeWriter (unfinished),
//     r.moleculesMeta, r.manifest = { pixelSizeUm, frame?, background? }, r.datasetKind = 'xenium'
//
// Reads (each optional): experiment.xenium, morphology_focus/*.ome.tif | morphology_focus.ome.tif (1.x), cells.parquet | cells.csv.gz,
// cell_feature_matrix.h5 | cell_feature_matrix/ (MEX), transcripts.parquet (row group by row group) |
// transcripts.zarr.zip | transcripts.zarr (grid chunk by grid chunk), cell / nucleus_boundaries.parquet |
// .csv.gz | cells.zarr.zip (src/expr/shapes), Custom_annotation.geojson (an overlay, copied as is).

import { openH5, openMex, openParquet, openZarr, decodeText } from '../input/index.js';
import { createCsrBuilder } from '../expr/csr.js';
import { FileProblem } from '../input/errors.js';
import { buildCellLayer } from '../expr/layer.js';
import { MoleculeWriter } from '../expr/molecules.js';
import { cmpCodepoint, median, rint } from '../expr/num.js';
import { pyFloat, pyLoads } from '../expr/pyjson.js';
import { Density, arraySource, BACKGROUND_MAX_PX } from './merscope.js';
import { xeniumSets } from '../expr/shapes/platforms.js';
import { attachShapes } from '../expr/shapes/write.js';
import { csvHeaderRaw, csvColumns, asStr } from '../expr/shapes/io.js';
import { fileOf } from '../expr/shapes/platforms.js';
import { TiffFile, Page } from '../tiff/parse.js';
import { openImage as tiffOpenImage } from '../tiff/index.js';

export const PLATFORM = 'xenium';
export const QV_MIN = 20.0;
export const CONTROL_PREFIXES = ['negcontrolprobe', 'negcontrolcodeword', 'blank', 'unassignedcodeword',
  'deprecatedcodeword', 'intergenic', 'antisense', 'genomiccontrol'];
const GENE_FEATURE_TYPES = ['gene expression'];
export const DEFAULT_PIXEL_SIZE_UM = 0.2125;
/** Xenium Onboard Analysis 1.x kept the DAPI image in one file instead of morphology_focus/: the in-focus one first. */
export const ONE_FILE_STAINS = ['morphology_focus.ome.tif', 'morphology_mip.ome.tif'];
export const BACKGROUND_UM = 1.0;
const MARGIN_UM = 10.0;
export const ROOT_NAMES = new Set(['experiment.xenium', 'morphology_focus', 'transcripts.parquet', 'transcripts.zarr.zip', 'transcripts.zarr',
  'cells.parquet', 'cells.csv.gz', 'cell_feature_matrix.h5', 'cell_feature_matrix', 'cells.zarr.zip']);

export const isControl = (name) => { const s = String(name).trim().toLowerCase(); return CONTROL_PREFIXES.some((p) => s.startsWith(p)); };
export const isRoot = (names) => [...names].some((n) => ROOT_NAMES.has(n));
export const isTranscriptsStore = (name) => String(name).toLowerCase().endsWith('transcripts.zarr.zip');

const join = (a, b) => (a ? `${a.replace(/\/+$/, '')}/${b}` : b);
const baseOf = (p) => String(p).slice(String(p).lastIndexOf('/') + 1);

// ---------------------------------------------------------------- the tree (src/input Tree)
function names(tree, dir) {
  try {
    const c = tree.children(dir);
    return new Set([...c.dirs, ...c.files.map((f) => f.name)]);
  } catch (_) { return new Set(); }
}
const isDir = (tree, p) => { try { const c = tree.children(p); return !!(c && (c.dirs.length || c.files.length)); } catch (_) { return false; } };
const exists = (tree, p) => tree.has(p) || isDir(tree, p);
const first = (tree, folder, ...ns) => { for (const n of ns) { const p = join(folder, n); if (exists(tree, p)) return p; } return null; };

/** xenium.resolve_folder: the folder itself, or its data/ folder (an archive's <name>/data/ layout). */
export function resolveFolder(tree, src) {
  const here = names(tree, src);
  if (!here.size) return src;
  if (!here.has('morphology_focus') && isDir(tree, join(src, 'data/morphology_focus'))) return join(src, 'data');
  if (!isRoot(here) && isDir(tree, join(src, 'data')) && isRoot(names(tree, join(src, 'data')))) return join(src, 'data');
  return src;
}

/** xenium.find_inputs: tree paths (null when missing). */
export function findInputs(tree, folder) {
  const mtxDir = join(folder, 'cell_feature_matrix');
  const hasMtx = isDir(tree, mtxDir) && first(tree, mtxDir, 'matrix.mtx.gz', 'matrix.mtx') !== null;
  return {
    experiment: first(tree, folder, 'experiment.xenium'),
    cells: first(tree, folder, 'cells.parquet', 'cells.csv.gz', 'cells.csv'),
    matrixH5: first(tree, folder, 'cell_feature_matrix.h5'),
    matrixMtx: hasMtx ? mtxDir : null,
    transcripts: first(tree, folder, 'transcripts.parquet', 'transcripts.zarr.zip', 'transcripts.zarr'),
    cellBoundaries: first(tree, folder, 'cell_boundaries.parquet', 'cell_boundaries.csv.gz'),
  };
}

/** xenium.pixel_size: experiment.xenium's pixel_size (null when missing / falsy / unreadable). */
export async function experimentPixelSize(tree, folder) {
  const p = first(tree, folder, 'experiment.xenium');
  if (!p) return null;
  try {
    const v = pyLoads(await tree.text(p, { gunzip: false })).pixel_size;
    const n = v == null ? null : Number(v && v.v !== undefined ? v.v : v);
    return n ? n : null;
  } catch (_) { return null; }
}

// ---------------------------------------------------------------- cells
const isParquetPath = (p) => /\.parquet$/i.test(p);

/** xenium._table(cells, [cell_id, x_centroid, y_centroid, cell_area]): ids as str, the rest float64. */
async function readCellTable(tree, path) {
  const want = ['x_centroid', 'y_centroid', 'cell_area'];
  const out = { cell_id: [] };
  const parts = Object.fromEntries(want.map((c) => [c, []]));
  if (isParquetPath(path)) {
    const pq = await openParquet(await tree.file(path));
    const cols = ['cell_id', ...want].filter((c) => pq.columns.includes(c));
    for await (const b of pq.batches({ columns: cols, int64: 'string' })) {
      if (b.data.cell_id) for (const v of b.data.cell_id) out.cell_id.push(v == null ? 'None' : asStr(v));
      for (const c of want) if (b.data[c]) parts[c].push(Float64Array.from(b.data[c], Number));
    }
    for (const c of want) if (cols.includes(c)) out[c] = cat64(parts[c]);
    if (!cols.includes('cell_id')) delete out.cell_id;
    return out;
  }
  const src = fileOf(tree, path);
  const header = await csvHeaderRaw(src);
  const spec = ['cell_id', ...want].map((name) => ({ name, index: header.indexOf(name), type: name === 'cell_id' ? 'str' : 'f64' })).filter((c) => c.index >= 0);
  for await (const b of csvColumns(src, header, spec)) {
    for (const c of spec) {
      if (c.name === 'cell_id') for (const v of b.data.cell_id) out.cell_id.push(v);
      else parts[c.name].push(Float64Array.from(b.data[c.name]));
    }
  }
  for (const c of spec) if (c.name !== 'cell_id') out[c.name] = cat64(parts[c.name]);
  if (!spec.some((c) => c.name === 'cell_id')) delete out.cell_id;
  return out;
}
function cat64(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Float64Array(n); let k = 0; for (const a of arrs) { o.set(a, k); k += a.length; } return o; }

/**
 * xenium.read_matrix + the gene filter: the gene-major matrix (genes x cells CsrMatrix) of the kept
 * features (type "Gene Expression", not a control name), the barcodes and the gene names.
 */
async function readMatrix(tree, inp, { scratch = null, budgetBytes, log = () => {} } = {}) {
  if (inp.matrixH5) {
    const h = await openH5(await tree.file(inp.matrixH5));
    try {
      const shape = h.read('matrix/shape');
      const G = Number(shape[0]), B = Number(shape[1]);
      const fnames = h.read('matrix/features/name').map(String);
      const ftypes = h.read('matrix/features/feature_type').map(String);
      const { geneOf, genes } = keepFeatures(fnames, ftypes);
      const ip = h.read('matrix/indptr');
      const indptr = Float64Array.from(ip, Number);
      const nnz = indptr[B];
      const bld = createCsrBuilder({ nMajor: genes.length, nMinor: B, scratch, budgetBytes, expectedNnz: nnz, name: 'xenium-cells' });
      const BLOCK = 1 << 22;
      let gm = new Int32Array(0), val = new Float32Array(0);
      let b = 0;
      for (let a = 0; a < nnz;) {
        let b1 = b;
        while (b1 < B && indptr[b1 + 1] - a <= BLOCK) b1++;
        if (b1 === b) b1 = b + 1;
        const e = indptr[b1];
        let ix = h.read('matrix/indices', [[a, e]]);
        if (ix instanceof BigInt64Array || ix instanceof BigUint64Array) ix = Float64Array.from(ix, Number);
        const vv = h.read('matrix/data', [[a, e]]);
        if (gm.length < ix.length) { gm = new Int32Array(ix.length); val = new Float32Array(ix.length); }
        for (; b < b1; b++) {
          let n = 0;
          for (let k = indptr[b] - a, k1 = indptr[b + 1] - a; k < k1; k++) { const g = geneOf[ix[k]]; if (g >= 0) { gm[n] = g; val[n] = vv[k]; n++; } }
          await bld.add(b, gm, val, n);
        }
        a = e;
      }
      while (b < B) { await bld.add(b, gm, val, 0); b++; }
      const matrix = await bld.finish();
      const barcodes = h.read('matrix/barcodes').map(String);
      return { matrix, barcodes, genes, nControl: fnames.length - genes.length, G };
    } finally { h.close(); }
  }
  const mex = await openMex(tree, inp.matrixMtx);
  const fnames = mex.features.map((f) => f.name), ftypes = mex.features.map((f) => f.type);
  const { geneOf, genes } = keepFeatures(fnames, ftypes);
  const B = mex.barcodes.length;
  const opts = { nMajor: genes.length, nMinor: B, scratch, budgetBytes, expectedNnz: mex.header.nnz, name: 'xenium-cells' };
  let matrix;
  try {
    matrix = await mexToCsr(mex.batches(), geneOf, genes.length, B, opts);   // Xenium writes the entries cell by cell
  } catch (e) {
    if (e !== UNORDERED) throw e;
    log(`[xenium] ${baseOf(mex.matrixPath)}: entries not ordered by cell; sorting them in memory`);
    matrix = await mexToCsr(sortedByColumn(mex), geneOf, genes.length, B, opts);
  }
  return { matrix, barcodes: mex.barcodes, genes, nControl: fnames.length - genes.length, G: fnames.length };
}
const UNORDERED = new Error('unordered');

/** COO batches in column (cell) order -> gene-major CsrMatrix; duplicates summed like scipy's coo -> csr. */
async function mexToCsr(batches, geneOf, nGenes, B, opts) {
  const bld = createCsrBuilder(opts);
  const at = new Int32Array(nGenes).fill(-1);
  const gm = new Int32Array(nGenes), val = new Float32Array(nGenes);
  let n = 0, cur = -1, next = 0;
  const flush = async () => {
    if (cur < 0) return;
    while (next < cur) { await bld.add(next, gm, val, 0); next++; }
    // the builder keeps each gene's cells in input order; within a cell the gene order does not matter
    await bld.add(cur, gm, val, n);
    for (let i = 0; i < n; i++) at[gm[i]] = -1;
    n = 0; next = cur + 1;
  };
  for await (const b of batches) {
    for (let k = 0; k < b.n; k++) {
      const c = b.col[k];
      if (c !== cur) {
        if (c < cur) throw UNORDERED;
        await flush(); cur = c;
      }
      const g = geneOf[b.row[k]];
      if (g < 0) continue;
      const j = at[g];
      if (j >= 0) val[j] = Math.fround(val[j] + Math.fround(b.val[k]));
      else { at[g] = n; gm[n] = g; val[n] = b.val[k]; n++; }
    }
  }
  await flush();
  while (next < B) { await bld.add(next, gm, val, 0); next++; }
  return bld.finish();
}

/** All MEX entries in memory, stably sorted by column (only for a file not written cell by cell). */
async function* sortedByColumn(mex) {
  if (mex.header.nnz > 60e6) {
    throw new FileProblem(`cell_feature_matrix/matrix.mtx.gz is not sorted by cell and has ${Number(mex.header.nnz).toLocaleString('en-US')} entries: `
      + 'too many to sort in the browser. Put cell_feature_matrix.h5 from the same Xenium output next to it, then choose the folder again.');
  }
  const all = await mex.readAll({ maxNnz: 60e6 });
  const B = mex.header.cols;
  const start = new Float64Array(B + 1);
  for (let k = 0; k < all.n; k++) start[all.col[k] + 1]++;
  for (let c = 0; c < B; c++) start[c + 1] += start[c];
  const row = new Int32Array(all.n), col = new Int32Array(all.n), val = new Float64Array(all.n);
  for (let k = 0; k < all.n; k++) { const p = start[all.col[k]]++; row[p] = all.row[k]; col[p] = all.col[k]; val[p] = all.val[k]; }
  yield { row, col, val, n: all.n };
}
function keepFeatures(fnames, ftypes) {
  const geneOf = new Int32Array(fnames.length).fill(-1);
  const genes = [];
  fnames.forEach((nm, i) => {
    if (GENE_FEATURE_TYPES.includes(String(ftypes[i]).trim().toLowerCase()) && !isControl(nm)) { geneOf[i] = genes.length; genes.push(nm); }
  });
  return { geneOf, genes };
}

/** xenium.read_cells: centroids (µm) in count-matrix order + the gene matrix, or null when either is missing. */
export async function readCells(tree, inp, { scratch = null, budgetBytes, log = () => {} } = {}) {
  if (!inp.cells || !(inp.matrixH5 || inp.matrixMtx)) {
    const missing = [...(inp.cells ? [] : ['cells.parquet / cells.csv.gz']), ...((inp.matrixH5 || inp.matrixMtx) ? [] : ['cell_feature_matrix'])];
    log(`[xenium] no cells layer: ${missing.join(' and ')} not found`);
    return null;
  }
  const t0 = Date.now();
  const { matrix, barcodes, genes, nControl } = await readMatrix(tree, inp, { scratch, budgetBytes, log });
  const tab = await readCellTable(tree, inp.cells);
  const ids = tab.cell_id || [];
  const rowOf = new Map();
  ids.forEach((c, i) => rowOf.set(c, i));
  const n = barcodes.length;
  const xy = new Float64Array(2 * n).fill(NaN);
  const area = [];
  let ok = 0;
  for (let i = 0; i < n; i++) {
    const h = rowOf.get(barcodes[i]);
    if (h === undefined) continue;
    ok++;
    xy[2 * i] = tab.x_centroid[h]; xy[2 * i + 1] = tab.y_centroid[h];
    if (tab.cell_area) { const a = tab.cell_area[h]; if (a === a) area.push(a); }
  }
  log(`[xenium] cells: ${n} in the matrix, ${ids.length} in ${baseOf(inp.cells)}, ${ok} matched; ${genes.length} genes (${nControl} control features left out), nnz ${matrix.nnz}  (${Math.round((Date.now() - t0) / 1000)}s)`);
  if (n - ok) log(`[xenium]   WARNING ${n - ok} cells have no position in the cells file, so they are left off the map`);
  // np.nanmedian(area) when any area is finite (+-inf count as values, NaN does not)
  const anyFinite = area.some((a) => Number.isFinite(a));
  const med = anyFinite ? median(Float64Array.from(area)) : null;
  return { matrix, genes, xyUm: xy, barcodes, nCellsTable: ids.length, medianAreaUm2: med, nControlFeatures: nControl };
}

// ---------------------------------------------------------------- transcripts
function attrList(v) {
  if (Array.isArray(v) || (v && typeof v === 'object')) return v;
  return pyLiteral(String(v));
}
/** ast.literal_eval of a list of strings / numbers (old Xenium attrs hold a Python repr). */
function pyLiteral(s) {
  try { return JSON.parse(s); } catch (_) { /* python repr */ }
  const out = [];
  const t = s.trim();
  if (!t.startsWith('[')) throw new Error(`[xenium] cannot read attribute ${s.slice(0, 40)}`);
  const re = /\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([^,\]\s]+))\s*,?/y;
  re.lastIndex = 1;
  while (re.lastIndex < t.length - 1) {
    const m = re.exec(t);
    if (!m) break;
    if (m[1] !== undefined || m[2] !== undefined) out.push((m[1] ?? m[2]).replace(/\\(.)/g, '$1'));
    else if (m[3] === 'True' || m[3] === 'False') out.push(m[3] === 'True');
    else out.push(Number(m[3]));
  }
  return out;
}

/** xenium.zarr_genes: gene names by gene_identity and which are genes (not controls). */
async function zarrGenes(z, log) {
  const at = await z.attrs('');
  const genes = attrList(at.gene_names).map(String);
  const keep = genes.map((n) => !isControl(n));
  if ((await z.kind('gene_category')) === 'array') {
    try {
      const a = await z.array('gene_category');
      const cols = attrList(a.attrs.column_names ?? []);
      const { data, shape } = await a.read();
      if (shape.length === 2 && shape[0] === genes.length && cols.includes('is_gene')) {
        const j = cols.indexOf('is_gene');
        for (let i = 0; i < genes.length; i++) keep[i] = keep[i] && !!Number(data[i * shape[1] + j]);
      }
    } catch (e) {
      log(`[xenium] WARNING could not read gene_category (${e.name}: ${e.message}); control probes are told apart by name only`);
    }
  }
  return { names: genes, keep };
}

async function arrayData(z, path) { const a = await z.array(path); return (await a.read()).data; }

/** xenium.zarr_batches: (gene_identity, x µm, y µm) per level-0 grid chunk, quality >= qvMin. */
async function* zarrBatches(z, qvMin, stats) {
  const keys = (await z.children('grids/0')).groups.slice().sort(cmpCodepoint);
  for (const k of keys) {
    const base = `grids/0/${k}`;
    if ((await z.kind(`${base}/gene_identity`)) !== 'array') continue;
    const gid = await arrayData(z, `${base}/gene_identity`);
    const n = gid.length;
    if (!n) continue;
    const loc = await arrayData(z, `${base}/location`);
    const q = await arrayData(z, `${base}/quality_score`);
    const valid = (await z.kind(`${base}/valid`)) === 'array' ? await arrayData(z, `${base}/valid`) : null;
    const nc = loc.length / n;
    const g = new Int32Array(n), x = new Float64Array(n), y = new Float64Array(n);
    let m = 0, low = 0;
    for (let i = 0; i < n; i++) {
      const qi = q[i];
      if (qi < qvMin) low++;
      if (!(qi >= qvMin) || (valid && !valid[i])) continue;
      g[m] = gid[i]; x[m] = loc[i * nc]; y[m] = loc[i * nc + 1]; m++;
    }
    stats.read += n; stats.lowQv += low;
    yield { g, x, y, n: m };
  }
}

/** xenium.parquet_genes: the sorted unique feature names. */
async function parquetGenes(pq) {
  const seen = new Set();
  for await (const b of pq.batches({ columns: ['feature_name'], asCodes: ['feature_name'] })) {
    for (const c of b.categories.feature_name) seen.add(c == null ? 'None' : asStr(c));
  }
  return [...seen].sort(cmpCodepoint);
}

/** xenium.parquet_batches: row group by row group, quality >= qvMin. */
async function* parquetBatches(pq, names, qvMin, stats) {
  const idx = new Map(names.map((n, i) => [n, i]));
  let codeGid = new Int32Array(0), known = 0;
  for await (const b of pq.batches({ columns: ['feature_name', 'x_location', 'y_location', 'qv'], asCodes: ['feature_name'] })) {
    const cats = b.categories.feature_name;
    if (cats.length > known) {
      const nx = new Int32Array(cats.length); nx.set(codeGid.subarray(0, known));
      for (let c = known; c < cats.length; c++) { const s = cats[c] == null ? 'None' : asStr(cats[c]); nx[c] = idx.has(s) ? idx.get(s) : -1; }
      codeGid = nx; known = cats.length;
    }
    const codes = b.data.feature_name, xs = b.data.x_location, ys = b.data.y_location, q = b.data.qv;
    const n = b.rows;
    const g = new Int32Array(n), x = new Float64Array(n), y = new Float64Array(n);
    let m = 0, low = 0;
    for (let i = 0; i < n; i++) {
      if (!(q[i] >= qvMin)) { low++; continue; }
      const c = codes[i];
      g[m] = c >= 0 ? codeGid[c] : -1; x[m] = xs[i]; y[m] = ys[i]; m++;
    }
    stats.read += n; stats.lowQv += low;
    yield { g, x, y, n: m };
  }
}

/** xenium.open_transcripts: { names, keep, batches, kind }. */
async function openTranscripts(tree, path, qvMin, stats, log) {
  if (isParquetPath(path)) {
    const pq = await openParquet(await tree.file(path));
    const names = await parquetGenes(pq);
    const keep = names.map((n) => !isControl(n));
    return { names, keep, batches: parquetBatches(pq, names, qvMin, stats), kind: 'transcripts.parquet' };
  }
  const z = await openZarr(tree, path);
  const { names, keep } = await zarrGenes(z, log);
  return { names, keep, batches: zarrBatches(z, qvMin, stats), kind: 'transcripts.zarr' };
}

/** xenium.transcript_extent: (x max, y max) µm without reading the molecules (zarr grid / parquet statistics). */
async function transcriptExtent(tree, path) {
  if (isParquetPath(path)) {
    const pq = await openParquet(await tree.file(path));
    const mx = [];
    for (const col of ['x_location', 'y_location']) {
      const st = pq.columnStats(col);
      if (st && st.length && st.every((s) => s.max != null && s.min != null)) mx.push(Math.max(...st.map((s) => Number(s.max))));
      else {
        let m = -Infinity, nan = false;
        for await (const b of pq.batches({ columns: [col] })) for (const v of b.data[col]) { if (v !== v) nan = true; else if (v > m) m = v; }
        mx.push(nan ? NaN : m);   // pc.max skips nulls; a NaN value wins in arrow's max
      }
    }
    return mx;
  }
  const z = await openZarr(tree, path);
  let size = [250.0];
  if ((await z.kind('grids')) === 'group') { const a = await z.attrs('grids'); if (a.grid_size !== undefined) size = attrList(a.grid_size); }
  const s = Number(Array.isArray(size) ? size[0] : size);
  const keys = (await z.children('grids/0')).groups.filter((k) => k.includes(','));
  if (!keys.length) return null;
  let i1 = -Infinity, j1 = -Infinity;
  for (const k of keys) { const [i, j] = k.split(',').slice(0, 2).map((v) => parseInt(v, 10)); if (i > i1) i1 = i; if (j > j1) j1 = j; }
  return [(i1 + 1) * s, (j1 + 1) * s];
}

/** xenium.write_transcripts (unfinished writer): exportExpr finishes it with moleculesMeta. */
async function writeTranscripts(P, imageSize, um, density = null) {
  const { tree, log } = P;
  const path = P.inp.transcripts;
  if (!path) { log('[xenium] no molecules layer: transcripts.parquet / transcripts.zarr.zip not found'); return null; }
  const t0 = Date.now();
  const stats = { read: 0, lowQv: 0 };
  const { names, keep, batches, kind } = await openTranscripts(tree, path, P.qvMin, stats, log);
  log(`[xenium] transcripts from ${kind}: ${keep.filter(Boolean).length} genes, ${keep.filter((k) => !k).length} control codewords left out, quality >= ${P.qvMin}`);
  const w = new MoleculeWriter(names, imageSize, um, { keep, scratch: P.scratch, budgetBytes: P.budgetBytes, log });
  let i = 0;
  for await (const b of batches) {
    await w.add(b.g, b.x, b.y, b.n);
    if (density) {
      for (let k = 0; k < b.n; k++) { const g = b.g[k]; if (g >= 0 && g < keep.length && keep[g]) density.add(b.x[k] / um, b.y[k] / um); }
    }
    if (++i % 200 === 0) log(`[xenium]   ${stats.read} transcripts read  (${Math.round((Date.now() - t0) / 1000)}s)`);
  }
  log(`[xenium] transcripts: ${stats.read} read, ${stats.lowQv} below quality ${P.qvMin}  (${Math.round((Date.now() - t0) / 1000)}s)`);
  w.xeniumMeta = { platform: PLATFORM, source: kind, qvMin: pyFloat(P.qvMin), read: stats.read, lowQv: stats.lowQv };
  return w;
}

// ---------------------------------------------------------------- stains
/** The OME XML of the first IFD (tifffile's ome_metadata), or ''. */
async function omeXml(src) {
  const f = await TiffFile.open(src);
  const page = new Page(await f.readIfd(f.firstIfd, [0]));
  const d = page.description || '';
  return d.slice(-10).trim().endsWith('OME>') ? d : '';
}

/**
 * pyramid.TiffFileSource(pairs): one channel per file, each file read as its own image (is_ome=False,
 * so a per-channel Xenium OME file is not assembled into the multi-file set), names given.
 */
export async function stainSource(pairs, { openImage = tiffOpenImage, scratch = null, pixelSizeUm = null } = {}) {
  const subs = [];
  let W = null, H = null, dtype = null;
  try {
    for (const [, src] of pairs) {
      const s = await openImage([src], { kind: 'akoya', folderName: '\u0000', scratch });
      if (W === null) { W = s.width; H = s.height; dtype = s.dtype; }
      else if (s.width !== W || s.height !== H) throw new Error(`${baseOf(src.name)}: ${s.height}x${s.width} does not match ${H}x${W}`);
      subs.push(s);
    }
  } catch (e) { for (const s of subs) { try { await s.close(); } catch (_) { /* */ } } throw e; }
  const names = pairs.map(([n]) => n);
  return {
    kind: 'xenium', width: W, height: H, nchannels: names.length, names, dtype, isRgb: false, pixelSizeUm,
    async readBand(c, y0, y1) {
      if (!(c >= 0 && c < names.length)) throw new RangeError(`channel ${c} out of range 0..${names.length - 1}`);
      return subs[c].readBand(0, y0, y1);
    },
    release(c) { if (subs[c]) subs[c].release(0); },
    async close() { for (const s of subs) await s.close(); },
    describe() {
      const d = subs.map((s) => s.describe());
      return { kind: 'xenium', format: 'files', width: W, height: H, dtype, nchannels: names.length, names, isRgb: false, pixelSizeUm,
        files: pairs.map(([n, s], i) => ({ name: n, file: s.name, size: s.size, compression: d[i].compression, layout: d[i].layout })),
        compression: d[0] && d[0].compression, layout: d[0] && d[0].layout, path: d[0] && d[0].path,
        warnings: d.flatMap((x) => x.warnings || []) };
    },
  };
}

// ---------------------------------------------------------------- plan / finish
/**
 * xenium.plan: find the files, the stain images (or a density background) and the pixel size.
 * geojson: the user's --geojson overlays (non-empty = Custom_annotation.geojson is not added).
 */
export async function planXenium({ tree, src = null, noCells = false, noTranscripts = false, qvMin = QV_MIN, backgroundUm = null,
  pixelSize = null, geojson = null, openImage = tiffOpenImage, scratch = null, budgetBytes, log = () => {} }) {
  if (src == null) src = tree.root || '';
  src = String(src).replace(/\\/g, '/').replace(/\/+$/, '');
  const P = { tree, log, scratch, budgetBytes, qvMin: Number(qvMin), noCells, noTranscripts, folder: null, inp: {}, cells: null,
    writer: null, background: null, xeniumPx: null, overlays: [], manifestSource: {} };
  let stains = [], xpx = null, oneFile = false;
  if (isTranscriptsStore(baseOf(src)) && (tree.has(src) || isDir(tree, src)) && !names(tree, src).has('morphology_focus')) {
    log(`[xenium] ${baseOf(src)}: a Xenium transcripts store on its own (no stain images, no cells)`);
    P.manifestSource = { transcripts: src };
    P.inp = { experiment: null, cells: null, matrixH5: null, matrixMtx: null, transcripts: src, cellBoundaries: null };
  } else if (/\.zip$/i.test(src) && tree.has(src) && !isDir(tree, src)) {
    throw new FileProblem(`${baseOf(src)} could not be opened. Download or copy it again.`);
  } else if (src === '' || isDir(tree, src)) {
    P.folder = resolveFolder(tree, src);
    P.manifestSource = { folder: P.folder };
  } else throw new FileProblem(`${baseOf(src) || 'The Xenium folder'} was not found. Choose the Xenium output folder again.`);
  if (P.folder !== null) {
    P.inp = findInputs(tree, P.folder);
    const mf = join(P.folder, 'morphology_focus');
    if (isDir(tree, mf)) {
      stains = tree.children(mf).files.map((f) => f.path).filter((p) => /\.ome\.tif/i.test(baseOf(p)))
        .sort((a, b) => cmpCodepoint(a.toLowerCase(), b.toLowerCase()));   // pathlib compares case-insensitively on Windows
    }
    if (!stains.length) {
      // Xenium Onboard Analysis 1.x: no morphology_focus/ folder, the DAPI image in one file
      const one = first(tree, P.folder, ...ONE_FILE_STAINS);
      if (one && tree.has(one)) { stains = [one]; oneFile = true; }
    }
    xpx = await experimentPixelSize(tree, P.folder);
  }

  if (stains.length) {
    const srcs = [];
    for (const p of stains) srcs.push(await tree.file(p));
    const ome = await omeXml(srcs[0]);
    const chNames = [...ome.matchAll(/<Channel[^>]*?\sName="([^"]*)"/g)].map((m) => m[1]);
    const px = [...ome.matchAll(/PhysicalSizeX="([^"]*)"/g)].map((m) => m[1]);
    const pairs = [];
    stains.forEach((p, i) => {
      const nm = baseOf(p);
      const m = /^ch(\d+)_/.exec(nm);
      const idx = m ? parseInt(m[1], 10) : pairs.length;
      const stem = nm.replace(/\.[^.]*$/, '');
      pairs.push([idx < chNames.length ? chNames[idx] : (oneFile ? 'DAPI' : (stem.includes('_') ? stem.slice(stem.indexOf('_') + 1) : stem)), srcs[i]]);
    });
    if (oneFile) log(`[xenium] ${baseOf(stains[0])}: the single-file image of Xenium Onboard Analysis 1.x (no morphology_focus/ folder)`);
    let um = pixelSize;
    if (um == null && px.length) um = Number(px[0]);
    if (pixelSize == null && xpx) {
      if (um && Math.abs(um - xpx) / xpx > 0.01) log(`[xenium] pixel size: experiment.xenium says ${xpx.toFixed(4)} µm/px, the OME metadata ${um.toFixed(4)}; using experiment.xenium's (cells and transcripts are placed with it)`);
      um = xpx;
    }
    P.pixelSizeUm = um;
    const source = await stainSource(pairs, { openImage, scratch, pixelSizeUm: um });
    P.image = { kind: 'stains', names: source.names, inputs: srcs, source };
    P.width = source.width; P.height = source.height;
    const ann = first(tree, P.folder, 'Custom_annotation.geojson');
    if (ann && !(geojson && geojson.length)) {
      P.overlays.push({ key: '00_Annotations', label: 'Annotations', file: '00_Annotations.geojson', path: ann, source: await tree.file(ann) });
    }
    P.manifestSource.files = stains;
    log(`[xenium] stains: ${source.names.join(', ')} (${source.width} x ${source.height} px, ${um} µm per pixel)`);
    return P;
  }

  // ---- no stain images: a neutral density background in Xenium's own frame
  if (pixelSize) { xpx = Number(pixelSize); log(`[xenium] morphology pixel size ${xpx} µm (--pixel-size)`); }
  else if (xpx) log(`[xenium] morphology pixel size ${xpx} µm (experiment.xenium)`);
  else {
    xpx = DEFAULT_PIXEL_SIZE_UM;
    log(`[xenium] no experiment.xenium: the morphology pixel size is taken as ${xpx} µm, Xenium's default (--pixel-size sets it); it sets the background's pixel grid only, as positions are in µm`);
  }
  P.xeniumPx = xpx;
  const tx = noTranscripts ? null : P.inp.transcripts;
  P.cells = noCells ? null : await readCells(tree, P.inp, { scratch, budgetBytes, log });
  if (!tx && P.cells === null) {
    throw new Error('[xenium] no stain images (morphology_focus/*.ome.tif), and no transcripts or cells (cells table + cell_feature_matrix) to draw instead'
      + (noCells || noTranscripts ? ' (--no-cells / --no-transcripts left them out)' : '') + ': nothing to prepare');
  }
  let xmax = 0.0, ymax = 0.0;
  if (tx) {
    const e = await transcriptExtent(tree, tx);
    if (e) { xmax = pyMax(xmax, e[0]); ymax = pyMax(ymax, e[1]); }
  }
  if (P.cells) {
    const xy = P.cells.xyUm;
    let any = false, mx = NaN, my = NaN;
    for (let i = 0; i < xy.length; i += 2) {
      const x = xy[i], y = xy[i + 1];
      if (Number.isFinite(x) || Number.isFinite(y)) any = true;
      if (x === x && !(x <= mx)) mx = x;
      if (y === y && !(y <= my)) my = y;
    }
    if (any) { xmax = pyMax(xmax, mx); ymax = pyMax(ymax, my); }
  }
  if (!(xmax > 0 && ymax > 0)) throw new Error('[xenium] no positions to draw a background from');
  const want = backgroundUm || BACKGROUND_UM;
  let k = Math.max(1, rint(want / xpx));
  while (((xmax + MARGIN_UM) / (k * xpx)) * ((ymax + MARGIN_UM) / (k * xpx)) > BACKGROUND_MAX_PX) k *= 2;
  const bg = k * xpx;
  const W = Math.max(2, Math.ceil((xmax + MARGIN_UM) / bg)), H = Math.max(2, Math.ceil((ymax + MARGIN_UM) / bg));
  const dens = new Density(W, H);
  P.pixelSizeUm = bg;
  P.width = W; P.height = H;
  let label, sigma;
  if (tx) {
    P.writer = await writeTranscripts(P, [W, H], bg, dens);
    label = 'Transcript density (no image)'; sigma = 1.5 / bg; P.background = 'transcript density';
  } else {
    const xy = P.cells.xyUm;
    for (let i = 0; i < xy.length; i += 2) {
      const x = xy[i], y = xy[i + 1];
      if (Number.isFinite(x) && Number.isFinite(y)) dens.add(x / bg, y / bg);
    }
    label = 'Cell density (no image)'; sigma = 5.0 / bg; P.background = 'cell density';
  }
  log(`[xenium] no stain images: background = ${P.background}, ${W} x ${H} px of ${bg} µm (${k} x ${xpx} µm morphology pixels), origin at Xenium's 0, 0 (${dens.n} points)`);
  const img = dens.image(sigma);
  dens.a = null;
  P.image = { kind: 'density', source: arraySource(label, img, W, H, bg), data: img, names: [label], background: P.background, color: '#b4b4b4' };
  P.manifestSource.images = null;
  return P;
}
const pyMax = (a, b) => (b > a ? b : a);   // Python max(a, b): a NaN b never wins

/** xenium.Plan.finish: the cells layer (+ outlines) and the molecules writer, once the image size is known. */
export async function finishXenium(P, { width = P.width, height = P.height, noOutlines = false, tolUm = null } = {}) {
  const { log } = P;
  const um = P.pixelSizeUm;
  const manifest = { pixelSizeUm: um ? pyFloat(um) : um };
  if (P.background) {
    manifest.background = P.background;   // -> manifest.image.background, channel 0 color '#b4b4b4'
    manifest.frame = { from: 'Xenium x, y (µm)', affine: [[pyFloat(1.0 / um), pyFloat(0.0), pyFloat(0.0)], [pyFloat(0.0), pyFloat(1.0 / um), pyFloat(0.0)]],
      xeniumPixelSizeUm: pyFloat(P.xeniumPx) };
  }
  const out = { layers: [], molecules: null, moleculesMeta: null, manifest, overlays: P.overlays, datasetKind: PLATFORM };
  if (!um) {
    log('[xenium] WARNING no pixel size (experiment.xenium / OME): cells and transcripts skipped; give --pixel-size');
    return out;
  }
  const cells = P.background ? P.cells : (P.noCells ? null : await readCells(P.tree, P.inp, { scratch: P.scratch, budgetBytes: P.budgetBytes, log }));
  if (cells) {
    const area = cells.medianAreaUm2;
    const diam = area ? 2.0 * Math.sqrt(area / Math.PI) : null;
    const layer = await buildCellLayer({ xyUm: cells.xyUm, pixelSizeUm: um, matrix: cells.matrix, genes: cells.genes, key: 'cells', label: 'Cells',
      cellDiameterUm: diam, extra: { platform: PLATFORM }, barcodes: cells.barcodes, log });
    if (!noOutlines) {
      try {
        const sets = await xeniumSets({ tree: P.tree, folder: P.folder, um, log });
        attachShapes(layer, sets, um, { tolUm, log });
      } catch (e) {
        log(`[outlines] WARNING could not read the outlines (${e.name}: ${e.message}); the cells stay dots`);
      }
    }
    out.layers.push(layer);
    if (P.background) P.cells = null;
  }
  if (P.noTranscripts) return out;
  let w = P.writer;
  if (!w && !P.background) w = await writeTranscripts(P, [width, height], um);
  if (w) { out.molecules = w; out.moleculesMeta = w.xeniumMeta; }
  P.writer = null;
  return out;
}
