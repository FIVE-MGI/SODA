// Circle -> UMAP chunks (reference/soda-main/hvgchunks.py): the top 2000 highly variable genes, bin-major,
// cut into squares of tissue. hvg/genes.json, hvg/index.json, hvg/<tx>_<ty>.bin + the manifest `hvg` entry.
//
// select_hvg runs on scipy float32 sparse matrices; every float32 step is mirrored:
//   Xn = diags(fround(1e4/lib)) @ X[ok]      -> fround(scale * x)
//   Xn.data = log1p(Xn.data)                  -> np.log1p float32 (log1pF32)
//   mu  = Xn.mean(0)                          -> column sum of fround(v * fround(1/n)), float32, in row order
//   var = Xn.multiply(Xn).mean(0) - mu*mu     -> same on fround(v*v), then fround(m2 - fround(mu*mu))
//   disp = log(max(var,1e-12)/max(mu,1e-12)) -> numpy's float32 SIMD log (logF32), 1e-12 as float32
//   z per mean bin: float32 mean/std (pairwise sums), stored in float64; stable argsort of -z.
// The column sums run in row order, which is each gene's order in the gene-major matrix, so one gene-major
// pass computes them without a transpose.

import { F, logF32, log1pF32, sumF32, rint, Grow } from './num.js';
import { pyDumps, pyFloat, utf8 } from './pyjson.js';
import { createCsrBuilder } from './csr.js';
import { mark } from '../sinks/scratch.js';

export const DEFAULT_N_HVG = 2000;
export const DEFAULT_CHUNK_UM = 500.0;
export const MIN_UMI = 10;
const BARCODE = /s_\d{3}um_\d{5}_\d{5}|[ACGT]{16}-1/;
const E12 = F(1e-12), E3 = F(1e-3);

/** np.linspace(start, stop, num) with float32 start/stop (float32 arithmetic). */
export function linspaceF32(start, stop, num) {
  const div = num - 1;
  const delta = F(stop - start);
  const step = F(delta / div);
  const y = new Float32Array(num);
  for (let i = 0; i < num; i++) y[i] = i;
  if (div > 0) {
    if (step === 0) { for (let i = 0; i < num; i++) y[i] = F(F(y[i] / div) * delta); }
    else for (let i = 0; i < num; i++) y[i] = F(y[i] * step);
  } else for (let i = 0; i < num; i++) y[i] = F(y[i] * delta);
  for (let i = 0; i < num; i++) y[i] = F(y[i] + start);
  if (num > 1) y[num - 1] = stop;
  return y;
}

/** np.digitize(x, edges) for increasing edges, right=False: count of edges <= x. */
export function digitize(x, edges) {
  let lo = 0, hi = edges.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (edges[mid] <= x) lo = mid + 1; else hi = mid; }
  return lo;
}

/** scipy float32 column mean of one column's values (in row order) over n rows, and of their squares. */
export function colStatsF32(vals, n) {
  const inv = F(1 / n);
  let s = 0, s2 = 0;
  for (let k = 0; k < vals.length; k++) {
    const v = vals[k];
    s = F(s + F(v * inv));
    s2 = F(s2 + F(F(v * v) * inv));
  }
  return { mean: s, sqmean: s2 };
}

/** Per-row library size: X.sum(1) of the bins x genes float32 CSR (reduceat in gene order).
 *  Counts are integers, so the float32 sum is exact while partial sums stay below 2^24; exactness is checked
 *  and reported (exact = false means the last bit may differ from numpy's pairwise order). */
async function librarySizes(layer) {
  const B = layer.nBins;
  const lib64 = new Float64Array(B);
  let integral = true;
  for await (const blk of layer.matrix.iter()) {
    const { indices, data } = blk;
    for (let k = 0; k < indices.length; k++) { const v = data[k]; lib64[indices[k]] += v; if (integral && v !== Math.floor(v)) integral = false; }
  }
  const lib = new Float32Array(B);
  let exact = integral;
  for (let i = 0; i < B; i++) { lib[i] = lib64[i]; if (lib64[i] >= 16777216) exact = false; }
  return { lib, exact };
}

