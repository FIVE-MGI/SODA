// Reads horizontal bands of one TIFF page (IFD), touching only the strips/tiles those rows need.
//
// Per strip/tile the cheapest path is used:
//   direct  uncompressed: only the byte range of the requested rows is read (even inside one 1 GB strip)
//   chunk   compressed strips/tiles of normal size: read (coalesced with neighbours) and decoded whole;
//           the last decoded chunk row is kept so a band that ends mid-strip does not decode twice
//   stream  one huge compressed strip (deflate / LZW / PackBits / baseline JPEG): decoded front to back,
//           keeping the decoder state between bands; a band behind the cursor restarts from the nearest
//           checkpoint (LZW clear codes, JPEG MCU rows) or from the strip start (deflate)
//   spill   one huge progressive / multi-scan JPEG: coefficients decoded once into a store (memory if
//           small, else opts.scratch), rows rendered from there
import { ImageTooBigError, TiffError, UnsupportedTiffError, fmtBytes } from './errors.js';
import { compressionName } from './parse.js';
import { LzwDecoder, lzwDecode } from './codecs/lzw.js';
import { inflate, InflateStream, packbitsDecode, PackBitsDecoder, reverseBits, undoPredictor2, undoPredictor3 } from './codecs/simple.js';
import { JpegImage, Win, decodeJpeg, MemoryCoefStore, ScratchCoefStore, JpegError } from './codecs/jpeg.js';
import { decodeJ2k } from './codecs/jp2k.js';

export const STREAM_MIN_BYTES = 48 << 20;     // decoded strip bigger than this -> stream it
export const MEMORY_SPILL_MAX = 192 << 20;    // progressive JPEG coefficients up to this stay in memory
const PIECE = 4 << 20;                        // streamed input read size
const GAP = 256 << 10;                        // coalesce reads separated by less than this
const MAX_MERGE = 64 << 20;                   // ... up to this size per read

const TA = { uint8: Uint8Array, int8: Int8Array, uint16: Uint16Array, int16: Int16Array, uint32: Uint32Array,
  int32: Int32Array, float32: Float32Array, float64: Float64Array, float16: Float32Array };
export const arrayTypeFor = (dtype) => TA[dtype];

const SUPPORTED = new Set([1, 5, 7, 8, 32946, 32773, 33003, 33004, 33005, 34712]);
const J2K = new Set([33003, 33004, 33005, 34712]);
const IMAGE_CODEC = new Set([7, 33003, 33004, 33005, 34712]);   // tifffile ignores predictor / fill order for these

function unsupportedCompression(c) {
  const n = compressionName(c);
  return new UnsupportedTiffError(`This TIFF uses compression ${c} (${n}), which browser mode can't read yet.`);
}

