// Compressed sparse matrices for the expression core, in memory or spilled to a scratch store, and the
// builder that turns a stream of entries in one order into CSR in the other (the "transpose").
//
//   CsrMatrix   major x minor, indptr (Float64Array, int64 semantics), indices (int32), data (float32)
//               The expression layer's matrix is genes x rows (expr._write_layer). Every pass over it goes
//               through read()/iter(), so the same code runs on typed arrays and on scratch files.
//
//   createCsrBuilder({ nMajor, nMinor, scratch?, budgetBytes?, majorCounts?, name? })
//     .add(minor, majors, values, n?)     the entries of one minor index (a row of a row-major input:
//                                         a cell, a bin); minors must come in nondecreasing order
//     .finish() -> CsrMatrix              majors in order, each major's minors ascending (input order)
//   Up to budgetBytes the entries stay in memory (12 B each, 8 B when majorCounts is given); above it they
//   are scattered into per-major-range bucket files in `scratch` and sorted one bucket at a time, so the
//   peak is about one bucket plus the bucket buffers. No scratch + over budget = it just keeps growing
//   in memory (Node tests, small data).
//
//   Scratch disk use (OPFS lives in the browser profile, usually on C:): everything spilled is varint-packed
//   (below), each bucket file is removed as soon as it is sorted, and a spilled result is one packed file.
//   Count data: ~3 B per entry in the buckets and ~2 B in the result, instead of 12 + 8 B.
//
//   Packing (packEntries / unpackEntries): per entry varint(minor - previous minor) then the value code:
//   varint(2v) for an integer float32 v in [0, 2^30) (not -0), else the byte 1 + the 4 raw float32 bytes (any
//   other value, bit for bit; the in-memory paths copy values through JS numbers, which may or may not quieten
//   a signalling NaN depending on the JIT tier, so only that bit of a signalling NaN is not a stable property). Bucket records add varint(major - first major of the bucket) after the minor.
//
// scratch (SPEC.md): { create(name, byteLength) -> Promise<{ write(offset, bytes), read(offset, length), close(), remove() }> }

import { Grow } from './num.js';

const DEFAULT_BUDGET = 256 << 20;
const BUCKET_BUF = 1 << 20;          // at most this many entries buffered per bucket before a write (x 12 B)
let _uid = 0;

export class CsrMatrix {
  /** In memory (indices + data), two raw scratch files (idxFile int32 + valFile float32, by entry), or one
   *  packed scratch file (packFile + byteptr: Float64Array(nMajor + 1), byte offset of each major's entries).
   *  minorMap (scratch files only): Int32Array, stored index -> minor index, applied by read() (so a spilled
   *  index column is never rewritten in place). */
  constructor({ nMajor, nMinor, indptr, indices = null, data = null, idxFile = null, valFile = null, packFile = null, byteptr = null, files = [], minorMap = null }) {
    this.nMajor = nMajor; this.nMinor = nMinor; this.indptr = indptr;
    this.nnz = indptr[nMajor];
    this.indices = indices; this.data = data;
    this.idxFile = idxFile; this.valFile = valFile; this._files = files;
    this.packFile = packFile; this.byteptr = byteptr;
    this.inMemory = !!indices;
    this.minorMap = indices ? null : minorMap;
  }
  /** Bytes the matrix holds in the scratch store (0 in memory). */
  get scratchBytes() {
    if (this.inMemory) return 0;
    return this.packFile ? this.byteptr[this.nMajor] : this.nnz * 8;
  }
  /** Entries of majors m0..m1-1: { indices, data, base } with base = indptr[m0] (offsets are relative to it). */
  async read(m0, m1) {
    const a = this.indptr[m0], b = this.indptr[m1];
    if (this.inMemory) return { indices: this.indices.subarray(a, b), data: this.data.subarray(a, b), base: a };
    if (b <= a) return { indices: new Int32Array(0), data: new Float32Array(0), base: a };
    if (this.packFile) {
      const bp = this.byteptr, ip = this.indptr;
      const u8 = await this.packFile.read(bp[m0], bp[m1] - bp[m0]);
      const I = new Int32Array(b - a), V = new Float32Array(b - a);
      const VU = new Uint32Array(V.buffer);
      let p = 0;
      for (let m = m0; m < m1; m++) p = unpackEntries(u8, p, I, VU, ip[m] - a, ip[m + 1] - a);
      if (p !== bp[m1] - bp[m0]) throw new Error(`csr: packed majors ${m0}..${m1} decode to ${p} of ${bp[m1] - bp[m0]} bytes`);
      if (this.minorMap) mapInPlace(I, this.minorMap);
      return { indices: I, data: V, base: a };
    }
    // both columns at once (two files: over a network drive their reads overlap)
    const [ib, vb] = await Promise.all([this.idxFile.read(a * 4, (b - a) * 4), this.valFile.read(a * 4, (b - a) * 4)]);
    const I = new Int32Array(copyAligned(ib).buffer, 0, b - a);
    if (this.minorMap) mapInPlace(I, this.minorMap);
    return { indices: I, data: new Float32Array(copyAligned(vb).buffer, 0, b - a), base: a };
  }
  /** Sequential pass in blocks of whole majors, about maxNnz entries each (a major is never split). A spilled
   *  matrix reads the next block while the caller works on this one. */
  async *iter(maxNnz = 1 << 22) {
    const ip = this.indptr, n = this.nMajor;
    const start = (m0) => {
      if (m0 >= n) return null;
      let m1 = m0 + 1;
      while (m1 < n && ip[m1 + 1] - ip[m0] <= maxNnz) m1++;
      const p = this.read(m0, m1);
      p.catch(() => {});            // a pass stopped early: the read ahead is dropped
      return { m0, m1, p };
    };
    let next = start(0);
    while (next) {
      const cur = next;
      next = this.inMemory ? null : start(cur.m1);
      const blk = await cur.p;
      yield { m0: cur.m0, m1: cur.m1, ...blk };
      if (this.inMemory) next = start(cur.m1);
    }
  }
  async free() {
    for (const f of this._files) { try { await f.remove(); } catch (_) { /* gone */ } }
    this.indices = this.data = null;
  }
}

