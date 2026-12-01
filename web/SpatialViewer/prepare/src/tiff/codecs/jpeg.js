// Pure-JS JPEG decoder for TIFF JPEG (compression 7): baseline, extended-Huffman and progressive, 8-bit.
//
// Written to give the same pixels as libjpeg-turbo with its default settings (what tifffile /
// imagecodecs use): the integer "islow" IDCT, "fancy" (triangle) chroma upsampling and the
// fixed-point YCbCr->RGB tables. The IDCT, upsampling and colour-conversion arithmetic are ports
// of the Independent JPEG Group's jidctint.c / jdsample.c / jdcolor.c (see src/vendor/IJG-NOTICE.txt).
//
// Three ways to use it:
//   decodeJpeg(bytes, tables, opts)            whole small image (tiles, small strips) -> pixels
//   img.readRows(y0, y1, dst)                  one giant baseline strip, streamed MCU row by MCU row
//                                              (checkpoints at every MCU row, so going back is cheap)
//   img.prepare(store) + img.readRows(...)     progressive / multi-scan: coefficients decoded once into
//                                              a store (memory or scratch file), rows rendered from it

export class JpegError extends Error {}

const ZZ = Int32Array.from([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48,
  41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
  52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);

// ------------------------------------------------------------------ input window
/** Sliding window over compressed bytes; `pull` gives the next piece (or null at the end). */
export class Win {
  constructor(pull, base = 0) {
    this.pull = pull; this.buf = new Uint8Array(0); this.pos = 0; this.end = 0; this.base = base; this.eof = !pull;
  }
  static of(bytes) { const w = new Win(null); w.buf = bytes; w.end = bytes.length; return w; }
  get abs() { return this.base + this.pos; }
  async ensure(n) {
    while (this.end - this.pos < n && !this.eof) {
      const piece = await this.pull();
      if (!piece || !piece.length) { this.eof = true; break; }
      const keep = this.end - this.pos;
      const nb = new Uint8Array(keep + piece.length);
      nb.set(this.buf.subarray(this.pos, this.end), 0);
      nb.set(piece, keep);
      this.base += this.pos;
      this.buf = nb; this.pos = 0; this.end = nb.length;
    }
  }
}

/**
 * Make `win` start at absolute byte `abs`. `opts.open(abs)` should return a window positioned at
 * `abs`; one that starts earlier (e.g. `async () => Win.of(bytes)`, which always starts at 0) is
 * moved forward here, so going back to a checkpoint works with either kind of `open`.
 */
async function seekWin(win, abs) {
  while (win.abs < abs) {
    if (win.pos >= win.end) await win.ensure(Math.min(abs - win.abs, 1 << 20));
    const n = Math.min(win.end - win.pos, abs - win.abs);
    if (n <= 0) throw new JpegError('A JPEG block in this TIFF ends early.');
    win.pos += n;
  }
  if (win.abs !== abs) throw new Error(`internal: JPEG input reopened at byte ${win.abs}, needed ${abs}`);
  return win;
}

// ------------------------------------------------------------------ tables
function buildHuff(counts, syms) {
  const lookup = new Uint16Array(512);          // (len << 8) | symbol for codes <= 9 bits
  const maxcode = new Int32Array(18), valptr = new Int32Array(17), mincode = new Int32Array(17);
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    valptr[len] = k; mincode[len] = code;
    const n = counts[len - 1];
    for (let i = 0; i < n; i++) {
      if (len <= 9) {
        const shift = 9 - len, base = (code + i) << shift;
        const v = (len << 8) | syms[k + i];
        for (let j = 0; j < (1 << shift); j++) lookup[base + j] = v;
      }
    }
    code += n; k += n;
    maxcode[len] = n ? code - 1 : -1;
    code <<= 1;
  }
  maxcode[17] = 0x7fffffff;
  return { lookup, maxcode, valptr, mincode, syms };
}

// range limit after the IDCT (jdmaster prepare_range_limit_table, indexed by value & 1023)
const IDCT_LIMIT = (() => {
  const t = new Uint8Array(1024);
  for (let j = 0; j < 1024; j++) {
    if (j < 128) t[j] = j + 128;
    else if (j < 512) t[j] = 255;
    else if (j < 896) t[j] = 0;
    else t[j] = j - 896;
  }
  return t;
})();

// jdcolor.c build_ycc_rgb_table
const CR_R = new Int32Array(256), CB_B = new Int32Array(256), CR_G = new Int32Array(256), CB_G = new Int32Array(256);
(() => {
  const FIX = (x) => Math.floor(x * 65536 + 0.5);
  const HALF = 1 << 15;
  for (let i = 0; i < 256; i++) {
    const x = i - 128;
    CR_R[i] = (FIX(1.40200) * x + HALF) >> 16;
    CB_B[i] = (FIX(1.77200) * x + HALF) >> 16;
    CR_G[i] = -FIX(0.71414) * x;
    CB_G[i] = -FIX(0.34414) * x + HALF;
  }
})();
const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

