// Pieces shared by the standard-format adapters (stdformats.py, AGPL-3.0 like this project): gene names,
// control probes, the counts of an AnnData table as a genes x rows CSR (streamed through the CSR builder,
// spilled to scratch when big), obs clusterings / X_umap as the userclusters CSVs, the cache layer meta,
// the no-image density background and in-memory image sources.

import { createCsrBuilder, csrFromArrays } from '../../expr/csr.js';
import { makeLayer } from '../../expr/layer.js';
import { pyFloat, floatRepr } from '../../expr/pyjson.js';
import { pyRound, F } from '../../expr/num.js';
import { pairwiseSum64 } from '../../analysis/numeric.js';
import { numpyChoiceSorted } from '../../analysis/random.js';
import { backgroundGrid, Density, BACKGROUND_UM, BACKGROUND_MAX_PX } from '../merscope.js';
import { StdFormatError } from './ngff.js';
import { ColumnError, looksLikeCounts, pyStr } from './annstore.js';

export const fail = (m) => { throw new StdFormatError(m); };
export const CONTROL_PREFIXES = ['negcontrolprobe', 'negcontrolcodeword', 'blank', 'unassignedcodeword', 'deprecatedcodeword',
  'intergenic', 'antisense', 'genomiccontrol', 'negprb', 'negative', 'systemcontrol', 'falsecode'];
export const GENE_COLUMNS = ['gene_symbols', 'feature_name', 'gene_name', 'gene_names', 'features', 'name'];
export const VISIUM_BC = /^[ACGT]{16}-\d{1,3}$/;
export const VISIUM_SPOT_UM = 55.0;
export const QV_MIN = 20.0;
export const MAX_TABLES = 16;
const COUNTS_SAMPLE = 200000;

/** Python str.strip() / str.lower() for the ASCII-ish names involved. */
export const pyStrip = (s) => String(s).replace(/^[\s\u0085 ]+|[\s\u0085 ]+$/g, '');
export const isControl = (name) => { const s = pyStrip(name).toLowerCase(); return CONTROL_PREFIXES.some((p) => s.startsWith(p)); };
/** No sample-ID screening here (deid is not ported, docs/DECISIONS.md): names pass through. */
export const logName = (n) => String(n);

/** Gene names made unique the way scanpy's var_names_make_unique does (A, A-1, A-2). */
export function unique(names) {
  const seen = new Map(), out = [], taken = new Set(names);
  for (const n of names) {
    if (!seen.has(n)) { seen.set(n, 0); out.push(n); continue; }
    let k = seen.get(n), cand;
    for (;;) { k++; cand = `${n}-${k}`; if (!taken.has(cand)) break; }
    seen.set(n, k); taken.add(cand); out.push(cand);
  }
  return out;
}

/** Python's format(x, 'g') for the values involved (bin sizes, scales). */
export function fmtG(x) {
  if (!Number.isFinite(x)) return String(x);
  if (x === 0) return '0';
  const e = Math.floor(Math.log10(Math.abs(x)));
  if (e < -4 || e >= 6) {
    let [m, ex] = x.toExponential(5).split('e');
    m = m.replace(/\.?0+$/, '');
    const en = Number(ex);
    return `${m}e${en < 0 ? '-' : '+'}${String(Math.abs(en)).padStart(2, '0')}`;
  }
  return String(Number(x.toPrecision(6)));
}

/** Median distance to the nearest other point (stdformats.median_spacing; xy interleaved float64). */
export function medianSpacing(xy) {
  const n0 = xy.length / 2;
  let P = [];
  for (let i = 0; i < n0; i++) { const x = xy[2 * i], y = xy[2 * i + 1]; if (Number.isFinite(x) && Number.isFinite(y)) P.push(i); }
  if (P.length < 2) return 1.0;
  if (P.length > 50000) { const pick = numpyChoiceSorted(0, P.length, 50000); P = Array.from(pick, (k) => P[k]); }
  const n = P.length, px = new Float64Array(n), py = new Float64Array(n);
  for (let k = 0; k < n; k++) { px[k] = xy[2 * P[k]]; py[k] = xy[2 * P[k] + 1]; }
  const d = nearestOther(px, py);
  const pos = [];
  for (const v of d) if (v > 0) pos.push(v);
  if (!pos.length) return 1.0;
  const s = Float64Array.from(pos).sort(), m = s.length;
  return m % 2 ? s[(m - 1) / 2] : (s[m / 2 - 1] + s[m / 2]) / 2;
}

