// Synchronous DEFLATE (RFC 1951) decoder, plus zlib (RFC 1950) and gzip (RFC 1952) wrappers.
// Used where an async DecompressionStream cannot be used: parquet GZIP pages (hyparquet calls
// codecs synchronously) and small zarr/blosc zlib chunks. Streams of any size should use
// DecompressionStream instead (src/input/bytes.js gunzip).

const LBASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LEXT = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
const DBASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DEXT = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);
const CLORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

// Huffman table: entry = (symbol << 4) | codeLength, indexed by the next maxLen bits (LSB-first).
function buildTable(lengths, n) {
  let maxLen = 0;
  const count = new Uint16Array(16);
  for (let i = 0; i < n; i++) { const l = lengths[i]; count[l]++; if (l > maxLen) maxLen = l; }
  count[0] = 0;
  if (maxLen === 0) return { table: new Int32Array(2).fill(-1), maxLen: 1 };
  const next = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = (code + count[b - 1]) << 1; next[b] = code; }
  const size = 1 << maxLen;
  const table = new Int32Array(size).fill(-1);
  for (let s = 0; s < n; s++) {
    const len = lengths[s];
    if (!len) continue;
    let c = next[len]++;
    let rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | (c & 1); c >>= 1; }
    const v = (s << 4) | len;
    for (let j = rev; j < size; j += 1 << len) table[j] = v;
  }
  return { table, maxLen };
}

let FIXED_L = null, FIXED_D = null;
function fixedTables() {
  if (!FIXED_L) {
    const l = new Uint8Array(288);
    for (let i = 0; i < 144; i++) l[i] = 8;
    for (let i = 144; i < 256; i++) l[i] = 9;
    for (let i = 256; i < 280; i++) l[i] = 7;
    for (let i = 280; i < 288; i++) l[i] = 8;
    FIXED_L = buildTable(l, 288);
    FIXED_D = buildTable(new Uint8Array(30).fill(5), 30);
  }
  return [FIXED_L, FIXED_D];
}

/**
 * Inflate raw DEFLATE data. `outSize` (optional) preallocates the output exactly.
 * Returns { out: Uint8Array, consumed: bytes of input used }.
 */