// ------------------------------------------------------------------ IDCT (jidctint.c jpeg_idct_islow)
const ws = new Int32Array(64);
function idctIslow(coef, cOff, q, out, oOff, stride) {
  // pass 1: columns
  for (let col = 0; col < 8; col++) {
    const i = cOff + col;
    if (coef[i + 8] === 0 && coef[i + 16] === 0 && coef[i + 24] === 0 && coef[i + 32] === 0 &&
        coef[i + 40] === 0 && coef[i + 48] === 0 && coef[i + 56] === 0) {
      const dc = (coef[i] * q[col]) << 2;
      ws[col] = dc; ws[col + 8] = dc; ws[col + 16] = dc; ws[col + 24] = dc;
      ws[col + 32] = dc; ws[col + 40] = dc; ws[col + 48] = dc; ws[col + 56] = dc;
      continue;
    }
    let z2 = coef[i + 16] * q[col + 16], z3 = coef[i + 48] * q[col + 48];
    let z1 = (z2 + z3) * 4433;
    let tmp2 = z1 + z3 * -15137;
    let tmp3 = z1 + z2 * 6270;
    z2 = coef[i] * q[col]; z3 = coef[i + 32] * q[col + 32];
    let tmp0 = (z2 + z3) << 13;
    let tmp1 = (z2 - z3) << 13;
    const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
    tmp0 = coef[i + 56] * q[col + 56]; tmp1 = coef[i + 40] * q[col + 40];
    tmp2 = coef[i + 24] * q[col + 24]; tmp3 = coef[i + 8] * q[col + 8];
    z1 = tmp0 + tmp3; z2 = tmp1 + tmp2; z3 = tmp0 + tmp2; let z4 = tmp1 + tmp3;
    const z5 = (z3 + z4) * 9633;
    tmp0 *= 2446; tmp1 *= 16819; tmp2 *= 25172; tmp3 *= 12299;
    z1 *= -7373; z2 *= -20995; z3 *= -16069; z4 *= -3196;
    z3 += z5; z4 += z5;
    tmp0 += z1 + z3; tmp1 += z2 + z4; tmp2 += z2 + z3; tmp3 += z1 + z4;
    ws[col] = (tmp10 + tmp3 + 1024) >> 11;
    ws[col + 56] = (tmp10 - tmp3 + 1024) >> 11;
    ws[col + 8] = (tmp11 + tmp2 + 1024) >> 11;
    ws[col + 48] = (tmp11 - tmp2 + 1024) >> 11;
    ws[col + 16] = (tmp12 + tmp1 + 1024) >> 11;
    ws[col + 40] = (tmp12 - tmp1 + 1024) >> 11;
    ws[col + 24] = (tmp13 + tmp0 + 1024) >> 11;
    ws[col + 32] = (tmp13 - tmp0 + 1024) >> 11;
  }
  // pass 2: rows
  const L = IDCT_LIMIT;
  for (let row = 0; row < 8; row++) {
    const w = row * 8, o = oOff + row * stride;
    if (ws[w + 1] === 0 && ws[w + 2] === 0 && ws[w + 3] === 0 && ws[w + 4] === 0 &&
        ws[w + 5] === 0 && ws[w + 6] === 0 && ws[w + 7] === 0) {
      const v = L[((ws[w] + 16) >> 5) & 1023];
      out[o] = v; out[o + 1] = v; out[o + 2] = v; out[o + 3] = v;
      out[o + 4] = v; out[o + 5] = v; out[o + 6] = v; out[o + 7] = v;
      continue;
    }
    let z2 = ws[w + 2], z3 = ws[w + 6];
    let z1 = (z2 + z3) * 4433;
    let tmp2 = z1 + z3 * -15137;
    let tmp3 = z1 + z2 * 6270;
    let tmp0 = (ws[w] + ws[w + 4]) << 13;
    let tmp1 = (ws[w] - ws[w + 4]) << 13;
    const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
    tmp0 = ws[w + 7]; tmp1 = ws[w + 5]; tmp2 = ws[w + 3]; tmp3 = ws[w + 1];
    z1 = tmp0 + tmp3; z2 = tmp1 + tmp2; z3 = tmp0 + tmp2; let z4 = tmp1 + tmp3;
    const z5 = (z3 + z4) * 9633;
    tmp0 *= 2446; tmp1 *= 16819; tmp2 *= 25172; tmp3 *= 12299;
    z1 *= -7373; z2 *= -20995; z3 *= -16069; z4 *= -3196;
    z3 += z5; z4 += z5;
    tmp0 += z1 + z3; tmp1 += z2 + z4; tmp2 += z2 + z3; tmp3 += z1 + z4;
    out[o] = L[((tmp10 + tmp3 + 131072) >> 18) & 1023];
    out[o + 7] = L[((tmp10 - tmp3 + 131072) >> 18) & 1023];
    out[o + 1] = L[((tmp11 + tmp2 + 131072) >> 18) & 1023];
    out[o + 6] = L[((tmp11 - tmp2 + 131072) >> 18) & 1023];
    out[o + 2] = L[((tmp12 + tmp1 + 131072) >> 18) & 1023];
    out[o + 5] = L[((tmp12 - tmp1 + 131072) >> 18) & 1023];
    out[o + 3] = L[((tmp13 + tmp0 + 131072) >> 18) & 1023];
    out[o + 4] = L[((tmp13 - tmp0 + 131072) >> 18) & 1023];
  }
}

