// Layer bookkeeping and the highly-variable-gene choice of SODA's hvgchunks.select_hvg, over the
// layer's gene-major CSR (docs/contracts/analysis.md "Layer"), never transposing the whole matrix.
//
// select_hvg runs in float32 in numpy/scipy. Every float32 step is reproduced in the same order
// (scipy's sparse mean = per gene a float32 running sum over the bins in order of f32(x * f32(1/n));
// numpy's np.std / mean = pairwise sums; linspace / digitize in float32), so the same genes come out.
// np.log of the dispersion uses the expression core's bit-exact port of numpy's AVX2 float32 log
// (src/expr/num.js logF32). log1p stays Math.fround(Math.log1p(x)), as in the core: numpy calls the C
// library's log1pf, which is 1 ulp off a correctly rounded value in a few % of inputs.

import { fr, std32, mean32 } from "./numeric.js";
import { logF32 } from "../expr/num.js";

export const MIN_UMI = 10;
export const DEFAULT_N_HVG = 2000;

// Gene-major access to a layer's counts, whatever holds them: the plain arrays of docs/contracts/analysis.md
// (indptr / indices / data) or the expression core's CsrMatrix (layer.matrix, src/expr/csr.js: in memory, or
// spilled to scratch and read back in blocks of whole genes). Every pass below goes through it, so a layer
// bigger than memory is streamed, never loaded whole.
//   src.blocks(maxNnz)  async iterator of { m0, m1, indices, data, base } over all genes, in order
//   geneRuns(src, cols) async iterator of the same over the given ascending genes (consecutive ones together)
export function geneSource(layer) {
  const G = layer.genes.length;
  if (layer.matrix) {
    const m = layer.matrix;
    return { indptr: m.indptr, nnz: Number(m.indptr[G]), blocks: (maxNnz) => m.iter(maxNnz), read: (g0, g1) => m.read(g0, g1) };
  }
  const { indptr, indices, data } = layer;
  return {
    indptr, nnz: Number(indptr[G]),
    async *blocks() { yield { m0: 0, m1: G, indices, data, base: 0 }; },
    async read(g0, g1) {
      const a = Number(indptr[g0]), b = Number(indptr[g1]);
      return { indices: indices.subarray(a, b), data: data.subarray(a, b), base: a };
    },
  };
}

export async function* geneRuns(src, cols, maxNnz = 1 << 22) {
  const ip = src.indptr;
  let i = 0;
  while (i < cols.length) {
    let j = i + 1;
    while (j < cols.length && cols[j] === cols[j - 1] + 1 && Number(ip[cols[j] + 1]) - Number(ip[cols[i]]) <= maxNnz) j++;
    const m0 = cols[i], m1 = cols[j - 1] + 1;
    yield { m0, m1, ...(await src.read(m0, m1)) };
    i = j;
  }
}

// Row space and library sizes of a layer.
//   onImage[b] = 1 when bin b has a position (positions.bin keeps only those, in order)
//   rowOf[b]   = its positions.bin row, -1 when off the image
//   lib[b]     = UMI over all genes, float32 (X.sum(1) - exact for integer counts)
export async function layerBasics(layer) {
  const B = layer.nBins, xy = layer.xy;
  const onImage = new Uint8Array(B), rowOf = new Int32Array(B);
  let nRows = 0;
  for (let b = 0; b < B; b++) {
    if (!Number.isNaN(xy[2 * b])) { onImage[b] = 1; rowOf[b] = nRows++; } else rowOf[b] = -1;
  }
  const lib64 = new Float64Array(B), src = geneSource(layer);
  for await (const { indices, data } of src.blocks()) for (let q = 0; q < indices.length; q++) lib64[indices[q]] += data[q];
  const lib = Float32Array.from(lib64);
  return { onImage, rowOf, nRows, lib, nnz: src.nnz };
}