function halfToFloat(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

/** Bytes (file order, owned) -> native typed array of the page dtype. */
function toNative(bytes, dtype, le) {
  const T = TA[dtype];
  const bps = dtype === 'float16' ? 2 : T.BYTES_PER_ELEMENT;
  const n = Math.floor(bytes.length / bps);
  if (bps === 1) return new T(bytes.buffer, bytes.byteOffset, n);
  if (!le) {
    for (let i = 0, e = n * bps; i < e; i += bps) {
      for (let a = i, b = i + bps - 1; a < b; a++, b--) { const t = bytes[a]; bytes[a] = bytes[b]; bytes[b] = t; }
    }
  }
  if (bytes.byteOffset % bps) bytes = bytes.slice(0, n * bps);
  if (dtype === 'float16') {
    const h = new Uint16Array(bytes.buffer, bytes.byteOffset, n);
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = halfToFloat(h[i]);
    return f;
  }
  return new T(bytes.buffer, bytes.byteOffset, n);
}

/** Sequential reader of [start, end) in pieces, one piece read ahead. */
class InputReader {
  constructor(src, start, end, reverse) {
    this.src = src; this.pos = start; this.end = end; this.reverse = reverse; this.ahead = null;
  }
  _fetch() {
    if (this.pos >= this.end) return null;
    const n = Math.min(PIECE, this.end - this.pos);
    const p = this.src.read(this.pos, n);
    this.pos += n;
    return p;
  }
  async next() {
    const cur = this.ahead || this._fetch();
    if (!cur) return null;
    this.ahead = this._fetch();
    const b = await cur;
    return this.reverse ? reverseBits(b) : b;
  }
}

/** Every strip / tile ends inside the file: a copy that stopped early is refused at open, not mid-run. */
export function checkWhole(file, offsets, counts) {
  const size = file && file.size;
  if (!(size > 0) || !offsets || !counts) return;
  for (let i = 0; i < offsets.length; i++) {
    const n = Number(counts[i]);
    if (n > 0 && Number(offsets[i]) + n > size) {
      const name = String(file.name || 'This image').split('/').pop();
      throw new TiffError(`${name} is cut short. Copy it again.`);
    }
  }
}

class Mutex {
  constructor() { this.p = Promise.resolve(); }
  run(fn) { const r = this.p.then(fn, fn); this.p = r.catch(() => {}); return r; }
}

export class PageReader {
  /**
   * @param page   Page (or virtual page) from parse.js; null = missing plane (reads as zeros)
   * @param opts   { scratch, name }
   */
  constructor(page, opts = {}) {
    this.page = page; this.opts = opts; this.mutex = new Mutex();
    this.cache = new Map(); this.streams = new Map(); this.prefetch = new Map(); this.lastY1 = -1;
  }

  /** Metadata only (cheap): layout, geometry, which path each chunk takes. */
  async init(width, height) {
    const p = this.page;
    if (!p) { this.W = width; this.H = height; this.path = 'direct'; return this; }
    if (p.imagedepth > 1) throw new UnsupportedTiffError('This TIFF holds a 3D volume per page (ImageDepth), which browser mode can\'t read yet.');
    if (!p.dtype) {
      const bps = Array.isArray(p.bitspersample) ? p.bitspersample.join('/') : p.bitspersample;
      throw new UnsupportedTiffError(`This TIFF stores ${bps}-bit samples (sample format ${p.sampleformat}), which browser mode can't read yet.`);
    }
    if (p.dtype === 'uint64' || p.dtype === 'int64') throw new UnsupportedTiffError('This TIFF stores 64-bit integer samples, which browser mode can\'t read yet.');
    const c = p.compression;
    if (!SUPPORTED.has(c)) throw unsupportedCompression(c);
    if (!IMAGE_CODEC.has(c) && p.photometric === 6 && (p.ycbcrsubsampling[0] !== 1 || p.ycbcrsubsampling[1] !== 1)) {
      throw new UnsupportedTiffError('This TIFF stores subsampled YCbCr colour without JPEG compression, which browser mode can\'t read.');
    }
    if (c === 7 && p.bitspersample !== 8) throw new UnsupportedTiffError(`This TIFF uses ${p.bitspersample}-bit JPEG, which browser mode can't read yet.`);
    if (p.predictor !== 1 && p.predictor !== 2 && p.predictor !== 3 && !IMAGE_CODEC.has(c)) {
      throw new UnsupportedTiffError(`This TIFF uses predictor ${p.predictor}, which browser mode can't read yet.`);
    }
    if (p.predictor === 2 && p.dtype.startsWith('float') && !IMAGE_CODEC.has(c)) throw new UnsupportedTiffError('This TIFF uses integer prediction on floating point data, which browser mode can\'t read.');
    if (p.predictor === 3 && !p.dtype.startsWith('float') && !IMAGE_CODEC.has(c)) throw new UnsupportedTiffError('This TIFF uses floating point prediction on integer data, which browser mode can\'t read.');
    const L = await p.dataLayout();
    this.offsets = L.offsets; this.counts = L.bytecounts; this.tables = L.jpegtables;
    checkWhole(p.file, this.offsets, this.counts);
    this.W = p.imagewidth; this.H = p.imagelength;
    this.spp = p.samplesperpixel; this.planar = p.planarconfig; this.bps = p.bytesPerSample;
    this.sppC = this.planar === 1 ? this.spp : 1;
    this.tiled = p.is_tiled;
    this.chunkW = this.tiled ? p.tilewidth : this.W;
    this.chunkH = this.tiled ? p.tilelength : Math.max(1, p.rowsperstrip);
    this.across = this.tiled ? Math.ceil(this.W / this.chunkW) : 1;
    this.down = Math.ceil(this.H / this.chunkH);
    this.perPlane = this.across * this.down;
    this.rowBytes = this.chunkW * this.sppC * this.bps;      // one row of one chunk
    this.le = p.file.le;
    this.dtype = p.dtype;
    this.forceRgb = p.photometric === 2 && !(await this._isJfif());
    // path: the largest chunk decides
    const fullBytes = this.rowBytes * this.chunkH;
    this.path = c === 1 ? 'direct' : 'chunk';
    this.spillBytes = 0;
    if (J2K.has(c) && fullBytes > (1024 << 20)) {
      throw new ImageTooBigError(`This TIFF stores ${this.tiled ? 'tiles' : 'strips'} of ${fmtBytes(fullBytes)} each as JPEG 2000, ` +
        'which has to be decoded whole; that is too big for a browser.', fullBytes);
    }
    if (c !== 1 && !J2K.has(c) && !this.tiled && fullBytes > (this.opts.streamMinBytes ?? STREAM_MIN_BYTES)) {
      this.path = 'stream';
      if (c === 7) {
        const info = await this._peekJpeg(0);
        if (info && !info.streamable) { this.path = 'spill'; this.spillBytes = info.coefBytes * this.planesUsed(); }
      }
    }
    if (c !== 1 && this.tiled && fullBytes > 1024 * 1024 * 1024) {
      throw new ImageTooBigError(`This TIFF's tiles are ${this.chunkW}x${this.chunkH} pixels each, too big to decode in a browser.`);
    }
    return this;
  }

  planesUsed() { return this.planar === 2 ? this.spp : 1; }

  async _isJfif() {
    const p = this.page;
    if (p.compression !== 7 || !this.offsets.length || this.counts[0] < 11) return false;
    const b = await p.file.reader.read(this.offsets[0] + 6, 4);
    return String.fromCharCode(...b) === 'JFIF';
  }

  /** Read just enough of a JPEG strip to learn whether it can be streamed. */
  async _peekJpeg(idx) {
    if (!this.offsets[idx] || !this.counts[idx]) return null;
    const head = await this.page.file.src.read(this.offsets[idx], Math.min(this.counts[idx], 1 << 20));
    const img = new JpegImage(this.tables, { forceRgb: this.forceRgb, start: 0, open: async () => Win.of(head) });
    try {
      await img.open();
      return { streamable: img.streamable, coefBytes: img.coefBytes };
    } catch (e) {
      if (e instanceof JpegError) throw new UnsupportedTiffError(e.message);
      return null;
    }
  }

  describe() {
    return { path: this.path, spillBytes: this.spillBytes || 0 };
  }

  /**
   * Rows y0..y1-1, one sample selection:  sel = { k } (sample k of a multi-sample page),
   * { max: true } (max over samples) or {} (single sample). Returns a native typed array (y1-y0)*W.
   */
  readRows(y0, y1, sel = {}) { return this.mutex.run(() => this._readRows(y0, y1, sel)); }

  async _readRows(y0, y1, sel) {
    const W = this.W;
    const T = TA[this.dtype || 'uint8'] || Uint8Array;
    if (!this.page) return new T((y1 - y0) * W);
    const bandLen = (y1 - y0) * W;
    const planes = this.planar === 2 ? (sel.max ? [...Array(this.spp).keys()] : [sel.k || 0]) : [0];
    const kIn = this.planar === 2 ? 0 : (sel.max ? -1 : (sel.k || 0));
    const isFloat = this.dtype.startsWith('float');
    const r0 = Math.floor(y0 / this.chunkH), r1 = Math.floor((y1 - 1) / this.chunkH);

    if (this.path === 'stream' || this.path === 'spill') {
      // strips only: each strip handled by its stream (one per plane)
      let band = null;
      for (let pi = 0; pi < planes.length; pi++) {
        for (let r = r0; r <= r1; r++) {
          const idx = planes[pi] * this.perPlane + r;
          const sy0 = r * this.chunkH;
          const ra = Math.max(y0, sy0) - sy0, rb = Math.min(y1, sy0 + this.chunkH, this.H) - sy0;
          const raw = await this._streamRows(idx, r, ra, rb);
          const ta = raw ? this._finish(raw, rb - ra, idx) : null;
          if (ta && r0 === r1 && planes.length === 1 && this.sppC === 1 && ta instanceof T && ta.length === bandLen) {
            this.lastY1 = y1;
            return ta;          // the decoded rows are exactly the band: no copy
          }
          if (!band) band = new T((y1 - y0) * W);
          if (ta) this._extract(ta, 0, rb - ra, 0, band, sy0 + ra - y0, W, kIn, pi > 0, isFloat);
        }
      }
      this.lastY1 = y1;
      return band || new T((y1 - y0) * W);
    }

    // which chunks, and which rows of each
    const jobs = [];
    for (let pi = 0; pi < planes.length; pi++) {
      for (let r = r0; r <= r1; r++) {
        const cy0 = r * this.chunkH;
        const ra = Math.max(y0, cy0) - cy0, rb = Math.min(y1, cy0 + this.chunkH, this.H) - cy0;
        for (let cx = 0; cx < this.across; cx++) {
          const idx = planes[pi] * this.perPlane + r * this.across + cx;
          jobs.push({ idx, pi, r, cx, ra, rb, cy0 });
        }
      }
    }
    await this._fetchAndDecode(jobs);
    let result = null;
    if (jobs.length === 1 && this.path === 'direct' && this.sppC === 1 && this.chunkW === W) {
      const ta = jobs[0].ta;
      if (ta && ta instanceof T && ta.length === (y1 - y0) * W) result = ta;     // rows read straight into the band
    }
    const out = result || new T((y1 - y0) * W);
    for (const j of result ? [] : jobs) {
      const x0 = j.cx * this.chunkW, ncols = Math.min(this.chunkW, W - x0);
      if (!j.ta) continue;
      this._extract(j.ta, j.srcRow0, j.rb - j.ra, x0, out, j.cy0 + j.ra - y0, ncols, kIn, j.pi > 0, isFloat);
    }
    // keep only the decoded chunks of the last chunk row (a band may end mid-strip)
    for (const k of this.cache.keys()) {
      const r = Math.floor((k % this.perPlane) / this.across);
      if (r !== r1) this.cache.delete(k);
    }
    // read ahead the next band while the caller works on this one
    if (y1 < this.H && (this.lastY1 === y0 || y0 === 0)) this._startPrefetch(y1, Math.min(this.H, y1 + (y1 - y0)), planes);
    this.lastY1 = y1;
    for (const j of jobs) j.ta = null;
    return out;
  }

  _chunkRows(idx) {
    const r = Math.floor((idx % this.perPlane) / this.across);
    return this.tiled ? this.chunkH : Math.min(this.chunkH, this.H - r * this.chunkH);
  }

  /** Byte range to read for a job: direct path reads only rows ra..rb of the chunk. */
  _range(j) {
    const off = this.offsets[j.idx], cnt = this.counts[j.idx];
    if (!off || !cnt) return null;
    if (this.path === 'direct') {
      const a = j.ra * this.rowBytes;
      if (a >= cnt) return null;
      return { off: off + a, len: Math.min(cnt - a, (j.rb - j.ra) * this.rowBytes), key: `${j.idx}:${j.ra}:${j.rb}` };
    }
    return { off, len: cnt, key: `${j.idx}` };
  }

  _readRanges(ranges) {
    // coalesce sorted ranges; returns Map key -> Promise<Uint8Array>
    const res = new Map();
    const sorted = ranges.filter(Boolean).sort((a, b) => a.off - b.off);
    let i = 0;
    while (i < sorted.length) {
      let j = i, end = sorted[i].off + sorted[i].len;
      while (j + 1 < sorted.length && sorted[j + 1].off - end <= GAP &&
             Math.max(end, sorted[j + 1].off + sorted[j + 1].len) - sorted[i].off <= MAX_MERGE) {
        j++; end = Math.max(end, sorted[j].off + sorted[j].len);
      }
      const start = sorted[i].off;
      const p = this.page.file.src.read(start, end - start);
      for (let k = i; k <= j; k++) {
        const s = sorted[k];
        res.set(s.key, p.then((b) => b.subarray(s.off - start, Math.min(b.length, s.off - start + s.len))));
      }
      i = j + 1;
    }
    return res;
  }

  _startPrefetch(y0, y1, planes) {
    const r0 = Math.floor(y0 / this.chunkH), r1 = Math.floor((y1 - 1) / this.chunkH);
    const ranges = [];
    for (const pl of planes) {
      for (let r = r0; r <= r1; r++) {
        const cy0 = r * this.chunkH;
        const ra = Math.max(y0, cy0) - cy0, rb = Math.min(y1, cy0 + this.chunkH, this.H) - cy0;
        for (let cx = 0; cx < this.across; cx++) {
          const idx = pl * this.perPlane + r * this.across + cx;
          if (this.cache.has(idx)) continue;
          const rg = this._range({ idx, ra, rb });
          if (rg && !this.prefetch.has(rg.key)) ranges.push(rg);
        }
      }
    }
    for (const [k, p] of this._readRanges(ranges)) { p.catch(() => {}); this.prefetch.set(k, p); }
  }

  async _fetchAndDecode(jobs) {
    const need = [], got = new Map();
    for (const j of jobs) {
      if (this.path !== 'direct' && this.cache.has(j.idx)) { j.ta = this.cache.get(j.idx); j.srcRow0 = j.ra; continue; }
      const rg = this._range(j);
      j.rg = rg;
      if (!rg) continue;
      if (this.prefetch.has(rg.key)) { got.set(rg.key, this.prefetch.get(rg.key)); this.prefetch.delete(rg.key); }
      else need.push(rg);
    }
    // drop stale prefetches
    this.prefetch.clear();
    for (const [k, p] of this._readRanges(need)) got.set(k, p);
    const decodes = [];
    for (const j of jobs) {
      if (j.ta) continue;
      if (!j.rg) { j.ta = null; continue; }     // missing chunk: zeros
      decodes.push((async () => {
        const raw = await got.get(j.rg.key);
        if (this.path === 'direct') {
          const n = (j.rb - j.ra) * this.rowBytes;
          let b;
          if (raw.length === n && raw.byteOffset === 0 && raw.buffer.byteLength === n && jobs.length === 1) b = raw;   // ours alone
          else if (raw.length >= n) b = raw.slice(0, n);
          else { b = new Uint8Array(n); b.set(raw); }
          if (this.page.fillorder === 2) b = reverseBits(b);
          j.ta = this._finish(b, j.rb - j.ra, j.idx);
          j.srcRow0 = 0;
        } else {
          const rows = this._chunkRows(j.idx);
          const dec = await this._decodeChunk(raw, rows * this.rowBytes, j.idx);
          j.ta = this._finish(dec, rows, j.idx);
          j.srcRow0 = j.ra;
          this.cache.set(j.idx, j.ta);
        }
      })());
    }
    await Promise.all(decodes);
  }

  /** Decompress one whole chunk to `size` bytes (file byte order). */
  async _decodeChunk(raw, size, idx) {
    const p = this.page;
    let b = raw;
    if (p.fillorder === 2 && !IMAGE_CODEC.has(p.compression)) b = reverseBits(b);
    switch (p.compression) {
      case 5: return lzwDecode(b, size);
      case 8: case 32946: return inflate(b, size);
      case 32773: return packbitsDecode(b, size);
      case 7: {
        let img;
        try { img = await decodeJpeg(b, this.tables, { forceRgb: this.forceRgb }); }
        catch (e) { if (e instanceof JpegError) throw new UnsupportedTiffError(e.message); throw e; }
        const out = new Uint8Array(size);
        const rows = Math.min(img.height, size / this.rowBytes);
        const w = Math.min(img.width, this.chunkW), nc = Math.min(img.ncomp, this.sppC);
        for (let y = 0; y < rows; y++) {
          if (nc === img.ncomp && w === img.width && w === this.chunkW) {
            out.set(img.data.subarray(y * img.width * nc, (y + 1) * img.width * nc), y * this.rowBytes);
          } else {
            for (let x = 0; x < w; x++) for (let s = 0; s < nc; s++) out[y * this.rowBytes + x * this.sppC + s] = img.data[(y * img.width + x) * img.ncomp + s];
          }
        }
        return out;
      }
      case 33003: case 33004: case 33005: case 34712: {
        const img = await decodeJ2k(b);
        const bpsOut = img.bits > 8 ? 2 : 1;
        if (bpsOut !== this.bps) throw new UnsupportedTiffError(`This TIFF's JPEG 2000 data are ${img.bits}-bit but the TIFF says ${this.bps * 8}-bit.`);
        const out = new Uint8Array(size);
        const rowIn = img.width * img.ncomp * bpsOut;
        const nc = Math.min(img.ncomp, this.sppC);
        const rows = Math.min(img.height, size / this.rowBytes);
        if (rowIn === this.rowBytes) out.set(img.data.subarray(0, rows * rowIn));
        else {
          const w = Math.min(img.width, this.chunkW);
          for (let y = 0; y < rows; y++) {
            for (let x = 0; x < w; x++) {
              for (let s = 0; s < nc; s++) {
                const si = y * rowIn + (x * img.ncomp + s) * bpsOut, di = y * this.rowBytes + (x * this.sppC + s) * bpsOut;
                for (let q = 0; q < bpsOut; q++) out[di + q] = img.data[si + q];
              }
            }
          }
        }
        return out;
      }
      default: throw unsupportedCompression(p.compression);
    }
  }

  /** Decoded bytes -> native typed array with predictor undone. */
  _finish(bytes, rows, idx) {
    const p = this.page;
    if (p.compression === 7) return bytes;   // JPEG: 8-bit, no predictor
    if (J2K.has(p.compression)) return toNative(bytes, this.dtype, true);   // OpenJPEG gives native samples
    const rowSamples = this.chunkW * this.sppC;
    if (p.predictor === 3) {
      const dst = new Uint8Array(bytes.length);
      undoPredictor3(bytes, dst, this.rowBytes, this.bps, this.sppC, rows);
      return toNative(dst, this.dtype, true);
    }
    const ta = toNative(bytes, this.dtype, this.le);
    if (p.predictor === 2) undoPredictor2(ta, rowSamples, this.sppC, rows);
    return ta;
  }

  /** Copy rows of a decoded chunk into the band. k >= 0 picks a sample, -1 = max over samples. */
  _extract(src, srcRow0, nRows, x0, out, outRow0, ncols, k, accumulate, isFloat) {
    const W = this.W, cw = this.chunkW, s = this.sppC;
    for (let r = 0; r < nRows; r++) {
      const so = (srcRow0 + r) * cw * s, d = (outRow0 + r) * W + x0;
      if (accumulate) {
        // planar max: fold this plane into what is there
        for (let x = 0; x < ncols; x++) {
          const v = src[so + x], m = out[d + x];
          if (isFloat) { if (v > m || v !== v) out[d + x] = v; } else if (v > m) out[d + x] = v;
        }
      } else if (s === 1) {
        out.set(src.subarray(so, so + ncols), d);
      } else if (k >= 0) {
        for (let x = 0, i = so + k; x < ncols; x++, i += s) out[d + x] = src[i];
      } else {
        for (let x = 0, i = so; x < ncols; x++, i += s) {
          let m = src[i];
          for (let q = 1; q < s; q++) {
            const v = src[i + q];
            if (isFloat) { if (v > m || v !== v) m = v; } else if (v > m) m = v;
          }
          out[d + x] = m;
        }
      }
    }
  }

  // ------------------------------------------------------------------ streaming
  async _streamRows(idx, r, ra, rb) {
    const off = this.offsets[idx], cnt = this.counts[idx];
    if (!off || !cnt) return null;
    let st = this.streams.get(idx);
    if (!st) {
      st = await this._openStream(idx, off, cnt);
      this.streams.set(idx, st);
    }
    return st.rows(ra, rb);
  }

  async _openStream(idx, off, cnt) {
    const p = this.page, src = p.file.src, rowBytes = this.rowBytes;
    const rev = p.fillorder === 2 && !IMAGE_CODEC.has(p.compression);
    if (p.compression === 7) {
      const open = async (abs) => {
        const ir = new InputReader(src, abs, off + cnt, false);
        return new Win(() => ir.next(), abs);
      };
      const img = new JpegImage(this.tables, { forceRgb: this.forceRgb, start: off, open });
      try { await img.open(); } catch (e) { if (e instanceof JpegError) throw new UnsupportedTiffError(e.message); throw e; }
      if (!img.streamable) {
        let store;
        const need = img.coefBytes;
        if (need <= (this.opts.memorySpillMax ?? MEMORY_SPILL_MAX)) store = new MemoryCoefStore(img.frame.comps);
        else if (this.opts.scratch) {
          const f = await this.opts.scratch.create(`${(this.opts.name || 'image').replace(/[^\w.-]+/g, '_')}-${idx}.coef`, need, { random: true });   // read and rewritten scan after scan
          store = new ScratchCoefStore(img.frame.comps, f);
        } else {
          throw new ImageTooBigError(
            `This TIFF stores the whole image as one progressive JPEG block. Reading it needs about ${fmtBytes(need)} ` +
            'of temporary disk space, and none was made available to the reader.', need);
        }
        this.spillBytes = Math.max(this.spillBytes, need);
        this.spillKind = store.kind;
        await img.prepare(store);
      }
      const nc = img.ncomp;
      return {
        rows: async (ra, rb) => {
          const buf = new Uint8Array((rb - ra) * img.width * nc);
          await img.readRows(ra, rb, buf);
          if (img.width === this.chunkW && nc === this.sppC) return buf;
          const out = new Uint8Array((rb - ra) * rowBytes);
          for (let y = 0; y < rb - ra; y++) for (let x = 0; x < Math.min(img.width, this.chunkW); x++)
            for (let s = 0; s < Math.min(nc, this.sppC); s++) out[y * rowBytes + x * this.sppC + s] = buf[(y * img.width + x) * nc + s];
          return out;
        },
        close: () => img.close(),
      };
    }
    // byte-stream codecs
    const self = { pos: 0 };     // decoded bytes produced so far
    let dec, input;
    const checkpoints = [];       // LZW: {byte, bitbuf, bitcnt, total}
    const start = (cp) => {
      input = new InputReader(src, cp ? cp.byte : off, off + cnt, rev);
      if (p.compression === 5) {
        dec = dec || new LzwDecoder();
        dec.restart(cp ? cp.byte : off, cp ? cp.total : 0);
        if (cp) { dec.bitbuf = cp.bitbuf; dec.bitcnt = cp.bitcnt; }
        dec.onClear = (s) => { if (!checkpoints.length || s.total - checkpoints[checkpoints.length - 1].total >= (8 << 20)) checkpoints.push(s); };
      } else if (p.compression === 32773) {
        dec = new PackBitsDecoder();
      } else {
        if (dec && dec.close) dec.close();
        dec = new InflateStream(() => input.next());
      }
      self.pos = cp ? cp.total : 0;
    };
    const fill = async (dst, o, n) => {
      // decode n bytes into dst[o..] (dst null = discard); returns bytes produced
      if (p.compression === 8 || p.compression === 32946) return dec.readInto(dst, o, n);
      let got = 0;
      const tmp = dst ? null : new Uint8Array(Math.min(n, 1 << 20));
      while (got < n) {
        const target = dst || tmp, base = dst ? o + got : 0;
        const want = dst ? n - got : Math.min(n - got, tmp.length);
        const k = dec.decode(target, base, base + want) - base;
        got += k;
        if (got >= n) break;
        if (k === want) continue;              // output window was simply full
        if (dec.done && !(dec.pendPos < dec.pendEnd)) break;
        const piece = await input.next();     // decoder stopped short: it wants more input
        if (!piece) break;
        dec.feed(piece);
      }
      return got;
    };
    start(null);
    return {
      rows: async (ra, rb) => {
        const a = ra * rowBytes, b = rb * rowBytes;
        if (a < self.pos) {
          let cp = null;
          for (const c of checkpoints) if (c.total <= a) cp = c;
          start(cp);
        }
        while (self.pos < a) {
          const n = await fill(null, 0, Math.min(a - self.pos, 16 << 20));
          if (!n) break;
          self.pos += n;
        }
        const out = new Uint8Array(b - a);
        if (self.pos === a) self.pos += await fill(out, 0, b - a);
        return out;
      },
      close: () => { if (dec && dec.close) dec.close(); },
    };
  }

  release() {
    for (const s of this.streams.values()) { try { s.close(); } catch { /* */ } }
    this.streams.clear(); this.cache.clear(); this.prefetch.clear();
  }
}