// ------------------------------------------------------------------ coefficient stores
/** Coefficients in memory: one Int16Array per component, block rows of `bwPad` blocks. */
export class MemoryCoefStore {
  constructor(comps) { this.a = comps.map((c) => new Int16Array(c.bwPad * c.bhPad * 64)); this.comps = comps; this.kind = 'memory'; }
  static bytes(comps) { return comps.reduce((s, c) => s + c.bwPad * c.bhPad * 128, 0); }
  async rows(ci, by0, by1) { const c = this.comps[ci]; return this.a[ci].subarray(by0 * c.bwPad * 64, by1 * c.bwPad * 64); }
  async commit() {}
  async close() { this.a = null; }
}

/** Coefficients in a scratch file ({ write(offset, bytes), read(offset, length) }; created zero-filled). */
export class ScratchCoefStore {
  constructor(comps, file) {
    this.comps = comps; this.file = file; this.kind = 'scratch';
    this.off = []; let o = 0;
    for (const c of comps) { this.off.push(o); o += c.bwPad * c.bhPad * 128; }
    this.size = o;
  }
  async rows(ci, by0, by1) {
    const c = this.comps[ci], rb = c.bwPad * 128;
    const bytes = await this.file.read(this.off[ci] + by0 * rb, (by1 - by0) * rb);
    const a = new Int16Array((by1 - by0) * c.bwPad * 64);
    new Uint8Array(a.buffer).set(bytes.subarray(0, a.byteLength));
    return a;
  }
  async commit(ci, by0, arr) {
    const c = this.comps[ci], rb = c.bwPad * 128;
    await this.file.write(this.off[ci] + by0 * rb, new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  }
  async close() { try { await this.file.close(); } catch { /* */ } try { await this.file.remove(); } catch { /* */ } }
}

// ------------------------------------------------------------------ the decoder
export class JpegImage {
  /**
   * @param tables  JPEGTables bytes (abbreviated stream) or null
   * @param opts    { forceRgb: boolean, open: async (absPos) => Win, start: absPos of the SOI }
   */
  constructor(tables, opts) {
    this.tables = tables; this.opts = opts;
    this.q = [null, null, null, null];
    this.dc = [null, null, null, null]; this.ac = [null, null, null, null];
    this.ri = 0; this.jfif = false; this.adobe = -1;
    this.frame = null;
  }

  // --------------------------------------------------------------- markers
  async _markers(win, stopAtSos) {
    for (;;) {
      await win.ensure(4);
      // find marker
      let b = win.buf[win.pos];
      while (win.pos < win.end && b !== 0xff) { win.pos++; await win.ensure(4); b = win.buf[win.pos]; }
      if (win.pos >= win.end) return null;
      while (win.pos + 1 < win.end && win.buf[win.pos + 1] === 0xff) win.pos++;
      const m = win.buf[win.pos + 1];
      win.pos += 2;
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0x00) continue;
      if (m === 0xd9) return 'eoi';
      await win.ensure(2);
      const len = (win.buf[win.pos] << 8) | win.buf[win.pos + 1];
      await win.ensure(len);
      const seg = win.buf.subarray(win.pos + 2, win.pos + len);
      win.pos += len;
      if (m === 0xdb) this._dqt(seg);
      else if (m === 0xc4) this._dht(seg);
      else if (m === 0xdd) this.ri = (seg[0] << 8) | seg[1];
      else if (m === 0xe0) { if (seg.length >= 5 && seg[0] === 0x4a && seg[1] === 0x46 && seg[2] === 0x49 && seg[3] === 0x46 && seg[4] === 0) this.jfif = true; }
      else if (m === 0xee) { if (seg.length >= 12 && String.fromCharCode(seg[0], seg[1], seg[2], seg[3], seg[4]) === 'Adobe') this.adobe = seg[11]; }
      else if (m === 0xc0 || m === 0xc1 || m === 0xc2) this._sof(seg, m);
      else if ((m >= 0xc3 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const kind = m === 0xc3 ? 'lossless' : (m >= 0xc9 ? 'arithmetic-coded' : 'hierarchical');
        throw new JpegError(`This TIFF uses ${kind} JPEG, which browser mode can't read yet.`);
      } else if (m === 0xda) {
        const scan = this._sos(seg);
        if (stopAtSos) return scan;
        return scan;
      }
    }
  }

  _dqt(s) {
    let p = 0;
    while (p < s.length) {
      const pq = s[p] >> 4, tq = s[p] & 3; p++;
      const t = new Int32Array(64);
      for (let k = 0; k < 64; k++) {
        if (pq) { t[ZZ[k]] = (s[p] << 8) | s[p + 1]; p += 2; } else t[ZZ[k]] = s[p++];
      }
      this.q[tq] = t;
    }
  }

  _dht(s) {
    let p = 0;
    while (p + 17 <= s.length) {
      const tc = s[p] >> 4, th = s[p] & 3;
      const counts = s.subarray(p + 1, p + 17);
      let n = 0; for (let i = 0; i < 16; i++) n += counts[i];
      const syms = s.slice(p + 17, p + 17 + n);
      const t = buildHuff(counts, syms);
      if (tc === 0) this.dc[th] = t; else this.ac[th] = t;
      p += 17 + n;
    }
  }

