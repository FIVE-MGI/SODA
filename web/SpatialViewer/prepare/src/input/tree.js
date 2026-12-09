// Virtual file tree over whatever the user gave: a folder (File objects with relative paths, or a
// FileSystemDirectoryHandle), single files, .zip (random access via the central directory, zip64),
// .tar (random access via headers), .tar.gz/.tgz (one streaming pass; members spilled to scratch)
// and single .gz files (streamed through gunzip). Archives nest: a zip inside a folder, a zip inside
// a tar, a tar.gz inside a folder. See docs/contracts/input.md for the API.
import { blobSource, bytesSource, sliceSource, scratchSource, sourceStream, gunzip, gunzipFrom, streamToBytes, decodeText } from './bytes.js';
import { zipEntries, memberSource, memberStream } from './zip.js';
import { tarIndex, walkTarStream } from './tar.js';
import { globMatch, toPredicate } from './glob.js';

export class InputError extends Error {
  constructor(message, code = 'input') { super(message); this.name = 'InputError'; this.code = code; }
}

const RE_ZIP = /\.zip$/i;
const RE_TAR = /\.tar$/i;
const RE_TGZ = /\.(tar\.gz|tgz)$/i;
const RE_GZ = /\.gz$/i;
const STOP = Symbol('stop');

const normPath = (p) => String(p).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/{2,}/g, '/');
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_').slice(-80);

export function archiveKind(name) {
  if (RE_TGZ.test(name)) return 'tgz';
  if (RE_ZIP.test(name)) return 'zip';
  if (RE_TAR.test(name)) return 'tar';
  return null;
}

/**
 * Open what the user gave. items: File | Blob | FileList | FileSystemDirectoryHandle |
 * FileSystemFileHandle | ByteSource (with optional .path) | { path, file } | { path, source } | arrays of these.
 * opts: { scratch, wanted, expandTgz=false, keepSmall=1 MiB, keepSmallTotal=64 MiB,
 *         inflateInMemory=64 MiB, maxDepth=4, onProgress, signal, nocase=false }
 */
export async function openInputs(items, opts = {}) {
  const tree = new Tree(opts);
  const flat = [];
  const push = (x) => {
    if (x == null) return;
    if (Array.isArray(x) || (typeof FileList !== 'undefined' && x instanceof FileList)) { for (const y of x) push(y); return; }
    flat.push(x);
  };
  push(items);
  for (const it of flat) await tree._addItem(it);
  await tree._expandAll();
  return tree;
}

export class Tree {
  constructor(opts = {}) {
    this.opts = { keepSmall: 1 << 20, keepSmallTotal: 64 << 20, inflateInMemory: 64 << 20, maxDepth: 4, ...opts };
    this.nodes = new Map();        // path -> node
    this._keptBytes = 0;
    this._scratchFiles = [];
    this._scratchSeq = 0;
    this.warnings = [];
  }

  // ---------- building ----------
  _put(node) {
    if (this.nodes.has(node.path)) this.warnings.push(`duplicate path ${node.path}: the later one wins`);
    this.nodes.set(node.path, node);
    return node;
  }

  _fileNode(path, size, open, extra = {}) {
    const name = baseName(path);
    const ak = archiveKind(name);
    return this._put({ path, name, size, type: ak ?? 'file', random: true, open, src: null, depth: extra.depth ?? 0, container: extra.container ?? null, expanded: false, ...extra });
  }

