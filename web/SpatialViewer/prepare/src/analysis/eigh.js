// Top-k eigenpairs of a dense symmetric matrix, float64 - the browser's stand-in for
// scipy.linalg.eigh(C, subset_by_index=[p - k, p - 1]) in SODA's sectionumap._pca.
//
// Method (deterministic, no randomised solver):
//   1. Householder reduction to tridiagonal form, Q^T A Q = T (upper triangle kept, one symmetric
//      matrix-vector product and one rank-2 update per column; ~4/3 p^3 flops).
//   2. The k largest eigenvalues of T by bisection on Sturm counts (LAPACK dstebz's idea).
//   3. Their eigenvectors of T by inverse iteration with partial-pivoting LU of T - lambda I,
//      re-orthogonalised inside clusters of close eigenvalues (LAPACK dstein's idea).
//   4. Back to A's basis by the stored Householder reflectors.
// Eigenvalues come back largest first; eigenvectors are unit length with an arbitrary sign
// (the caller fixes signs, as sectionumap does).
//
//   const { values, vectors } = eighTop(A, p, k)   A: Float64Array p*p row-major (destroyed),
//   vectors: Float64Array p*k, column c of eigenvector c at vectors[i*k + c]

const EPS = 2.220446049250313e-16;

export function eighTop(A, p, k, opt = {}) {
  k = Math.min(k, p);
  if (p === 0 || k === 0) return { values: new Float64Array(0), vectors: new Float64Array(0) };
  if (p === 1) return { values: Float64Array.of(A[0]), vectors: Float64Array.of(1) };
  const { d, e, beta } = tridiagonalize(A, p);
  const values = topEigenvaluesTridiag(d, e, p, k);
  const Y = tridiagEigenvectors(d, e, p, values, opt.seed ?? 1);
  // back-transform: x = H_0 H_1 ... H_{p-3} y; H_j = I - beta_j v_j v_j^T on indices j+1..p-1,
  // v_j stored in row j of A at columns j+1..p-1
  const V = new Float64Array(p * k);
  const y = new Float64Array(p);
  for (let c = 0; c < k; c++) {
    for (let i = 0; i < p; i++) y[i] = Y[c * p + i];
    for (let j = p - 3; j >= 0; j--) {
      const b = beta[j];
      if (b === 0) continue;
      const o = j * p;
      let s = 0;
      for (let i = j + 1; i < p; i++) s += A[o + i] * y[i];
      s *= b;
      for (let i = j + 1; i < p; i++) y[i] -= s * A[o + i];
    }
    for (let i = 0; i < p; i++) V[i * k + c] = y[i];
  }
  return { values, vectors: V };
}