  _sof(s, m) {
    const P = s[0], H = (s[1] << 8) | s[2], W = (s[3] << 8) | s[4], nc = s[5];
    if (P !== 8) throw new JpegError(`This TIFF uses ${P}-bit JPEG, which browser mode can't read yet.`);
    if (!W || !H) throw new JpegError('A JPEG block in this TIFF has no size (DNL marker), which browser mode can\'t read.');
    const comps = [];
    for (let i = 0; i < nc; i++) {
      comps.push({ id: s[6 + i * 3], h: s[7 + i * 3] >> 4, v: s[7 + i * 3] & 15, tq: s[8 + i * 3], q: null, pred: 0 });
    }
    if (nc === 1) { comps[0].h = 1; comps[0].v = 1; }   // a single component is never subsampled
    const hmax = Math.max(...comps.map((c) => c.h)), vmax = Math.max(...comps.map((c) => c.v));
    const mcusX = Math.ceil(W / (8 * hmax)), mcusY = Math.ceil(H / (8 * vmax));
    for (const c of comps) {
      c.w = Math.ceil(W * c.h / hmax); c.hgt = Math.ceil(H * c.v / vmax);
      c.bw = Math.ceil(c.w / 8); c.bh = Math.ceil(c.hgt / 8);
      c.bwPad = mcusX * c.h; c.bhPad = mcusY * c.v;
    }
    this.frame = { W, H, nc, comps, hmax, vmax, mcusX, mcusY, mcuH: 8 * vmax, progressive: m === 0xc2 };
  }

  _sos(s) {
    const ns = s[0];
    const comps = [];
    for (let i = 0; i < ns; i++) {
      const id = s[1 + i * 2], t = s[2 + i * 2];
      const ci = this.frame.comps.findIndex((c) => c.id === id);
      if (ci < 0) throw new JpegError('A JPEG block in this TIFF is corrupted (scan refers to an unknown component).');
      comps.push({ ci, td: t >> 4, ta: t & 15 });
    }
    const p = 1 + ns * 2;
    return { comps, ss: s[p], se: s[p + 1], ah: s[p + 2] >> 4, al: s[p + 2] & 15 };
  }

  /** Parse tables + headers up to the first scan. Decides how this image can be read. */
  async open() {
    if (this.tables && this.tables.length) await this._markers(Win.of(this.tables), true);
    const win = await this.opts.open(this.opts.start);
    const scan = await this._markers(win, true);
    if (!this.frame) throw new JpegError('A JPEG block in this TIFF has no frame header.');
    if (!scan || scan === 'eoi') throw new JpegError('A JPEG block in this TIFF has no image data.');
    const f = this.frame;
    if (f.nc !== 1 && f.nc !== 3) throw new JpegError(`This TIFF uses ${f.nc}-component JPEG (e.g. CMYK), which browser mode can't read yet.`);
    // colour space (libjpeg default_decompress_parms, unless the TIFF says RGB)
    if (f.nc === 3) {
      let ycc;
      if (this.opts.forceRgb) ycc = false;
      else if (this.jfif) ycc = true;
      else if (this.adobe >= 0) ycc = this.adobe !== 0;
      else {
        const [a, b, c] = f.comps.map((x) => x.id);
        ycc = !(a === 82 && b === 71 && c === 66);
      }
      this.ycc = ycc;
    }
    this.streamable = !f.progressive && scan.comps.length === f.nc;
    this.firstScan = scan;
    this.scanWin = win;
    this.rowBytes = f.W * f.nc;
    this.coefBytes = MemoryCoefStore.bytes(f.comps);
    this._setupRender();
    if (this.streamable) this._beginStream(scan, win);
    return this;
  }

  get width() { return this.frame.W; }
  get height() { return this.frame.H; }
  get ncomp() { return this.frame.nc; }

  // --------------------------------------------------------------- entropy decoding
  _bitsReset(win) { this.win = win; this.bitbuf = 0; this.bitcnt = 0; this.marker = false; }

  _fill() {
    const w = this.win, buf = w.buf;
    while (this.bitcnt <= 24) {
      let b = 0;
      if (!this.marker && w.pos < w.end) {
        b = buf[w.pos];
        if (b === 0xff) {
          const b2 = w.pos + 1 < w.end ? buf[w.pos + 1] : 0;
          if (b2 === 0) w.pos += 2;
          else { this.marker = true; b = 0; }
        } else w.pos++;
      }
      this.bitbuf = (this.bitbuf << 8) | b;
      this.bitcnt += 8;
    }
  }

  _bits(n) {
    if (this.bitcnt < n) this._fill();
    this.bitcnt -= n;
    return (this.bitbuf >>> this.bitcnt) & ((1 << n) - 1);
  }

  _bit() {
    if (this.bitcnt < 1) this._fill();
    this.bitcnt--;
    return (this.bitbuf >>> this.bitcnt) & 1;
  }

