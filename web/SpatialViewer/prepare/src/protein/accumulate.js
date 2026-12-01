// The full-resolution pass of the protein grid layer (protgrid.square_means / channel_sums), one channel at a
// time, fed with level-0 rows in the storage dtype (what SODA's cache level 0 holds: after crop / flip and
// pyramid._to_storage_dtype). Works on any band size, in row order, so it can be fed either
//   - by its own pass over ImageSource.readBand (runGridPass below), or
//   - by the pyramid's tile pass: runCascade's onTileRow(0, buf, nrows, ty) is exactly these rows (the hook is described in src/protein/index.js).
//
// Per channel it keeps (all exact, integer sums):
//   sums      per square, the sum of its pixels           Uint32Array (Float64Array if 65535 * px/square >= 2^32)
//   satLo/Hi  per square, pixels >= 4095 / >= 65535 (uint16) or >= 255 (uint8); allocated on the first hit
//   profiles  column / row sums for seams.find_grid      6 Float64Arrays (w + h + ...)
// Memory per channel ~ 4 B per square + 8 B * (2 W + 3 H): 34 channels x 2.2 M squares (63360 x 35520 px at
// 0.5 um, 16 um squares) = 0.3 GB. The result is plain typed arrays (transferable from a worker).

import { edges } from './num.js';

export const DEFAULT_GRID_UM = 16.0;

/** Square geometry of the grid (protgrid.square_means): ye, xe, ny, nx, pixels per square. */
export function gridGeometry({ width, height, pixelSizeUm, gridUm = DEFAULT_GRID_UM }) {
  const step = gridUm / pixelSizeUm;
  if (step < 2) throw new Error(`${gridUm} µm squares are ${step.toFixed(1)} px at full resolution: too small`);
  const ye = edges(height, step), xe = edges(width, step);
  const ny = ye.length - 1, nx = xe.length - 1;
  const npx = new Float64Array(ny * nx);
  let npxMax = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const v = (ye[j + 1] - ye[j]) * (xe[i + 1] - xe[i]);
      npx[j * nx + i] = v;
      if (v > npxMax) npxMax = v;
    }
  }
  return { width, height, pixelSizeUm, gridUm, step, ye, xe, ny, nx, hUsed: ye[ny], wUsed: xe[nx], npx, npxMax };
}

export class GridChannelAccumulator {
  /** geom: gridGeometry(); dtype: storage dtype ('uint8' | 'uint16'). */
  constructor(geom, dtype) {
    if (dtype !== 'uint8' && dtype !== 'uint16') throw new Error(`grid: storage dtype ${dtype}`);
    this.g = geom;
    this.dtype = dtype;
    const top = dtype === 'uint8' ? 255 : 65535;
    const n = geom.ny * geom.nx;
    this.sums = top * geom.npxMax < 2 ** 32 ? new Uint32Array(n) : new Float64Array(n);
    const CountArr = geom.npxMax < 65536 ? Uint16Array : Uint32Array;
    this._Count = CountArr;
    this.lo = dtype === 'uint8' ? 255 : 4095;       // the lower limit counted (4095: a 12-bit camera)
    this.satLo = null;                              // pixels >= lo per square (null = none seen)
    this.satHi = null;                              // uint16: pixels >= 65535 per square
    this.loDead = false;                            // uint16: a pixel > 4095 seen, so the slide's limit is 65535
    this.max = 0;
    const { wUsed, hUsed } = geom;
    this.colTop = new Float64Array(wUsed);
    this.colBot = new Float64Array(wUsed);
    this.rowSum = new Float64Array(hUsed);
    this.rowLeft = new Float64Array(hUsed);
    this.rowRight = new Float64Array(hUsed);
    this.hmid = Math.floor(hUsed / 2);
    this.wmid = Math.floor(wUsed / 2);
    // square row of every image row, -1 past the grid
    this.rowSq = new Int32Array(geom.height).fill(-1);
    for (let j = 0; j < geom.ny; j++) for (let y = geom.ye[j]; y < geom.ye[j + 1]; y++) this.rowSq[y] = j;
    this.next = 0;                                  // rows must come in order
  }

  /** Rows y0 .. y0 + nrows - 1 of level 0 (storage dtype), row stride `stride` (default the image width). */
  feed(buf, y0, nrows, stride = this.g.width) {
    if (y0 !== this.next) throw new Error(`grid: rows must come in order (got ${y0}, expected ${this.next})`);
    this.next = y0 + nrows;
    const { nx, xe, hUsed } = this.g;
    const S = this.sums, colTop = this.colTop, colBot = this.colBot, wmid = this.wmid, lo = this.lo;
    let max = this.max;
    for (let r = 0; r < nrows; r++) {
      const y = y0 + r;
      if (y >= hUsed) break;
      const base = this.rowSq[y] * nx;
      const o = r * stride;
      const col = y < this.hmid ? colTop : colBot;
      let left = 0, right = 0;
      for (let i = 0; i < nx; i++) {
        const x0 = xe[i], x1 = xe[i + 1];
        let s = 0, hit = false;
        for (let x = x0; x < x1; x++) {
          const v = buf[o + x];
          s += v;
          col[x] += v;
          if (v >= lo) hit = true;
        }
        S[base + i] += s;
        if (x1 <= wmid) left += s;
        else if (x0 >= wmid) right += s;
        else {
          let a = 0;
          for (let x = x0; x < wmid; x++) a += buf[o + x];
          left += a; right += s - a;
        }
        if (hit) {
          for (let x = x0; x < x1; x++) {
            const v = buf[o + x];
            if (v > max) max = v;
            if (v >= lo) this._sat(base + i, v);
          }
        }
      }
      this.rowSum[y] = left + right;
      this.rowLeft[y] = left;
      this.rowRight[y] = right;
    }
    this.max = max;
  }