  async _addItem(it) {
    if (typeof Blob !== 'undefined' && it instanceof Blob) {
      const p = normPath(it.webkitRelativePath || it.name || 'file');
      this._fileNode(p, it.size, async () => blobSource(it, baseName(p)));
      return;
    }
    if (it && it.kind === 'directory' && typeof it.entries === 'function') { await this._walkDirHandle(it, normPath(it.name) + '/'); return; }
    if (it && it.kind === 'file' && typeof it.getFile === 'function') {
      const f = await it.getFile();
      const p = normPath(it.name);
      this._fileNode(p, f.size, async () => blobSource(f, baseName(p)));
      return;
    }
    if (it && it.file && typeof Blob !== 'undefined' && it.file instanceof Blob) {
      const p = normPath(it.path ?? it.file.webkitRelativePath ?? it.file.name);
      this._fileNode(p, it.file.size, async () => blobSource(it.file, baseName(p)));
      return;
    }
    if (it && it.source && typeof it.source.read === 'function') {
      const p = normPath(it.path ?? it.source.name);
      this._fileNode(p, it.source.size, async () => it.source);
      return;
    }
    if (it && typeof it.read === 'function' && typeof it.size === 'number') {
      const p = normPath(it.path ?? it.name);
      this._fileNode(p, it.size, async () => it);
      return;
    }
    throw new InputError(`openInputs: unsupported input item ${Object.prototype.toString.call(it)}`);
  }

  async _walkDirHandle(dh, prefix) {
    const files = [];
    const walk = async (d, pre) => {
      for await (const [name, h] of d.entries()) {
        if (h.kind === 'file') files.push([pre + name, h]);
        else await walk(h, pre + name + '/');
      }
    };
    await walk(dh, prefix);
    for (let i = 0; i < files.length; i += 64) {
      const batch = files.slice(i, i + 64);
      const got = await Promise.all(batch.map(([, h]) => h.getFile()));
      batch.forEach(([p, ], k) => {
        const f = got[k];
        const path = normPath(p);
        this._fileNode(path, f.size, async () => blobSource(f, baseName(path)));
      });
    }
  }

  async _expandAll() {
    // expand zip / tar archives (cheap: directory reads); tgz only when asked
    let again = true;
    while (again) {
      again = false;
      for (const n of [...this.nodes.values()]) {
        if (n.expanded || n.expandFailed || n.depth >= this.opts.maxDepth) continue;
        if (n.type === 'zip' || n.type === 'tar') {
          if (!this._canRandom(n)) continue;
          try { await this._expandRandom(n); again = true; }
          catch (e) { n.expandFailed = String(e.message || e); this.warnings.push(`${n.path}: ${n.expandFailed}`); }
        } else if (n.type === 'tgz' && this.opts.expandTgz && n.depth < this.opts.maxDepth) {
          await this.expand(n.path, {});
          again = true;
        }
      }
    }
  }

  _canRandom(n) { return n.random; }

  async _source(n) {
    if (!n.src) n.src = await n.open();
    return n.src;
  }

  async _expandRandom(n) {
    const src = await this._source(n);
    n.expanded = true;
    if (n.type === 'zip') {
      const ents = await zipEntries(src);
      for (const e of ents) {
        if (e.dir || !e.path || e.path.startsWith('__MACOSX/')) continue;
        const p = n.path + '/' + normPath(e.path);
        const stored = e.method === 0 && !e.encrypted;
        this._fileNode(p, e.size, async () => memberSource(src, e), {
          random: stored, depth: n.depth + 1, container: n.path,
          zip: { src, entry: e },
        });
      }
    } else {
      const ents = await tarIndex(src);
      for (const e of ents) {
        if (e.type !== 'file' || !e.path) continue;
        const p = n.path + '/' + e.path;
        this._fileNode(p, e.size, async () => sliceSource(src, e.dataOffset, e.size, baseName(p)), { depth: n.depth + 1, container: n.path });
      }
    }
  }