  _huff(t) {
    if (this.bitcnt < 16) this._fill();
    const e = t.lookup[(this.bitbuf >>> (this.bitcnt - 9)) & 511];
    if (e) { this.bitcnt -= e >> 8; return e & 255; }
    for (let l = 10; l <= 16; l++) {
      const code = (this.bitbuf >>> (this.bitcnt - l)) & ((1 << l) - 1);
      if (code <= t.maxcode[l]) { this.bitcnt -= l; return t.syms[t.valptr[l] + code - t.mincode[l]]; }
    }
    this.bitcnt = 0;   // corrupt data: libjpeg warns and returns 0
    return 0;
  }

  _extend(v, s) { return v < (1 << (s - 1)) ? v + (-1 << s) + 1 : v; }

  /** Restart marker: realign, skip RSTn, reset predictors. */
  _restart() {
    const w = this.win;
    this.bitbuf = 0; this.bitcnt = 0;
    if (!this.marker) {
      while (w.pos + 1 < w.end && !(w.buf[w.pos] === 0xff && w.buf[w.pos + 1] >= 0xd0 && w.buf[w.pos + 1] <= 0xd7)) {
        if (w.buf[w.pos] === 0xff && w.buf[w.pos + 1] !== 0 && w.buf[w.pos + 1] !== 0xff) break;
        w.pos++;
      }
    }
    if (w.pos + 1 < w.end && w.buf[w.pos] === 0xff && w.buf[w.pos + 1] >= 0xd0 && w.buf[w.pos + 1] <= 0xd7) w.pos += 2;
    this.marker = false;
    for (const c of this.frame.comps) c.pred = 0;
    this.eobrun = 0;
  }

  _blockBaseline(blk, o, comp, dct, act) {
    const s = this._huff(dct);
    const diff = s ? this._extend(this._bits(s), s) : 0;
    comp.pred += diff;
    blk[o] = comp.pred;
    for (let k = 1; k < 64; k++) {
      const rs = this._huff(act);
      const r = rs >> 4, sz = rs & 15;
      if (sz) {
        k += r;
        if (k > 63) break;
        blk[o + ZZ[k]] = this._extend(this._bits(sz), sz);
      } else {
        if (r !== 15) break;
        k += 15;
      }
    }
  }

  // --------------------------------------------------------------- render (planes -> rows)
  _setupRender() {
    const f = this.frame;
    // plane ring: 3 MCU rows per component
    for (const c of f.comps) {
      c.pw = c.bwPad * 8;               // plane width
      c.ph = c.v * 8;                   // rows per MCU row
      c.ring = [0, 1, 2].map(() => new Uint8Array(c.pw * c.ph));
      c.ringRow = [-1, -1, -1];
      c.up = new Uint8Array(f.W + 16);  // one upsampled row
      const hr = f.hmax / c.h, vr = f.vmax / c.v;
      if (hr === 1 && vr === 1) c.mode = 'full';
      else if (hr === 2 && vr === 1) c.mode = c.w > 2 ? 'h2v1f' : 'int';
      else if (hr === 2 && vr === 2) c.mode = c.w > 2 ? 'h2v2f' : 'int';
      else if (hr === 1 && vr === 2) c.mode = 'h1v2f';
      else if (Number.isInteger(hr) && Number.isInteger(vr)) c.mode = 'int';
      else throw new JpegError('This TIFF uses an unusual JPEG chroma subsampling that browser mode can\'t read.');
      c.hr = hr; c.vr = vr;
    }
    this.blk = new Int32Array(64);
    this.mcuBlk = null;
  }

  /** Plane row i (component sample row, clamped like libjpeg's context rows). */
  _prow(c, i) {
    if (i < 0) i = 0;
    if (i >= c.hgt) i = c.hgt - 1;
    const r = Math.floor(i / c.ph);
    const slot = r % 3;
    if (c.ringRow[slot] !== r) throw new Error(`internal: plane row ${r} not available`);
    return { buf: c.ring[slot], off: (i - r * c.ph) * c.pw };
  }

  /** Upsampled row y of component c into c.up (length W). */
  _upRow(c, y) {
    const W = this.frame.W, out = c.up;
    if (c.mode === 'full') {
      const { buf, off } = this._prow(c, y);
      return buf.subarray(off, off + W);
    }
    if (c.mode === 'h2v1f') {
      const { buf, off } = this._prow(c, y);
      h2v1(buf, off, c.w, out);
      return out;
    }
    if (c.mode === 'h2v2f') {
      const i = y >> 1;
      const a = this._prow(c, i), b = this._prow(c, (y & 1) ? i + 1 : i - 1);
      h2v2(a.buf, a.off, b.buf, b.off, c.w, out, y & 1);
      return out;
    }
    if (c.mode === 'h1v2f') {
      const i = y >> 1;
      const a = this._prow(c, i), b = this._prow(c, (y & 1) ? i + 1 : i - 1);
      const bias = (y & 1) ? 2 : 1;
      for (let x = 0; x < c.w; x++) out[x] = (a.buf[a.off + x] * 3 + b.buf[b.off + x] + bias) >> 2;
      return out;
    }
    // int_upsample: box replicate
    const { buf, off } = this._prow(c, Math.floor(y / c.vr));
    for (let x = 0; x < W; x++) out[x] = buf[off + Math.floor(x / c.hr)];
    return out;
  }

