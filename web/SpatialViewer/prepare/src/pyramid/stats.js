// Exact re-implementations of the numbers build_image computes per channel:
// np.percentile (method "linear", numpy 2.x _lerp), Python round(x, 2), the bits / window /
// dataMax rules, and _float_scale's 99.99th percentile.

/** numpy _lerp(a, b, t) with float64 maths (b >= a). */
function lerp(a, b, t) {
  const d = b - a;
  return t >= 0.5 ? b - d * (1 - t) : a + d * t;
}

/**
 * np.percentile(sorted, q) for n sorted values reached through at(i) (method 'linear').
 * Python passes q as a float -> q/100 in float64, virtual index (n-1)*q.
 */
export function percentileSorted(n, q, at) {
  if (n <= 0) return NaN;
  const qq = q / 100;
  const v = (n - 1) * qq;
  if (v >= n - 1) return at(n - 1);
  if (v < 0) return at(0);
  const prev = Math.floor(v);
  const gamma = v - prev;
  return lerp(at(prev), at(prev + 1), gamma);
}

/** Histogram of an integer channel level (uint8 / uint16): exact, O(1) memory. */
export class IntHistogram {
  constructor(maxValue) {
    this.counts = new Float64Array(maxValue + 1);
    this.size = 0;
  }
  addRows(arr, n) {
    const h = this.counts;
    for (let i = 0; i < n; i++) h[arr[i]]++;
    this.size += n;
  }
  /** value of the i-th smallest NON-ZERO element (0-based) */
  _nzAt() {
    const h = this.counts;
    // cumulative counts over 1..max, cached once
    if (!this._cum) {
      const cum = new Float64Array(h.length);
      let s = 0;
      for (let v = 1; v < h.length; v++) { s += h[v]; cum[v] = s; }
      this._cum = cum;
    }
    const cum = this._cum;
    return (i) => {
      // smallest v >= 1 with cum[v] > i (binary search)
      let lo = 1, hi = h.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cum[mid] > i) hi = mid; else lo = mid + 1;
      }
      return lo;
    };
  }
  nzCount() {
    return this.size - this.counts[0];
  }
  max() {
    const h = this.counts;
    for (let v = h.length - 1; v >= 0; v--) if (h[v] > 0) return v;
    return 0;
  }
  nzPercentile(q) {
    return percentileSorted(this.nzCount(), q, this._nzAt());
  }
}

/** Python round(x, 2) for finite x: correctly rounded on the exact binary value, ties to even. */
export function pyRound2(x) {
  if (!Number.isFinite(x)) return x;
  const x8 = x * 8;                                   // exact (power of two)
  if (Number.isInteger(x8) && Math.abs(x8 % 2) === 1 && Math.abs(x) < 2 ** 49) {
    // exact decimal tie at the 3rd place (x = k/8, k odd): half-even like Python
    const lo = Math.floor(x * 100);                   // x*100 = 12.5*k: exact
    const r = (lo % 2 === 0) ? lo : lo + 1;
    return r / 100;
  }
  return Number(x.toFixed(2));
}

/**
 * build_image's per-channel entry from the stats level histogram.
 * dtype: storage dtype ('uint8'|'uint16'); isRgb: src.is_rgb.
 */
export function channelEntryFromHistogram(hist, dtype, isRgb) {
  const nzn = hist.nzCount();
  const dmax = hist.size ? hist.max() : 0;
  let lo, hi;
  if (nzn > 0) {
    lo = hist.nzPercentile(1.0);
    hi = hist.nzPercentile(99.8);
  } else {
    lo = 0.0; hi = 1.0;
  }
  if (hi <= lo) hi = lo + 1.0;
  if (isRgb) {
    lo = 0.0; hi = dmax || 255;
  }
  let bits, window;
  if (dtype === 'uint8') {
    bits = [0, 255];
    window = [lo, hi];
  } else {
    let top = nzn > 0 ? hist.nzPercentile(99.99) : Math.max(dmax, 1);
    top = Math.max(top, hi, 1);
    bits = [0, top];
    window = [lo * 255.0 / top, hi * 255.0 / top];
  }
  return { bits, window: [pyRound2(window[0]), pyRound2(window[1])], dataMax: dmax };
}

/** Growable Float32 sample for _float_scale (values are float32 / float64 cast exactly as Python does). */
export class FloatSample {
  constructor(f64 = false) {
    this.f64 = f64;
    this.buf = f64 ? new Float64Array(1 << 16) : new Float32Array(1 << 16);
    this.n = 0;
  }
  push(v) {
    if (this.n === this.buf.length) {
      const nb = new this.buf.constructor(this.buf.length * 2);
      nb.set(this.buf);
      this.buf = nb;
    }
    this.buf[this.n++] = v;
  }
  /** (factor, top) of pyramid._float_scale */
  scale() {
    if (this.n === 0) return { factor: 1.0, top: 0.0 };
    const a = this.buf.subarray(0, this.n);
    a.sort();
    const top = percentileSorted(this.n, 99.99, (i) => a[i]);
    this.buf = null;
    return { factor: 65535.0 / top, top };
  }
}
