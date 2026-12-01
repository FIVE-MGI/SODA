// Streaming pyramid cascade: level 0 is read a band of `tile` rows at a time, converted to the
// storage dtype (pyramid._to_storage_dtype) and handed on; every coarser level keeps only the
// tile-row it is filling and is fed by the level above as soon as that level's tile-row is
// complete. Each output row j of level L is _downsample2 of rows 2j and 2j+1 of level L-1 (row
// 2j twice past the bottom edge; same for the last column), which is exactly what build_image
// gets from downsampling 2*tile-row chunks (even chunk starts, edge padding only at the end).

const ARR = { uint8: Uint8Array, uint16: Uint16Array };

export function storageArray(dtype, n) {
  return new ARR[dtype](n);
}

/** Python rint (round half to even) for x in (0, 65535). */
function rintPos(x) {
  let r = Math.round(x);
  if (r - x === 0.5 && (r & 1)) r -= 1;
  return r;
}

/**
 * _to_storage_dtype(band, dtype, scale) into `out` (length n) or the band itself when no
 * conversion is needed. Returns the storage-typed array.
 */
export function toStorage(band, n, srcDtype, dtype, scale, out) {
  if (srcDtype === dtype) {
    return band.length === n ? band : band.subarray(0, n);
  }
  if (srcDtype === 'float32' || srcDtype === 'float64' || srcDtype === 'float16') {
    // np.where(isfinite(b), b, 0).astype(float64) * scale -> clip(0, 65535) -> rint -> uint16
    const f = scale == null ? 1.0 : scale;
    for (let i = 0; i < n; i++) {
      let v = band[i];
      if (v - v !== 0) v = 0;              // NaN / +-inf
      const x = v * f;
      out[i] = x > 0 ? (x >= 65535 ? 65535 : rintPos(x)) : 0;
    }
    return out;
  }
  if (band instanceof BigInt64Array || band instanceof BigUint64Array) {
    for (let i = 0; i < n; i++) out[i] = Number(BigInt.asUintN(16, band[i]));
    return out;
  }
  // numpy astype between integer types wraps modulo 2**bits; TypedArray.set does the same (ToUint16 / ToUint8)
  out.set(band.length === n ? band : band.subarray(0, n));
  return out;
}

/** One output row of _downsample2 from input rows a (at ao) and b (at bo), width wIn. */
function reduceRow(a, ao, b, bo, wIn, out, oo, how) {
  const pairs = wIn >> 1;
  if (how === 'max') {
    for (let x = 0, i = 0; x < pairs; x++, i += 2) {
      let m = a[ao + i];
      let v = a[ao + i + 1]; if (v > m) m = v;
      v = b[bo + i]; if (v > m) m = v;
      v = b[bo + i + 1]; if (v > m) m = v;
      out[oo + x] = m;
    }
    if (wIn & 1) {
      const i = wIn - 1;
      const p = a[ao + i], q = b[bo + i];
      out[oo + pairs] = p > q ? p : q;
    }
  } else {
    for (let x = 0, i = 0; x < pairs; x++, i += 2) {
      out[oo + x] = (a[ao + i] + a[ao + i + 1] + b[bo + i] + b[bo + i + 1] + 2) >> 2;
    }
    if (wIn & 1) {
      const i = wIn - 1;
      out[oo + pairs] = (2 * a[ao + i] + 2 * b[bo + i] + 2) >> 2;
    }
  }
}

function abortError(signal) {
  if (signal.reason !== undefined) return signal.reason;
  return typeof DOMException === 'function' ? new DOMException('Aborted', 'AbortError') : new Error('Aborted');
}

/**
 * Run the cascade for channel c.
 * opts: {
 *   maxLevel     deepest level to compute (default nlevels-1)
 *   scale        float->uint16 factor (from _float_scale) or null
 *   onTileRow(L, buf, nrows, ty)   level L's tile-row ty is complete: rows 0..nrows-1 of buf
 *                                  (row stride = level width). May return a promise. buf is only
 *                                  valid until the promise settles.
 *   onBand(done, total)            after each level-0 band
 *   signal
 * }
 */