function mapInPlace(I, map) { for (let k = 0; k < I.length; k++) I[k] = map[I[k]]; }
function copyAligned(u8) { return (u8.byteOffset % 4 === 0 && u8.buffer.byteLength === u8.length) ? u8 : u8.slice(); }

/**
 * Packs entries t0..t1-1 (minors nondecreasing) into out from byte p; returns the new p. out needs room for
 * 10 B per entry (15 with majors). vu: the values' float32 bits (a Uint32Array view). majors (optional):
 * Int32Array, stored as varint(majors[t] - m0) after the minor.
 */
export function packEntries(out, p, minors, vu, t0, t1, majors = null, m0 = 0) {
  let prev = 0;
  for (let t = t0; t < t1; t++) {
    const mi = minors[t];
    let d = mi - prev; prev = mi;
    while (d >= 128) { out[p++] = (d & 127) | 128; d >>>= 7; }
    out[p++] = d;
    if (majors) {
      d = majors[t] - m0;
      while (d >= 128) { out[p++] = (d & 127) | 128; d >>>= 7; }
      out[p++] = d;
    }
    const bits = vu[t];
    _cu[0] = bits;
    const v = _cf[0];
    if (v >= 0 && v < 1073741824 && v === Math.floor(v) && bits !== 0x80000000) {
      d = v * 2;
      while (d >= 128) { out[p++] = (d & 127) | 128; d >>>= 7; }
      out[p++] = d;
    } else {
      out[p++] = 1;
      out[p++] = bits & 255; out[p++] = (bits >>> 8) & 255; out[p++] = (bits >>> 16) & 255; out[p++] = bits >>> 24;
    }
  }
  return p;
}

/** Inverse of packEntries: entries t0..t1-1 into minors / vu (and majors, + m0). Returns the new byte p. */
export function unpackEntries(u8, p, minors, vu, t0, t1, majors = null, m0 = 0) {
  let prev = 0;
  for (let t = t0; t < t1; t++) {
    let x = u8[p++];
    if (x & 128) { x &= 127; let s = 7, c; do { c = u8[p++]; x |= (c & 127) << s; s += 7; } while (c & 128); }
    prev += x; minors[t] = prev;
    if (majors) {
      x = u8[p++];
      if (x & 128) { x &= 127; let s = 7, c; do { c = u8[p++]; x |= (c & 127) << s; s += 7; } while (c & 128); }
      majors[t] = x + m0;
    }
    x = u8[p++];
    if (x === 1) { vu[t] = (u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16) | (u8[p + 3] << 24)) >>> 0; p += 4; continue; }
    if (x & 128) { x &= 127; let s = 7, c; do { c = u8[p++]; x |= (c & 127) << s; s += 7; } while (c & 128); }
    _cf[0] = x >>> 1;            // an integer below 2^30 that came from a float32: exact
    vu[t] = _cu[0];
  }
  return p;
}
const _cf = new Float32Array(1), _cu = new Uint32Array(_cf.buffer);