/** hvgchunks.select_hvg on the layer's gene-major matrix. Returns ascending gene indices. */
export async function selectHvg(layer, lib, ok, nTop = DEFAULT_N_HVG) {
  const G = layer.genes.length, m = layer.matrix;
  let nOk = 0;
  for (let i = 0; i < ok.length; i++) nOk += ok[i];
  const scale = new Float32Array(layer.nBins);
  for (let i = 0; i < layer.nBins; i++) if (ok[i]) scale[i] = F(1e4 / lib[i]);
  const inv = F(1 / nOk);
  const mu = new Float32Array(G), vr = new Float32Array(G);
  for await (const blk of m.iter()) {
    const { indices, data } = blk;
    for (let g = blk.m0; g < blk.m1; g++) {
      let s = 0, s2 = 0;
      for (let k = m.indptr[g] - blk.base, e = m.indptr[g + 1] - blk.base; k < e; k++) {
        const b = indices[k];
        if (!ok[b]) continue;
        const x = F(scale[b] * data[k]);
        if (x === 0) continue;                       // csr_matmat drops products that are exactly zero
        const v = log1pF32(x);
        s = F(s + F(v * inv));
        const v2 = F(v * v);
        if (v2 !== 0) s2 = F(s2 + F(v2 * inv));      // csr elementwise multiply drops zeros too
      }
      mu[g] = s;
      vr[g] = F(s2 - F(s * s));
    }
  }
  const disp = new Float32Array(G);
  const expressed = new Uint8Array(G);
  let anyExpr = false, mn = Infinity, mx = -Infinity;
  const lm = new Float32Array(G);
  for (let g = 0; g < G; g++) {
    const a = vr[g] >= E12 || vr[g] !== vr[g] ? vr[g] : E12;   // np.maximum propagates NaN
    const b = mu[g] >= E12 || mu[g] !== mu[g] ? mu[g] : E12;
    disp[g] = logF32(F(a / b));
    expressed[g] = mu[g] > E3 ? 1 : 0;
    lm[g] = log1pF32(mu[g]);
    if (expressed[g]) { anyExpr = true; if (lm[g] < mn) mn = lm[g]; if (lm[g] > mx) mx = lm[g]; }
  }
  if (!anyExpr) return new Int32Array(0);
  const edges = linspaceF32(mn, mx, 21).subarray(1, 20);
  const bins = new Int32Array(G);
  for (let g = 0; g < G; g++) bins[g] = digitize(lm[g], edges);
  const z = new Float64Array(G).fill(-Infinity);
  const groups = new Map();
  for (let g = 0; g < G; g++) if (expressed[g]) { let a = groups.get(bins[g]); if (!a) groups.set(bins[g], a = []); a.push(g); }
  for (const gs of groups.values()) {
    const d = Float32Array.from(gs, (g) => disp[g]);
    const n = d.length;
    const mean = F(sumF32(d) / n);
    const sq = new Float32Array(n);
    for (let i = 0; i < n; i++) { const t = F(d[i] - mean); sq[i] = F(t * t); }
    const s = F(Math.sqrt(F(sumF32(sq) / n)));
    const den = s > 0 ? s : 1.0;
    for (let i = 0; i < n; i++) z[gs[i]] = F(F(d[i] - mean) / den);
  }
  // np.argsort(-z, kind="stable"), NaN last; keep finite; first nTop; sort ascending
  const idx = Array.from({ length: G }, (_, i) => i);
  const key = (i) => -z[i];
  idx.sort((p, q) => {
    const a = key(p), b = key(q);
    const an = a !== a, bn = b !== b;
    if (an || bn) return an && bn ? p - q : an ? 1 : -1;
    return a < b ? -1 : a > b ? 1 : p - q;
  });
  const sel = [];
  for (const i of idx) { if (Number.isFinite(z[i])) { sel.push(i); if (sel.length === nTop) break; } }
  return Int32Array.from(sel).sort();
}

