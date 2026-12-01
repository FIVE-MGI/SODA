// Byte codecs for parquet pages and zarr chunks: LZ4 (block / numcodecs / hadoop framing),
// zstd (vendored fzstd), snappy (vendored hyparquet), zlib/gzip (sync inflate.js), blosc 1.x
// (blosclz, lz4, lz4hc, snappy, zlib, zstd; byte shuffle and bit shuffle). All synchronous.
import { decompress as zstdDecompress } from '../vendor/fzstd/index.js';
import { snappyUncompress } from '../vendor/hyparquet/snappy.js';
import { inflateZlib, gunzipSync, inflateAuto } from './inflate.js';

// ---------- LZ4 block format ----------
/** Decode one LZ4 block into out[op..]; returns the new op. */
export function lz4Block(src, out, ip = 0, ipEnd = src.length, op = 0) {
  while (ip < ipEnd) {
    const token = src[ip++];
    let lit = token >>> 4;
    if (lit === 15) { let b; do { b = src[ip++]; lit += b; } while (b === 255); }
    if (lit) {
      if (op + lit > out.length) throw new Error('lz4: output overflow');
      out.set(src.subarray(ip, ip + lit), op); op += lit; ip += lit;
    }
    if (ip >= ipEnd) break;
    const off = src[ip] | (src[ip + 1] << 8); ip += 2;
    if (off === 0 || off > op) throw new Error('lz4: bad offset');
    let mlen = token & 15;
    if (mlen === 15) { let b; do { b = src[ip++]; mlen += b; } while (b === 255); }
    mlen += 4;
    if (op + mlen > out.length) throw new Error('lz4: output overflow');
    let from = op - off;
    if (off >= mlen) { out.copyWithin(op, from, from + mlen); op += mlen; }
    else for (let k = 0; k < mlen; k++) out[op++] = out[from++];
  }
  return op;
}

export function lz4Raw(src, outSize) {
  const out = new Uint8Array(outSize);
  const n = lz4Block(src, out);
  return n === outSize ? out : out.subarray(0, n);
}

/** numcodecs LZ4: 4-byte little-endian uncompressed size, then one LZ4 block. */
export function lz4Numcodecs(src) {
  const n = src[0] | (src[1] << 8) | (src[2] << 16) | (src[3] << 24) >>> 0;
  const out = new Uint8Array(n >>> 0);
  lz4Block(src, out, 4);
  return out;
}

/** parquet LZ4 (deprecated codec): hadoop framing [BE u32 usize][BE u32 csize][block]..., or a raw block. */
export function lz4Hadoop(src, outSize) {
  const out = new Uint8Array(outSize);
  try {
    let ip = 0, op = 0;
    while (ip + 8 <= src.length) {
      const us = ((src[ip] << 24) | (src[ip + 1] << 16) | (src[ip + 2] << 8) | src[ip + 3]) >>> 0;
      const cs = ((src[ip + 4] << 24) | (src[ip + 5] << 16) | (src[ip + 6] << 8) | src[ip + 7]) >>> 0;
      ip += 8;
      if (cs > src.length - ip || op + us > outSize) throw new Error('not hadoop');
      const end = lz4Block(src, out, ip, ip + cs, op);
      if (end !== op + us) throw new Error('not hadoop');
      op = end; ip += cs;
    }
    if (ip === src.length && op === outSize) return out;
  } catch (_) { /* fall through */ }
  return lz4Raw(src, outSize);
}

// ---------- zstd ----------
export function zstd(src, outSize) {
  if (outSize > 0) {
    const out = zstdDecompress(src, new Uint8Array(outSize));
    return out;
  }
  return zstdDecompress(src);
}

// ---------- blosclz ----------
const BLOSCLZ_MAX_DISTANCE = 8191;
function blosclz(src, ip, ipEnd, out, op0, opLimit) {
  let op = op0;
  let ctrl = src[ip++] & 31;
  for (;;) {
    if (ctrl >= 32) {
      let len = (ctrl >>> 5) - 1;
      let ofs = (ctrl & 31) << 8;
      let code;
      if (len === 6) { do { code = src[ip++]; len += code; } while (code === 255); }
      code = src[ip++];
      len += 3;
      let ref = op - ofs - code;
      if (code === 255 && ofs === (31 << 8)) {
        ofs = (src[ip++] << 8); ofs += src[ip++];
        ref = op - ofs - BLOSCLZ_MAX_DISTANCE;
      }
      if (op + len > opLimit) throw new Error('blosclz: overflow');
      ref--;
      if (ref < op0) throw new Error('blosclz: bad reference');
      if (ip >= ipEnd) break;          // (blosclz quirk: a match is always followed by a control byte)
      ctrl = src[ip++];
      if (ref === op - 1) { out.fill(out[ref], op, op + len); op += len; }
      else for (let k = 0; k < len; k++) out[op++] = out[ref++];
    } else {
      ctrl++;
      if (op + ctrl > opLimit || ip + ctrl > ipEnd) throw new Error('blosclz: overflow');
      out.set(src.subarray(ip, ip + ctrl), op); op += ctrl; ip += ctrl;
      if (ip >= ipEnd) break;
      ctrl = src[ip++];
    }
  }
  return op - op0;
}

// ---------- blosc 1.x frame ----------
function unshuffle(src, typesize, dst, dOff) {
  const n = src.length;
  const nel = Math.floor(n / typesize);
  for (let j = 0; j < typesize; j++) {
    const base = j * nel;
    for (let i = 0; i < nel; i++) dst[dOff + i * typesize + j] = src[base + i];
  }
  for (let r = nel * typesize; r < n; r++) dst[dOff + r] = src[r];
}