/** An in-memory CsrMatrix from arrays (indptr may be any numeric array). */
export function csrFromArrays(nMajor, nMinor, indptr, indices, data) {
  const ip = indptr instanceof Float64Array ? indptr : Float64Array.from(indptr, Number);
  return new CsrMatrix({ nMajor, nMinor, indptr: ip, indices: Int32Array.from(indices), data: data instanceof Float32Array ? data : Float32Array.from(data) });
}

export function createCsrBuilder(opts) { return new CsrBuilder(opts); }

class CsrBuilder {
  constructor({ nMajor, nMinor, scratch = null, budgetBytes = DEFAULT_BUDGET, majorCounts = null, expectedNnz = 0, name = 'csr' }) {
    this.nMajor = nMajor; this.nMinor = nMinor; this.scratch = scratch; this.budget = budgetBytes; this.expectedNnz = expectedNnz;
    this.name = `${name}-${++_uid}`;
    this.lastMinor = -1;
    this.n = 0;
    this.counts = new Float64Array(nMajor);
    this.known = majorCounts ? Float64Array.from(majorCounts, Number) : null;
    if (this.known) {
      let nnz = 0; for (const c of this.known) nnz += c;
      this.knownNnz = nnz;
      if (nnz * 8 <= budgetBytes || !scratch) {       // direct scatter into the final arrays
        this.mode = 'direct';
        this.indptr = new Float64Array(nMajor + 1);
        for (let m = 0; m < nMajor; m++) this.indptr[m + 1] = this.indptr[m] + this.known[m];
        this.cur = this.indptr.slice(0, nMajor);
        this.outI = new Int32Array(nnz); this.outV = new Float32Array(nnz);
        return;
      }
    }
    this.mode = 'triplets';
    this.spilled = 0;           // bytes written to scratch (packed buckets + the packed result)
    this.tM = new Grow(Int32Array, 4096); this.tm = new Grow(Int32Array, 4096); this.tv = new Grow(Float32Array, 4096);
  }

  async add(minor, majors, values, n = majors.length) {
    if (minor < this.lastMinor) throw new Error(`csr builder: minor ${minor} after ${this.lastMinor} (must not decrease)`);
    this.lastMinor = minor;
    if (this.mode === 'direct') {
      for (let k = 0; k < n; k++) { const M = majors[k]; const p = this.cur[M]++; this.outI[p] = minor; this.outV[p] = values[k]; }
      this.n += n;
      return;
    }
    for (let k = 0; k < n; k++) this.counts[majors[k]]++;
    if (this.mode === 'triplets') {
      for (let k = 0; k < n; k++) { this.tM.push(majors[k]); this.tm.push(minor); this.tv.push(values[k]); }
      this.n += n;
      if (this.scratch && this.n * 12 > this.budget) await this._toBuckets();
      return;
    }
    for (let k = 0; k < n; k++) { const b = this._push(majors[k], minor, values[k]); if (b >= 0) await this._flush(b); }
    this.n += n;
  }

  async _toBuckets() {
    // ranges of majors: balanced by the counts seen so far (a fair guess of the final distribution)
    // K buckets so that one bucket (12 B/entry while sorting + 8 B/entry out) stays near a quarter of the
    // budget at the expected final size; bucket buffers share the other half of the budget
    const expect = Math.max(this.expectedNnz || 0, this.n * 4);
    const K = Math.max(2, Math.min(4096, Math.ceil((expect * 20 * 4) / this.budget)));
    const total = this.n;
    this.bStart = new Int32Array(K + 1);
    let acc = 0, b = 1;
    this.bucketOf = new Uint16Array(this.nMajor);
    this.bufN = Math.max(4096, Math.min(BUCKET_BUF, Math.floor(this.budget / 2 / K / 12)));
    for (let m = 0; m < this.nMajor; m++) {
      this.bucketOf[m] = b - 1;
      acc += this.counts[m];
      if (b < K && acc >= (total * b) / K) { this.bStart[b] = m + 1; b++; }
    }
    for (; b <= K; b++) this.bStart[b] = this.nMajor;
    this.K = K;
    const BN = this.bufN;
    this.bufs = Array.from({ length: K }, () => ({ M: new Int32Array(BN), m: new Int32Array(BN), v: new Float32Array(BN), n: 0, file: null, bytes: 0, blocks: [] }));
    const M = this.tM.view(), m = this.tm.view(), v = this.tv.view();
    this.mode = 'buckets';
    for (let i = 0; i < M.length; i++) { const b = this._push(M[i], m[i], v[i]); if (b >= 0) await this._flush(b); }
    this.tM = this.tm = this.tv = null;
  }

