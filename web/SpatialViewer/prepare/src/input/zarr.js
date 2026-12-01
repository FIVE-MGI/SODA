// Minimal zarr v2 + v3 reader over the virtual Tree (a folder, a .zarr.zip, a zip inside a tar...).
// v2: .zgroup/.zarray/.zattrs, compressors blosc/zstd/zlib/gzip/lz4, filter vlen-utf8 (object
//     strings), dtypes b/i/u/f (any endianness), S/U fixed strings, order C or F, '.' or '/' keys.
// v3: zarr.json, codecs bytes / transpose / gzip / zstd / blosc / crc32c / sharding_indexed /
//     vlen-utf8 / vlen-bytes, chunk key encodings default and v2.
//
//   const z = await openZarr(tree, 'data/transcripts.zarr.zip')      // root = a folder path in the tree
//   z.version; z.attrs(path); z.children(path) -> { groups, arrays }; z.kind(path)
//   const a = await z.array('grids/0/0/location')
//   a.shape, a.chunks, a.dtype ('uint16' | 'float32' | 'string' | 'bool' ...), a.attrs, a.fill
//   await a.read()                      -> { data, shape }  (whole array; data TypedArray | string[])
//   await a.read([[y0, y1], [x0, x1]])  -> region (null range = full dimension)
//   await a.chunk([i, j])               -> { data, shape } one decoded chunk (null when missing)
import { blosc, zstd, lz4Numcodecs } from './codecs.js';
import { inflateZlib, gunzipSync, inflateAuto } from './inflate.js';
import { decodeText } from './bytes.js';

const dec = new TextDecoder();

export class ZarrError extends Error {}

// ---------- dtypes ----------
const V3_TYPES = {
  bool: [Uint8Array, 1], int8: [Int8Array, 1], uint8: [Uint8Array, 1], int16: [Int16Array, 2], uint16: [Uint16Array, 2],
  int32: [Int32Array, 4], uint32: [Uint32Array, 4], int64: [BigInt64Array, 8], uint64: [BigUint64Array, 8],
  float16: ['f16', 2], float32: [Float32Array, 4], float64: [Float64Array, 8],
};
function parseV2Dtype(dt) {
  if (Array.isArray(dt)) throw new ZarrError(`structured zarr dtypes are not supported (${JSON.stringify(dt)})`);
  const m = /^([<>|=]?)([biufcOSUVM])(\d*)$/.exec(dt);
  if (!m) throw new ZarrError(`unknown zarr dtype ${dt}`);
  const [, end, k, nStr] = m;
  const n = +nStr || 0;
  const big = end === '>';
  if (k === 'O') return { name: 'object', T: null, size: 0, big };
  if (k === 'S') return { name: 'bytes', T: null, size: n, big, fixed: 'S' };
  if (k === 'U') return { name: 'unicode', T: null, size: n * 4, big, fixed: 'U' };
  if (k === 'b') return { name: 'bool', T: Uint8Array, size: 1, big };
  const name = (k === 'i' ? 'int' : k === 'u' ? 'uint' : k === 'f' ? 'float' : 'x') + n * 8;
  const t = V3_TYPES[name];
  if (!t) throw new ZarrError(`unsupported zarr dtype ${dt}`);
  return { name, T: t[0], size: t[1], big };
}

function halfToFloat(u16) {
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) {
    const h = u16[i], s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
    out[i] = e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024);
  }
  return out;
}

function bytesToTyped(bytes, dt, count) {
  if (dt.fixed) {
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      const s = i * dt.size;
      if (dt.fixed === 'S') { let e = s; while (e < s + dt.size && bytes[e] !== 0) e++; out[i] = dec.decode(bytes.subarray(s, e)); }
      else {
        const dv = new DataView(bytes.buffer, bytes.byteOffset + s, dt.size);
        let str = '';
        for (let k = 0; k < dt.size; k += 4) { const cp = dv.getUint32(k, !dt.big); if (!cp) break; str += String.fromCodePoint(cp); }
        out[i] = str;
      }
    }
    return out;
  }
  const sz = dt.size;
  let b = bytes;
  if (b.byteOffset % sz !== 0 || b.length !== count * sz) b = bytes.slice(0, count * sz);
  if (dt.big && sz > 1) {
    b = b === bytes ? bytes.slice(0, count * sz) : b;
    for (let i = 0; i < b.length; i += sz) for (let j = 0; j < sz >> 1; j++) { const t = b[i + j]; b[i + j] = b[i + sz - 1 - j]; b[i + sz - 1 - j] = t; }
  }
  if (dt.T === 'f16') return halfToFloat(new Uint16Array(b.buffer, b.byteOffset, count));
  return new dt.T(b.buffer, b.byteOffset, count);
}

