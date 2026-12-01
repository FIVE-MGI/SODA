// HDF5 reader (vendored h5wasm = HDF5 1.14 compiled to wasm, NIST licence) with LAZY file access:
// the file is never copied into wasm memory. A tiny Emscripten filesystem ("LAZYFS") answers the
// HDF5 library's reads with ByteSource.readSync(offset, length), through a small block cache.
// readSync exists for a File inside a Web Worker (FileReaderSync), for Node files (tests), for
// OPFS sync handles and for bytes in memory: so in the browser, open .h5 files IN A WORKER.
//
//   const h = await openH5(src)                    // src: ByteSource with readSync
//   h.keys('/matrix') -> ['barcodes', 'data', ...]; h.kind(path) -> 'group'|'dataset'|null
//   h.attrs(path) -> { name: value }               // scalars unwrapped, strings decoded
//   h.info(path)  -> { shape, dtype, size, kind: 'int'|'float'|'string'|'compound'|..., filters, compound }
//   h.read(path, ranges?)        -> TypedArray | string[]   (ranges = [[start, stop], ...] per dim)
//   h.readCompound(path, ranges?, fields?) -> { field: TypedArray | string[] }   (struct of arrays)
//   h.readRaw(path, ranges?)     -> Uint8Array (packed elements as stored in memory type)
//   for await (const s of h.iterate(path, { step })) { s.start, s.stop, s.data }   (first-dim slices)
//   h.close()

let modP = null;
let mountSeq = 0;
/** Load h5wasm once per thread (4 MB module with embedded wasm, imported lazily). */
export function loadH5wasm() {
  modP ??= import('../vendor/h5wasm/hdf5_hl.js').then(async (m) => { await m.ready; return m; });
  return modP;
}

const DIR_MODE = 16895, FILE_MODE = 33279;

function makeLazyFS(FS) {
  const node_ops = {
    getattr(node) {
      return { dev: 1, ino: node.id, mode: node.mode, nlink: 1, uid: 0, gid: 0, rdev: 0, size: node.size,
        atime: new Date(node.atime), mtime: new Date(node.mtime), ctime: new Date(node.ctime), blksize: 4096, blocks: Math.ceil(node.size / 4096) };
    },
    setattr(node, attr) { for (const k of ['mode', 'atime', 'mtime', 'ctime']) if (attr[k] != null) node[k] = attr[k]; },
    lookup() { throw new FS.ErrnoError(44); },
    mknod() { throw new FS.ErrnoError(63); },
    rename() { throw new FS.ErrnoError(63); },
    unlink() { throw new FS.ErrnoError(63); },
    rmdir() { throw new FS.ErrnoError(63); },
    readdir(node) { return ['.', '..', ...Object.keys(node.contents)]; },
    symlink() { throw new FS.ErrnoError(63); },
  };
  const stream_ops = {
    read(stream, buffer, offset, length, position) {
      const c = stream.node.contents;
      if (position >= c.size) return 0;
      const n = Math.min(length, c.size - position);
      return c.readInto(buffer, offset, position, n);
    },
    write() { throw new FS.ErrnoError(29); },
    llseek(stream, offset, whence) {
      let pos = offset;
      if (whence === 1) pos += stream.position;
      else if (whence === 2 && FS.isFile(stream.node.mode)) pos += stream.node.size;
      if (pos < 0) throw new FS.ErrnoError(28);
      return pos;
    },
  };
  const createNode = (parent, name, mode, contents) => {
    const node = FS.createNode(parent, name, mode);
    node.mode = mode; node.node_ops = node_ops; node.stream_ops = stream_ops;
    node.atime = node.mtime = node.ctime = Date.now();
    if (mode === FILE_MODE) { node.size = contents.size; node.contents = contents; }
    else { node.size = 4096; node.contents = {}; }
    if (parent) parent.contents[name] = node;
    return node;
  };
  return {
    mount(mount) {
      const root = createNode(null, '/', DIR_MODE);
      for (const f of mount.opts.files) createNode(root, f.name, FILE_MODE, f.contents);
      return root;
    },
  };
}