  // ---------- tar.gz ----------
  /**
   * Run the one streaming pass over a .tar.gz: index every member; members matching `wanted`
   * are spilled to scratch (or kept in RAM without scratch if <= inflateInMemory); small members
   * (<= keepSmall) are kept in RAM. Nested zip/tar members that were kept are expanded.
   * opts: { wanted, onProgress({ compressed, total, bytes, entries, current }), signal }
   */
  async expand(path, { wanted, onProgress, signal } = {}) {
    const n = this.nodes.get(normPath(path));
    if (!n) throw new InputError(`no such input: ${path}`);
    if (n.type === 'zip' || n.type === 'tar') { if (!n.expanded) { await this._expandRandom(n); await this._expandAll(); } return this.list(n.path + '/**'); }
    if (n.type !== 'tgz') throw new InputError(`${path} is not an archive`);
    if (n.expanded) {
      // a second pass is only needed for wanted members that were not kept
      const pred = toPredicate(wanted, this.opts);
      const missing = this.list(n.path + '/**').filter((m) => !m.available && pred(m.path, m.size));
      if (!missing.length) return this.list(n.path + '/**');
    }
    const want = toPredicate(wanted ?? this.opts.wanted, this.opts);
    const total = n.size;
    let compressed = 0;
    // count compressed bytes before gunzip (reset if the JS fallback re-opens the archive)
    const rawCounted = async () => {
      compressed = 0;
      return (await this.stream(n.path, { signal })).pipeThrough(new TransformStream({ transform(c, ctl) { compressed += c.length; ctl.enqueue(c); } }));
    };
    const stream = gunzipFrom(rawCounted, { mode: this.opts.gzipMode ?? 'auto' });
    const prefix = n.path + '/';
    let count = 0;
    let lastReport = 0;
    await walkTarStream(stream, async (e) => {
      count++;
      if (e.type !== 'file' || !e.path) return null;
      const p = prefix + e.path;
      const existing = this.nodes.get(p);
      if (existing && existing.available) return null;
      const node = existing ?? this._fileNode(p, e.size, null, { random: false, depth: n.depth + 1, container: n.path, tgz: { offset: e.dataOffset }, available: false });
      const wantedHere = want(p.slice(prefix.length), e.size) || want(p, e.size);
      const small = e.size <= this.opts.keepSmall && this._keptBytes + e.size <= this.opts.keepSmallTotal;
      if (wantedHere && this.opts.scratch && !small) {
        const f = await this.opts.scratch.create(`${++this._scratchSeq}-${safeName(e.path)}`, e.size);
        this._scratchFiles.push(f);
        let off = 0;
        return {
          write: async (b) => { await f.write(off, b); off += b.length; },
          end: async () => {
            if (typeof f.seal === 'function') await f.seal();     // no more writes (a folder store can then read synchronously)
            const s = scratchSource(f, e.size, node.name);
            node.open = async () => s; node.random = true; node.available = true; node.spilled = true;
          },
          abort: async () => { try { await f.remove(); } catch (_) {} },
        };
      }
      if (small || (wantedHere && e.size <= this.opts.inflateInMemory)) {
        if (small) this._keptBytes += e.size;
        const buf = new Uint8Array(e.size);
        let off = 0;
        return {
          write: (b) => { buf.set(b, off); off += b.length; },
          end: () => { const s = bytesSource(buf, node.name); node.open = async () => s; node.random = true; node.available = true; },
        };
      }
      if (wantedHere) this.warnings.push(`${p}: ${e.size} bytes not kept (no scratch store given); stream() re-reads the archive`);
      return null;
    }, {
      signal,
      onProgress: (bytes) => {
        if (!onProgress) return;
        const now = Date.now();
        if (now - lastReport < 200) return;
        lastReport = now;
        onProgress({ compressed, total, bytes, entries: count });
      },
    });
    onProgress?.({ compressed: total, total, bytes: null, entries: count, done: true });
    n.expanded = true;
    await this._expandAll();
    return this.list(prefix + '**');
  }

  /** List the first members of a .tar.gz without spilling (for format detection). */
  async peek(path, { maxEntries = 500, maxBytes = 256 << 20 } = {}) {
    const n = this.nodes.get(normPath(path));
    if (!n || n.type !== 'tgz') throw new InputError(`${path} is not a .tar.gz`);
    const stream = await this.stream(n.path, { gunzip: true });
    const out = [];
    try {
      await walkTarStream(stream, (e) => {
        if (e.type === 'file') out.push({ path: n.path + '/' + e.path, name: baseName(e.path), size: e.size });
        if (out.length >= maxEntries || e.dataOffset > maxBytes) throw STOP;
        return null;
      });
    } catch (err) { if (err !== STOP) throw err; out.partial = true; }   // partial: stopped before the end
    return out;
  }