function vlenDecode(bytes, asBytes = false) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(0, true);
  const out = new Array(n);
  let p = 4;
  for (let i = 0; i < n; i++) {
    const len = dv.getUint32(p, true); p += 4;
    out[i] = asBytes ? bytes.slice(p, p + len) : dec.decode(bytes.subarray(p, p + len));
    p += len;
  }
  return out;
}

// ---------- byte codecs ----------
function decodeV2Compressor(c, bytes) {
  if (!c) return bytes;
  switch (c.id) {
    case 'blosc': return blosc(bytes);
    case 'zstd': return zstd(bytes);
    case 'zlib': return inflateZlib(bytes);
    case 'gzip': return gunzipSync(bytes);
    case 'lz4': return lz4Numcodecs(bytes);
    default: throw new ZarrError(`zarr compressor "${c.id}" is not supported`);
  }
}
function decodeV3BytesCodec(c, bytes) {
  switch (c.name) {
    case 'gzip': return inflateAuto(bytes);
    case 'zstd': return zstd(bytes);
    case 'blosc': return blosc(bytes);
    case 'crc32c': return bytes.subarray(0, bytes.length - 4);
    default: throw new ZarrError(`zarr v3 codec "${c.name}" is not supported`);
  }
}

// ---------- N-d helpers ----------
const prod = (a) => a.reduce((x, y) => x * y, 1);
function cStrides(shape) { const s = new Array(shape.length); let k = 1; for (let i = shape.length - 1; i >= 0; i--) { s[i] = k; k *= shape[i]; } return s; }

/** Transpose a flat array from F order (or a permutation) to C order of `shape`. perm[i] = source axis of output axis i. */
function permute(data, srcShape, perm) {
  const outShape = perm.map((p) => srcShape[p]);
  const n = prod(srcShape);
  const out = Array.isArray(data) ? new Array(n) : new data.constructor(n);
  const ss = cStrides(srcShape);
  const idx = new Array(outShape.length).fill(0);
  for (let o = 0; o < n; o++) {
    let s = 0;
    for (let i = 0; i < idx.length; i++) s += idx[i] * ss[perm[i]];
    out[o] = data[s];
    for (let i = idx.length - 1; i >= 0; i--) { if (++idx[i] < outShape[i]) break; idx[i] = 0; }
  }
  return out;
}

/** Copy the intersection of a chunk (at chunkOrigin, shape cshape) into out (region origin rStart, shape rShape). */
function copyInto(out, rStart, rShape, chunk, cOrigin, cShape) {
  const nd = rShape.length;
  const lo = new Array(nd), hi = new Array(nd);
  for (let d = 0; d < nd; d++) {
    lo[d] = Math.max(rStart[d], cOrigin[d]);
    hi[d] = Math.min(rStart[d] + rShape[d], cOrigin[d] + cShape[d]);
    if (hi[d] <= lo[d]) return;
  }
  const os = cStrides(rShape), cs = cStrides(cShape);
  const last = nd - 1;
  const run = hi[last] - lo[last];
  const idx = lo.slice();
  const isArr = Array.isArray(out);
  for (;;) {
    let oo = 0, co = 0;
    for (let d = 0; d < nd; d++) { oo += (idx[d] - rStart[d]) * os[d]; co += (idx[d] - cOrigin[d]) * cs[d]; }
    if (isArr || Array.isArray(chunk)) for (let k = 0; k < run; k++) out[oo + k] = chunk[co + k];
    else out.set(chunk.subarray(co, co + run), oo);
    let d = last - 1;
    for (; d >= 0; d--) { if (++idx[d] < hi[d]) break; idx[d] = lo[d]; }
    if (d < 0) break;
  }
}