  /** Write output row y (W * nc bytes) at dst[o]. */
  _emitRow(y, dst, o) {
    const f = this.frame, W = f.W;
    if (f.nc === 1) {
      const r = this._upRow(f.comps[0], y);
      dst.set(r.subarray(0, W), o);
      return;
    }
    const Y = this._upRow(f.comps[0], y), Cb = this._upRow(f.comps[1], y), Cr = this._upRow(f.comps[2], y);
    if (this.ycc) {
      for (let x = 0, p = o; x < W; x++, p += 3) {
        const yy = Y[x], cb = Cb[x], cr = Cr[x];
        dst[p] = clamp255(yy + CR_R[cr]);
        dst[p + 1] = clamp255(yy + ((CB_G[cb] + CR_G[cr]) >> 16));
        dst[p + 2] = clamp255(yy + CB_B[cb]);
      }
    } else {
      for (let x = 0, p = o; x < W; x++, p += 3) { dst[p] = Y[x]; dst[p + 1] = Cb[x]; dst[p + 2] = Cr[x]; }
    }
  }

  // --------------------------------------------------------------- streaming baseline
  _beginStream(scan, win) {
    const f = this.frame;
    this.scan = scan;
    for (const sc of scan.comps) {
      const c = f.comps[sc.ci];
      c.dct = this.dc[sc.td]; c.act = this.ac[sc.ta];
      if (!c.q) c.q = this.q[c.tq];
      if (!c.dct || !c.act || !c.q) throw new JpegError('A JPEG block in this TIFF is missing its tables.');
    }
    this._bitsReset(win);
    for (const c of f.comps) c.pred = 0;
    this.nextRow = 0;                // next MCU row to decode
    this.mcuCount = 0;
    this.checkpoints = new Map();    // MCU row -> state at its start
    this._checkpoint();
    // a block can need up to ~ (16+11 + 63*(16+10)) bits, doubled by 0xFF stuffing
    let blocksPerRow = 0;
    for (const c of f.comps) blocksPerRow += c.h * c.v * f.mcusX;
    this.maxRowBytes = blocksPerRow * 512 + 4096;
  }

  _checkpoint() {
    const f = this.frame;
    this.checkpoints.set(this.nextRow, {
      abs: this.win.abs, bitbuf: this.bitbuf, bitcnt: this.bitcnt, marker: this.marker,
      preds: f.comps.map((c) => c.pred), mcuCount: this.mcuCount,
    });
  }

  async _restore(row) {
    let best = 0;
    for (const r of this.checkpoints.keys()) if (r <= row && r > best) best = r;
    const cp = this.checkpoints.get(best);
    const win = await seekWin(await this.opts.open(cp.abs), cp.abs);
    this.win = win; this.bitbuf = cp.bitbuf; this.bitcnt = cp.bitcnt; this.marker = cp.marker;
    this.frame.comps.forEach((c, i) => { c.pred = cp.preds[i]; });
    this.mcuCount = cp.mcuCount;
    this.nextRow = best;
    for (const c of this.frame.comps) c.ringRow = [-1, -1, -1];
  }

  /** Entropy-decode MCU row `nextRow` (+ IDCT into the plane ring unless skip). */
  async _decodeRow(skip) {
    const f = this.frame, r = this.nextRow;
    await this.win.ensure(this.maxRowBytes);
    const blk = this.blk, ri = this.ri;
    const nsc = this.scan.comps.length;
    for (const c of f.comps) { c.slot = r % 3; c.ringRow[c.slot] = skip ? -1 : r; }
    for (let mx = 0; mx < f.mcusX; mx++) {
      if (ri && this.mcuCount > 0 && this.mcuCount % ri === 0) this._restart();
      for (let s = 0; s < nsc; s++) {
        const c = f.comps[this.scan.comps[s].ci];
        const plane = c.ring[c.slot];
        for (let by = 0; by < c.v; by++) {
          for (let bx = 0; bx < c.h; bx++) {
            blk.fill(0);
            this._blockBaseline(blk, 0, c, c.dct, c.act);
            if (!skip) idctIslow(blk, 0, c.q, plane, (by * 8) * c.pw + (mx * c.h + bx) * 8, c.pw);
          }
        }
      }
      this.mcuCount++;
    }
    this.nextRow++;
    if (this.nextRow < f.mcusY) this._checkpoint();
  }

  /** Make sure MCU rows a..b (inclusive, clamped) are in the plane ring. */
  async _haveRows(a, b) {
    const f = this.frame;
    a = Math.max(0, a); b = Math.min(f.mcusY - 1, b);
    if (this.store) { for (let r = a; r <= b; r++) await this._renderFromStore(r); return; }
    const c0 = f.comps[0];
    const have = (r) => c0.ringRow[r % 3] === r;
    // behind the cursor: go back to the nearest checkpoint; ahead: just entropy-decode (skip) forward
    if (!have(a) && this.nextRow > a) await this._restore(a);
    while (this.nextRow <= b) {
      const r = this.nextRow;
      await this._decodeRow(r < a);
    }
  }

