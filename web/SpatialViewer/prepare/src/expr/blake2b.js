// BLAKE2b (RFC 7693), unkeyed, any digest size 1..64, streaming. Enough for genepack.py's shard names:
// hashlib.blake2b(digest_size=8).hexdigest().
//
// Two engines, same results (tests/perf/blake2b_check.mjs checks both against Python's hashlib):
//   wasm  a 7.6 kB WebAssembly module (native i64), hand-assembled by tests/perf/gen_blake2b.py and inlined
//         below as base64; compiled synchronously on first use (Node, Web Workers).
//   js    fallback when WebAssembly is unavailable or a synchronous compile is refused (a browser main
//         thread limits those to 4 kB): 64-bit words as (lo, hi) int32 pairs in local variables, the 12 rounds
//         unrolled (also generated: SIGMA baked into the variable names), no arrays or BigInt in the hot loop.
// Speed on this PC's E-cores: wasm ~720 MB/s, js ~145 MB/s (the old array-based loop: ~24 MB/s).

const IV = new Int32Array([
  0xF3BCC908, 0x6A09E667, 0x84CAA73B, 0xBB67AE85, 0xFE94F82B, 0x3C6EF372, 0x5F1D36F1, 0xA54FF53A,
  0xADE682D1, 0x510E527F, 0x2B3E6C1F, 0x9B05688C, 0xFB41BD6B, 0x1F83D9AB, 0x137E2179, 0x5BE0CD19]);

const WASM_B64 =
  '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' +
  'AAsLCw==';

// wasm memory: h (8 x u64) at 0, the byte counter (u64) at 64, blocks from DATA on
const DATA = 1024, CHUNK = 512 * 128;
let W;          // { compress, run, u8, i32 } | null (no wasm)
function wasm() {
  if (W !== undefined) return W;
  W = null;
  try {
    if (typeof WebAssembly !== 'object' || globalThis.BLAKE2B_NO_WASM) return W;
    const bin = typeof atob === 'function' ? Uint8Array.from(atob(WASM_B64), (ch) => ch.charCodeAt(0)) : Buffer.from(WASM_B64, 'base64');
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bin), {});
    const mem = inst.exports.mem.buffer;
    W = { compress: inst.exports.compress, run: inst.exports.run, u8: new Uint8Array(mem), i32: new Int32Array(mem) };
  } catch (_) { W = null; }
  return W;
}

export class Blake2b {
  constructor(outlen = 64) {
    if (!(outlen >= 1 && outlen <= 64)) throw new Error(`blake2b: digest size ${outlen} is not 1..64`);
    this.outlen = outlen;
    this.h = new Int32Array(16);
    this.h.set(IV);
    this.h[0] ^= 0x01010000 ^ outlen;
    this.b = new Uint8Array(128);
    this.c = 0;              // bytes in b
    this.t = 0;              // total bytes compressed so far (< 2^53)
    this.w = wasm();
  }
  /** Compress n whole blocks of src from offset o (not the last block of the message). */
  _blocks(src, o, n) {
    const w = this.w;
    if (!w) {
      for (let k = 0; k < n; k++, o += 128) { this.t += 128; compress(this.h, src, o, this.t, false); }
      return;
    }
    w.i32.set(this.h, 0);
    w.i32[16] = this.t >>> 0; w.i32[17] = Math.floor(this.t / 4294967296);
    while (n > 0) {
      const k = Math.min(n, CHUNK / 128);
      w.u8.set(src.subarray(o, o + k * 128), DATA);
      w.run(DATA, k);
      o += k * 128; n -= k; this.t += k * 128;
    }
    this.h.set(w.i32.subarray(0, 16));
  }
  update(data) {
    const n = data.length;
    let i = 0;
    // top up a partly filled buffer; it is compressed only once more data follows (the last block is special)
    if (this.c > 0 || n <= 128) {
      while (i < n) {
        if (this.c === 128) { this._blocks(this.b, 0, 1); this.c = 0; break; }
        const k = Math.min(128 - this.c, n - i);
        this.b.set(data.subarray(i, i + k), this.c);
        this.c += k; i += k;
      }
    }
    // whole blocks straight from the input, keeping at least one byte back
    if (n - i > 128) { const k = Math.floor((n - i - 1) / 128); this._blocks(data, i, k); i += k * 128; }
    if (i < n) { this.b.set(data.subarray(i, n), 0); this.c = n - i; }
    return this;
  }
  digest() {
    this.t += this.c;
    this.b.fill(0, this.c);
    const w = this.w;
    if (w) {
      w.i32.set(this.h, 0);
      w.i32[16] = (this.t - this.c) >>> 0; w.i32[17] = Math.floor((this.t - this.c) / 4294967296);
      w.u8.set(this.b, DATA);
      w.compress(DATA, this.c, 1);
      this.h.set(w.i32.subarray(0, 16));
    } else compress(this.h, this.b, 0, this.t, true);
    const out = new Uint8Array(this.outlen);
    for (let i = 0; i < this.outlen; i++) out[i] = this.h[i >> 2] >>> (8 * (i & 3));
    return out;
  }
  hexdigest() { return Array.from(this.digest(), (x) => x.toString(16).padStart(2, '0')).join(''); }
}