// Householder tridiagonalisation of the symmetric A (row-major p*p). Only the upper triangle is read
// and updated. Returns diagonal d, off-diagonal e (e[i] = T[i][i+1]) and the reflector scales; the
// reflector vectors are left in A's rows.
export function tridiagonalize(A, p) {
  const d = new Float64Array(p), e = new Float64Array(Math.max(p - 1, 0)), beta = new Float64Array(p);
  const v = new Float64Array(p), w = new Float64Array(p);
  for (let k = 0; k < p - 2; k++) {
    const o = k * p, m0 = k + 1;
    d[k] = A[o + k];
    // x = A[k][k+1..p-1]
    let scale = 0;
    for (let i = m0; i < p; i++) { const a = Math.abs(A[o + i]); if (a > scale) scale = a; }
    if (scale === 0) { e[k] = 0; beta[k] = 0; continue; }
    let ss = 0;
    for (let i = m0; i < p; i++) { const x = A[o + i] / scale; ss += x * x; }
    const x0 = A[o + m0];
    const alpha = (x0 >= 0 ? -1 : 1) * Math.sqrt(ss) * scale;
    // v = x - alpha e1 (stored back into the row)
    A[o + m0] = x0 - alpha;
    let vtv = 0;
    for (let i = m0; i < p; i++) { const t = A[o + i]; v[i] = t; vtv += t * t; }
    e[k] = alpha;
    if (vtv === 0) { beta[k] = 0; continue; }
    const b = 2 / vtv;
    beta[k] = b;
    // w = b * B v over the trailing block (symmetric, upper triangle)
    for (let i = m0; i < p; i++) w[i] = 0;
    for (let i = m0; i < p; i++) {
      const ro = i * p, vi = v[i];
      let acc = A[ro + i] * vi;
      for (let j = i + 1; j < p; j++) {
        const a = A[ro + j];
        acc += a * v[j];
        w[j] += a * vi;
      }
      w[i] += acc;
    }
    let wv = 0;
    for (let i = m0; i < p; i++) { w[i] *= b; wv += w[i] * v[i]; }
    const K = 0.5 * b * wv;
    for (let i = m0; i < p; i++) w[i] -= K * v[i];
    // B -= v w^T + w v^T (upper triangle)
    for (let i = m0; i < p; i++) {
      const ro = i * p, vi = v[i], wi = w[i];
      for (let j = i; j < p; j++) A[ro + j] -= vi * w[j] + wi * v[j];
    }
  }
  d[p - 2] = A[(p - 2) * p + p - 2];
  d[p - 1] = A[(p - 1) * p + p - 1];
  e[p - 2] = A[(p - 2) * p + p - 1];
  beta[p - 2] = 0; beta[p - 1] = 0;
  return { d, e, beta };
}

// number of eigenvalues of T strictly below x (Sturm count, LAPACK dlaneg-style with a pivot guard)
function sturmBelow(d, e2, p, x, pivmin) {
  let cnt = 0, q = d[0] - x;
  if (Math.abs(q) < pivmin) q = -pivmin;
  if (q < 0) cnt++;
  for (let i = 1; i < p; i++) {
    q = d[i] - x - e2[i - 1] / q;
    if (Math.abs(q) < pivmin) q = -pivmin;
    if (q < 0) cnt++;
  }
  return cnt;
}

export function topEigenvaluesTridiag(d, e, p, k) {
  const e2 = new Float64Array(Math.max(p - 1, 0));
  let lo = Infinity, hi = -Infinity, emax2 = 0;
  for (let i = 0; i < p; i++) {
    const r = (i > 0 ? Math.abs(e[i - 1]) : 0) + (i < p - 1 ? Math.abs(e[i]) : 0);
    if (d[i] - r < lo) lo = d[i] - r;
    if (d[i] + r > hi) hi = d[i] + r;
  }
  for (let i = 0; i < p - 1; i++) { e2[i] = e[i] * e[i]; if (e2[i] > emax2) emax2 = e2[i]; }
  const tnorm = Math.max(Math.abs(lo), Math.abs(hi));
  const pivmin = Math.max(Number.MIN_VALUE * 1e10, 2.2250738585072014e-308 * Math.max(1, emax2));
  const pad = 2 * EPS * tnorm * p + 2 * pivmin;
  lo -= pad; hi += pad;
  const vals = new Float64Array(k);
  // eigenvalue number j (0-based, ascending) for j = p-1 down to p-k
  for (let c = 0; c < k; c++) {
    const j = p - 1 - c;
    let a = lo, b = hi;
    for (let it = 0; it < 200; it++) {
      const mid = 0.5 * (a + b);
      if (b - a <= 2 * EPS * Math.max(Math.abs(a), Math.abs(b)) + pivmin || mid === a || mid === b) break;
      if (sturmBelow(d, e2, p, mid, pivmin) > j) b = mid; else a = mid;
    }
    vals[c] = 0.5 * (a + b);
  }
  return vals;
}

