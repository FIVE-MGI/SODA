// numpy / scipy behaviour the protein grid layer depends on (reference/soda-main/protgrid.py), ported so the
// grid's files come out byte-identical. Checked by tests/protein/test_numerics.mjs against numerics_ref.py.
//
// Float64 throughout, as protgrid.py. The transcendental functions (np.log1p, np.arcsinh, np.log, np.expm1)
// come from the C runtime numpy was built against (MSVC UCRT on the reference PC, not correctly rounded);
// Math.* differs from it in the last bit on ~3-9 % of inputs (measured: log1p 7 %, arcsinh 9 %, log 3 %). Those
// values only feed thresholds (tissue Otsu edge, x >= 0.2) and 6-decimal means, so a 1-ulp change can only flip
// an output at an exact tie; no file differed on the test data. asinh(1 / 0.2) itself is numpy's constant (grid.js).

import { pairwiseSum64 } from '../analysis/numeric.js';
import { pyRound, percentileSorted } from '../expr/num.js';

export { pairwiseSum64, pyRound, percentileSorted };

/** np.rint / round half to even. */
export function rint(x) {
  if (!Number.isFinite(x)) return x;
  const r = Math.round(x);
  return (r - x === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

/** protgrid.edges: pixel edges of the squares along one axis (a last partial square is kept if >= half). */
export function edges(nPx, step) {
  const n = Math.floor(nPx / step + 0.5);
  const e = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) e[i] = Math.min(rint(i * step), nPx);
  return e;
}

/** np.percentile(a, q) (linear) of an unsorted Float64Array; sorts a copy unless `sorted`. */
export function percentile(a, q, sorted = false) {
  const s = sorted ? a : Float64Array.from(a).sort();
  if (!s.length) return NaN;
  return percentileSorted(s, q);
}

/** np.median of a sorted Float64Array. */
export function medianSorted(s) {
  const n = s.length;
  if (!n) return NaN;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** np.linspace(start, stop, num) in float64 (endpoint=True). */
export function linspace(start, stop, num) {
  const div = num - 1;
  const delta = stop - start;
  const step = delta / div;
  const y = new Float64Array(num);
  for (let i = 0; i < num; i++) y[i] = i;
  if (div > 0) {
    if (step === 0) for (let i = 0; i < num; i++) y[i] = (y[i] / div) * delta;
    else for (let i = 0; i < num; i++) y[i] = y[i] * step;
  } else for (let i = 0; i < num; i++) y[i] = y[i] * delta;
  for (let i = 0; i < num; i++) y[i] += start;
  if (num > 1) y[num - 1] = stop;
  return y;
}

/** np.histogram(a, bins, range=(lo, hi)) for lo < hi: numpy's equal-bins fast path. Returns {counts, edges}. */
export function histogram(a, bins, lo, hi) {
  const e = linspace(lo, hi, bins + 1);
  const cnt = new Float64Array(bins);
  const den = hi - lo;
  for (let i = 0; i < a.length; i++) {
    const v = a[i];
    if (!(v >= lo && v <= hi)) continue;
    let k = Math.trunc(((v - lo) / den) * bins);
    if (k === bins) k -= 1;
    if (v < e[k]) k -= 1;
    else if (v >= e[k + 1] && k !== bins - 1) k += 1;
    cnt[k] += 1;
  }
  return { counts: cnt, edges: e };
}

/** protgrid.otsu: Otsu threshold of the values (256-bin histogram between min and max), the bin's upper edge. */
export function otsu(v, bins = 256) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < v.length; i++) { const x = v[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
  if (hi <= lo) return lo;
  const { counts: h, edges: e } = histogram(v, bins, lo, hi);
  let tot = 0;
  for (let i = 0; i < bins; i++) tot += h[i];
  let w0 = 0, m0 = 0;
  const W0 = new Float64Array(bins), M0 = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    const p = h[i] / tot;
    const mid = (e[i] + e[i + 1]) / 2;
    w0 += p; m0 += p * mid;
    W0[i] = w0; M0[i] = m0;
  }
  const mt = M0[bins - 1];
  let k = 0, best = -Infinity;
  for (let i = 0; i < bins; i++) {
    const d = mt * W0[i] - M0[i];
    let b = (d * d) / (W0[i] * (1 - W0[i]));
    if (!Number.isFinite(b)) b = -1;
    if (b > best) { best = b; k = i; }
  }
  return e[k + 1];
}

/** scipy.ndimage.uniform_filter1d(mode="nearest", origin 0) of one line (float64): running sum / size. */
function uniformLine(src, n, size, out, tmp) {
  const s1 = Math.floor(size / 2), s2 = size - s1 - 1;
  // extended line: s1 copies of the first value, the line, s2 copies of the last
  const L = n + s1 + s2;
  for (let i = 0; i < s1; i++) tmp[i] = src(0);
  for (let i = 0; i < n; i++) tmp[s1 + i] = src(i);
  for (let i = 0; i < s2; i++) tmp[s1 + n + i] = src(n - 1);
  void L;
  let t = 0;
  for (let k = 0; k < size; k++) t += tmp[k];
  out(0, t / size);
  for (let i = 1; i < n; i++) {
    t += tmp[i + size - 1] - tmp[i - 1];
    out(i, t / size);
  }
}

/** scipy.ndimage.uniform_filter(g (ny x nx float64), size, mode="nearest"): axis 0, then axis 1. */
export function uniformFilterNearest(g, ny, nx, size) {
  if (size <= 1) return Float64Array.from(g);
  const a = new Float64Array(ny * nx), b = new Float64Array(ny * nx);
  const tmp = new Float64Array(Math.max(ny, nx) + size);
  for (let x = 0; x < nx; x++) {
    uniformLine((i) => g[i * nx + x], ny, size, (i, v) => { a[i * nx + x] = v; }, tmp);
  }
  for (let y = 0; y < ny; y++) {
    const o = y * nx;
    uniformLine((i) => a[o + i], nx, size, (i, v) => { b[o + i] = v; }, tmp);
  }
  return b;
}

/**
 * protgrid.tissue_mask's hole fill: background (false) 4-connected components of <= holeMax squares that
 * do not touch the border become tissue. keep: Uint8Array ny*nx (modified in place).
 * Returns { holes, filled }.
 */
export function fillHoles(keep, ny, nx, holeMax) {
  const lab = new Int32Array(ny * nx).fill(-1);
  const stack = new Int32Array(ny * nx);
  let holes = 0, filled = 0;
  for (let s = 0; s < ny * nx; s++) {
    if (keep[s] || lab[s] >= 0) continue;
    // flood one background component
    let sp = 0, size = 0, edge = false;
    const comp = [];
    stack[sp++] = s; lab[s] = s;
    while (sp) {
      const p = stack[--sp];
      comp.push(p);
      size++;
      const y = (p / nx) | 0, x = p - y * nx;
      if (y === 0 || y === ny - 1 || x === 0 || x === nx - 1) edge = true;
      if (y > 0 && !keep[p - nx] && lab[p - nx] < 0) { lab[p - nx] = s; stack[sp++] = p - nx; }
      if (y < ny - 1 && !keep[p + nx] && lab[p + nx] < 0) { lab[p + nx] = s; stack[sp++] = p + nx; }
      if (x > 0 && !keep[p - 1] && lab[p - 1] < 0) { lab[p - 1] = s; stack[sp++] = p - 1; }
      if (x < nx - 1 && !keep[p + 1] && lab[p + 1] < 0) { lab[p + 1] = s; stack[sp++] = p + 1; }
    }
    if (size <= holeMax && !edge) {
      holes++;
      filled += size;
      for (const p of comp) keep[p] = 1;
    }
  }
  return { holes, filled };
}

/** Python f"{x:.{nd}f}" (round half to even on the exact binary value). */
export function fmtFixed(x, nd) {
  if (!Number.isFinite(x)) return x !== x ? 'nan' : (x > 0 ? 'inf' : '-inf');
  const r = pyRound(x, nd);
  let s = Math.abs(r).toFixed(nd);
  const neg = r < 0 || Object.is(r, -0) || (x < 0 && Number(s) === 0);
  return (neg ? '-' : '') + s;
}

/** Python f"{x:g}" (6 significant digits, trailing zeros dropped). */
export function fmtG(x) {
  if (!Number.isFinite(x)) return x !== x ? 'nan' : (x > 0 ? 'inf' : '-inf');
  if (x === 0) return Object.is(x, -0) ? '-0' : '0';
  const exp = Math.floor(Math.log10(Math.abs(Number(x.toPrecision(6)))));
  if (exp < -4 || exp >= 6) {
    let [m, e] = x.toExponential(5).split('e');
    m = m.replace(/\.?0+$/, '');
    const ev = parseInt(e, 10);
    return `${m}e${ev < 0 ? '-' : '+'}${String(Math.abs(ev)).padStart(2, '0')}`;
  }
  let s = x.toFixed(Math.max(0, 5 - exp));
  if (s.includes('.')) s = s.replace(/\.?0+$/, '');
  return s;
}

/** Python f"{n:,}" for an integer. */
export const fmtInt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * M.mean(axis=0) and M.std(axis=0) of a C-contiguous n x c float64 matrix. numpy adds the rows one after the
 * other along axis 0 (the inner loop runs over the columns), except for c == 1, where the reduction is over a
 * contiguous line and uses the pairwise sum.
 */
export function meanStdAxis0(M, n, c) {
  const mean = new Float64Array(c), std = new Float64Array(c);
  if (c === 1) {
    const mu = pairwiseSum64(M, 0, n) / n;
    const d = new Float64Array(n);
    for (let i = 0; i < n; i++) { const x = M[i] - mu; d[i] = x * x; }
    mean[0] = mu; std[0] = Math.sqrt(pairwiseSum64(d, 0, n) / n);
    return { mean, std };
  }
  const s = new Float64Array(c);
  for (let i = 0; i < n; i++) { const o = i * c; for (let j = 0; j < c; j++) s[j] += M[o + j]; }
  for (let j = 0; j < c; j++) mean[j] = s[j] / n;
  const q = new Float64Array(c);
  for (let i = 0; i < n; i++) { const o = i * c; for (let j = 0; j < c; j++) { const x = M[o + j] - mean[j]; q[j] += x * x; } }
  for (let j = 0; j < c; j++) std[j] = Math.sqrt(q[j] / n);
  return { mean, std };
}

/** M[:, j].mean() of a C-contiguous n x c float64 matrix (a strided 1-D reduction: pairwise sum). */
export const colMean = (M, n, c, j) => pairwiseSum64(M, j, n, c) / n;

/** M.mean(1) of row i (contiguous: pairwise sum over the c values). */
export const rowMean = (M, c, i) => pairwiseSum64(M, i * c, c) / c;