/** Block-cached synchronous reader over a ByteSource. */
function cachedReader(src, blockSize, maxBlocks) {
  const cache = new Map();   // block index -> Uint8Array (Map keeps insertion order = LRU)
  const getBlock = (bi) => {
    let b = cache.get(bi);
    if (b) { cache.delete(bi); cache.set(bi, b); return b; }
    b = src.readSync(bi * blockSize, blockSize);
    cache.set(bi, b);
    if (cache.size > maxBlocks) cache.delete(cache.keys().next().value);
    return b;
  };
  const stats = { reads: 0, bytes: 0, direct: 0 };
  return {
    size: src.size,
    stats,
    readInto(buffer, offset, position, n) {
      stats.reads++; stats.bytes += n;
      if (n >= blockSize) {
        stats.direct++;
        const bytes = src.readSync(position, n);
        buffer.set(bytes, offset);
        return bytes.length;
      }
      let done = 0;
      while (done < n) {
        const pos = position + done;
        const bi = Math.floor(pos / blockSize);
        const blk = getBlock(bi);
        const inBlk = pos - bi * blockSize;
        const take = Math.min(n - done, blk.length - inBlk);
        if (take <= 0) break;
        buffer.set(blk.subarray(inBlk, inBlk + take), offset + done);
        done += take;
      }
      return done;
    },
  };
}

export class H5Error extends Error {}

/**
 * Open an HDF5 file lazily. opts: { blockSize = 1 MiB, cacheBlocks = 32 }.
 * Throws H5Error when src has no readSync (open it inside a Web Worker).
 */
export async function openH5(src, { blockSize = 1 << 20, cacheBlocks = 32 } = {}) {
  if (typeof src.readSync !== 'function') {
    throw new H5Error(`${src.name}: HDF5 needs synchronous reads; open it inside a Web Worker (File + FileReaderSync), or spill it to an OPFS scratch file with readSync`);
  }
  const m = await loadH5wasm();
  const FS = m.FS;
  const LAZYFS = (FS.__lazyfs ??= makeLazyFS(FS));
  const dir = `/lazy${++mountSeq}`;
  FS.mkdir(dir);
  const reader = cachedReader(src, blockSize, cacheBlocks);
  FS.mount(LAZYFS, { files: [{ name: 'f.h5', contents: reader }] }, dir);
  let f;
  try { f = new m.File(`${dir}/f.h5`, 'r'); }
  catch (e) { try { FS.unmount(dir); FS.rmdir(dir); } catch (_) {} throw new H5Error(`${src.name}: not a readable HDF5 file (${e.message || e})`); }
  if (!f.file_id || f.file_id < 0n) { try { FS.unmount(dir); FS.rmdir(dir); } catch (_) {} throw new H5Error(`${src.name}: not a readable HDF5 file`); }
  return new H5File(m, f, dir, src, reader);
}

const norm = (p) => (p.startsWith('/') ? p : '/' + p).replace(/\/+$/, '') || '/';

export class H5File {
  constructor(m, f, dir, src, reader) { this.m = m; this.f = f; this.dir = dir; this.src = src; this.reader = reader; this.name = src.name; }

  _get(path) {
    const o = this.f.get(norm(path));
    if (o == null) throw new H5Error(`${this.name}: no object ${path}`);
    return o;
  }
  _ds(path) {
    const o = this._get(path);
    if (!(o instanceof this.m.Dataset)) throw new H5Error(`${this.name}: ${path} is not a dataset`);
    return o;
  }

  has(path) { try { return this.f.get(norm(path)) != null; } catch (_) { return false; } }
  kind(path) {
    let o; try { o = this.f.get(norm(path)); } catch (_) { return null; }
    if (o == null) return null;
    if (o instanceof this.m.Dataset) return 'dataset';
    if (o instanceof this.m.Group) return 'group';
    if (o instanceof this.m.Datatype) return 'datatype';
    return 'link';
  }
  keys(path = '/') {
    const o = this._get(path);
    if (!(o instanceof this.m.Group)) throw new H5Error(`${this.name}: ${path} is not a group`);
    return o.keys();
  }
  /** Every object path below `path` (recursive). */
  paths(path = '/') { const o = this._get(path); return o.paths().map((p) => (norm(path) === '/' ? p : norm(path) + p)); }