// hvgchunks.select_hvg(X, lib, ok, n_top): ascending column indices (Uint32Array).
// ok: Uint8Array per bin.
// The layer's genes must list their bins in ascending order (the order scipy sums in).
export async function selectHvg(layer, lib, ok, nTop = DEFAULT_N_HVG) {
  const G = layer.genes.length, B = layer.nBins, src = geneSource(layer), indptr = src.indptr;
  let n = 0;
  const d = new Float32Array(B);
  for (let b = 0; b < B; b++) if (ok[b]) { n++; d[b] = fr(1e4 / lib[b]); }
  const inv = fr(1.0 / n);
  const mu = new Float32Array(G), sq = new Float32Array(G);
  for await (const { m0, m1, indices, data, base } of src.blocks()) for (let g = m0; g < m1; g++) {
    let s1 = 0, s2 = 0;
    for (let q = Number(indptr[g]) - base, e = Number(indptr[g + 1]) - base; q < e; q++) {
      const b = indices[q];
      if (!ok[b]) continue;
      const x = fr(Math.log1p(fr(d[b] * data[q])));
      s1 = fr(s1 + fr(x * inv));
      s2 = fr(s2 + fr(fr(x * x) * inv));
    }
    mu[g] = s1; sq[g] = s2;
  }
  const tiny = fr(1e-12), thr = fr(1e-3);
  const disp = new Float32Array(G), lm = new Float32Array(G), expressed = new Uint8Array(G);
  let anyExpr = false, lo = Infinity, hi = -Infinity;
  for (let g = 0; g < G; g++) {
    const v = fr(sq[g] - fr(mu[g] * mu[g]));
    disp[g] = logF32(fr(Math.max(v, tiny) / Math.max(mu[g], tiny)));
    lm[g] = fr(Math.log1p(mu[g]));
    if (mu[g] > thr) {
      expressed[g] = 1; anyExpr = true;
      if (lm[g] < lo) lo = lm[g];
      if (lm[g] > hi) hi = lm[g];
    }
  }
  if (!anyExpr) return new Uint32Array(0);
  // np.linspace(lo, hi, 21)[1:-1] in float32, then np.digitize (right=False): edges <= x
  const delta = fr(hi - lo), step = fr(delta / 20), edges = new Float32Array(19);
  for (let i = 1; i < 20; i++) edges[i - 1] = step === 0 ? fr(fr(fr(i / 20) * delta) + lo) : fr(fr(i * step) + lo);
  const bin = new Uint8Array(G);
  for (let g = 0; g < G; g++) {
    let c = 0;
    while (c < 19 && edges[c] <= lm[g]) c++;
    bin[g] = c;
  }
  const z = new Float64Array(G).fill(-Infinity);
  for (let bb = 0; bb <= 19; bb++) {
    const members = [];
    for (let g = 0; g < G; g++) if (expressed[g] && bin[g] === bb) members.push(g);
    if (!members.length) continue;
    const dv = Float32Array.from(members, (g) => disp[g]);
    const s = std32(dv), m = mean32(dv), div = s > 0 ? s : 1.0;
    for (let i = 0; i < members.length; i++) z[members[i]] = fr(fr(dv[i] - m) / div);
  }
  const order = [];
  for (let g = 0; g < G; g++) if (Number.isFinite(z[g])) order.push(g);
  order.sort((a, b) => (z[a] > z[b] ? -1 : z[a] < z[b] ? 1 : a - b));
  return Uint32Array.from(order.slice(0, nTop)).sort();
}

// Per bin, how many of the given (ascending) gene columns are stored for it (scipy's indptr diff of
// X[:, cols]).
export async function detectedCount(layer, cols) {
  const det = new Uint32Array(layer.nBins);
  for await (const { indices } of geneRuns(geneSource(layer), cols)) for (let q = 0; q < indices.length; q++) det[indices[q]]++;
  return det;
}

// Bin-major copy of the log1p CP10k values of the given columns for the given bins (sectionumap's
// Xn[:, cols] after `Xn = diags(1e4 / lib[bins]) @ X[bins]; Xn.data = log1p` - all float32).
// Returns { n, p, ptr: Uint32Array|Float64Array(n+1), col: Uint16Array|Uint32Array, val: Float32Array }.
export async function binMajorLogNorm(layer, lib, bins, cols) {
  const B = layer.nBins, n = bins.length, p = cols.length, src = geneSource(layer), indptr = src.indptr;
  const jOf = new Map();
  cols.forEach((g, j) => jOf.set(g, j));
  const pos = new Int32Array(B).fill(-1);
  for (let i = 0; i < n; i++) pos[bins[i]] = i;
  const cnt = new Float64Array(n + 1);
  let nnz = 0;
  for await (const { indices } of geneRuns(src, cols)) for (let q = 0; q < indices.length; q++) {
    const r = pos[indices[q]];
    if (r >= 0) { cnt[r + 1]++; nnz++; }
  }
  for (let i = 0; i < n; i++) cnt[i + 1] += cnt[i];
  const ptr = nnz < 4294967295 ? Uint32Array.from(cnt) : cnt;
  const fill = Float64Array.from(cnt.subarray(0, n));
  const col = p <= 65535 ? new Uint16Array(nnz) : new Uint32Array(nnz), val = new Float32Array(nnz);
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = fr(1e4 / lib[bins[i]]);
  for await (const { m0, m1, indices, data, base } of geneRuns(src, cols)) for (let g = m0; g < m1; g++) {
    const j = jOf.get(g);
    for (let q = Number(indptr[g]) - base, e = Number(indptr[g + 1]) - base; q < e; q++) {
      const r = pos[indices[q]];
      if (r < 0) continue;
      const o = fill[r]++;
      col[o] = j;
      val[o] = fr(Math.log1p(fr(f[r] * data[q])));
    }
  }
  return { n, p, ptr, col, val };
}
