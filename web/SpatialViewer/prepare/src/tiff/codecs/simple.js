// Deflate (DecompressionStream), PackBits, predictors, bit order.

const isZlib = (b) => b.length >= 2 && (b[0] & 0x0f) === 8 && ((b[0] << 8) | b[1]) % 31 === 0;

/** Inflate a whole chunk into exactly `size` bytes (zero-filled when short; junk after the end is ignored). */
export async function inflate(bytes, size) {
  const out = new Uint8Array(size);
  const ds = new DecompressionStream(isZlib(bytes) ? 'deflate' : 'deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  let pos = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const n = Math.min(value.length, size - pos);
      out.set(n === value.length ? value : value.subarray(0, n), pos);
      pos += n;
      if (pos >= size) { reader.cancel().catch(() => {}); break; }
    }
  } catch (e) {
    if (pos === 0) throw new Error('A deflate-compressed block in this TIFF is corrupted (' + (e.message || e) + ').');
  }
  return out;
}

/** Streaming inflate over an async iterator of compressed pieces. */
export class InflateStream {
  constructor(pieces /* async () => Uint8Array|null */) {
    this.pull = pieces;
    this.reader = null;
    this.left = null; this.leftPos = 0;
    this.done = false;
  }
  async _start() {
    const first = await this.pull();
    if (!first) { this.done = true; return; }
    const pull = this.pull;
    let pending = first;
    const rs = new ReadableStream({
      async pull(ctrl) {
        const b = pending || (await pull());
        pending = null;
        if (!b) ctrl.close(); else ctrl.enqueue(b);
      },
    }, { highWaterMark: 1 });
    this.reader = rs.pipeThrough(new DecompressionStream(isZlib(first) ? 'deflate' : 'deflate-raw')).getReader();
  }
  /** Fill dst[off..off+n); returns bytes written (< n only at end of data). */
  async readInto(dst, off, n) {
    let got = 0;
    while (got < n) {
      if (this.left && this.leftPos < this.left.length) {
        const k = Math.min(n - got, this.left.length - this.leftPos);
        if (dst) dst.set(this.left.subarray(this.leftPos, this.leftPos + k), off + got);
        this.leftPos += k; got += k;
        continue;
      }
      if (this.done) break;
      if (!this.reader) { await this._start(); if (this.done) break; }
      let r;
      try { r = await this.reader.read(); }
      catch { this.done = true; break; }      // junk after the end of the deflate data
      if (r.done) { this.done = true; break; }
      this.left = r.value; this.leftPos = 0;
    }
    return got;
  }
  close() { if (this.reader) this.reader.cancel().catch(() => {}); this.reader = null; this.done = true; }
}

/** PackBits, whole chunk. */
export function packbitsDecode(src, size) {
  const out = new Uint8Array(size);
  const st = new PackBitsDecoder();
  st.feed(src);
  st.decode(out, 0, size);
  return out;
}

/** Resumable PackBits. */
export class PackBitsDecoder {
  constructor() { this.in = null; this.inPos = 0; this.run = 0; this.lit = 0; this.val = 0; this.done = false; }
  feed(b) {
    if (this.in && this.inPos < this.in.length) {
      const left = this.in.subarray(this.inPos);
      const n = new Uint8Array(left.length + b.length);
      n.set(left); n.set(b, left.length);
      b = n;
    }
    this.in = b; this.inPos = 0;
  }
  decode(out, pos, limit) {
    const inp = this.in;
    let ip = this.inPos;
    const end = inp ? inp.length : 0;
    while (pos < limit) {
      if (this.run > 0) {
        const n = Math.min(this.run, limit - pos);
        out.fill(this.val, pos, pos + n);
        pos += n; this.run -= n;
        continue;
      }
      if (this.lit > 0) {
        if (ip >= end) break;
        const n = Math.min(this.lit, limit - pos, end - ip);
        out.set(inp.subarray(ip, ip + n), pos);
        pos += n; ip += n; this.lit -= n;
        continue;
      }
      if (ip >= end) break;
      const h = inp[ip];
      if (h < 128) { this.lit = h + 1; ip++; }
      else if (h > 128) {
        if (ip + 1 >= end) break;     // need the value byte too
        this.run = 257 - h; this.val = inp[ip + 1]; ip += 2;
      } else ip++;
    }
    this.inPos = ip;
    return pos;
  }
}

const REV = (() => { const t = new Uint8Array(256); for (let i = 0; i < 256; i++) { let r = 0; for (let b = 0; b < 8; b++) if (i & (1 << b)) r |= 1 << (7 - b); t[i] = r; } return t; })();
export function reverseBits(b) { const o = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) o[i] = REV[b[i]]; return o; }

/** Horizontal differencing (predictor 2) on native-order samples, per row of `rowLen` samples, stride `spp`. */
export function undoPredictor2(a, rowLen, spp, rows) {
  for (let r = 0; r < rows; r++) {
    const base = r * rowLen;
    for (let i = base + spp, e = base + rowLen; i < e; i++) a[i] += a[i - spp];
  }
}

/**
 * Floating point predictor 3 (libtiff fpAcc) on raw bytes; writes little-endian/native floats into `dst` bytes.
 * `rowBytes` = samples per row * bps.
 */
export function undoPredictor3(src, dst, rowBytes, bps, spp, rows) {
  const wc = rowBytes / bps;
  const tmp = new Uint8Array(rowBytes);
  for (let r = 0; r < rows; r++) {
    const o = r * rowBytes;
    const row = src.subarray(o, o + rowBytes);
    for (let i = spp; i < rowBytes; i++) row[i] = (row[i] + row[i - spp]) & 0xff;
    tmp.set(row);
    for (let c = 0; c < wc; c++) {
      for (let b = 0; b < bps; b++) dst[o + bps * c + b] = tmp[(bps - b - 1) * wc + c];
    }
  }
}