/** Distance from every point to its nearest other point (cKDTree.query k=2, column 1), on a uniform grid. */
function nearestOther(px, py) {
  const n = px.length;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) { x0 = Math.min(x0, px[i]); x1 = Math.max(x1, px[i]); y0 = Math.min(y0, py[i]); y1 = Math.max(y1, py[i]); }
  const side = Math.max(1, Math.ceil(Math.sqrt(n / 2)));
  const cw = Math.max((x1 - x0) / side, (y1 - y0) / side, 1e-300);
  const gw = Math.max(1, Math.ceil((x1 - x0) / cw) + 1), gh = Math.max(1, Math.ceil((y1 - y0) / cw) + 1);
  const cell = new Int32Array(n), cnt = new Int32Array(gw * gh + 1);
  for (let i = 0; i < n; i++) { const c = Math.min(gw - 1, Math.floor((px[i] - x0) / cw)) + gw * Math.min(gh - 1, Math.floor((py[i] - y0) / cw)); cell[i] = c; cnt[c + 1]++; }
  for (let c = 0; c < gw * gh; c++) cnt[c + 1] += cnt[c];
  const ord = new Int32Array(n), cur = cnt.slice(0, gw * gh);
  for (let i = 0; i < n; i++) ord[cur[cell[i]]++] = i;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const cx = cell[i] % gw, cy = (cell[i] - cx) / gw;
    let best = Infinity;
    for (let r = 0; ; r++) {
      // ring r of cells around (cx, cy)
      for (let gy = cy - r; gy <= cy + r; gy++) {
        if (gy < 0 || gy >= gh) continue;
        const edge = gy === cy - r || gy === cy + r;
        for (let gx = cx - r; gx <= cx + r; gx += (edge ? 1 : 2 * r || 1)) {
          if (gx < 0 || gx >= gw) continue;
          const c = gy * gw + gx;
          for (let t = cnt[c]; t < cnt[c + 1]; t++) {
            const j = ord[t];
            if (j === i) continue;
            const dx = px[i] - px[j], dy = py[i] - py[j];
            const dd = Math.sqrt(dx * dx + dy * dy);
            if (dd < best) best = dd;
          }
        }
      }
      if (best <= r * cw || r > gw + gh) break;
    }
    out[i] = best;
  }
  return out;
}

/** np.mean / np.std of a float64 array (pairwise sums). */
export function mean64(a) { return pairwiseSum64(a) / a.length; }
export function std64(a) {
  const mu = mean64(a), d = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) { const x = a[i] - mu; d[i] = x * x; }
  return Math.sqrt(pairwiseSum64(d) / a.length);
}
export function median64(a) {
  const s = Float64Array.from(a).sort(), m = s.length;
  if (!m) return NaN;
  return m % 2 ? s[(m - 1) / 2] : (s[m / 2 - 1] + s[m / 2]) / 2;
}

// ------------------------------------------------------------------ counts
/**
 * stdformats.read_counts + X[rows]: { matrix (CsrMatrix genes x rows, float32, zeros dropped), genes, where,
 * counts, nnz }. rows: ascending Int32Array of the rows kept, or null (all).
 */
