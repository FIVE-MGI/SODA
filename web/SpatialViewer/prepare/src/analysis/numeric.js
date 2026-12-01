// Small numeric helpers that reproduce numpy / Python behaviour exactly where SODA's numbers depend on it.

export const fr = Math.fround;

// numpy's pairwise summation (numpy/_core/src/umath/loops_utils.h.src), which np.sum / np.mean / np.std
// use for a contiguous float64 array (one inner-loop call over the whole array). Bit-identical to numpy
// (tests/analysis/numeric.test.mjs). a[o + i*stride], i < n.
export function pairwiseSum64(a, o = 0, n = a.length - o, stride = 1) {
  if (n < 8) {
    let r = -0.0;
    for (let i = 0; i < n; i++) r += a[o + i * stride];
    return r;
  }
  if (n <= 128) {
    const s = stride;
    let r0 = a[o], r1 = a[o + s], r2 = a[o + 2 * s], r3 = a[o + 3 * s];
    let r4 = a[o + 4 * s], r5 = a[o + 5 * s], r6 = a[o + 6 * s], r7 = a[o + 7 * s];
    const m = n - (n % 8);
    let i = 8;
    for (; i < m; i += 8) {
      const p = o + i * s;
      r0 += a[p]; r1 += a[p + s]; r2 += a[p + 2 * s]; r3 += a[p + 3 * s];
      r4 += a[p + 4 * s]; r5 += a[p + 5 * s]; r6 += a[p + 6 * s]; r7 += a[p + 7 * s];
    }
    let res = ((r0 + r1) + (r2 + r3)) + ((r4 + r5) + (r6 + r7));
    for (; i < n; i++) res += a[o + i * s];
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return pairwiseSum64(a, o, n2, stride) + pairwiseSum64(a, o + n2 * stride, n - n2, stride);
}

// The same over float32 (numpy's FLOAT pairwise sum: float accumulators).
export function pairwiseSum32(a, o = 0, n = a.length - o) {
  if (n < 8) {
    let r = -0.0;
    for (let i = 0; i < n; i++) r = fr(r + a[o + i]);
    return r;
  }
  if (n <= 128) {
    let r0 = a[o], r1 = a[o + 1], r2 = a[o + 2], r3 = a[o + 3], r4 = a[o + 4], r5 = a[o + 5], r6 = a[o + 6], r7 = a[o + 7];
    const m = n - (n % 8);
    let i = 8;
    for (; i < m; i += 8) {
      const p = o + i;
      r0 = fr(r0 + a[p]); r1 = fr(r1 + a[p + 1]); r2 = fr(r2 + a[p + 2]); r3 = fr(r3 + a[p + 3]);
      r4 = fr(r4 + a[p + 4]); r5 = fr(r5 + a[p + 5]); r6 = fr(r6 + a[p + 6]); r7 = fr(r7 + a[p + 7]);
    }
    let res = fr(fr(fr(r0 + r1) + fr(r2 + r3)) + fr(fr(r4 + r5) + fr(r6 + r7)));
    for (; i < n; i++) res = fr(res + a[o + i]);
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return fr(pairwiseSum32(a, o, n2) + pairwiseSum32(a, o + n2, n - n2));
}

// np.mean / np.std (ddof 0) of a float64 array
export function mean64(a) { return pairwiseSum64(a) / a.length; }
export function std64(a, mu = mean64(a)) {
  const n = a.length, d = new Float64Array(n);
  for (let i = 0; i < n; i++) { const x = a[i] - mu; d[i] = x * x; }
  return Math.sqrt(pairwiseSum64(d) / n);
}
// float32 versions (np.float32 arrays)
export function mean32(a) { return fr(pairwiseSum32(a) / a.length); }
export function std32(a) {
  const n = a.length, mu = mean32(a), d = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = fr(a[i] - mu); d[i] = fr(x * x); }
  return fr(Math.sqrt(fr(pairwiseSum32(d) / n)));
}

// Python's round(x, nd) on a float: correctly rounded, ties (exact binary ties only) to even.
export function pyRound(x, nd) {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0 || Object.is(x, -0), ax = Math.abs(x);
  const exact = ax.toFixed(Math.min(100, nd + 40));            // exact decimal expansion this far
  const dot = exact.indexOf("."), tail = exact.slice(dot + 1 + nd);
  let r;
  if (/^50*$/.test(tail)) {                                     // an exact tie: half to even
    const keep = exact.slice(0, dot + 1 + nd).replace(".", "");
    const last = Number(keep[keep.length - 1]);
    let big = BigInt(keep);
    if (last % 2 === 1) big += 1n;
    r = Number((Number(big) / 10 ** nd).toFixed(nd));
  } else {
    r = Number(ax.toFixed(nd));
  }
  return neg ? -r : r;
}

// Stable argsort by key descending (np.argsort(-key, kind="stable")); NaN keys go last like numpy's
// -NaN (numpy sorts NaN to the end). -Infinity keys sort after finite ones.
export function argsortDesc(key, n = key.length) {
  const idx = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  const arr = Array.from(idx);
  arr.sort((a, b) => {
    const ka = key[a], kb = key[b];
    const na = Number.isNaN(ka), nb = Number.isNaN(kb);
    if (na || nb) return na === nb ? a - b : na ? 1 : -1;
    return ka > kb ? -1 : ka < kb ? 1 : a - b;
  });
  return arr;
}

// sha256 hex of byte arrays (crypto.subtle: browser and Node >= 20)
export async function sha256Hex(parts) {
  let n = 0;
  for (const p of parts) n += p.byteLength;
  const all = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { all.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), o); o += p.byteLength; }
  const h = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", all));
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}

// little-endian byte views
export function i64le(arr) {          // integer-valued numbers -> <i8 bytes
  const b = new BigInt64Array(arr.length);
  for (let i = 0; i < arr.length; i++) b[i] = BigInt(arr[i]);
  return new Uint8Array(b.buffer);
}
export function bytesOf(ta) { return new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength); }

export const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