export function inflateRawEx(src, outSize, start = 0) {
  let out = new Uint8Array(outSize > 0 ? outSize : Math.max(1024, src.length * 4));
  let op = 0;
  let ip = start;
  let bitbuf = 0, bitcnt = 0;
  const srcLen = src.length;

  const need = (n) => {
    while (bitcnt < n) {
      const b = ip < srcLen ? src[ip] : 0;
      if (ip >= srcLen + 4) throw new Error('inflate: unexpected end of data');
      ip++;
      bitbuf |= b << bitcnt;
      bitcnt += 8;
    }
  };
  const bits = (n) => {
    if (n === 0) return 0;
    need(n);
    const v = bitbuf & ((1 << n) - 1);
    bitbuf >>>= n; bitcnt -= n;
    return v;
  };
  const ensure = (extra) => {
    if (op + extra <= out.length) return;
    let cap = out.length * 2;
    while (cap < op + extra) cap *= 2;
    const nb = new Uint8Array(cap); nb.set(out.subarray(0, op)); out = nb;
  };
  const decodeSym = (h) => {
    need(h.maxLen);
    const v = h.table[bitbuf & ((1 << h.maxLen) - 1)];
    if (v < 0) throw new Error('inflate: bad Huffman code');
    const len = v & 15;
    bitbuf >>>= len; bitcnt -= len;
    return v >> 4;
  };

  let final = 0;
  while (!final) {
    final = bits(1);
    const type = bits(2);
    if (type === 0) {
      // stored: drop to byte boundary (bits still buffered belong to the next bytes)
      bitbuf >>>= bitcnt & 7; bitcnt -= bitcnt & 7;
      const len = bits(16), nlen = bits(16);
      if ((len ^ 0xffff) !== nlen) throw new Error('inflate: bad stored block length');
      // whole bytes may still sit in bitbuf
      ensure(len);
      let k = 0;
      while (k < len && bitcnt >= 8) { out[op++] = bitbuf & 255; bitbuf >>>= 8; bitcnt -= 8; k++; }
      const rest = len - k;
      if (ip + rest > srcLen) throw new Error('inflate: stored block past end');
      out.set(src.subarray(ip, ip + rest), op); op += rest; ip += rest;
    } else if (type === 1 || type === 2) {
      let lt, dt;
      if (type === 1) [lt, dt] = fixedTables();
      else {
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        const cl = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) cl[CLORDER[i]] = bits(3);
        const ct = buildTable(cl, 19);
        const lens = new Uint8Array(hlit + hdist);
        let i = 0;
        while (i < hlit + hdist) {
          const sym = decodeSym(ct);
          if (sym < 16) lens[i++] = sym;
          else if (sym === 16) {
            if (i === 0) throw new Error('inflate: repeat with no previous length');
            const prev = lens[i - 1]; let r = 3 + bits(2);
            while (r--) lens[i++] = prev;
          } else if (sym === 17) { let r = 3 + bits(3); while (r--) lens[i++] = 0; }
          else { let r = 11 + bits(7); while (r--) lens[i++] = 0; }
        }
        lt = buildTable(lens.subarray(0, hlit), hlit);
        dt = buildTable(lens.subarray(hlit), hdist);
      }
      for (;;) {
        const sym = decodeSym(lt);
        if (sym < 256) { if (op >= out.length) ensure(1); out[op++] = sym; continue; }
        if (sym === 256) break;
        const li = sym - 257;
        if (li >= 29) throw new Error('inflate: bad length symbol');
        const len = LBASE[li] + bits(LEXT[li]);
        const ds = decodeSym(dt);
        if (ds >= 30) throw new Error('inflate: bad distance symbol');
        const dist = DBASE[ds] + bits(DEXT[ds]);
        if (dist > op) throw new Error('inflate: distance too far back');
        ensure(len);
        let from = op - dist;
        if (dist >= len) { out.copyWithin(op, from, from + len); op += len; }
        else for (let k = 0; k < len; k++) out[op++] = out[from++];
      }
    } else throw new Error('inflate: bad block type');
  }
  // give back whole unused bytes still in the bit buffer
  const unused = bitcnt >> 3;
  const consumed = Math.min(ip, srcLen) - unused - start;
  return { out: op === out.length ? out : out.subarray(0, op), consumed };
}

export function inflateRaw(src, outSize) { return inflateRawEx(src, outSize).out; }

const OUT_OF_INPUT = Symbol('out-of-input');
/**
 * Resumable step: decode complete DEFLATE blocks of src starting at bit offset bitStart, with
 * `prefix` (<= 32 KiB of earlier output) for back-references. Stops after the final block, or
 * after the last block that ends inside src (unless eof: then the input is zero-padded).
 * Returns { out (new bytes only), bit (offset after the last decoded block), done (final block seen) }.
 */