export async function readCounts(ad, which, tag, log, { rows = null, scratch = null, budgetBytes } = {}) {
  const layers = (await ad.isGroup('layers')) ? await ad.keys('layers') : [];
  const rawOk = (await ad.has('raw/X')) && (await ad.has('raw/var'));
  let where;
  if (which === null || which === undefined || which === '' || which === 'auto') where = layers.includes('counts') ? 'layers/counts' : (rawOk ? 'raw/X' : 'X');
  else if (which === 'X' || which === 'raw') {
    where = which === 'raw' ? 'raw/X' : 'X';
    if (which === 'raw' && !rawOk) fail(`[${tag}] --matrix raw: the file has no raw/X`);
  } else {
    if (!layers.includes(which)) fail(`[${tag}] --matrix ${which}: no such layer (layers: ${layers.join(', ') || 'none'})`);
    where = `layers/${which}`;
  }
  const info = await ad.matrixInfo(where);
  const varP = where === 'raw/X' ? 'raw/var' : 'var';
  let names = await ad.index(varP);
  const vk = await ad.keys(varP);
  for (const col of GENE_COLUMNS) {
    if (!vk.includes(col)) continue;
    let c;
    try { c = await ad.column(varP, col); } catch (e) { if (e instanceof ColumnError) continue; throw e; }
    const vals = c.strings();
    if ((c.isCategorical || c.isText) && vals.every((v) => v && v !== 'NA')) { names = vals; break; }
  }
  const [nObs, nVar] = info.shape;
  if (nVar !== names.length) fail(`[${tag}] ${where} has ${nVar} columns for ${names.length} genes`);
  const keep = new Uint8Array(names.length).fill(1);
  if (vk.includes('feature_types')) {
    try {
      const ft = (await ad.column(varP, 'feature_types')).strings().map((v) => v.toLowerCase());
      if (ft.includes('gene expression')) for (let i = 0; i < ft.length; i++) if (ft[i] !== 'gene expression') keep[i] = 0;
    } catch (e) { if (!(e instanceof ColumnError)) throw e; }
  }
  let nCtrl = 0, nOut = 0;
  for (let i = 0; i < names.length; i++) { if (isControl(names[i])) { nCtrl++; keep[i] = 0; } }
  for (let i = 0; i < names.length; i++) if (!keep[i]) nOut++;
  const newIdx = new Int32Array(names.length).fill(-1);
  const kept = [];
  for (let i = 0; i < names.length; i++) if (keep[i]) { newIdx[i] = kept.length; kept.push(names[i]); }
  if (nOut) log(`[${tag}] ${nOut} features left out (${nCtrl} control probes, the rest not Gene Expression)`);
  const G = kept.length;
  const rowMap = new Int32Array(nObs).fill(-1);
  let nRows = 0;
  if (rows) { for (const r of rows) rowMap[r] = nRows++; } else { for (let r = 0; r < nObs; r++) rowMap[r] = r; nRows = nObs; }
  const sample = new Float64Array(Math.min(COUNTS_SAMPLE, Number.MAX_SAFE_INTEGER));
  let ns = 0, nnz = 0, matrix;
  if (info.layout === 'csc') {
    // columns are genes: each kept gene's rows, sorted (X.tocsr().T.tocsr() order)
    const ip = new Float64Array(G + 1), I = [], V = [];
    const perRow = new Float64Array(nObs);
    for await (const b of ad.colBlocks(where)) {
      for (let c = b.c0; c < b.c1; c++) {
        const g = newIdx[c];
        if (g < 0) continue;
        const ent = [];
        for (let t = b.indptr[c - b.c0]; t < b.indptr[c - b.c0 + 1]; t++) {
          const v = b.data[t];
          if (v === 0) continue;
          perRow[b.indices[t]]++; nnz++;
          const r = rowMap[b.indices[t]];
          if (r >= 0) ent.push([r, v]);
        }
        ent.sort((p, q) => p[0] - q[0]);
        for (const [r, v] of ent) { I.push(r); V.push(v); }
        ip[g + 1] = I.length;
      }
    }
    for (let g = 0; g < G; g++) if (ip[g + 1] < ip[g]) ip[g + 1] = ip[g];
    matrix = csrFromArrays(G, nRows, ip, I, V);
    // the first COUNTS_SAMPLE values in row order (rows ascending, genes ascending within a row)
    let R = 0, acc = 0;
    while (R < nObs && acc + perRow[R] <= COUNTS_SAMPLE) acc += perRow[R++];
    const rem = COUNTS_SAMPLE - acc, partial = [];
    for await (const b of ad.colBlocks(where)) {
      for (let c = b.c0; c < b.c1; c++) {
        if (newIdx[c] < 0) continue;
        for (let t = b.indptr[c - b.c0]; t < b.indptr[c - b.c0 + 1]; t++) {
          const v = b.data[t], r = b.indices[t];
          if (v === 0) continue;
          if (r < R && ns < sample.length) sample[ns++] = v;
          else if (r === R && partial.length < rem) partial.push(v);
        }
      }
    }
    for (const v of partial) if (ns < sample.length) sample[ns++] = v;
  } else {
    const B = createCsrBuilder({ nMajor: G, nMinor: nRows, scratch, budgetBytes, name: `std-${tag}` });
    let maj = new Int32Array(1024), val = new Float32Array(1024);
    for await (const b of ad.rowBlocks(where)) {
      for (let r = b.r0; r < b.r1; r++) {
        const a = b.indptr[r - b.r0], e = b.indptr[r - b.r0 + 1];
        if (e - a > maj.length) { maj = new Int32Array(e - a); val = new Float32Array(e - a); }
        let k = 0;
        for (let t = a; t < e; t++) {
          const g = newIdx[b.indices[t]];
          if (g < 0) continue;
          const v = b.data[t];
          if (v === 0) continue;
          if (ns < sample.length) sample[ns++] = v;
          maj[k] = g; val[k++] = v;
        }
        nnz += k;
        const rr = rowMap[r];
        if (rr >= 0 && k) await B.add(rr, maj, val, k);
      }
    }
    matrix = await B.finish();
  }
  const counts = looksLikeCounts(sample, ns);
  log(`[${tag}] counts from ${where}: ${nObs.toLocaleString('en-US')} rows x ${G.toLocaleString('en-US')} genes, nnz ${nnz.toLocaleString('en-US')}`
    + (counts ? '' : " - WARNING these are not whole numbers (normalised values?): SODA's QC, UMAP and marker scores assume counts; the values are shown as they are. --matrix picks another"));
  return { matrix, genes: unique(kept.map(String)), where, counts, nnz };
}

