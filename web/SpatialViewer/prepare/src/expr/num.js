// Exact ports of the numpy / Python numerics SODA's export relies on (numpy 2.5.5, Python 3.13, x86-64
// with AVX2+FMA3, as pinned in reference/soda-main/requirements-lock.txt). Every function says what it
// mirrors. Plain ES module, no DOM; Node == browser.

export const F = Math.fround;

const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);

/** float32 bit pattern of v (v is rounded to float32 first). */
export function f32bits(v) { _f32[0] = v; return _u32[0]; }
export function f32fromBits(b) { _u32[0] = b >>> 0; return _f32[0]; }

/** Correctly rounded float32 fused multiply-add of float32 inputs (what _mm256_fmadd_ps computes). */
export function fma32(a, b, c) {
  const p = a * b;              // exact: 24 x 24 bits fit in a double
  const s = p + c;
  const r = F(s);
  if (s === r) return r;
  const bb = s - p;
  const err = (p - (s - bb)) + (c - bb);   // s + err == p + c exactly (TwoSum)
  if (err === 0) return r;
  _f32[0] = r;
  const rb = _u32[0];
  _u32[0] = ((s > r) === (r >= 0)) ? rb + 1 : rb - 1;
  const other = _f32[0];
  if ((r + other) / 2 === s) return (err > 0) === (other > r) ? other : r;   // double tie: the exact value decides
  return r;
}

// ---- np.log on float32 arrays: numpy's own AVX2/AVX512F SIMD routine (loops_exponent_log.dispatch.c.src,
// simd_log_FLOAT): mantissa in [sqrt(.5), sqrt(2)), 5th/5th order rational, FMA. Verified bit-exact
// against numpy on 6 M values (tests/expr/test_numerics.mjs).
const LOG_P = [0, 9.999999999999998702752e-01, 2.112677543073053063722e+00, 1.480000633576506585156e+00,
  3.808837741388407279650e-01, 2.589979117907922693523e-02].map(F);
const LOG_Q = [1, 2.612677543073109236779e+00, 2.453006071784736363091e+00, 9.864942958519418960339e-01,
  1.546476374983906719538e-01, 5.875095403124574342950e-03].map(F);
const LOGE2F = F(0.693147182464599609375);
const SQRT_HALF_F = F(Math.SQRT1_2);
const FLT_MIN = 1.1754943508222875e-38;
const TWO_100 = 2 ** 100;

export function logF32(v) {
  if (v !== v) return v;
  if (v < 0) return NaN;
  if (v === 0) return -Infinity;
  if (v === Infinity) return Infinity;
  let bits, e;
  if (v < FLT_MIN) { _f32[0] = v * TWO_100; bits = _u32[0]; e = (bits >>> 23) - 126 - 100; }
  else { _f32[0] = v; bits = _u32[0]; e = (bits >>> 23) - 126; }
  _u32[0] = (bits & 0x7fffff) | (126 << 23);
  let m = _f32[0];
  if (m < SQRT_HALF_F) { m = F(m + m); e -= 1; }
  m = F(m - 1);
  let n = fma32(LOG_P[5], m, LOG_P[4]);
  n = fma32(n, m, LOG_P[3]); n = fma32(n, m, LOG_P[2]); n = fma32(n, m, LOG_P[1]); n = fma32(n, m, LOG_P[0]);
  let d = fma32(LOG_Q[5], m, LOG_Q[4]);
  d = fma32(d, m, LOG_Q[3]); d = fma32(d, m, LOG_Q[2]); d = fma32(d, m, LOG_Q[1]); d = fma32(d, m, LOG_Q[0]);
  return fma32(e, LOGE2F, F(n / d));
}

// ---- np.log1p on float32: numpy calls the C library's log1pf (MSVC UCRT on the reference machine). Its
// exact algorithm is not public; this is the correctly rounded value, which differs from it by one ulp on
// a share of inputs below 1 (see docs/contracts/layer.md, "parity gaps"). Only the HVG *selection* uses it.
export function log1pF32(v) { return F(Math.log1p(v)); }

/** numpy float32 add.reduce over a contiguous run: pairwise summation (loops_utils.h.src), float32 accumulator. */
export function pairwiseSumF32(a, start = 0, n = a.length - start) {
  if (n < 8) {
    let res = -0;   // numpy: "res = -0.0" so that an all -0.0 sum stays -0.0
    for (let i = 0; i < n; i++) res = F(res + a[start + i]);
    return res;
  }
  if (n <= 128) {
    const r = new Float64Array(8);
    for (let j = 0; j < 8; j++) r[j] = a[start + j];
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j] = F(r[j] + a[start + i + j]);
    let res = F(F(F(r[0] + r[1]) + F(r[2] + r[3])) + F(F(r[4] + r[5]) + F(r[6] + r[7])));
    for (; i < n; i++) res = F(res + a[start + i]);
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return F(pairwiseSumF32(a, start, n2) + pairwiseSumF32(a, start + n2, n - n2));
}

