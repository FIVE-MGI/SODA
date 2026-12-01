// sectionumap._pca_uncapped (SODA, AGPL-3.0), in JS: PCA of the z-scored (ddof 1), clipped matrix
// without holding it dense, through the "sparse trick":
//   every zero of column j scales to z0_j = max(-mu_j / sd_j, -10), so Z = 1 z0' + S with S sparse;
//   C = (S'S + cs z0' + z0 cs' + n z0 z0' - n m m') / (n - 1), m = z0 + cs / n,
//   top-k eigenvectors of C (float64, eigh.js), sign so each component's largest |loading| is positive,
//   scores = S V + 1 (z0 - m)' V, returned as float32.
// The arithmetic follows numpy/scipy's order step for step (column means as running float64 sums
// over the rows in order, S'S accumulated row by row in row order), so C is the same matrix bit for
// bit up to scipy's own sparse-product order; the eigensolver then agrees with LAPACK to ~1e-12.

import { eighTop } from "./eigh.js";

export const CLIP = 10.0;

// X: { n, p, ptr, col, val } bin-major sparse (explicit entries; val float32 or float64).
// Returns { scores: Float32Array n*k, k, values: Float64Array k (eigenvalues, descending),
//           loadings: Float64Array p*k, mu, sd, z0, m }.
export function sparsePca(X, nPcs, opt = {}) {
  const { n, p, ptr, col, val } = X;
  const inv = 1.0 / n;
  const mu = new Float64Array(p), sq = new Float64Array(p);
  const nnz = Number(ptr[n]);
  for (let q = 0; q < nnz; q++) {
    const x = val[q], j = col[q];
    mu[j] += x * inv;
    sq[j] += (x * x) * inv;
  }
  const sd = new Float64Array(p), z0 = new Float64Array(p);
  const dn = Math.max(n - 1, 1);
  for (let j = 0; j < p; j++) {
    let s = Math.sqrt(Math.max(sq[j] - mu[j] * mu[j], 0) * n / dn);
    if (s === 0) s = 1.0;
    sd[j] = s;
    z0[j] = Math.max(-mu[j] / s, -CLIP);
  }
  // S data, column sums
  const S = new Float64Array(nnz), cs = new Float64Array(p);
  for (let q = 0; q < nnz; q++) {
    const j = col[q];
    let z = (val[q] - mu[j]) / sd[j];
    if (z < -CLIP) z = -CLIP; else if (z > CLIP) z = CLIP;
    const s = z - z0[j];
    S[q] = s;
    cs[j] += s;
  }
  const m = new Float64Array(p);
  for (let j = 0; j < p; j++) m[j] = z0[j] + cs[j] / n;
  // S'S, upper triangle, accumulated row by row (rows in order: the order scipy's product sums in)
  const C = new Float64Array(p * p);
  for (let i = 0; i < n; i++) {
    const a = Number(ptr[i]), b = Number(ptr[i + 1]);
    for (let u = a; u < b; u++) {
      const ja = col[u], sa = S[u], base = ja * p;
      for (let v = u; v < b; v++) {
        const jb = col[v];
        if (jb >= ja) C[base + jb] += sa * S[v];
        else C[jb * p + ja] += sa * S[v];
      }
    }
    if (opt.onRow && (i & 8191) === 0) opt.onRow(i);
  }
  for (let a = 0; a < p; a++) {
    for (let b = a; b < p; b++) {
      const ztz = ((C[a * p + b] + cs[a] * z0[b]) + z0[a] * cs[b]) + n * (z0[a] * z0[b]);
      const c = (ztz - n * (m[a] * m[b])) / dn;
      C[a * p + b] = c;
      C[b * p + a] = c;
    }
  }
  const k = Math.min(nPcs, p);
  const { values, vectors: V } = eighTop(C, p, k);
  // sign: the largest |loading| (first on ties, np.argmax) positive
  for (let c = 0; c < k; c++) {
    let im = 0, best = -1;
    for (let j = 0; j < p; j++) { const a = Math.abs(V[j * k + c]); if (a > best) { best = a; im = j; } }
    if (V[im * k + c] < 0) for (let j = 0; j < p; j++) V[j * k + c] = -V[j * k + c];
  }
  // (z0 - m)' V
  const off = new Float64Array(k);
  for (let j = 0; j < p; j++) { const t = z0[j] - m[j]; for (let c = 0; c < k; c++) off[c] += t * V[j * k + c]; }
  const scores = new Float32Array(n * k), acc = new Float64Array(k);
  for (let i = 0; i < n; i++) {
    acc.fill(0);
    for (let q = Number(ptr[i]), e = Number(ptr[i + 1]); q < e; q++) {
      const s = S[q], o = col[q] * k;
      for (let c = 0; c < k; c++) acc[c] += s * V[o + c];
    }
    for (let c = 0; c < k; c++) scores[i * k + c] = acc[c] + off[c];
  }
  return { scores, k, values, loadings: V, mu, sd, z0, m };
}

// A dense rows x cols matrix (row-major, float64) as the bin-major sparse sparsePca takes, dropping
// exact zeros like scipy.sparse.csr_matrix(dense) does (sectionumap.write_feature_umap).
export function denseToSparse(F, n, p) {
  let nnz = 0;
  for (let q = 0; q < n * p; q++) if (F[q] !== 0) nnz++;
  const ptr = new Float64Array(n + 1), col = p <= 65535 ? new Uint16Array(nnz) : new Uint32Array(nnz);
  const val = new Float64Array(nnz);
  let o = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < p; j++) { const x = F[i * p + j]; if (x !== 0) { col[o] = j; val[o++] = x; } }
    ptr[i + 1] = o;
  }
  return { n, p, ptr, col, val };
}