  attrs(path = '/') {
    const o = this._get(path);
    const out = {};
    let names = [];
    try { names = this.m.Module.get_attribute_names(o.file_id, o.path); } catch (_) { return out; }
    for (const nm of names) {
      try {
        const a = o.attrs[nm];
        let v = a.value;
        const shape = a.shape;
        if (v != null && shape && shape.length === 0 && (ArrayBuffer.isView(v) || Array.isArray(v)) && v.length === 1) v = v[0];
        if (v instanceof Uint8Array && a.metadata?.type === this.m.Module.H5T_class_t.H5T_STRING?.value) v = new TextDecoder().decode(v);
        out[nm] = v;
      } catch (e) { out[nm] = undefined; }
    }
    return out;
  }

  info(path) {
    const d = this._ds(path);
    const md = d.metadata;
    const M = this.m.Module;
    const T = M.H5T_class_t;
    const cls = md.type;
    const kind = cls === T.H5T_INTEGER.value ? 'int' : cls === T.H5T_FLOAT.value ? 'float' : cls === T.H5T_STRING.value ? 'string'
      : cls === T.H5T_COMPOUND.value ? 'compound' : cls === T.H5T_ENUM.value ? 'enum' : cls === T.H5T_OPAQUE?.value ? 'opaque' : cls === T.H5T_ARRAY?.value ? 'array' : cls === T.H5T_VLEN?.value ? 'vlen' : 'other';
    const members = md.compound_type?.members?.map((mm) => ({ name: mm.name, offset: mm.offset, size: mm.size, dtype: dtypeStr(mm, T), kind: mm.type === T.H5T_STRING.value ? 'string' : mm.type === T.H5T_FLOAT.value ? 'float' : 'int' }));
    let filters = [];
    try { filters = d.filters; } catch (_) {}
    return { path: norm(path), shape: md.shape, dtype: dtypeStr(md, T), kind, size: md.size, vlen: !!md.vlen, chunks: md.chunks ?? null, filters, compound: members ?? null, length: md.shape?.reduce((a, b) => a * b, 1) ?? 0 };
  }

  read(path, ranges) {
    const d = this._ds(path);
    const md = d.metadata;
    if (md.type === this.m.Module.H5T_class_t.H5T_COMPOUND.value) return this.readCompound(path, ranges);
    if (!md.shape || md.shape.length === 0) return d.value;
    return ranges ? d.slice(ranges) : d.value;
  }

  readRaw(path, ranges) {
    const d = this._ds(path);
    const M = this.m.Module;
    const md = d.metadata;
    const shape = md.shape ?? [];
    const count = shape.map((s, i) => BigInt(Math.max(0, Math.min(ranges?.[i]?.[1] ?? s, s) - Math.max(ranges?.[i]?.[0] ?? 0, 0))));
    const offset = shape.map((s, i) => BigInt(Math.min(Math.max(ranges?.[i]?.[0] ?? 0, 0), s)));
    const strides = shape.map(() => 1n);
    const total = count.reduce((a, b) => a * b, 1n);
    const nbytes = md.size * Number(total);
    if (nbytes === 0) return new Uint8Array(0);
    const ptr = M._malloc(nbytes);
    if (!ptr) throw new H5Error(`${this.name}: out of wasm memory for ${nbytes} bytes (read smaller slices)`);
    try {
      M.get_dataset_data(d.file_id, d.path, shape.length ? count : null, shape.length ? offset : null, shape.length ? strides : null, BigInt(ptr));
      return M.HEAPU8.slice(ptr, ptr + nbytes);
    } finally {
      if (md.vlen) { try { M.reclaim_vlen_memory_count(d.file_id, d.path, '', BigInt(ptr), count); } catch (_) {} }
      M._free(ptr);
    }
  }