/** np.add.reduce of a 1-D contiguous float32 array (the identity 0 starts the reduction). */
export function sumF32(a, start = 0, n = a.length - start) {
  return F(0 + pairwiseSumF32(a, start, n));
}

/** np.add.reduceat on float32 for one segment: the first element, then the rest pairwise. */
export function reduceatSegF32(a, s, e) {
  if (e <= s) return 0;
  return F(a[s] + pairwiseSumF32(a, s + 1, e - s - 1));
}

/** ndarray.mean() of a float32 1-D array (numpy _methods._mean). */
export function meanF32(a) { return F(sumF32(a) / a.length); }

/** ndarray.std() of a float32 1-D array, ddof 0 (numpy _methods._var + sqrt). */
export function stdF32(a) {
  const n = a.length;
  const m = F(sumF32(a) / n);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) { const d = F(a[i] - m); x[i] = F(d * d); }
  return F(Math.sqrt(F(sumF32(x) / n)));
}

/** np.rint / Python round(x) to an integer: round half to even. */
export function rint(x) {
  if (!Number.isFinite(x)) return x;
  const r = Math.round(x);
  return (r - x === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

/** Python round(x, nd) for a float: correctly rounded to nd decimals, exact ties to even. */
export function pyRound(x, nd) {
  if (!Number.isFinite(x) || x === 0) return x;
  if (Math.abs(x) >= 1e21) return x;
  const scale = 2 ** (nd + 1);
  const t = x * scale;                                   // exact (power of two)
  if (Number.isInteger(t) && Math.abs(t % 2) === 1) {   // x * 10^nd ends in exactly .5
    const neg = x < 0;
    const ax = Math.abs(x);
    const lo = Math.floor(ax * 10 ** nd);                 // exact for these dyadic values in range
    const n = lo % 2 === 0 ? lo : lo + 1;
    const s = String(n).padStart(nd + 1, '0');
    const str = (neg ? '-' : '') + s.slice(0, s.length - nd) + '.' + s.slice(s.length - nd);
    return Number(str);
  }
  return Number(x.toFixed(nd));
}

/** np.percentile(v, q, method='linear') on an already sorted Float64Array (q in percent). */
export function percentileSorted(sorted, q) {
  const n = sorted.length;
  const virt = (n - 1) * (q / 100);
  if (virt >= n - 1) return sorted[n - 1];
  if (virt < 0) return sorted[0];
  const prev = Math.floor(virt);
  const g = virt - prev;
  const a = sorted[prev], b = sorted[prev + 1];
  const diff = b - a;
  return g >= 0.5 ? b - diff * (1 - g) : a + diff * g;
}

/** np.median of a Float64Array (copies and sorts). */
export function median(v) {
  const s = Float64Array.from(v).sort();
  const n = s.length;
  if (!n) return NaN;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** Python str ordering (code points), for sorted() of names. */
export function cmpCodepoint(a, b) {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x !== y) {
      if (x >= 0xD800) x = x >= 0xE000 ? x - 0x800 : x + 0x2000;
      if (y >= 0xD800) y = y >= 0xE000 ? y - 0x800 : y + 0x2000;
      return x - y;
    }
  }
  return a.length - b.length;
}

/** JavaScript encodeURIComponent == SODA's quote(name, safe="-_.!~*'()"). */
export const encodeName = (s) => encodeURIComponent(s);

/** Growable typed array (amortised doubling). */
export class Grow {
  constructor(Type, cap = 1024) { this.Type = Type; this.a = new Type(cap); this.n = 0; }
  push(v) { if (this.n === this.a.length) this._grow(this.n + 1); this.a[this.n++] = v; }
  pushArray(src, s = 0, e = src.length) {
    const k = e - s;
    if (this.n + k > this.a.length) this._grow(this.n + k);
    this.a.set(src.subarray ? src.subarray(s, e) : src.slice(s, e), this.n);
    this.n += k;
  }
  _grow(min) {
    let cap = Math.max(16, this.a.length * 2);
    while (cap < min) cap *= 2;
    const b = new this.Type(cap); b.set(this.a.subarray(0, this.n)); this.a = b;
  }
  view() { return this.a.subarray(0, this.n); }
  take() { const v = this.a.length === this.n ? this.a : this.a.slice(0, this.n); this.a = new this.Type(16); this.n = 0; return v; }
}