// ---------- store ----------
function makeStore(tree, root) {
  const base = root ? root.replace(/\/+$/, '') + '/' : '';
  return {
    root: base,
    has: (key) => tree.has(base + key),
    async get(key) { if (!tree.has(base + key)) return null; return tree.bytes(base + key, { gunzip: false, maxBytes: 2 ** 31 - 1 }); },
    async source(key) { if (!tree.has(base + key)) return null; return tree.file(base + key); },
    children: (path) => tree.children(base + path),
  };
}

export async function openZarr(tree, root = '') {
  const store = makeStore(tree, root);
  let version = null;
  if (store.has('zarr.json')) version = 3;
  else if (store.has('.zgroup') || store.has('.zarray') || store.has('.zattrs')) version = 2;
  else throw new ZarrError(`${root || '(root)'}: no zarr.json / .zgroup / .zarray here`);
  const metaCache = new Map();
  const join = (p, k) => (p ? p.replace(/\/+$/, '') + '/' : '') + k;

  async function meta(path = '') {
    if (metaCache.has(path)) return metaCache.get(path);
    let m = null;
    if (version === 3) {
      const b = await store.get(join(path, 'zarr.json'));
      if (b) m = JSON.parse(decodeText(b));
    } else {
      const za = await store.get(join(path, '.zarray'));
      const zg = za ? null : await store.get(join(path, '.zgroup'));
      const at = await store.get(join(path, '.zattrs'));
      if (za) m = { node_type: 'array', ...JSON.parse(decodeText(za)) };
      else if (zg || at) m = { node_type: 'group', ...(zg ? JSON.parse(decodeText(zg)) : {}) };
      if (m) m.attributes = at ? JSON.parse(decodeText(at)) : {};
    }
    metaCache.set(path, m);
    return m;
  }

  async function kind(path = '') { const m = await meta(path); return m ? m.node_type : null; }
  async function attrs(path = '') { const m = await meta(path); return m?.attributes ?? {}; }
  async function children(path = '') {
    const { dirs } = store.children(path);
    const groups = [], arrays = [];
    for (const d of dirs) {
      const k = await kind(join(path, d));
      if (k === 'group') groups.push(d); else if (k === 'array') arrays.push(d);
    }
    return { groups, arrays };
  }

  async function array(path) {
    const m = await meta(path);
    if (!m || m.node_type !== 'array') throw new ZarrError(`${join(root, path)} is not a zarr array`);
    return version === 3 ? new ArrayV3(store, path, m) : new ArrayV2(store, path, m);
  }

  return { version, root, meta, kind, attrs, children, array };
}

class ArrayBase {
  async read(ranges) {
    const nd = this.shape.length;
    if (nd === 0) { const c = await this.chunk([]); return { data: c ? c.data : this._fillArray(1), shape: [] }; }
    const rStart = [], rShape = [];
    for (let d = 0; d < nd; d++) {
      const r = ranges?.[d];
      const s = Math.max(0, r?.[0] ?? 0), e = Math.min(this.shape[d], r?.[1] ?? this.shape[d]);
      rStart.push(s); rShape.push(Math.max(0, e - s));
    }
    const out = this._fillArray(prod(rShape));
    if (prod(rShape) === 0) return { data: out, shape: rShape };
    const c0 = rStart.map((s, d) => Math.floor(s / this.chunks[d]));
    const c1 = rStart.map((s, d) => Math.floor((s + rShape[d] - 1) / this.chunks[d]));
    const idx = c0.slice();
    for (;;) {
      const ch = await this.chunk(idx);
      if (ch) copyInto(out, rStart, rShape, ch.data, idx.map((i, d) => i * this.chunks[d]), ch.shape);
      let d = nd - 1;
      for (; d >= 0; d--) { if (++idx[d] <= c1[d]) break; idx[d] = c0[d]; }
      if (d < 0) break;
    }
    return { data: out, shape: rShape };
  }
  get chunkCounts() { return this.shape.map((s, d) => Math.ceil(s / this.chunks[d])); }
  _fillArray(n) {
    if (this.isString) return new Array(n).fill(this.fill ?? '');
    const T = this._T === 'f16' ? Float32Array : this._T;
    const a = new T(n);
    const f = this.fill;
    if (f != null && f !== 0 && f !== false) {
      if (T === BigInt64Array || T === BigUint64Array) a.fill(BigInt(f)); else a.fill(f === 'NaN' ? NaN : f === 'Infinity' ? Infinity : f === '-Infinity' ? -Infinity : Number(f));
    }
    return a;
  }
}