  _sat(sq, v) {
    if (this.dtype === 'uint8') {
      (this.satLo || (this.satLo = new this._Count(this.sums.length)))[sq]++;
      return;
    }
    if (v > 4095 && !this.loDead) { this.loDead = true; this.satLo = null; }
    if (!this.loDead) (this.satLo || (this.satLo = new this._Count(this.sums.length)))[sq]++;
    if (v >= 65535) (this.satHi || (this.satHi = new this._Count(this.sums.length)))[sq]++;
  }

  /**
   * The channel's result (plain typed arrays, transferable):
   * { sums, satLo, satHi, loDead, max, profiles: [colMean, rowMean, colTop, colBottom, rowLeft, rowRight] }
   * The profiles are protgrid.channel_sums': column means over the used rows, row means over the used columns,
   * the column means of the top / bottom half of the rows and the row means of the left / right half.
   */
  result() {
    const { hUsed, wUsed } = this.g;
    const hmid = this.hmid, wmid = this.wmid;
    const colMean = new Float64Array(wUsed), colTop = new Float64Array(wUsed), colBottom = new Float64Array(wUsed);
    const dh = Math.max(hUsed, 1), dt = Math.max(hmid, 1), db = Math.max(hUsed - hmid, 1);
    for (let x = 0; x < wUsed; x++) {
      colMean[x] = (this.colTop[x] + this.colBot[x]) / dh;
      colTop[x] = this.colTop[x] / dt;
      colBottom[x] = this.colBot[x] / db;
    }
    const rowMean = new Float64Array(hUsed), rowLeft = new Float64Array(hUsed), rowRight = new Float64Array(hUsed);
    for (let y = 0; y < hUsed; y++) {
      rowMean[y] = this.rowSum[y] / wUsed;
      rowLeft[y] = this.rowLeft[y] / wmid;
      rowRight[y] = this.rowRight[y] / (wUsed - wmid);
    }
    return { sums: this.sums, satLo: this.satLo, satHi: this.satHi, loDead: this.loDead, max: this.max,
      profiles: [colMean, rowMean, colTop, colBottom, rowLeft, rowRight] };
  }
}

/**
 * Standalone level-0 pass for channel c: reads src.readBand in bands of `bandRows` rows, converts to the storage
 * dtype (pyramid/cascade.js toStorage; `scale` = the float -> uint16 factor of a float image, as the tile pass)
 * and hands every band to each feeder: feeder.feed(buf, y0, nrows, width) (may return a promise).
 * plan: src/pyramid planExport()'s plan (srcDtype, dtype). opts: { scale, bandRows = 1024, rows = all, signal,
 * onBand, transform(band, y0, y1) -> band }. Peak memory ~ one band.
 */
export async function runLevel0Pass(src, c, plan, feeders, opts = {}) {
  const { toStorage, storageArray } = await import('../pyramid/cascade.js');
  const T = opts.bandRows || 1024, W = plan.width, H = Math.min(opts.rows ?? plan.height, plan.height);
  let conv = null;
  const nb = Math.ceil(H / T);
  for (let b = 0; b < nb; b++) {
    if (opts.signal && opts.signal.aborted) throw opts.signal.reason || new Error('aborted');
    const y0 = b * T, y1 = Math.min(y0 + T, H);
    let band = await src.readBand(c, y0, y1);
    if (opts.transform) band = opts.transform(band, y0, y1);
    const n = (y1 - y0) * W;
    if (plan.srcDtype !== plan.dtype && (!conv || conv.length < n)) conv = storageArray(plan.dtype, T * W);
    const s = toStorage(band, n, plan.srcDtype, plan.dtype, opts.scale ?? null, conv);
    for (const f of feeders) {
      const r = f.feed(s, y0, y1 - y0, W);
      if (r && typeof r.then === 'function') await r;
    }
    if (opts.onBand) opts.onBand(b + 1, nb);
  }
  if (typeof src.release === 'function') src.release(c);
}

/** The grid's pass alone (rows past the grid are not read). Returns the accumulator's result. */
export async function runGridPass(src, c, plan, geom, opts = {}) {
  const acc = new GridChannelAccumulator(geom, plan.dtype);
  await runLevel0Pass(src, c, plan, [acc], { ...opts, rows: geom.hUsed });
  return acc.result();
}