  /** Buffer one entry; returns the bucket to flush when its buffer is full, else -1. */
  _push(M, minor, value) {
    const b = this.bucketOf[M];
    const x = this.bufs[b];
    x.M[x.n] = M; x.m[x.n] = minor; x.v[x.n] = value;
    return ++x.n === this.bufN ? b : -1;
  }

  async _flush(b) {
    const x = this.bufs[b];
    if (!x.n) return;
    if (!x.file) x.file = await this.scratch.create(`${this.name}-b${b}`, 0);
    // one record block, packed (minors ascend within it: they arrive in nondecreasing order)
    if (!this.packBuf || this.packBuf.length < x.n * 15) this.packBuf = new Uint8Array(x.n * 15);
    const len = packEntries(this.packBuf, 0, x.m, new Uint32Array(x.v.buffer, x.v.byteOffset, x.n), 0, x.n, x.M, this.bStart[b]);
    await x.file.write(x.bytes, this.packBuf.slice(0, len));
    x.blocks.push([x.bytes, x.n, len]);
    x.bytes += len;
    this.spilled += len;
    x.n = 0;
  }

  async finish() {
    const nMajor = this.nMajor;
    if (this.mode === 'direct') {
      for (let m = 0; m < nMajor; m++) if (this.cur[m] !== this.indptr[m + 1]) throw new Error(`csr builder: major ${m} got ${this.cur[m] - this.indptr[m]} entries, ${this.known[m]} announced`);
      return new CsrMatrix({ nMajor, nMinor: this.nMinor, indptr: this.indptr, indices: this.outI, data: this.outV });
    }
    const indptr = new Float64Array(nMajor + 1);
    for (let m = 0; m < nMajor; m++) indptr[m + 1] = indptr[m] + this.counts[m];
    const nnz = indptr[nMajor];
    if (this.mode === 'triplets') {
      const M = this.tM.view(), mi = this.tm.view(), v = this.tv.view();
      const cur = indptr.slice(0, nMajor);
      const I = new Int32Array(nnz), V = new Float32Array(nnz);
      for (let i = 0; i < M.length; i++) { const p = cur[M[i]]++; I[p] = mi[i]; V[p] = v[i]; }
      this.tM = this.tm = this.tv = null;
      return new CsrMatrix({ nMajor, nMinor: this.nMinor, indptr, indices: I, data: V });
    }
    // buckets: sort each bucket by major (stable: minors stay ascending), pack it onto the end of the result
    // file and remove the bucket file right away (peak scratch: the result so far + the unsorted buckets)
    for (let b = 0; b < this.K; b++) await this._flush(b);
    this.packBuf = null;
    const packFile = await this.scratch.create(`${this.name}-csr`, 0);
    const byteptr = new Float64Array(nMajor + 1);
    let fileOff = 0;
    let Mb = new Int32Array(0), mb = Mb, vb = new Uint32Array(0);
    for (let b = 0; b < this.K; b++) {
      const x = this.bufs[b];
      const m0 = this.bStart[b], m1 = this.bStart[b + 1];
      const base = indptr[m0], cnt = indptr[m1] - base;
      if (!cnt) {
        if (x.file) await x.file.remove();
        for (let m = m0; m < m1; m++) byteptr[m + 1] = fileOff;
        continue;
      }
      const I = new Int32Array(cnt), VU = new Uint32Array(cnt);
      const cur = new Float64Array(m1 - m0);
      for (let m = m0; m < m1; m++) cur[m - m0] = indptr[m] - base;
      for (const [off, n, len] of x.blocks) {
        const u8 = await x.file.read(off, len);
        if (Mb.length < n) { Mb = new Int32Array(n); mb = new Int32Array(n); vb = new Uint32Array(n); }
        const q = unpackEntries(u8, 0, mb, vb, 0, n, Mb, m0);
        if (q !== len) throw new Error(`csr builder: bucket ${b} block at ${off} decodes to ${q} of ${len} bytes`);
        for (let i = 0; i < n; i++) { const p = cur[Mb[i] - m0]++; I[p] = mb[i]; VU[p] = vb[i]; }
      }
      if (x.file) await x.file.remove();
      x.file = null; x.blocks = null;
      const out = new Uint8Array(cnt * 10);
      let p = 0;
      for (let m = m0; m < m1; m++) {
        p = packEntries(out, p, I, VU, indptr[m] - base, indptr[m + 1] - base);
        byteptr[m + 1] = fileOff + p;
      }
      await packFile.write(fileOff, out.subarray(0, p));
      fileOff += p;
      this.spilled += p;
    }
    this.bufs = null;
    return new CsrMatrix({ nMajor, nMinor: this.nMinor, indptr, packFile, byteptr, files: [packFile] });
  }
}
