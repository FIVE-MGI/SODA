// Gene packs (reference/soda-main/genepack.py): every gene's payload end to end in ~64 MB shards named
// <blake2b-64 of names and payloads>-<i>.pack. The final names are only known at the end, so PackWriter keeps
// shards in memory, or (with a scratch store) writes them there as they fill and copies them to the sink in
// finish(). TwoPassPackWriter needs neither: it hashes in a first pass and writes in a second.

import { Blake2b } from './blake2b.js';

export const VERSION = 1;
export const DIR = 'genepack';
export const SHARD_MB = 64;
let _uid = 0;

export class PackWriter {
  /** dir: the group's folder in the sink ('expr/spots', 'molecules'); unit: 12 (expr) / 4 (molecules). */
  constructor(sink, dir, { shardMb = SHARD_MB, unit = null, scratch = null, log = () => {} } = {}) {
    this.sink = sink; this.dir = dir; this.unit = unit; this.scratch = scratch; this.log = log;
    this.limit = Math.max(1, Math.floor(shardMb * (1 << 20)));
    this.h = new Blake2b(8);
    this.shards = [];          // { size, chunks: Uint8Array[] } or { size, file }
    this.n = 0;
    this.id = ++_uid;
  }

  async _open() {
    if (this.shards.length) await this._close(this.shards[this.shards.length - 1]);
    this.shards.push({ size: 0, chunks: [], file: null });
  }
  async _close(s) {
    if (!this.scratch || s.file || !s.chunks.length) return;
    s.file = await this.scratch.create(`pack-${this.id}-${this.shards.length - 1}`, s.size);
    let o = 0;
    for (const c of s.chunks) { await s.file.write(o, c); o += c.length; }
    s.chunks = null;
  }

  /** Add one gene's payload (Uint8Array); returns its listing fields {s, o, b}. */
  async add(name, bytes) {
    const b = bytes.length;
    if (b === 0) throw new Error(`${name}: empty payload (a gene with no counts gets no pack entry)`);
    if (this.unit && b % this.unit) throw new Error(`${name}: ${b} bytes is not a multiple of ${this.unit}`);
    const cur = this.shards[this.shards.length - 1];
    if (!cur || (cur.size > 0 && cur.size + b > this.limit)) await this._open();
    const s = this.shards[this.shards.length - 1];
    const o = s.size;
    s.chunks.push(bytes);
    s.size += b;
    const nb = new TextEncoder().encode(name);
    const head = new Uint8Array(4 + nb.length + 8);
    const dv = new DataView(head.buffer);
    dv.setUint32(0, nb.length, true);
    head.set(nb, 4);
    dv.setUint32(4 + nb.length, b % 4294967296, true);
    dv.setUint32(8 + nb.length, Math.floor(b / 4294967296), true);
    this.h.update(head);
    this.h.update(bytes);
    this.n++;
    return { s: this.shards.length - 1, o, b };
  }

  /** Write the shards under their final names; returns the manifest genePack block (null when empty). */
  async finish() {
    if (!this.shards.length) return null;
    const tag = this.h.hexdigest();
    const shards = [];
    for (let i = 0; i < this.shards.length; i++) {
      const s = this.shards[i];
      const file = `${tag}-${i}.pack`;
      let bytes;
      if (s.file) { bytes = await s.file.read(0, s.size); await s.file.remove(); }
      else if (s.chunks.length === 1) bytes = s.chunks[0];
      else { bytes = new Uint8Array(s.size); let o = 0; for (const c of s.chunks) { bytes.set(c, o); o += c.length; } }
      s.chunks = null;
      await this.sink.write(`${this.dir}/${DIR}/${file}`, bytes);
      shards.push({ file, bytes: s.size });
    }
    let total = 0;
    for (const s of this.shards) total += s.size;
    const pack = { version: VERSION, dir: DIR, genes: this.n, bytes: total, shards };
    if (this.unit) pack.unit = this.unit;
    return pack;
  }
}