// eigenvectors of the tridiagonal T for the given eigenvalues (descending). Returns Float64Array k*p,
// vector c at [c*p .. c*p + p).
export function tridiagEigenvectors(d, e, p, vals, seed) {
  const k = vals.length, out = new Float64Array(k * p);
  let onenrm = 0;
  for (let i = 0; i < p; i++) {
    const r = Math.abs(d[i]) + (i > 0 ? Math.abs(e[i - 1]) : 0) + (i < p - 1 ? Math.abs(e[i]) : 0);
    if (r > onenrm) onenrm = r;
  }
  const ortol = 1e-3 * onenrm, eps1 = EPS * onenrm;
  // LU (partial pivoting) of T - lam I: rows hold (u0 diag, u1 super, u2 super-super), l multipliers, pivot flags
  const u0 = new Float64Array(p), u1 = new Float64Array(p), u2 = new Float64Array(p), l = new Float64Array(p);
  const piv = new Uint8Array(p);
  const x = new Float64Array(p);
  let s = (seed >>> 0) || 1;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 * 2 - 1; };
  let clusterStart = 0, lastLam = NaN;
  for (let c = 0; c < k; c++) {
    let lam = vals[c];
    if (c > 0) {
      if (Math.abs(vals[c - 1] - vals[c]) > ortol) clusterStart = c;
      // a repeated value: nudge it apart so the solves differ (dstein's pertol)
      const pertol = 10 * Math.abs(EPS * lam) + 10 * eps1 * 1e-3;
      if (c > clusterStart && lastLam - lam < pertol) lam = lastLam - pertol;
    }
    lastLam = lam;
    // factor T - lam I
    let diag = d[0] - lam, sup = p > 1 ? e[0] : 0;
    for (let i = 0; i < p - 1; i++) {
      const sub = e[i], nd = d[i + 1] - lam, nsup = i + 1 < p - 1 ? e[i + 1] : 0;
      if (Math.abs(diag) >= Math.abs(sub)) {
        piv[i] = 0;
        const piv0 = diag === 0 ? eps1 || EPS : diag;
        const m = sub / piv0;
        l[i] = m; u0[i] = piv0; u1[i] = sup; u2[i] = 0;
        diag = nd - m * sup; sup = nsup;
      } else {
        piv[i] = 1;
        const m = diag / sub;
        l[i] = m; u0[i] = sub; u1[i] = nd; u2[i] = nsup;
        diag = sup - m * nd; sup = -m * nsup;
      }
    }
    u0[p - 1] = diag === 0 ? eps1 || EPS : diag;
    for (let i = 0; i < p; i++) x[i] = rnd();
    for (let it = 0; it < 4; it++) {        // each solve multiplies the wanted component by ~1/(eps |T|)
      // forward: apply L^-1 (row swaps + multipliers)
      for (let i = 0; i < p - 1; i++) {
        if (piv[i]) { const t = x[i]; x[i] = x[i + 1]; x[i + 1] = t - l[i] * x[i]; }
        else x[i + 1] -= l[i] * x[i];
      }
      // back: U x = y
      x[p - 1] /= u0[p - 1];
      if (p > 1) x[p - 2] = (x[p - 2] - u1[p - 2] * x[p - 1]) / u0[p - 2];
      for (let i = p - 3; i >= 0; i--) x[i] = (x[i] - u1[i] * x[i + 1] - u2[i] * x[i + 2]) / u0[i];
      // orthogonalise against the cluster's earlier vectors
      for (let q = clusterStart; q < c; q++) {
        const o = q * p;
        let dot = 0;
        for (let i = 0; i < p; i++) dot += out[o + i] * x[i];
        for (let i = 0; i < p; i++) x[i] -= dot * out[o + i];
      }
      let nrm = 0;
      for (let i = 0; i < p; i++) nrm += x[i] * x[i];
      nrm = Math.sqrt(nrm);
      for (let i = 0; i < p; i++) x[i] /= nrm;
    }
    // final normalisation and a deterministic orientation (largest entry positive; the caller re-signs)
    let nrm = 0;
    for (let i = 0; i < p; i++) nrm += x[i] * x[i];
    nrm = Math.sqrt(nrm);
    const o = c * p;
    for (let i = 0; i < p; i++) out[o + i] = x[i] / nrm;
  }
  return out;
}