/**
 * hvgchunks.write_hvg_chunks for one layer: writes `${dir}/hvg/...` through the sink.
 * Returns the manifest `hvg` entry, or null (fewer than 50 rows with >= 10 UMI).
 */
export async function writeHvgChunks(layer, sink, dir, mpp, { nTop = DEFAULT_N_HVG, chunkUm = DEFAULT_CHUNK_UM, scratch = null, budgetBytes, log = () => {} } = {}) {
  const B = layer.nBins, xy = layer.xy;
  const { lib, exact } = await librarySizes(layer);
  if (!exact) log(`[hvg] ${layer.key}: WARNING library sizes are not integer counts below 2^24; the last bit of lib may differ from numpy`);
  const ok = new Uint8Array(B);
  let nOk = 0;
  for (let i = 0; i < B; i++) if (layer.rowOf[i] >= 0 && lib[i] >= MIN_UMI) { ok[i] = 1; nOk++; }
  if (nOk < 50) { log(`[hvg] ${layer.key}: only ${nOk} bins with >= ${MIN_UMI} UMI, skipped`); return null; }
  mark(`${layer.key} hvg library sizes`);
  const cols = await selectHvg(layer, lib, ok, nTop);
  mark(`${layer.key} hvg select`);
  const genes = Array.from(cols, (i) => layer.genes[i]);
  const colPos = new Int32Array(layer.genes.length).fill(-1);
  cols.forEach((g, j) => { colPos[g] = j; });

  // the chunks: kept bins ordered by chunk (tx, ty), ascending within a chunk
  const chunkPx = mpp ? rint(chunkUm / +mpp) : 1024;
  const keep = [];
  for (let i = 0; i < B; i++) if (layer.rowOf[i] >= 0) keep.push(i);
  const tx = new Float64Array(keep.length), ty = new Float64Array(keep.length);
  keep.forEach((b, k) => { tx[k] = Math.floor(xy[2 * b] / chunkPx); ty[k] = Math.floor(xy[2 * b + 1] / chunkPx); });
  const order = Array.from({ length: keep.length }, (_, k) => k);
  order.sort((p, q) => tx[p] - tx[q] || ty[p] - ty[q] || keep[p] - keep[q]);
  // Xs = X[:, cols] bin-major, its majors in chunk order (rank[bin]; bins not kept after them): each chunk's rows
  // are then one contiguous range, read at once. Per bin the columns come out ascending, as before.
  const rank = new Int32Array(B).fill(-1);
  order.forEach((k, r) => { rank[keep[k]] = r; });
  for (let i = 0, r = keep.length; i < B; i++) if (rank[i] < 0) rank[i] = r++;
  let hvgNnz = 0;
  for (const g of cols) hvgNnz += layer.matrix.indptr[g + 1] - layer.matrix.indptr[g];
  const bld = createCsrBuilder({ nMajor: B, nMinor: cols.length, scratch, budgetBytes, expectedNnz: hvgNnz, name: `hvg-${layer.key}` });
  {
    const m = layer.matrix, ip = m.indptr;
    let j = 0, tmp = new Int32Array(0);
    // read the selected genes in runs: a run takes the next selected gene while the genes skipped in between
    // hold few entries (GAP) and the run stays under RUN entries
    const RUN = 1 << 22, GAP = 1 << 18;
    while (j < cols.length) {
      let j1 = j + 1;
      while (j1 < cols.length && ip[cols[j1]] - ip[cols[j1 - 1] + 1] <= GAP && ip[cols[j1] + 1] - ip[cols[j]] <= RUN) j1++;
      const blk = await m.read(cols[j], cols[j1 - 1] + 1);
      for (let t = j; t < j1; t++) {
        const g = cols[t];
        const a = ip[g] - blk.base, b = ip[g + 1] - blk.base;
        if (tmp.length < b - a) tmp = new Int32Array(Math.max(b - a, 2 * tmp.length));
        const maj = tmp.subarray(0, b - a);
        for (let k = a; k < b; k++) maj[k - a] = rank[blk.indices[k]];
        // one "minor" (= hvg column t) at a time, its bins (as chunk-order ranks) as the majors
        await bld.add(t, maj, blk.data.subarray(a, b));
      }
      j = j1;
    }
  }
  const Xs = await bld.finish();
  mark(`${layer.key} hvg transpose`);
  const xip = Xs.indptr;
  let held = null;               // Xs rows [held.r0, held.r1) in memory (several chunks read at once)

  const chunks = [];
  let total = 0;
  for (let s = 0; s < order.length;) {
    let e = s + 1;
    while (e < order.length && tx[order[e]] === tx[order[s]] && ty[order[e]] === ty[order[s]]) e++;
    const bins = order.slice(s, e).map((k) => keep[k]);
    const n = bins.length;
    // the chunk's rows are Xs rows s..e-1 (chunk order); read whole chunks, about 4 M entries at a time
    if (!held || e > held.r1) {
      let r1 = e;
      while (r1 < order.length && xip[r1 + 1] - xip[s] <= (1 << 22)) r1++;
      held = { r0: s, r1, ...(await Xs.read(s, r1)) };
    }
    const ip = new Uint32Array(n + 1);
    const gi = new Grow(Uint16Array, 1024), cnt = new Grow(Uint16Array, 1024);
    for (let r = 0; r < n; r++) {
      for (let k = xip[s + r] - held.base, k1 = xip[s + r + 1] - held.base; k < k1; k++) {
        gi.push(held.indices[k]);
        cnt.push(Math.min(rint(held.data[k]), 65535));
      }
      ip[r + 1] = gi.n;
    }
    const nnz = gi.n;
    const buf = new Uint8Array(4 + n * 4 + n * 4 + (n + 1) * 4 + nnz * 2 + nnz * 2);
    const dv = new DataView(buf.buffer);
    let o = 0;
    dv.setUint32(o, n, true); o += 4;
    for (const b of bins) { dv.setUint32(o, layer.rowOf[b], true); o += 4; }
    for (const b of bins) { dv.setFloat32(o, lib[b], true); o += 4; }
    for (let r = 0; r <= n; r++) { dv.setUint32(o, ip[r], true); o += 4; }
    const giv = gi.view(), cv = cnt.view();
    for (let k = 0; k < nnz; k++) { dv.setUint16(o, giv[k], true); o += 2; }
    for (let k = 0; k < nnz; k++) { dv.setUint16(o, cv[k], true); o += 2; }
    const cx = tx[order[s]], cy = ty[order[s]];
    await sink.write(`${dir}/hvg/${cx}_${cy}.bin`, buf);
    chunks.push({ tx: cx, ty: cy, n, bytes: buf.length });
    total += buf.length;
    s = e;
  }
  await Xs.free();
  const index = { chunkPx, chunkUm: pyFloat(chunkUm), nGenes: genes.length, minUmi: MIN_UMI,
    selection: 'seurat dispersion, log1p CP10k, whole section', chunks };
  for (const [name, obj] of [['genes.json', genes], ['index.json', index]]) {
    const txt = pyDumps(obj, { compact: true });
    if (BARCODE.test(txt)) throw new Error(`[hvg] REFUSING to write ${name}: it contains a barcode`);
    await sink.write(`${dir}/hvg/${name}`, utf8(txt));
  }
  log(`[hvg] ${layer.key}: ${genes.length} genes, ${chunks.length} chunks of ${chunkUm} um, ${(total / 1e6).toFixed(1)} MB`);
  return { entry: { nGenes: genes.length, chunkPx, chunks: chunks.length, bytes: total }, genes, cols, lib, ok };
}