export async function runCascade(src, c, plan, opts) {
  const T = plan.tile;
  const shapes = plan.levelShapes;
  const maxLevel = opts.maxLevel ?? shapes.length - 1;
  const how = plan.reduce;
  const dtype = plan.dtype;
  const signal = opts.signal;
  const [H, W] = shapes[0];

  const lv = [];
  for (let L = 1; L <= maxLevel; L++) {
    const [h, w] = shapes[L];
    lv[L] = {
      h, w,
      buf: storageArray(dtype, Math.min(T, h) * w),
      filled: 0,
      ty: 0,
      carry: null,          // one level L-1 row waiting for its pair (odd tile sizes only)
    };
  }

  async function tileRowDone(L, buf, nrows, ty) {
    if (opts.onTileRow) {
      const r = opts.onTileRow(L, buf, nrows, ty);
      if (r && typeof r.then === 'function') await r;
    }
    if (L < maxLevel) await feed(L + 1, buf, nrows, ty * T);
  }

  async function rowOut(L) {
    const st = lv[L];
    st.filled++;
    if (st.filled === T || st.ty * T + st.filled === st.h) {
      const n = st.filled;
      const ty = st.ty;
      await tileRowDone(L, st.buf, n, ty);
      st.ty++;
      st.filled = 0;
    }
  }

  // rows y0 .. y0+nIn-1 of level L-1 (in inBuf, stride wIn) -> rows of level L
  async function feed(L, inBuf, nIn, y0) {
    const st = lv[L];
    const [hIn, wIn] = shapes[L - 1];
    const w = st.w;
    const last = y0 + nIn === hIn;
    let i = 0;
    if (st.carry && nIn > 0) {
      reduceRow(st.carry, 0, inBuf, 0, wIn, st.buf, st.filled * w, how);
      st.carry = null;
      i = 1;
      await rowOut(L);
    }
    while (i + 1 < nIn) {
      reduceRow(inBuf, i * wIn, inBuf, (i + 1) * wIn, wIn, st.buf, st.filled * w, how);
      i += 2;
      if (st.filled + 1 === T || st.ty * T + st.filled + 1 === st.h) await rowOut(L);
      else st.filled++;
    }
    if (i < nIn) {
      if (last) {
        reduceRow(inBuf, i * wIn, inBuf, i * wIn, wIn, st.buf, st.filled * w, how);
        await rowOut(L);
      } else {
        st.carry = inBuf.slice(i * wIn, (i + 1) * wIn);
      }
    }
  }

  const nb = Math.ceil(H / T);
  let conv = null;
  for (let ty = 0; ty < nb; ty++) {
    if (signal && signal.aborted) throw abortError(signal);
    const y0 = ty * T, y1 = Math.min(y0 + T, H);
    const n = (y1 - y0) * W;
    const band = await src.readBand(c, y0, y1);
    if (!band || band.length < n) {
      throw new Error(`readBand(${c}, ${y0}, ${y1}) returned ${band ? band.length : 0} values, expected ${n}`);
    }
    if (plan.srcDtype !== dtype && (!conv || conv.length < n)) conv = storageArray(dtype, Math.min(T, H) * W);
    const s = toStorage(band, n, plan.srcDtype, dtype, opts.scale, conv);
    await tileRowDone(0, s, y1 - y0, ty);
    if (opts.onBand) opts.onBand(ty + 1, nb);
  }
  if (signal && signal.aborted) throw abortError(signal);
}

/**
 * pyramid._float_scale(src, c, tile): every k-th row (restarting at each band, like
 * band[::k, ::k]) and column of level 0, finite values > 0, 99.99th percentile.
 * Returns { factor, top }.
 */
export async function floatScale(src, c, plan, { signal, onBand, FloatSample, sampleSide = 4096 }) {
  const T = plan.tile;
  const H = plan.height, W = plan.width;
  const k = Math.max(1, Math.ceil(Math.max(H, W) / sampleSide));
  const sample = new FloatSample(plan.srcDtype === 'float64');
  const nb = Math.ceil(H / T);
  for (let ty = 0; ty < nb; ty++) {
    if (signal && signal.aborted) throw abortError(signal);
    const y0 = ty * T, y1 = Math.min(y0 + T, H);
    const band = await src.readBand(c, y0, y1);
    for (let r = 0; r < y1 - y0; r += k) {
      const o = r * W;
      for (let x = 0; x < W; x += k) {
        const v = band[o + x];
        if (v > 0 && v !== Infinity) sample.push(v);   // NaN > 0 is false
      }
    }
    if (onBand) onBand(ty + 1, nb);
  }
  return sample.scale();
}