export function inflateBlocks(src, bitStart, prefix, eof = false) {
  let out = new Uint8Array(prefix.length + Math.max(1 << 16, src.length * 4));
  out.set(prefix);
  let op = prefix.length;
  const base = prefix.length;
  let ip = bitStart >>> 3;
  let bitbuf = 0, bitcnt = 0;
  const srcLen = src.length;
  if (bitStart & 7) { bitbuf = src[ip] >>> (bitStart & 7); bitcnt = 8 - (bitStart & 7); ip++; }
  const need = (n) => {
    while (bitcnt < n) {
      let b;
      if (ip < srcLen) b = src[ip];
      else if (eof && ip < srcLen + 8) b = 0;
      else throw OUT_OF_INPUT;
      ip++;
      bitbuf |= b << bitcnt; bitcnt += 8;
    }
  };
  const bits = (n) => { if (!n) return 0; need(n); const v = bitbuf & ((1 << n) - 1); bitbuf >>>= n; bitcnt -= n; return v; };
  const ensure = (extra) => {
    if (op + extra <= out.length) return;
    let cap = out.length * 2; while (cap < op + extra) cap *= 2;
    const nb = new Uint8Array(cap); nb.set(out.subarray(0, op)); out = nb;
  };
  const decodeSym = (h) => {
    // use only as many bits as the code needs when near the end of the input
    try { need(h.maxLen); } catch (e) { if (e !== OUT_OF_INPUT || bitcnt === 0) throw e; }
    const v = h.table[bitbuf & ((1 << h.maxLen) - 1)];
    if (v < 0) { if (bitcnt < h.maxLen) throw OUT_OF_INPUT; throw new Error('inflate: bad Huffman code'); }
    const len = v & 15;
    if (len > bitcnt) throw OUT_OF_INPUT;
    bitbuf >>>= len; bitcnt -= len;
    return v >> 4;
  };
  let lastBit = bitStart, lastOp = op, done = false;
  try {
    while (!done) {
      const final = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitbuf >>>= bitcnt & 7; bitcnt -= bitcnt & 7;
        const len = bits(16), nlen = bits(16);
        if ((len ^ 0xffff) !== nlen) throw new Error('inflate: bad stored block length');
        ensure(len);
        let k = 0;
        while (k < len && bitcnt >= 8) { out[op++] = bitbuf & 255; bitbuf >>>= 8; bitcnt -= 8; k++; }
        const rest = len - k;
        if (ip + rest > srcLen) throw OUT_OF_INPUT;
        out.set(src.subarray(ip, ip + rest), op); op += rest; ip += rest;
      } else if (type === 1 || type === 2) {
        let lt, dt;
        if (type === 1) [lt, dt] = fixedTables();
        else {
          const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
          const cl = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) cl[CLORDER[i]] = bits(3);
          const ct = buildTable(cl, 19);
          const lens = new Uint8Array(hlit + hdist);
          let i = 0;
          while (i < hlit + hdist) {
            const sym = decodeSym(ct);
            if (sym < 16) lens[i++] = sym;
            else if (sym === 16) { const prev = lens[i - 1]; let r = 3 + bits(2); while (r--) lens[i++] = prev; }
            else if (sym === 17) { let r = 3 + bits(3); while (r--) lens[i++] = 0; }
            else { let r = 11 + bits(7); while (r--) lens[i++] = 0; }
          }
          lt = buildTable(lens.subarray(0, hlit), hlit);
          dt = buildTable(lens.subarray(hlit), hdist);
        }
        for (;;) {
          const sym = decodeSym(lt);
          if (sym < 256) { if (op >= out.length) ensure(1); out[op++] = sym; continue; }
          if (sym === 256) break;
          const li = sym - 257;
          const len = LBASE[li] + bits(LEXT[li]);
          const ds = decodeSym(dt);
          const dist = DBASE[ds] + bits(DEXT[ds]);
          if (dist > op) throw new Error('inflate: distance too far back');
          ensure(len);
          let from = op - dist;
          if (dist >= len) { out.copyWithin(op, from, from + len); op += len; }
          else for (let k = 0; k < len; k++) out[op++] = out[from++];
        }
      } else throw new Error('inflate: bad block type');
      lastBit = ip * 8 - bitcnt; lastOp = op;
      if (final) done = true;
    }
  } catch (e) {
    if (e !== OUT_OF_INPUT) throw e;
  }
  return { out: out.slice(base, lastOp), bit: lastBit, done };
}

/**
 * Streaming gunzip in pure JS (all gzip members, any chunking). Slower than DecompressionStream
 * (~30-60 MB/s) but handles concatenated members, which Chrome's DecompressionStream rejects.
 * skip: number of leading output bytes to drop (used to resume after a native failure).
 */