  /**
   * Rows y0..y1-1 as interleaved 8-bit samples into dst (length (y1-y0)*W*nc).
   * Streams forward; going back restarts from the nearest MCU-row checkpoint.
   */
  async readRows(y0, y1, dst) {
    const f = this.frame;
    if (!this.streamable && !this.store) throw new Error('internal: prepare() first');
    y1 = Math.min(y1, f.H);
    const mh = f.mcuH;
    let o = 0;
    for (let r = Math.floor(y0 / mh); r * mh < y1; r++) {
      await this._haveRows(r - 1, r + 1);
      const ya = Math.max(y0, r * mh), yb = Math.min(y1, (r + 1) * mh);
      for (let y = ya; y < yb; y++) { this._emitRow(y, dst, o); o += this.rowBytes; }
    }
    return dst;
  }

  // --------------------------------------------------------------- multi-scan / progressive
  /** Decode every scan into `store` (MemoryCoefStore / ScratchCoefStore). */
  async prepare(store, onProgress) {
    const f = this.frame;
    this.store = store;
    let scan = this.firstScan, win = this.scanWin;
    let nscan = 0;
    while (scan && scan !== 'eoi') {
      for (const sc of scan.comps) {
        const c = f.comps[sc.ci];
        if (!c.q) c.q = this.q[c.tq];
        sc.dct = this.dc[sc.td]; sc.act = this.ac[sc.ta];
      }
      this._bitsReset(win);
      for (const c of f.comps) c.pred = 0;
      this.eobrun = 0;
      await this._decodeScan(scan, store);
      nscan++;
      if (onProgress) onProgress(nscan);
      // continue after the scan: back up to the marker the bit reader stopped at
      win = this.win;
      scan = await this._markers(win, true);
    }
    for (const c of f.comps) { if (!c.q) throw new JpegError('A JPEG block in this TIFF is missing its tables.'); c.ringRow = [-1, -1, -1]; }
    this.streamable = false;
  }

  async _decodeScan(scan, store) {
    const f = this.frame, ri = this.ri;
    const prog = f.progressive;
    const single = scan.comps.length === 1;
    let blockFn;
    if (!prog) blockFn = 'base';
    else if (scan.ss === 0) blockFn = scan.ah === 0 ? 'dcFirst' : 'dcRefine';
    else blockFn = scan.ah === 0 ? 'acFirst' : 'acRefine';
    const run = (blk, o, c, sc) => {
      switch (blockFn) {
        case 'base': {
          // coefficients are stored un-dequantized; decode into a temp then copy
          const t = this._tmp || (this._tmp = new Int32Array(64));
          t.fill(0);
          this._blockBaseline(t, 0, c, sc.dct, sc.act);
          for (let k = 0; k < 64; k++) blk[o + k] = t[k];
          break;
        }
        case 'dcFirst': {
          const s = this._huff(sc.dct);
          const d = s ? this._extend(this._bits(s), s) : 0;
          c.pred += d;
          blk[o] = c.pred * (1 << scan.al);
          break;
        }
        case 'dcRefine': if (this._bit()) blk[o] |= (1 << scan.al); break;
        case 'acFirst': this._acFirst(blk, o, sc.act, scan); break;
        case 'acRefine': this._acRefine(blk, o, sc.act, scan); break;
      }
    };
    let mcu = 0;
    if (single) {
      const sc = scan.comps[0], c = f.comps[sc.ci];
      const rowBytes = c.bw * 512 + 1024;
      const G = Math.max(1, Math.min(64, Math.floor((32 << 20) / rowBytes)));
      for (let by0 = 0; by0 < c.bh; by0 += G) {
        const by1 = Math.min(c.bh, by0 + G);
        const arr = await store.rows(sc.ci, by0, by1);
        await this.win.ensure((by1 - by0) * rowBytes);
        for (let by = by0; by < by1; by++) {
          for (let bx = 0; bx < c.bw; bx++) {
            if (ri && mcu > 0 && mcu % ri === 0) this._restart();
            run(arr, ((by - by0) * c.bwPad + bx) * 64, c, sc);
            mcu++;
          }
        }
        await store.commit(sc.ci, by0, arr);
      }
    } else {
      let blocksPerRow = 0;
      for (const sc of scan.comps) { const c = f.comps[sc.ci]; blocksPerRow += c.h * c.v * f.mcusX; }
      const rowBytes = blocksPerRow * 512 + 1024;
      const G = Math.max(1, Math.min(64, Math.floor((32 << 20) / rowBytes)));
      for (let r0 = 0; r0 < f.mcusY; r0 += G) {
        const r1 = Math.min(f.mcusY, r0 + G);
        const arrs = [];
        for (const sc of scan.comps) { const c = f.comps[sc.ci]; arrs.push(await store.rows(sc.ci, r0 * c.v, r1 * c.v)); }
        await this.win.ensure((r1 - r0) * rowBytes);
        for (let r = r0; r < r1; r++) {
          for (let mx = 0; mx < f.mcusX; mx++) {
            if (ri && mcu > 0 && mcu % ri === 0) this._restart();
            for (let s = 0; s < scan.comps.length; s++) {
              const sc = scan.comps[s], c = f.comps[sc.ci], arr = arrs[s];
              for (let by = 0; by < c.v; by++) {
                for (let bx = 0; bx < c.h; bx++) {
                  run(arr, (((r - r0) * c.v + by) * c.bwPad + mx * c.h + bx) * 64, c, sc);
                }
              }
            }
            mcu++;
          }
        }
        for (let s = 0; s < scan.comps.length; s++) {
          const sc = scan.comps[s], c = f.comps[sc.ci];
          await store.commit(sc.ci, r0 * c.v, arrs[s]);
        }
      }
    }
  }