/**
 * The same packs without holding or spilling them: two passes over the same payloads in the same order.
 *   pass 1  plan(name, bytes) -> {s, o, b}   hashes the payload and lays out the shards (exactly as add() would)
 *   pass 2  await put(bytes)                 fills one shard in memory, written under its final name when full
 *   await finish()                           the manifest genePack block (null when empty)
 * Peak memory: one shard (~64 MB); scratch: none. For payloads that are cheap to make twice (expr/<key>/).
 */
export class TwoPassPackWriter {
  constructor(sink, dir, { shardMb = SHARD_MB, unit = null, log = () => {} } = {}) {
    this.sink = sink; this.dir = dir; this.unit = unit; this.log = log;
    this.limit = Math.max(1, Math.floor(shardMb * (1 << 20)));
    this.h = new Blake2b(8);
    this.sizes = [];           // bytes per shard
    this.shardOf = [];         // per payload: its shard
    this.lens = [];            // per payload: its length
    this.n = 0;
    this.k = 0;                // payloads put so far
    this.tag = null; this.cur = -1; this.buf = null; this.fill = 0; this.written = [];
  }
  plan(name, bytes) {
    if (this.tag) throw new Error('genepack: plan() after put()');
    const b = bytes.length;
    if (b === 0) throw new Error(`${name}: empty payload (a gene with no counts gets no pack entry)`);
    if (this.unit && b % this.unit) throw new Error(`${name}: ${b} bytes is not a multiple of ${this.unit}`);
    const last = this.sizes.length - 1;
    if (last < 0 || (this.sizes[last] > 0 && this.sizes[last] + b > this.limit)) this.sizes.push(0);
    const s = this.sizes.length - 1;
    const o = this.sizes[s];
    this.sizes[s] += b;
    const nb = new TextEncoder().encode(name);
    const head = new Uint8Array(4 + nb.length + 8);
    const dv = new DataView(head.buffer);
    dv.setUint32(0, nb.length, true);
    head.set(nb, 4);
    dv.setUint32(4 + nb.length, b % 4294967296, true);
    dv.setUint32(8 + nb.length, Math.floor(b / 4294967296), true);
    this.h.update(head);
    this.h.update(bytes);
    this.shardOf.push(s); this.lens.push(b);
    this.n++;
    return { s, o, b };
  }
  async put(bytes) {
    if (!this.tag) this.tag = this.n ? this.h.hexdigest() : '';
    const k = this.k++;
    if (k >= this.n) throw new Error(`genepack: put() #${k + 1} but only ${this.n} payloads were planned`);
    if (bytes.length !== this.lens[k]) throw new Error(`genepack: payload #${k + 1} is ${bytes.length} bytes in pass 2, ${this.lens[k]} in pass 1`);
    const s = this.shardOf[k];
    if (s !== this.cur) { await this._flush(); this.cur = s; this.buf = new Uint8Array(this.sizes[s]); this.fill = 0; }
    this.buf.set(bytes, this.fill);
    this.fill += bytes.length;
  }
  async _flush() {
    if (this.cur < 0) return;
    if (this.fill !== this.buf.length) throw new Error(`genepack: shard ${this.cur} got ${this.fill} of ${this.buf.length} bytes`);
    const file = `${this.tag}-${this.cur}.pack`;
    await this.sink.write(`${this.dir}/${DIR}/${file}`, this.buf);
    this.written.push({ file, bytes: this.buf.length });
    this.buf = null; this.cur = -1;
  }
  async finish() {
    if (!this.n) return null;
    if (!this.tag) this.tag = this.h.hexdigest();
    if (this.k !== this.n) throw new Error(`genepack: ${this.k} payloads put, ${this.n} planned`);
    await this._flush();
    let total = 0;
    for (const v of this.sizes) total += v;
    const pack = { version: VERSION, dir: DIR, genes: this.n, bytes: total, shards: this.written };
    if (this.unit) pack.unit = this.unit;
    return pack;
  }
}

/** genepack.with_index: listing entries with {s, o, b} of the packed genes (first entry of a repeated name). */
export function withIndex(listing, index) {
  const seen = new Set();
  return listing.map((e) => {
    if (index.has(e.n) && !seen.has(e.n)) { seen.add(e.n); return { ...e, ...index.get(e.n) }; }
    return e;
  });
}