  // ---------- queries ----------
  _info(n) {
    return {
      path: n.path, name: n.name, size: n.size, type: n.type,
      random: !!n.random, available: n.available !== false, container: n.container,
      expanded: n.type === 'file' ? undefined : !!n.expanded,
      ...(n.expandFailed ? { failed: n.expandFailed } : {}),
    };
  }

  /** Files (and archives) whose path matches glob (all when omitted). Sorted by path. */
  list(glob, { nocase = this.opts.nocase } = {}) {
    const out = [];
    for (const n of this.nodes.values()) {
      if (glob == null || globMatch(glob, n.path, { nocase })) out.push(this._info(n));
    }
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return out;
  }

  /** First match of glob (shortest path, then alphabetical), or null. */
  find(glob, opts) {
    const l = this.list(glob, opts);
    if (!l.length) return null;
    l.sort((a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : 1));
    return l[0];
  }

  /**
   * Give files new paths: fn(path, info) -> new path (or the same). Archives and members of a .tar.gz keep theirs, and
   * a new path that is already taken is not used. Returns [[old, new], ...].
   */
  renamePaths(fn) {
    const done = [];
    const taken = new Set(this.nodes.keys());
    for (const n of [...this.nodes.values()]) {
      if (n.type !== 'file' || n.tgz) continue;
      const to = normPath(fn(n.path, this._info(n)) || n.path);
      if (to === n.path || taken.has(to)) continue;
      const from = n.path;
      this.nodes.delete(from);
      n.path = to; n.name = baseName(to);
      this.nodes.set(to, n); taken.add(to);
      done.push([from, to]);
    }
    return done;
  }

  has(path) { return this.nodes.has(normPath(path)); }
  info(path) { const n = this.nodes.get(normPath(path)); return n ? this._info(n) : null; }

  /** Immediate children of a directory path ('' = root): { dirs: string[], files: info[] }. */
  children(dir = '') {
    const d = normPath(dir);
    const pre = d ? d + '/' : '';
    const dirs = new Set(), files = [];
    for (const n of this.nodes.values()) {
      if (!n.path.startsWith(pre)) continue;
      const rest = n.path.slice(pre.length);
      const i = rest.indexOf('/');
      if (i < 0) files.push(this._info(n)); else dirs.add(rest.slice(0, i));
    }
    return { dirs: [...dirs].sort(), files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
  }

  /** Common top folder of all inputs ('' if none). */
  get root() {
    let r = null;
    for (const p of this.nodes.keys()) {
      const top = p.includes('/') ? p.slice(0, p.indexOf('/')) : '';
      if (r === null) r = top; else if (r !== top) return '';
    }
    return r ?? '';
  }

  _node(path) {
    const n = this.nodes.get(normPath(path));
    if (!n) throw new InputError(`no such input file: ${path}`, 'missing');
    return n;
  }

  /** Random-access ByteSource for a member. Deflated zip members are inflated (RAM or scratch). */
  async file(path) {
    const n = this._node(path);
    if (n.random && n.open) return this._source(n);
    if (n.zip) {
      const { src, entry } = n.zip;
      if (entry.size <= this.opts.inflateInMemory || !this.opts.scratch) {
        if (entry.size > this.opts.inflateInMemory) {
          throw new InputError(`${n.path}: compressed zip member of ${entry.size} bytes needs a scratch store for random access`, 'needs-scratch');
        }
        const bytes = await streamToBytes(await memberStream(src, entry), { maxBytes: entry.size + 1 });
        const s = bytesSource(bytes, n.name);
        n.src = s; n.open = async () => s; n.random = true;
        return s;
      }
      const s = await this._spill(n, await memberStream(src, entry), entry.size);
      return s;
    }
    if (n.tgz) {
      if (this.opts.scratch) {
        const s = await this._spill(n, await this.stream(n.path), n.size);
        return s;
      }
      throw new InputError(`${n.path} is inside a .tar.gz and was not kept; open the inputs with { scratch, wanted } so it is spilled during the pass`, 'not-kept');
    }
    throw new InputError(`${n.path}: no random access`);
  }

  async _spill(n, stream, size) {
    const f = await this.opts.scratch.create(`${++this._scratchSeq}-${safeName(n.path)}`, size);
    this._scratchFiles.push(f);
    let off = 0;
    const reader = stream.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      await f.write(off, value); off += value.length;
    }
    if (typeof f.seal === 'function') await f.seal();
    const s = scratchSource(f, off, n.name);
    n.src = s; n.open = async () => s; n.random = true; n.available = true; n.spilled = true;
    return s;
  }