// ------------------------------------------------------------------ obs clusterings -> userclusters CSVs
/** stdformats.obs_clusterings: { cols: Map(name -> string[] per row), colors: Map(name -> Map(cat -> colour)) }. */
export async function obsClusterings(ad, rows, skip = new Set()) {
  const a = await ad.attrs('obs');
  const idxName = a._index ?? '_index';
  const cols = new Map(), colors = new Map();
  for (const name of await ad.columns('obs')) {
    if (skip.has(name) || name === idxName) continue;
    let c;
    try { c = await ad.column('obs', name); } catch (_) { continue; }
    if (!(c.isCategorical || c.isText)) continue;
    let vals = c.strings();
    if (rows) vals = Array.from(rows, (i) => vals[i]);
    cols.set(name, vals);
    const pp = `uns/${name}_colors`;
    if (c.isCategorical && (await ad.has(pp)) && !(await ad.isGroup(pp))) {
      const arr = await ad.array(pp);
      const p = Array.from(arr.data, (x) => pyStr(x, arr.kind));
      const cats = c.categoryStrings();
      if (p.length === cats.length) { const m = new Map(); cats.forEach((k, i) => m.set(k, p[i])); colors.set(name, m); }
    }
  }
  return { cols, colors };
}

/** Python csv.writer (excel dialect, QUOTE_MINIMAL, \r\n) of rows of strings. */
export function csvText(rows) {
  const q = (f) => {
    const s = String(f);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  return rows.map((r) => (r.length === 1 && r[0] === '' ? '""' : r.map(q).join(','))).join('\r\n') + '\r\n';
}

/** stdformats.write_user_tables, in memory: { obs: text | null, umap: text | null } or null when there is nothing. */
export function userTables(barcodes, cols, colors, umap, log, tag, key) {
  if (!cols.size && !umap) return null;
  const out = { layer: key, obs: null, umap: null };
  if (cols.size) {
    const names = [...cols.keys()], used = new Set(names), colNames = new Map();
    for (const n of names) {
      if (colors.has(n)) { let cn = `${n}_color`; while (used.has(cn)) cn += '_'; used.add(cn); colNames.set(n, cn); }
    }
    const rows = [['barcode', ...names, ...names.filter((n) => colNames.has(n)).map((n) => colNames.get(n))]];
    for (let i = 0; i < barcodes.length; i++) {
      rows.push([barcodes[i], ...names.map((n) => cols.get(n)[i]),
        ...names.filter((n) => colNames.has(n)).map((n) => colors.get(n).get(cols.get(n)[i]) ?? '')]);
    }
    out.obs = csvText(rows);
  }
  if (umap) {
    const rows = [['barcode', 'UMAP_1', 'UMAP_2']];
    for (let i = 0; i < barcodes.length; i++) rows.push([barcodes[i], floatRepr(umap[2 * i]), floatRepr(umap[2 * i + 1])]);
    out.umap = csvText(rows);
  }
  log(`[${tag}] ${key}: ${cols.size} obs column(s) kept as your own clusterings`
    + (umap ? ' and obsm X_umap as your own UMAP' : '') + ' (attached at export, userclusters.py)');
  return out;
}

/** A userclusters spec from userTables (prepare's userObs, export's user_specs with auto: true). */
export function userSpec(t) {
  if (!t) return null;
  const spec = { obs: [], umap: null, auto: true };
  if (t.obs) spec.obs.push({ name: 'obs.csv', data: t.obs });
  if (t.umap) spec.umap = { name: 'umap.csv', data: t.umap };
  return spec;
}

// ------------------------------------------------------------------ the layer (stdformats.write_layer)
export async function writeLayer({ key, label, xyPx, matrix, genes, barcodes, spotPx, mpp, kind = null, binUm = null, extra = {}, log, tag }) {
  const t0 = Date.now();
  const n = barcodes.length;
  let meta = { key, label, nBins: n, nGenes: genes.length, binSizeUm: binUm === null || binUm === undefined ? null : pyFloat(binUm),
    spotDiameterPx: pyFloat(spotPx), micronsPerPixel: mpp ? pyFloat(mpp) : null, imageScale: pyFloat(1.0) };
  if (kind === 'cells') {
    meta = { key, label, kind: 'cells', nBins: n, nGenes: genes.length, binSizeUm: null,
      cellDiameterUm: mpp ? pyFloat(pyRound(spotPx * mpp, 2)) : null,
      spotDiameterPx: pyFloat(spotPx), micronsPerPixel: mpp ? pyFloat(mpp) : null, imageScale: pyFloat(1.0) };
  }
  Object.assign(meta, extra);
  const xy = new Float32Array(2 * n);
  let on = 0;
  for (let i = 0; i < 2 * n; i++) xy[i] = xyPx[i];
  for (let i = 0; i < n; i++) if (Number.isFinite(xyPx[2 * i]) && Number.isFinite(xyPx[2 * i + 1])) on++;
  const layer = await makeLayer({ meta, xy, barcodes, genes, matrix });
  log(`[${tag}] ${key}: ${n.toLocaleString('en-US')} ${kind === 'cells' ? 'cells' : 'spots / bins'} (${on.toLocaleString('en-US')} placed) x ${genes.length.toLocaleString('en-US')} genes, `
    + `nnz ${matrix.nnz.toLocaleString('en-US')}, dot ${spotPx.toFixed(1)} px (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  return layer;
}

// ------------------------------------------------------------------ images in memory
/** An in-memory ImageSource over channel planes (each a typed array of H * W). */
export function memSource({ names, planes, width, height, dtype, isRgb = false, kind = 'memory', pixelSizeUm = null, note = '' }) {
  return {
    kind, width, height, nchannels: names.length, names, dtype, isRgb, pixelSizeUm,
    async readBand(c, y0, y1) { return planes[c].subarray(y0 * width, y1 * width); },
    release() {}, async close() {}, describe() { return { layout: 'memory', note }; },
  };
}

/** stdformats._array_source: a uns image (H, W) / (H, W, 3 | 4), float 0..1 or integers. */
export function arrayImageSource(img, tag) {
  const { data, shape, kind } = img;
  const H = shape[0], W = shape[1], n = H * W;
  const C = shape.length === 3 ? shape[2] : 1;
  let a, dtype;
  if (kind === 'f') {
    let mx = -Infinity;
    for (let i = 0; i < data.length; i++) { const v = data[i]; if (v === v && v > mx) mx = v; }
    const top = mx <= 1.0 + 1e-6 ? 1.0 : mx;
    const f32 = data instanceof Float32Array;
    const t = f32 ? F(top) : top;
    const FMAX = f32 ? 3.4028234663852886e38 : Number.MAX_VALUE;
    a = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      let v = data[i];
      if (v !== v) v = 0; else if (v === Infinity) v = FMAX; else if (v === -Infinity) v = -FMAX;
      let x = f32 ? F(F(F(v / t) * 255.0) + 0.5) : (v / t) * 255.0 + 0.5;
      x = x < 0 ? 0 : x > 255 ? 255 : x;
      a[i] = x;
    }
    dtype = 'uint8';
  } else if (data instanceof Uint8Array) { a = data; dtype = 'uint8'; }
  else if (data instanceof Uint16Array) { a = data; dtype = 'uint16'; }
  else {
    a = new Uint16Array(data.length);
    for (let i = 0; i < data.length; i++) { const v = Number(data[i]); a[i] = v < 0 ? 0 : v > 65535 ? 65535 : v; }
    dtype = 'uint16';
  }
  if (shape.length === 3 && (C === 3 || C === 4)) {
    const planes = [0, 1, 2].map(() => new a.constructor(n));
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) planes[c][i] = a[i * C + c];
    return memSource({ names: ['Red', 'Green', 'Blue'], planes, width: W, height: H, dtype, isRgb: true, note: 'uns image' });
  }
  if (shape.length === 2) return memSource({ names: ['Image'], planes: [a], width: W, height: H, dtype, note: 'uns image' });
  fail(`[${tag}] the uns['spatial'] image has shape [${shape.join(', ')}]: not an image`);
}

/** stdformats.density_background: { source, toPx(x, y) -> [px, py], um, background }. xy interleaved float64. */
export function densityBackground(xy, unitsUm, spacing, bgUm, what, log, tag) {
  const n = xy.length / 2;
  let xl0 = Infinity, xl1 = -Infinity, yl0 = Infinity, yl1 = -Infinity, any = false;
  for (let i = 0; i < n; i++) {
    const x = xy[2 * i], y = xy[2 * i + 1];
    if (!(Number.isFinite(x) && Number.isFinite(y))) continue;
    any = true;
    if (x < xl0) xl0 = x; if (x > xl1) xl1 = x; if (y < yl0) yl0 = y; if (y > yl1) yl1 = y;
  }
  if (!any) fail(`[${tag}] no finite positions to draw a background from`);
  let W, H, step, x0, y0, um;
  if (unitsUm) {
    let bg;
    [W, H, bg, x0, y0] = backgroundGrid([xl0, xl1], [yl0, yl1], 1.0 / unitsUm, 10.0, bgUm || BACKGROUND_UM);
    step = bg / unitsUm; um = bg;
  } else {
    step = Math.max(spacing / 4.0, 1e-9);
    const margin = 4 * spacing;
    while (((xl1 - xl0 + 2 * margin) / step) * ((yl1 - yl0 + 2 * margin) / step) > BACKGROUND_MAX_PX) step *= 2;
    W = Math.max(2, Math.ceil((xl1 - xl0 + 2 * margin) / step));
    H = Math.max(2, Math.ceil((yl1 - yl0 + 2 * margin) / step));
    x0 = xl0 - margin; y0 = yl0 - margin; um = null;
  }
  const toPx = (x, y) => [(x - x0) / step, (y - y0) / step];
  const dens = new Density(W, H);
  for (let i = 0; i < n; i++) {
    const x = xy[2 * i], y = xy[2 * i + 1];
    if (!(Number.isFinite(x) && Number.isFinite(y))) continue;
    const [px, py] = toPx(x, y);
    dens.add(px, py);
  }
  const sigma = Math.max(1.0, 0.5 * spacing / step);
  const name = `${what.charAt(0).toUpperCase()}${what.slice(1).toLowerCase()} density (no image)`;
  const source = memSource({ names: [name], planes: [dens.image(sigma)], width: W, height: H, dtype: 'uint8', note: 'density background' });
  log(`[${tag}] no image: background = ${what} density, ${W} x ${H} px`
    + (um ? ` at ${fmtG(um)} µm per pixel` : ' (unit of the positions unknown: no scale bar; --coords-um sets it)'));
  return { source, toPx, um, background: `${what} density` };
}

/** stdformats.Plan */
export class Plan {
  constructor(tag) {
    this.tag = tag; this.source = null; this.pixelSizeUm = null; this.background = null; this.colors = null;
    this.imaging = false; this.steps = []; this.block = {};
  }
}