// bitshuffle (Masui) inverse for one block: elements in groups of 8.
function bitunshuffle(src, typesize, dst, dOff) {
  const n = src.length;
  const nel = Math.floor(n / typesize);
  const nel8 = nel - (nel % 8);
  const nbytes8 = nel8 * typesize;
  // bitshuffled layout: for each bit plane (typesize*8 of them), nel8/8 bytes.
  const bytesPerPlane = nel8 >>> 3;
  dst.fill(0, dOff, dOff + nbytes8);
  for (let byteI = 0; byteI < typesize; byteI++) {
    for (let bit = 0; bit < 8; bit++) {
      const plane = byteI * 8 + bit;
      const pOff = plane * bytesPerPlane;
      for (let k = 0; k < bytesPerPlane; k++) {
        const v = src[pOff + k];
        if (!v) continue;
        for (let b = 0; b < 8; b++) {
          if (v & (1 << b)) {
            const el = k * 8 + b;
            dst[dOff + el * typesize + byteI] |= (1 << bit);
          }
        }
      }
    }
  }
  for (let r = nbytes8; r < n; r++) dst[dOff + r] = src[r];
}

function bloscCodec(code, src, ip, ipEnd, out, op, size) {
  const sub = src.subarray(ip, ipEnd);
  let dec;
  switch (code) {
    case 0: return blosclz(src, ip, ipEnd, out, op, op + size);
    case 1: { const end = lz4Block(src, out, ip, ipEnd, op); return end - op; }
    case 2: dec = new Uint8Array(size); snappyUncompress(sub, dec); break;
    case 3: dec = inflateZlib(sub, size); break;
    case 4: dec = zstd(sub, size); break;
    default: throw new Error(`blosc: unknown compressor code ${code}`);
  }
  out.set(dec.subarray(0, size), op);
  return Math.min(size, dec.length);
}

/** Decode a blosc 1.x (or blosc2 "extended header" not supported) frame. */
export function blosc(src) {
  const flags = src[2];
  const typesize = src[3] || 1;
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const nbytes = dv.getUint32(4, true);
  const blocksize = dv.getUint32(8, true);
  const cbytes = dv.getUint32(12, true);
  const out = new Uint8Array(nbytes);
  if (nbytes === 0) return out;
  if (flags & 2) { out.set(src.subarray(16, 16 + nbytes)); return out; }   // memcpyed
  const doShuffle = (flags & 1) !== 0;
  const doBitShuffle = (flags & 4) !== 0 && typesize >= 1;
  const dontSplit = (flags & 0x10) !== 0;
  const code = (flags >>> 5) & 7;
  const nblocks = Math.ceil(nbytes / blocksize);
  const leftover = nbytes % blocksize;
  const tryDecode = (splitRule) => {
    for (let b = 0; b < nblocks; b++) {
      const bstart = dv.getInt32(16 + 4 * b, true);
      const bsize = (b === nblocks - 1 && leftover) ? leftover : blocksize;
      const nsplits = splitRule(bsize, b === nblocks - 1 && leftover) ? typesize : 1;
      const neblock = Math.floor(bsize / nsplits);
      const needTmp = doShuffle || doBitShuffle;
      const tmp = needTmp ? new Uint8Array(bsize) : out;
      const tOff = needTmp ? 0 : b * blocksize;
      let ip = bstart;
      let filled = 0;
      for (let s = 0; s < nsplits; s++) {
        const cs = dv.getInt32(ip, true); ip += 4;
        if (cs === neblock) { tmp.set(src.subarray(ip, ip + neblock), tOff + filled); }
        else {
          const n = bloscCodec(code, src, ip, ip + cs, tmp, tOff + filled, neblock);
          if (n !== neblock) throw new Error('blosc: split size mismatch');
        }
        ip += cs; filled += neblock;
      }
      if (filled !== bsize) {
        // remainder bytes of a block that does not split evenly are not compressed in blosc1
        throw new Error('blosc: block size mismatch');
      }
      if (doBitShuffle) bitunshuffle(tmp, typesize, out, b * blocksize);
      else if (doShuffle) unshuffle(tmp, typesize, out, b * blocksize);
    }
    return out;
  };
  // blosc >= 1.14 records "don't split" in flag 0x10; older writers split for every compressor
  // when typesize <= 16 and blocksize/typesize >= 128 (leftover block never split).
  const rule1 = (bsize, isLeftover) => !dontSplit && !isLeftover && typesize <= 16 && (bsize / typesize) >= 128 && (bsize % typesize === 0);
  const rule2 = (bsize, isLeftover) => !dontSplit && typesize <= 16 && (bsize / typesize) >= 128 && (bsize % typesize === 0);
  const rule3 = () => false;
  let err;
  for (const r of [rule1, rule2, rule3]) {
    try { return tryDecode(r); } catch (e) { err ??= e; }
  }
  void cbytes;
  throw err;
}

// ---------- registry for parquet ----------
/** Compressors map for hyparquet ({ codec: (input, outputLength) => Uint8Array }). */
export const parquetCompressors = {
  ZSTD: (input, n) => zstd(input, n),
  GZIP: (input, n) => gunzipSync(input, n),
  LZ4: (input, n) => lz4Hadoop(input, n),
  LZ4_RAW: (input, n) => lz4Raw(input, n),
  BROTLI: () => { throw new Error('parquet: BROTLI pages are not supported'); },
  LZO: () => { throw new Error('parquet: LZO pages are not supported'); },
};

export { inflateAuto, gunzipSync, inflateZlib };