/** One compression of the 128 bytes at buf[off..] into h (Int32Array(16)); t = byte counter after this block. */
function compress(h, buf, off, tc, last) {
  let v0 = h[0], v1 = h[1], v2 = h[2], v3 = h[3], v4 = h[4], v5 = h[5], v6 = h[6], v7 = h[7];
  let v8 = h[8], v9 = h[9], v10 = h[10], v11 = h[11], v12 = h[12], v13 = h[13], v14 = h[14], v15 = h[15];
  let v16 = IV[0], v17 = IV[1], v18 = IV[2], v19 = IV[3], v20 = IV[4], v21 = IV[5], v22 = IV[6], v23 = IV[7];
  let v24 = IV[8] ^ (tc >>> 0), v25 = IV[9] ^ Math.floor(tc / 4294967296), v26 = IV[10], v27 = IV[11];
  let v28 = IV[12], v29 = IV[13], v30 = IV[14], v31 = IV[15];
  if (last) { v28 = ~v28; v29 = ~v29; }
  const m0 = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24);
  const m1 = buf[off + 4] | (buf[off + 5] << 8) | (buf[off + 6] << 16) | (buf[off + 7] << 24);
  const m2 = buf[off + 8] | (buf[off + 9] << 8) | (buf[off + 10] << 16) | (buf[off + 11] << 24);
  const m3 = buf[off + 12] | (buf[off + 13] << 8) | (buf[off + 14] << 16) | (buf[off + 15] << 24);
  const m4 = buf[off + 16] | (buf[off + 17] << 8) | (buf[off + 18] << 16) | (buf[off + 19] << 24);
  const m5 = buf[off + 20] | (buf[off + 21] << 8) | (buf[off + 22] << 16) | (buf[off + 23] << 24);
  const m6 = buf[off + 24] | (buf[off + 25] << 8) | (buf[off + 26] << 16) | (buf[off + 27] << 24);
  const m7 = buf[off + 28] | (buf[off + 29] << 8) | (buf[off + 30] << 16) | (buf[off + 31] << 24);
  const m8 = buf[off + 32] | (buf[off + 33] << 8) | (buf[off + 34] << 16) | (buf[off + 35] << 24);
  const m9 = buf[off + 36] | (buf[off + 37] << 8) | (buf[off + 38] << 16) | (buf[off + 39] << 24);
  const m10 = buf[off + 40] | (buf[off + 41] << 8) | (buf[off + 42] << 16) | (buf[off + 43] << 24);
  const m11 = buf[off + 44] | (buf[off + 45] << 8) | (buf[off + 46] << 16) | (buf[off + 47] << 24);
  const m12 = buf[off + 48] | (buf[off + 49] << 8) | (buf[off + 50] << 16) | (buf[off + 51] << 24);
  const m13 = buf[off + 52] | (buf[off + 53] << 8) | (buf[off + 54] << 16) | (buf[off + 55] << 24);
  const m14 = buf[off + 56] | (buf[off + 57] << 8) | (buf[off + 58] << 16) | (buf[off + 59] << 24);
  const m15 = buf[off + 60] | (buf[off + 61] << 8) | (buf[off + 62] << 16) | (buf[off + 63] << 24);
  const m16 = buf[off + 64] | (buf[off + 65] << 8) | (buf[off + 66] << 16) | (buf[off + 67] << 24);
  const m17 = buf[off + 68] | (buf[off + 69] << 8) | (buf[off + 70] << 16) | (buf[off + 71] << 24);
  const m18 = buf[off + 72] | (buf[off + 73] << 8) | (buf[off + 74] << 16) | (buf[off + 75] << 24);
  const m19 = buf[off + 76] | (buf[off + 77] << 8) | (buf[off + 78] << 16) | (buf[off + 79] << 24);
  const m20 = buf[off + 80] | (buf[off + 81] << 8) | (buf[off + 82] << 16) | (buf[off + 83] << 24);
  const m21 = buf[off + 84] | (buf[off + 85] << 8) | (buf[off + 86] << 16) | (buf[off + 87] << 24);
  const m22 = buf[off + 88] | (buf[off + 89] << 8) | (buf[off + 90] << 16) | (buf[off + 91] << 24);
  const m23 = buf[off + 92] | (buf[off + 93] << 8) | (buf[off + 94] << 16) | (buf[off + 95] << 24);
  const m24 = buf[off + 96] | (buf[off + 97] << 8) | (buf[off + 98] << 16) | (buf[off + 99] << 24);
  const m25 = buf[off + 100] | (buf[off + 101] << 8) | (buf[off + 102] << 16) | (buf[off + 103] << 24);
  const m26 = buf[off + 104] | (buf[off + 105] << 8) | (buf[off + 106] << 16) | (buf[off + 107] << 24);
  const m27 = buf[off + 108] | (buf[off + 109] << 8) | (buf[off + 110] << 16) | (buf[off + 111] << 24);
  const m28 = buf[off + 112] | (buf[off + 113] << 8) | (buf[off + 114] << 16) | (buf[off + 115] << 24);
  const m29 = buf[off + 116] | (buf[off + 117] << 8) | (buf[off + 118] << 16) | (buf[off + 119] << 24);
  const m30 = buf[off + 120] | (buf[off + 121] << 8) | (buf[off + 122] << 16) | (buf[off + 123] << 24);
  const m31 = buf[off + 124] | (buf[off + 125] << 8) | (buf[off + 126] << 16) | (buf[off + 127] << 24);
  let t, u;
  // round 0
  t = (v0 >>> 0) + (v8 >>> 0) + (m0 >>> 0); v1 = (v1 + v9 + m1 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m2 >>> 0); v1 = (v1 + v9 + m3 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m4 >>> 0); v3 = (v3 + v11 + m5 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m6 >>> 0); v3 = (v3 + v11 + m7 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m8 >>> 0); v5 = (v5 + v13 + m9 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m10 >>> 0); v5 = (v5 + v13 + m11 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m12 >>> 0); v7 = (v7 + v15 + m13 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m14 >>> 0); v7 = (v7 + v15 + m15 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m16 >>> 0); v1 = (v1 + v11 + m17 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m18 >>> 0); v1 = (v1 + v11 + m19 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m20 >>> 0); v3 = (v3 + v13 + m21 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m22 >>> 0); v3 = (v3 + v13 + m23 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m24 >>> 0); v5 = (v5 + v15 + m25 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m26 >>> 0); v5 = (v5 + v15 + m27 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m28 >>> 0); v7 = (v7 + v9 + m29 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m30 >>> 0); v7 = (v7 + v9 + m31 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 1
  t = (v0 >>> 0) + (v8 >>> 0) + (m28 >>> 0); v1 = (v1 + v9 + m29 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m20 >>> 0); v1 = (v1 + v9 + m21 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m8 >>> 0); v3 = (v3 + v11 + m9 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m16 >>> 0); v3 = (v3 + v11 + m17 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m18 >>> 0); v5 = (v5 + v13 + m19 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m30 >>> 0); v5 = (v5 + v13 + m31 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m26 >>> 0); v7 = (v7 + v15 + m27 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m12 >>> 0); v7 = (v7 + v15 + m13 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m2 >>> 0); v1 = (v1 + v11 + m3 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m24 >>> 0); v1 = (v1 + v11 + m25 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m0 >>> 0); v3 = (v3 + v13 + m1 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m4 >>> 0); v3 = (v3 + v13 + m5 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m22 >>> 0); v5 = (v5 + v15 + m23 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m14 >>> 0); v5 = (v5 + v15 + m15 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m10 >>> 0); v7 = (v7 + v9 + m11 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m6 >>> 0); v7 = (v7 + v9 + m7 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 2
  t = (v0 >>> 0) + (v8 >>> 0) + (m22 >>> 0); v1 = (v1 + v9 + m23 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m16 >>> 0); v1 = (v1 + v9 + m17 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m24 >>> 0); v3 = (v3 + v11 + m25 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m0 >>> 0); v3 = (v3 + v11 + m1 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m10 >>> 0); v5 = (v5 + v13 + m11 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m4 >>> 0); v5 = (v5 + v13 + m5 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m30 >>> 0); v7 = (v7 + v15 + m31 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m26 >>> 0); v7 = (v7 + v15 + m27 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m20 >>> 0); v1 = (v1 + v11 + m21 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m28 >>> 0); v1 = (v1 + v11 + m29 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m6 >>> 0); v3 = (v3 + v13 + m7 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m12 >>> 0); v3 = (v3 + v13 + m13 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m14 >>> 0); v5 = (v5 + v15 + m15 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m2 >>> 0); v5 = (v5 + v15 + m3 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m18 >>> 0); v7 = (v7 + v9 + m19 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m8 >>> 0); v7 = (v7 + v9 + m9 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 3
  t = (v0 >>> 0) + (v8 >>> 0) + (m14 >>> 0); v1 = (v1 + v9 + m15 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m18 >>> 0); v1 = (v1 + v9 + m19 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m6 >>> 0); v3 = (v3 + v11 + m7 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m2 >>> 0); v3 = (v3 + v11 + m3 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m26 >>> 0); v5 = (v5 + v13 + m27 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m24 >>> 0); v5 = (v5 + v13 + m25 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m22 >>> 0); v7 = (v7 + v15 + m23 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m28 >>> 0); v7 = (v7 + v15 + m29 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m4 >>> 0); v1 = (v1 + v11 + m5 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m12 >>> 0); v1 = (v1 + v11 + m13 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m10 >>> 0); v3 = (v3 + v13 + m11 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m20 >>> 0); v3 = (v3 + v13 + m21 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m8 >>> 0); v5 = (v5 + v15 + m9 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m0 >>> 0); v5 = (v5 + v15 + m1 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m30 >>> 0); v7 = (v7 + v9 + m31 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m16 >>> 0); v7 = (v7 + v9 + m17 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 4
  t = (v0 >>> 0) + (v8 >>> 0) + (m18 >>> 0); v1 = (v1 + v9 + m19 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m0 >>> 0); v1 = (v1 + v9 + m1 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m10 >>> 0); v3 = (v3 + v11 + m11 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m14 >>> 0); v3 = (v3 + v11 + m15 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m4 >>> 0); v5 = (v5 + v13 + m5 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m8 >>> 0); v5 = (v5 + v13 + m9 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m20 >>> 0); v7 = (v7 + v15 + m21 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m30 >>> 0); v7 = (v7 + v15 + m31 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m28 >>> 0); v1 = (v1 + v11 + m29 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m2 >>> 0); v1 = (v1 + v11 + m3 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m22 >>> 0); v3 = (v3 + v13 + m23 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m24 >>> 0); v3 = (v3 + v13 + m25 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m12 >>> 0); v5 = (v5 + v15 + m13 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m16 >>> 0); v5 = (v5 + v15 + m17 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m6 >>> 0); v7 = (v7 + v9 + m7 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m26 >>> 0); v7 = (v7 + v9 + m27 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 5
  t = (v0 >>> 0) + (v8 >>> 0) + (m4 >>> 0); v1 = (v1 + v9 + m5 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m24 >>> 0); v1 = (v1 + v9 + m25 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m12 >>> 0); v3 = (v3 + v11 + m13 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m20 >>> 0); v3 = (v3 + v11 + m21 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m0 >>> 0); v5 = (v5 + v13 + m1 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m22 >>> 0); v5 = (v5 + v13 + m23 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m16 >>> 0); v7 = (v7 + v15 + m17 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m6 >>> 0); v7 = (v7 + v15 + m7 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m8 >>> 0); v1 = (v1 + v11 + m9 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m26 >>> 0); v1 = (v1 + v11 + m27 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m14 >>> 0); v3 = (v3 + v13 + m15 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m10 >>> 0); v3 = (v3 + v13 + m11 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m30 >>> 0); v5 = (v5 + v15 + m31 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m28 >>> 0); v5 = (v5 + v15 + m29 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m2 >>> 0); v7 = (v7 + v9 + m3 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m18 >>> 0); v7 = (v7 + v9 + m19 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 6
  t = (v0 >>> 0) + (v8 >>> 0) + (m24 >>> 0); v1 = (v1 + v9 + m25 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m10 >>> 0); v1 = (v1 + v9 + m11 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m2 >>> 0); v3 = (v3 + v11 + m3 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m30 >>> 0); v3 = (v3 + v11 + m31 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m28 >>> 0); v5 = (v5 + v13 + m29 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m26 >>> 0); v5 = (v5 + v13 + m27 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m8 >>> 0); v7 = (v7 + v15 + m9 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m20 >>> 0); v7 = (v7 + v15 + m21 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m0 >>> 0); v1 = (v1 + v11 + m1 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m14 >>> 0); v1 = (v1 + v11 + m15 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m12 >>> 0); v3 = (v3 + v13 + m13 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m6 >>> 0); v3 = (v3 + v13 + m7 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m18 >>> 0); v5 = (v5 + v15 + m19 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m4 >>> 0); v5 = (v5 + v15 + m5 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m16 >>> 0); v7 = (v7 + v9 + m17 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m22 >>> 0); v7 = (v7 + v9 + m23 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 7
  t = (v0 >>> 0) + (v8 >>> 0) + (m26 >>> 0); v1 = (v1 + v9 + m27 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m22 >>> 0); v1 = (v1 + v9 + m23 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m14 >>> 0); v3 = (v3 + v11 + m15 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m28 >>> 0); v3 = (v3 + v11 + m29 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m24 >>> 0); v5 = (v5 + v13 + m25 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m2 >>> 0); v5 = (v5 + v13 + m3 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m6 >>> 0); v7 = (v7 + v15 + m7 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m18 >>> 0); v7 = (v7 + v15 + m19 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m10 >>> 0); v1 = (v1 + v11 + m11 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m0 >>> 0); v1 = (v1 + v11 + m1 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m30 >>> 0); v3 = (v3 + v13 + m31 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m8 >>> 0); v3 = (v3 + v13 + m9 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m16 >>> 0); v5 = (v5 + v15 + m17 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m12 >>> 0); v5 = (v5 + v15 + m13 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m4 >>> 0); v7 = (v7 + v9 + m5 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m20 >>> 0); v7 = (v7 + v9 + m21 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 8
  t = (v0 >>> 0) + (v8 >>> 0) + (m12 >>> 0); v1 = (v1 + v9 + m13 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m30 >>> 0); v1 = (v1 + v9 + m31 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m28 >>> 0); v3 = (v3 + v11 + m29 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m18 >>> 0); v3 = (v3 + v11 + m19 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m22 >>> 0); v5 = (v5 + v13 + m23 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m6 >>> 0); v5 = (v5 + v13 + m7 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m0 >>> 0); v7 = (v7 + v15 + m1 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m16 >>> 0); v7 = (v7 + v15 + m17 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m24 >>> 0); v1 = (v1 + v11 + m25 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m4 >>> 0); v1 = (v1 + v11 + m5 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m26 >>> 0); v3 = (v3 + v13 + m27 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m14 >>> 0); v3 = (v3 + v13 + m15 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m2 >>> 0); v5 = (v5 + v15 + m3 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m8 >>> 0); v5 = (v5 + v15 + m9 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m20 >>> 0); v7 = (v7 + v9 + m21 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m10 >>> 0); v7 = (v7 + v9 + m11 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 9
  t = (v0 >>> 0) + (v8 >>> 0) + (m20 >>> 0); v1 = (v1 + v9 + m21 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m4 >>> 0); v1 = (v1 + v9 + m5 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m16 >>> 0); v3 = (v3 + v11 + m17 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m8 >>> 0); v3 = (v3 + v11 + m9 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m14 >>> 0); v5 = (v5 + v13 + m15 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m12 >>> 0); v5 = (v5 + v13 + m13 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m2 >>> 0); v7 = (v7 + v15 + m3 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m10 >>> 0); v7 = (v7 + v15 + m11 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m30 >>> 0); v1 = (v1 + v11 + m31 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m22 >>> 0); v1 = (v1 + v11 + m23 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m18 >>> 0); v3 = (v3 + v13 + m19 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m28 >>> 0); v3 = (v3 + v13 + m29 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m6 >>> 0); v5 = (v5 + v15 + m7 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m24 >>> 0); v5 = (v5 + v15 + m25 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m26 >>> 0); v7 = (v7 + v9 + m27 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m0 >>> 0); v7 = (v7 + v9 + m1 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 10
  t = (v0 >>> 0) + (v8 >>> 0) + (m0 >>> 0); v1 = (v1 + v9 + m1 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m2 >>> 0); v1 = (v1 + v9 + m3 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m4 >>> 0); v3 = (v3 + v11 + m5 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m6 >>> 0); v3 = (v3 + v11 + m7 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m8 >>> 0); v5 = (v5 + v13 + m9 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m10 >>> 0); v5 = (v5 + v13 + m11 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m12 >>> 0); v7 = (v7 + v15 + m13 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m14 >>> 0); v7 = (v7 + v15 + m15 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m16 >>> 0); v1 = (v1 + v11 + m17 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m18 >>> 0); v1 = (v1 + v11 + m19 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m20 >>> 0); v3 = (v3 + v13 + m21 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m22 >>> 0); v3 = (v3 + v13 + m23 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m24 >>> 0); v5 = (v5 + v15 + m25 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m26 >>> 0); v5 = (v5 + v15 + m27 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m28 >>> 0); v7 = (v7 + v9 + m29 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m30 >>> 0); v7 = (v7 + v9 + m31 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  // round 11
  t = (v0 >>> 0) + (v8 >>> 0) + (m28 >>> 0); v1 = (v1 + v9 + m29 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; v24 = v25 ^ v1; v25 = t;
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v8 >>> 0) + (m20 >>> 0); v1 = (v1 + v9 + m21 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v24 ^ v0; u = v25 ^ v1; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v24 >>> 0); v17 = (v17 + v25 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v8 ^ v16; u = v9 ^ v17; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v10 >>> 0) + (m8 >>> 0); v3 = (v3 + v11 + m9 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; v26 = v27 ^ v3; v27 = t;
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v10 >>> 0) + (m16 >>> 0); v3 = (v3 + v11 + m17 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v26 ^ v2; u = v27 ^ v3; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v26 >>> 0); v19 = (v19 + v27 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v10 ^ v18; u = v11 ^ v19; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v12 >>> 0) + (m18 >>> 0); v5 = (v5 + v13 + m19 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; v28 = v29 ^ v5; v29 = t;
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v12 >>> 0) + (m30 >>> 0); v5 = (v5 + v13 + m31 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v28 ^ v4; u = v29 ^ v5; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v28 >>> 0); v21 = (v21 + v29 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v12 ^ v20; u = v13 ^ v21; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v14 >>> 0) + (m26 >>> 0); v7 = (v7 + v15 + m27 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; v30 = v31 ^ v7; v31 = t;
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v14 >>> 0) + (m12 >>> 0); v7 = (v7 + v15 + m13 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v30 ^ v6; u = v31 ^ v7; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v30 >>> 0); v23 = (v23 + v31 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v14 ^ v22; u = v15 ^ v23; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v0 >>> 0) + (v10 >>> 0) + (m2 >>> 0); v1 = (v1 + v11 + m3 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; v30 = v31 ^ v1; v31 = t;
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (t >>> 24) ^ (u << 8); v11 = (u >>> 24) ^ (t << 8);
  t = (v0 >>> 0) + (v10 >>> 0) + (m24 >>> 0); v1 = (v1 + v11 + m25 + ((t / 4294967296) | 0)) | 0; v0 = t | 0;
  t = v30 ^ v0; u = v31 ^ v1; v30 = (t >>> 16) ^ (u << 16); v31 = (u >>> 16) ^ (t << 16);
  t = (v20 >>> 0) + (v30 >>> 0); v21 = (v21 + v31 + ((t / 4294967296) | 0)) | 0; v20 = t | 0;
  t = v10 ^ v20; u = v11 ^ v21; v10 = (u >>> 31) ^ (t << 1); v11 = (t >>> 31) ^ (u << 1);
  t = (v2 >>> 0) + (v12 >>> 0) + (m0 >>> 0); v3 = (v3 + v13 + m1 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; v24 = v25 ^ v3; v25 = t;
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (t >>> 24) ^ (u << 8); v13 = (u >>> 24) ^ (t << 8);
  t = (v2 >>> 0) + (v12 >>> 0) + (m4 >>> 0); v3 = (v3 + v13 + m5 + ((t / 4294967296) | 0)) | 0; v2 = t | 0;
  t = v24 ^ v2; u = v25 ^ v3; v24 = (t >>> 16) ^ (u << 16); v25 = (u >>> 16) ^ (t << 16);
  t = (v22 >>> 0) + (v24 >>> 0); v23 = (v23 + v25 + ((t / 4294967296) | 0)) | 0; v22 = t | 0;
  t = v12 ^ v22; u = v13 ^ v23; v12 = (u >>> 31) ^ (t << 1); v13 = (t >>> 31) ^ (u << 1);
  t = (v4 >>> 0) + (v14 >>> 0) + (m22 >>> 0); v5 = (v5 + v15 + m23 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; v26 = v27 ^ v5; v27 = t;
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (t >>> 24) ^ (u << 8); v15 = (u >>> 24) ^ (t << 8);
  t = (v4 >>> 0) + (v14 >>> 0) + (m14 >>> 0); v5 = (v5 + v15 + m15 + ((t / 4294967296) | 0)) | 0; v4 = t | 0;
  t = v26 ^ v4; u = v27 ^ v5; v26 = (t >>> 16) ^ (u << 16); v27 = (u >>> 16) ^ (t << 16);
  t = (v16 >>> 0) + (v26 >>> 0); v17 = (v17 + v27 + ((t / 4294967296) | 0)) | 0; v16 = t | 0;
  t = v14 ^ v16; u = v15 ^ v17; v14 = (u >>> 31) ^ (t << 1); v15 = (t >>> 31) ^ (u << 1);
  t = (v6 >>> 0) + (v8 >>> 0) + (m10 >>> 0); v7 = (v7 + v9 + m11 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; v28 = v29 ^ v7; v29 = t;
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (t >>> 24) ^ (u << 8); v9 = (u >>> 24) ^ (t << 8);
  t = (v6 >>> 0) + (v8 >>> 0) + (m6 >>> 0); v7 = (v7 + v9 + m7 + ((t / 4294967296) | 0)) | 0; v6 = t | 0;
  t = v28 ^ v6; u = v29 ^ v7; v28 = (t >>> 16) ^ (u << 16); v29 = (u >>> 16) ^ (t << 16);
  t = (v18 >>> 0) + (v28 >>> 0); v19 = (v19 + v29 + ((t / 4294967296) | 0)) | 0; v18 = t | 0;
  t = v8 ^ v18; u = v9 ^ v19; v8 = (u >>> 31) ^ (t << 1); v9 = (t >>> 31) ^ (u << 1);
  h[0] ^= v0 ^ v16;
  h[1] ^= v1 ^ v17;
  h[2] ^= v2 ^ v18;
  h[3] ^= v3 ^ v19;
  h[4] ^= v4 ^ v20;
  h[5] ^= v5 ^ v21;
  h[6] ^= v6 ^ v22;
  h[7] ^= v7 ^ v23;
  h[8] ^= v8 ^ v24;
  h[9] ^= v9 ^ v25;
  h[10] ^= v10 ^ v26;
  h[11] ^= v11 ^ v27;
  h[12] ^= v12 ^ v28;
  h[13] ^= v13 ^ v29;
  h[14] ^= v14 ^ v30;
  h[15] ^= v15 ^ v31;
}