export function jsGunzipStream({ skip = 0 } = {}) {
  let pending = new Uint8Array(0);
  let bit = 0;                 // bit offset into pending
  let phase = 'header';
  let window = new Uint8Array(0);
  let toSkip = skip;
  const emit = (ctl, bytes) => {
    if (!bytes.length) return;
    if (toSkip >= bytes.length) { toSkip -= bytes.length; return; }
    ctl.enqueue(toSkip ? bytes.slice(toSkip) : bytes);
    toSkip = 0;
  };
  const run = (ctl, eof) => {
    for (;;) {
      const p = bit >>> 3;
      if (phase === 'header') {
        if (pending.length - p < 18) { if (eof && pending.length - p > 0) throw new Error('gzip: truncated header'); return; }
        if (pending[p] !== 0x1f || pending[p + 1] !== 0x8b) {
          if (pending.subarray(p).every((b) => b === 0)) { bit = pending.length * 8; return; }
          throw new Error('gzip: bad member header');
        }
        let h;
        try { h = gzipHeaderLength(pending, p); } catch (e) { if (eof) throw e; return; }
        if (p + h > pending.length) { if (eof) throw new Error('gzip: truncated header'); return; }
        bit = (p + h) * 8; phase = 'body'; window = new Uint8Array(0);
      } else if (phase === 'body') {
        const r = inflateBlocks(pending, bit, window, eof);
        if (r.out.length) {
          emit(ctl, r.out);
          const w = new Uint8Array(Math.min(32768, window.length + r.out.length));
          const fromOut = Math.min(w.length, r.out.length);
          w.set(window.subarray(window.length - (w.length - fromOut)), 0);
          w.set(r.out.subarray(r.out.length - fromOut), w.length - fromOut);
          window = w;
        }
        const progressed = r.bit !== bit;
        bit = r.bit;
        if (r.done) { phase = 'trailer'; bit = Math.ceil(bit / 8) * 8; }
        else { if (eof && !progressed) throw new Error('gzip: truncated data'); compact(); return; }
      } else {
        if (pending.length - p < 8) { if (eof) throw new Error('gzip: truncated trailer'); return; }
        bit = (p + 8) * 8; phase = 'header';
        compact();
      }
    }
  };
  const compact = () => {
    const p = bit >>> 3;
    if (p > 0) { pending = pending.slice(p); bit -= p * 8; }
  };
  return new TransformStream({
    transform(chunk, ctl) {
      const m = new Uint8Array(pending.length + chunk.length);
      m.set(pending); m.set(chunk, pending.length);
      pending = m;
      run(ctl, false);
    },
    flush(ctl) { run(ctl, true); if (phase === 'body') throw new Error('gzip: truncated data'); },
  });
}

/** zlib wrapper (2-byte header, adler32 trailer not checked). */
export function inflateZlib(src, outSize) {
  if (src.length < 2 || (src[0] & 15) !== 8 || ((src[0] << 8) | src[1]) % 31 !== 0) throw new Error('zlib: bad header');
  const dict = src[1] & 0x20 ? 4 : 0;
  return inflateRawEx(src, outSize, 2 + dict).out;
}

function gzipHeaderLength(src, p) {
  if (src[p] !== 0x1f || src[p + 1] !== 0x8b || src[p + 2] !== 8) throw new Error('gzip: bad header');
  const flg = src[p + 3];
  let o = p + 10;
  if (flg & 4) { o += 2 + (src[o] | (src[o + 1] << 8)); }
  if (flg & 8) { while (src[o++] !== 0); }
  if (flg & 16) { while (src[o++] !== 0); }
  if (flg & 2) o += 2;
  return o - p;
}

/** gzip (all members concatenated). CRC not checked. */
export function gunzipSync(src, outSize) {
  const parts = []; let total = 0; let p = 0;
  while (p < src.length) {
    if (src[p] !== 0x1f) break;               // trailing zero padding
    const h = gzipHeaderLength(src, p);
    const { out, consumed } = inflateRawEx(src, parts.length === 0 ? outSize : 0, p + h);
    parts.push(out); total += out.length;
    p += h + consumed + 8;
  }
  if (parts.length === 1) return parts[0];
  const o = new Uint8Array(total); let k = 0;
  for (const x of parts) { o.set(x, k); k += x.length; }
  return o;
}

/** Inflate zlib OR gzip OR raw deflate, by sniffing the first bytes. */
export function inflateAuto(src, outSize) {
  if (src[0] === 0x1f && src[1] === 0x8b) return gunzipSync(src, outSize);
  if ((src[0] & 15) === 8 && ((src[0] << 8) | src[1]) % 31 === 0) return inflateZlib(src, outSize);
  return inflateRaw(src, outSize);
}