class ArrayV2 extends ArrayBase {
  constructor(store, path, m) {
    super();
    this.store = store; this.path = path; this.meta = m;
    this.shape = m.shape; this.chunks = m.chunks; this.attrs = m.attributes ?? {};
    this.dt = parseV2Dtype(m.dtype);
    this.filters = m.filters ?? [];
    this.isString = this.dt.name === 'object' || !!this.dt.fixed;
    if (this.dt.name === 'object' && !this.filters.some((f) => f.id === 'vlen-utf8' || f.id === 'vlen-bytes')) {
      throw new ZarrError(`${path}: object dtype without a vlen-utf8 filter is not supported`);
    }
    this.dtype = this.isString ? 'string' : this.dt.name;
    this._T = this.dt.T;
    this.fill = m.fill_value;
    this.sep = m.dimension_separator ?? '.';
    this.order = m.order ?? 'C';
  }
  _key(idx) { return (this.path ? this.path.replace(/\/+$/, '') + '/' : '') + (idx.length ? idx.join(this.sep) : '0'); }
  async chunk(idx) {
    let bytes = await this.store.get(this._key(idx));
    if (!bytes) return null;
    bytes = decodeV2Compressor(this.meta.compressor, bytes);
    let data = null;
    for (const f of [...this.filters].reverse()) {
      if (f.id === 'vlen-utf8') data = vlenDecode(bytes);
      else if (f.id === 'vlen-bytes') data = vlenDecode(bytes, true);
      else throw new ZarrError(`${this.path}: zarr filter "${f.id}" is not supported`);
    }
    const n = prod(this.chunks);
    if (!data) data = bytesToTyped(bytes, this.dt, n);
    if (this.order === 'F' && this.chunks.length > 1) {
      const rev = [...this.chunks].reverse();
      data = permute(data, rev, rev.map((_, i) => rev.length - 1 - i));
    }
    return { data, shape: this.chunks };
  }
}