  _acFirst(blk, o, act, scan) {
    if (this.eobrun > 0) { this.eobrun--; return; }
    const al = scan.al;
    for (let k = scan.ss; k <= scan.se; k++) {
      const rs = this._huff(act);
      const r = rs >> 4, s = rs & 15;
      if (s) {
        k += r;
        if (k > 63) break;
        blk[o + ZZ[k]] = this._extend(this._bits(s), s) * (1 << al);
      } else if (r === 15) {
        k += 15;
      } else {
        this.eobrun = 1 << r;
        if (r) this.eobrun += this._bits(r);
        this.eobrun--;
        break;
      }
    }
  }

  _acRefine(blk, o, act, scan) {
    const p1 = 1 << scan.al, m1 = -1 << scan.al;
    let k = scan.ss;
    const se = scan.se;
    if (this.eobrun === 0) {
      for (; k <= se; k++) {
        const rs = this._huff(act);
        let r = rs >> 4, s = rs & 15;
        if (s) {
          s = this._bit() ? p1 : m1;
        } else if (r !== 15) {
          this.eobrun = 1 << r;
          if (r) this.eobrun += this._bits(r);
          break;
        }
        do {
          const z = o + ZZ[k];
          const t = blk[z];
          if (t !== 0) {
            if (this._bit()) {
              if ((t & p1) === 0) blk[z] = t >= 0 ? t + p1 : t + m1;
            }
          } else if (--r < 0) break;
          k++;
        } while (k <= se);
        if (s && k <= 63) blk[o + ZZ[k]] = s;
      }
    }
    if (this.eobrun > 0) {
      for (; k <= se; k++) {
        const z = o + ZZ[k];
        const t = blk[z];
        if (t !== 0 && this._bit()) {
          if ((t & p1) === 0) blk[z] = t >= 0 ? t + p1 : t + m1;
        }
      }
      this.eobrun--;
    }
  }

  async _renderFromStore(r) {
    const f = this.frame;
    const c0 = f.comps[0];
    if (c0.ringRow[r % 3] === r) return;
    for (let ci = 0; ci < f.nc; ci++) {
      const c = f.comps[ci];
      const slot = r % 3;
      const arr = await this.store.rows(ci, r * c.v, (r + 1) * c.v);
      const plane = c.ring[slot];
      for (let by = 0; by < c.v; by++) {
        for (let bx = 0; bx < c.bwPad; bx++) {
          idctIslow(arr, (by * c.bwPad + bx) * 64, c.q, plane, by * 8 * c.pw + bx * 8, c.pw);
        }
      }
      c.ringRow[slot] = r;
    }
  }

  async close() { if (this.store) { await this.store.close(); this.store = null; } }
}

// jdsample.c h2v1_fancy_upsample (one row)
function h2v1(inp, off, w, out) {
  let v = inp[off];
  out[0] = v;
  out[1] = (v * 3 + inp[off + 1] + 2) >> 2;
  let o = 2;
  for (let x = 1; x < w - 1; x++) {
    v = inp[off + x] * 3;
    out[o++] = (v + inp[off + x - 1] + 1) >> 2;
    out[o++] = (v + inp[off + x + 1] + 2) >> 2;
  }
  v = inp[off + w - 1];
  out[o++] = (v * 3 + inp[off + w - 2] + 1) >> 2;
  out[o++] = v;
}

// jdsample.c h2v2_fancy_upsample (one output row; `a` = nearer row, `b` = further row)
function h2v2(a, ao, b, bo, w, out) {
  let thiscol = a[ao] * 3 + b[bo];
  let nextcol = a[ao + 1] * 3 + b[bo + 1];
  out[0] = (thiscol * 4 + 8) >> 4;
  out[1] = (thiscol * 3 + nextcol + 7) >> 4;
  let lastcol = thiscol; thiscol = nextcol;
  let o = 2;
  for (let x = 2; x < w; x++) {
    nextcol = a[ao + x] * 3 + b[bo + x];
    out[o++] = (thiscol * 3 + lastcol + 8) >> 4;
    out[o++] = (thiscol * 3 + nextcol + 7) >> 4;
    lastcol = thiscol; thiscol = nextcol;
  }
  out[o++] = (thiscol * 3 + lastcol + 8) >> 4;
  out[o++] = (thiscol * 4 + 7) >> 4;
}

/** Decode a whole (small) JPEG block -> { width, height, ncomp, data } (interleaved 8-bit). */
export async function decodeJpeg(bytes, tables, { forceRgb = false } = {}) {
  const img = new JpegImage(tables, { forceRgb, start: 0, open: async () => Win.of(bytes) });
  await img.open();
  if (!img.streamable) await img.prepare(new MemoryCoefStore(img.frame.comps));
  const data = new Uint8Array(img.width * img.height * img.ncomp);
  await img.readRows(0, img.height, data);
  return { width: img.width, height: img.height, ncomp: img.ncomp, data };
}
