// 8-bit greyscale PNG encoder: one PNG filter per tile (None, Sub or Up, picked by trial-compressing
// four 16-row samples) + the pure-JS fast deflate in deflate.js. Synchronous and deterministic;
// runs unchanged in Node, browsers and workers. Pixels decode identical to the input; the bytes
// differ from PIL's (filter choice, compressor), which the parity rules allow.
//
// Measured (E-cores, 1024x1024 tiles): 1-27 ms per tile and smaller files than PIL's
// compress_level=1 on every test tile; CompressionStream('deflate') (zlib level 6, no level
// setting) was never faster (3-90 ms) - see the pyramid agent report.

import { zlibFast } from './deflate.js';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function writeU32(b, o, v) {
  b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff;
}

/** PNG filter `f` (0 None, 1 Sub, 2 Up) of rows y0..y1-1 into out at o; returns the new offset. */
function filterInto(u8, w, y0, y1, f, out, o, withFilterByte) {
  for (let y = y0; y < y1; y++) {
    const r = y * w, p = r - w;
    const ff = f === 2 && y === 0 ? 0 : f;          // no row above: Up == None
    if (withFilterByte) out[o++] = ff;
    if (ff === 0) {
      out.set(u8.subarray(r, r + w), o); o += w;
    } else if (ff === 1) {
      out[o++] = u8[r];
      for (let x = 1; x < w; x++) out[o++] = (u8[r + x] - u8[r + x - 1]) & 0xff;
    } else {
      for (let x = 0; x < w; x++) out[o++] = (u8[r + x] - u8[p + x]) & 0xff;
    }
  }
  return o;
}

const TRIAL_BANDS = 4, TRIAL_ROWS = 16;

/**
 * Pick None / Sub / Up for the whole tile by deflating 4 bands of 16 rows each way.
 * (Measured: None wins on sparse fluorescence, Sub / Up on dense photos and smooth data;
 * libpng-style per-row min-sum-abs cost 8-18 ms per tile and chose worse on sparse tiles.)
 */
export function pickFilter(u8, w, h) {
  if (h < 2 || w < 2) return 0;
  const nr = Math.min(TRIAL_ROWS, h - 1);
  const starts = [];
  for (let b = 0; b < TRIAL_BANDS; b++) {
    const s = Math.floor(((2 * b + 1) * h) / (2 * TRIAL_BANDS)) - (nr >> 1);
    starts.push(Math.max(1, Math.min(h - nr, s)));
  }
  const buf = new Uint8Array(starts.length * nr * w);
  let best = 0, bestLen = Infinity;
  for (let f = 0; f < 3; f++) {
    let o = 0;
    for (const s of starts) o = filterInto(u8, w, s, s + nr, f, buf, o, false);
    const len = zlibFast(buf).length;
    if (len < bestLen) { bestLen = len; best = f; }
  }
  return best;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  writeU32(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  writeU32(out, 8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

const SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

/**
 * Encode w x h 8-bit grey pixels (row-major) as a PNG. Synchronous.
 * opts.filter: 'auto' (default) | 0 (None) | 1 (Sub) | 2 (Up).
 */
export function encodePngGray(u8, w, h, opts = {}) {
  const f = opts.filter === undefined || opts.filter === 'auto' ? pickFilter(u8, w, h) : opts.filter;
  const raw = new Uint8Array((w + 1) * h);
  filterInto(u8, w, 0, h, f, raw, 0, true);
  const z = zlibFast(raw);
  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, w); writeU32(ihdr, 4, h);
  ihdr[8] = 8;                                    // bit depth 8, colour type 0, deflate, filter 0, no interlace
  const parts = [SIG, chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', new Uint8Array(0))];
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