  /** Struct-of-arrays read of a compound dataset (numbers -> typed arrays, fixed strings -> string[]). */
  readCompound(path, ranges, fields) {
    const info = this.info(path);
    if (!info.compound) throw new H5Error(`${this.name}: ${path} is not a compound dataset`);
    const raw = this.readRaw(path, ranges);
    const rec = info.size;
    const n = Math.floor(raw.length / rec);
    const out = {};
    const dec = new TextDecoder();
    for (const mm of info.compound) {
      if (fields && !fields.includes(mm.name)) continue;
      if (mm.kind === 'string') {
        const arr = new Array(n);
        for (let i = 0; i < n; i++) {
          const s = i * rec + mm.offset;
          let e = s; const end = s + mm.size;
          while (e < end && raw[e] !== 0) e++;
          arr[i] = dec.decode(raw.subarray(s, e));
        }
        out[mm.name] = arr;
        continue;
      }
      const T = typedFromDtype(mm.dtype);
      if (!T) { out[mm.name] = null; continue; }
      const bytes = new Uint8Array(n * mm.size);
      const sz = mm.size;
      if (sz === 4) for (let i = 0, s = mm.offset, o = 0; i < n; i++, s += rec, o += 4) { bytes[o] = raw[s]; bytes[o + 1] = raw[s + 1]; bytes[o + 2] = raw[s + 2]; bytes[o + 3] = raw[s + 3]; }
      else if (sz === 1) for (let i = 0, s = mm.offset; i < n; i++, s += rec) bytes[i] = raw[s];
      else if (sz === 2) for (let i = 0, s = mm.offset, o = 0; i < n; i++, s += rec, o += 2) { bytes[o] = raw[s]; bytes[o + 1] = raw[s + 1]; }
      else for (let i = 0; i < n; i++) bytes.set(raw.subarray(i * rec + mm.offset, i * rec + mm.offset + sz), i * sz);
      out[mm.name] = new T(bytes.buffer);
    }
    return out;
  }

  /** First-dimension slices of about `step` rows (default: ~16 MB worth). */
  async *iterate(path, { step, start = 0, stop, fields } = {}) {
    const info = this.info(path);
    const n0 = info.shape[0];
    const rowBytes = info.size * (info.shape.slice(1).reduce((a, b) => a * b, 1) || 1);
    const st = step ?? Math.max(1, Math.floor((16 << 20) / rowBytes));
    const end = Math.min(stop ?? n0, n0);
    for (let s = start; s < end; s += st) {
      const e = Math.min(end, s + st);
      const ranges = [[s, e]];
      const data = info.compound ? this.readCompound(path, ranges, fields) : this.read(path, ranges);
      yield { start: s, stop: e, data };
    }
  }

  close() {
    try { this.f.close(); } catch (_) {}
    try { this.m.FS.unmount(this.dir); this.m.FS.rmdir(this.dir); } catch (_) {}
  }
}

function dtypeStr(md, T) {
  const e = md.littleEndian === false ? '>' : '<';
  if (md.type === T.H5T_INTEGER.value) return `${e}${md.signed ? 'i' : 'u'}${md.size}`;
  if (md.type === T.H5T_FLOAT.value) return `${e}f${md.size}`;
  if (md.type === T.H5T_STRING.value) return md.vlen ? 'vstr' : `S${md.size}`;
  if (md.type === T.H5T_COMPOUND.value) return 'compound';
  if (md.type === T.H5T_ENUM.value) return 'enum';
  return 'other';
}
function typedFromDtype(dt) {
  switch (dt) {
    case '<i1': return Int8Array; case '<u1': return Uint8Array;
    case '<i2': return Int16Array; case '<u2': return Uint16Array;
    case '<i4': return Int32Array; case '<u4': return Uint32Array;
    case '<i8': return BigInt64Array; case '<u8': return BigUint64Array;
    case '<f4': return Float32Array; case '<f8': return Float64Array;
    default: return null;
  }
}