class ArrayV3 extends ArrayBase {
  constructor(store, path, m) {
    super();
    this.store = store; this.path = path; this.meta = m;
    this.shape = m.shape;
    const grid = m.chunk_grid;
    if (grid?.name !== 'regular') throw new ZarrError(`${path}: chunk grid ${grid?.name} not supported`);
    this.attrs = m.attributes ?? {};
    const dtn = typeof m.data_type === 'string' ? m.data_type : m.data_type?.name;
    this.isString = dtn === 'string' || dtn === 'bytes' || dtn === 'variable_length_bytes';
    this.dtype = this.isString ? 'string' : dtn;
    if (!this.isString) {
      const t = V3_TYPES[dtn];
      if (!t) throw new ZarrError(`${path}: data type ${dtn} not supported`);
      this._T = t[0]; this._size = t[1];
    }
    this.fill = m.fill_value;
    const kenc = m.chunk_key_encoding ?? { name: 'default' };
    this.keyName = kenc.name;
    this.sep = kenc.configuration?.separator ?? (kenc.name === 'v2' ? '.' : '/');
    this.codecs = m.codecs;
    const shard = this.codecs.find((c) => c.name === 'sharding_indexed');
    this.shard = shard ? shard.configuration : null;
    this.outerChunks = grid.configuration.chunk_shape;
    // read() works on the INNER chunk grid when sharded
    this.chunks = this.shard ? this.shard.chunk_shape : this.outerChunks;
    this._shardIndex = new Map();
  }
  _key(idx) {
    const p = this.path ? this.path.replace(/\/+$/, '') + '/' : '';
    if (this.keyName === 'v2') return p + (idx.length ? idx.join(this.sep) : '0');
    return p + ['c', ...idx].join(this.sep);
  }
  _decode(codecs, bytes, shape) {
    // codecs listed encode-order: array->array*, array->bytes, bytes->bytes*
    let i = codecs.length - 1;
    for (; i >= 0; i--) {
      const c = codecs[i];
      if (['bytes', 'vlen-utf8', 'vlen-bytes', 'sharding_indexed', 'transpose'].includes(c.name)) break;
      bytes = decodeV3BytesCodec(c, bytes);
    }
    let data;
    const ab = codecs[i];
    // shape seen by the array->bytes codec = shape after the array->array codecs
    const transposes = codecs.slice(0, i).filter((c) => c.name === 'transpose');
    let innerShape = shape;
    for (const t of transposes) innerShape = t.configuration.order.map((o) => innerShape[o]);
    if (ab.name === 'bytes') {
      const big = ab.configuration?.endian === 'big';
      data = bytesToTyped(bytes, { T: this._T, size: this._size, big }, prod(innerShape));
    } else if (ab.name === 'vlen-utf8') data = vlenDecode(bytes);
    else if (ab.name === 'vlen-bytes') data = vlenDecode(bytes, true);
    else throw new ZarrError(`${this.path}: codec ${ab.name} in unexpected position`);
    for (let k = transposes.length - 1; k >= 0; k--) {
      const order = transposes[k].configuration.order;
      // data has shape innerShape = shape permuted by order; invert
      const inv = new Array(order.length); order.forEach((o, j) => { inv[o] = j; });
      data = permute(data, innerShape, inv);
      innerShape = inv.map((j) => innerShape[j]);
    }
    return data;
  }
  async _index(outerIdx) {
    const key = this._key(outerIdx);
    if (this._shardIndex.has(key)) return this._shardIndex.get(key);
    const src = await this.store.source(key);
    if (!src) { this._shardIndex.set(key, null); return null; }
    const per = this.outerChunks.map((s, d) => s / this.chunks[d]);
    const n = prod(per);
    const idxCodecs = this.shard.index_codecs ?? [{ name: 'bytes', configuration: { endian: 'little' } }, { name: 'crc32c' }];
    const extra = idxCodecs.some((c) => c.name === 'crc32c') ? 4 : 0;
    const len = n * 16 + extra;
    const atEnd = (this.shard.index_location ?? 'end') === 'end';
    const raw = await src.read(atEnd ? src.size - len : 0, len);
    const body = raw.subarray(0, n * 16);
    const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const entry = { src, per, off: new Float64Array(n), nb: new Float64Array(n) };
    for (let k = 0; k < n; k++) {
      const lo = dv.getUint32(k * 16, true), hi = dv.getUint32(k * 16 + 4, true);
      const nlo = dv.getUint32(k * 16 + 8, true), nhi = dv.getUint32(k * 16 + 12, true);
      if (lo === 0xffffffff && hi === 0xffffffff) { entry.off[k] = -1; continue; }
      entry.off[k] = hi * 4294967296 + lo; entry.nb[k] = nhi * 4294967296 + nlo;
    }
    this._shardIndex.set(key, entry);
    if (this._shardIndex.size > 64) this._shardIndex.delete(this._shardIndex.keys().next().value);
    return entry;
  }
  async chunk(idx) {
    if (!this.shard) {
      const bytes = await this.store.get(this._key(idx));
      if (!bytes) return null;
      return { data: this._decode(this.codecs, bytes, this.chunks), shape: this.chunks };
    }
    const per = this.outerChunks.map((s, d) => s / this.chunks[d]);
    const outer = idx.map((i, d) => Math.floor(i / per[d]));
    const ix = await this._index(outer);
    if (!ix) return null;
    const inner = idx.map((i, d) => i % per[d]);
    let k = 0; for (let d = 0; d < inner.length; d++) k = k * per[d] + inner[d];
    if (ix.off[k] < 0) return null;
    const bytes = await ix.src.read(ix.off[k], ix.nb[k]);
    return { data: this._decode(this.shard.codecs, bytes, this.chunks), shape: this.chunks };
  }
}