  /**
   * ReadableStream<Uint8Array> of a member. { gunzip: true } decompresses names ending .gz
   * (.tar.gz/.tgz included). Members of a .tar.gz that were not kept are re-read from the archive.
   */
  async stream(path, { gunzip: gz = false, chunk, signal, gzipMode } = {}) {
    const n = this._node(path);
    const raw = async () => {
      if (n.random && n.open) return sourceStream(await this._source(n), { chunk, signal });
      if (n.zip) return memberStream(n.zip.src, n.zip.entry, { chunk, signal });
      if (n.tgz) return this._restreamTgzMember(n, signal);
      throw new InputError(`${n.path}: cannot be streamed`);
    };
    if (gz && (RE_GZ.test(n.name) || /\.tgz$/i.test(n.name))) return gunzipFrom(raw, { mode: gzipMode ?? this.opts.gzipMode ?? 'auto' });
    return raw();
  }

  async _restreamTgzMember(n, signal) {
    const arch = this.nodes.get(n.container);
    const archStream = await this.stream(arch.path, { signal, gunzip: true });
    const rel = n.path.slice(arch.path.length + 1);
    const ts = new TransformStream({}, { highWaterMark: 4 }, { highWaterMark: 4 });
    const writer = ts.writable.getWriter();
    (async () => {
      try {
        await walkTarStream(archStream, (e) => {
          if (e.path !== rel) return null;
          return {
            write: async (b) => { await writer.ready; await writer.write(b.slice()); },
            end: async () => { throw STOP; },
          };
        }, { signal });
        await writer.abort(new InputError(`${n.path}: not found in the archive on re-read`));
      } catch (err) {
        if (err === STOP) { try { await writer.close(); } catch (_) {} }
        else { try { await writer.abort(err); } catch (_) {} }
      }
    })();
    return ts.readable;
  }

  /** Whole member as bytes (gunzipped when the name ends .gz). maxBytes guards RAM. */
  async bytes(path, { gunzip: gz = true, maxBytes = 512 << 20 } = {}) {
    return streamToBytes(await this.stream(path, { gunzip: gz }), { maxBytes });
  }
  async text(path, opts) { return decodeText(await this.bytes(path, opts)); }
  async json(path, opts) { return JSON.parse(await this.text(path, opts)); }

  /** Join a directory path and a relative path ('..' allowed). */
  resolve(base, rel) {
    const parts = (base ? normPath(base).split('/') : []);
    for (const s of normPath(rel).split('/')) {
      if (s === '..') parts.pop(); else if (s && s !== '.') parts.push(s);
    }
    return parts.join('/');
  }
  dirname(p) { return dirName(normPath(p)); }
  basename(p) { return baseName(normPath(p)); }

  /** Remove scratch files this tree created. */
  async close() {
    for (const f of this._scratchFiles) { try { await f.remove(); } catch (_) {} }
    this._scratchFiles = [];
    for (const n of this.nodes.values()) { try { await n.src?.close?.(); } catch (_) {} }
  }
}

export { normPath };
