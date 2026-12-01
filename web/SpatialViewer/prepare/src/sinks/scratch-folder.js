// Scratch store in a hidden temporary folder of the OUTPUT folder the user picked, so the temporary space comes
// from the output's disk and not from the browser's own storage (OPFS lives in the browser profile, on the
// system disk). Same interface as src/sinks/scratch-opfs.js:
//
//   const s = folderScratch(outputDirHandle, { runId });      // files go to <output>/.tiler-tmp/<runId>/
//   const f = await s.create(name, byteLength);              // -> { write(offset, bytes), read(offset, length),
//                                                            //      seal(), close(), remove(), readSync? }
//   await s.cleanup();                                       // removes <output>/.tiler-tmp/<runId>/
//   await removeTempFolder(outputDirHandle)                  // removes <output>/.tiler-tmp/ (stale runs)
//
// A user-picked folder only has createWritable() (no sync access handles: those are OPFS only), and a
// writable stages its data in a swap file that replaces the real file on close(); reopening it with
// keepExistingData copies the whole file. So:
//   - every scratch file is split into segment files of `segBytes` (64 MB): a write after a read only reopens
//     (copies) the segment it touches, never the whole file;
//   - small sequential writes are gathered into 4 MB pieces before they reach the writable (fewer IPC calls);
//   - read() commits the touched segments' pending writes, then reads slices of their File (getFile()).
// readSync (HDF5 reads a .h5 spilled out of a .tar.gz synchronously) uses FileReaderSync on the segments'
// File objects, so it exists only inside a worker and only after seal() (= no more writes; close() too).
// Works from any worker: a FileSystemDirectoryHandle can be posted to one.

export const TEMP_DIR_NAME = '.tiler-tmp';
const SEG = 64 << 20;
const PIECE = 4 << 20;                // gathered write size
const BUFFER_CAP = 96 << 20;          // all gathering buffers of this thread together
const MAX_OPEN = 2;                   // open writables per scratch file (least recently used one closed first)
const HAS_FRS = typeof FileReaderSync !== 'undefined';
let buffered = 0;

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');

class FolderFile {
  constructor(dir, base, segBytes) {
    this.d = dir; this.base = base; this.segBytes = segBytes;
    this.segs = [];         // { i, fh, w, buf, bufOff, bufLen, file, used }
    this.size = 0; this.sealed = false; this.gone = false; this.tick = 0;
    this.q = Promise.resolve();
    if (HAS_FRS) this.readSync = (offset, length) => this._readSync(offset, length);
  }
  _seg(i) { return (this.segs[i] ??= { i, fh: null, w: null, buf: null, bufOff: 0, bufLen: 0, file: null, used: 0 }); }
  _name(i) { return `${this.base}.${String(i).padStart(4, '0')}.tmp`; }
  async _fh(s) { return (s.fh ??= await this.d.getFileHandle(this._name(s.i), { create: true })); }
  _run(fn) { const p = this.q.then(fn); this.q = p.catch(() => {}); return p; }

  async _writer(s) {
    s.used = ++this.tick;
    if (s.w) return s.w;
    const open = this.segs.filter((x) => x && x.w);
    if (open.length >= MAX_OPEN) {
      open.sort((a, b) => a.used - b.used);
      await this._commit(open[0]);
    }
    s.w = await (await this._fh(s)).createWritable({ keepExistingData: true });
    return s.w;
  }
  async _flush(s) {
    if (!s.buf) return;
    const { buf, bufOff, bufLen } = s;
    s.buf = null; buffered -= buf.length;
    if (bufLen) await (await this._writer(s)).write({ type: 'write', position: bufOff, data: buf.subarray(0, bufLen) });
  }
  async _commit(s) {
    await this._flush(s);
    if (s.w) { const w = s.w; s.w = null; await w.close(); }
  }
  async _writeSeg(s, pos, data) {
    s.file = null;
    if (s.buf && pos === s.bufOff + s.bufLen && s.bufLen + data.length <= s.buf.length) {
      s.buf.set(data, s.bufLen); s.bufLen += data.length; return;
    }
    await this._flush(s);
    if (data.length >= PIECE / 2 || buffered + PIECE > BUFFER_CAP) {
      await (await this._writer(s)).write({ type: 'write', position: pos, data });
      return;
    }
    s.buf = new Uint8Array(PIECE); buffered += PIECE;
    s.buf.set(data); s.bufOff = pos; s.bufLen = data.length;
  }
  write(offset, bytes) {
    return this._run(async () => {
      if (this.gone) throw new Error('scratch file was removed');
      this.sealed = false;
      const S = this.segBytes;
      let o = offset, p = 0;
      while (p < bytes.length) {
        const i = Math.floor(o / S), within = o - i * S, n = Math.min(bytes.length - p, S - within);
        await this._writeSeg(this._seg(i), within, bytes.subarray(p, p + n));
        o += n; p += n;
      }
      if (offset + bytes.length > this.size) this.size = offset + bytes.length;
    });
  }
  async _segFile(s) {
    if (s.w || s.buf) await this._commit(s);
    return (s.file ??= await (await this._fh(s)).getFile());
  }
  read(offset, length) {
    return this._run(async () => {
      if (this.gone) throw new Error('scratch file was removed');
      const end = Math.min(offset + length, this.size);
      if (end <= offset) return new Uint8Array(0);
      const S = this.segBytes, i0 = Math.floor(offset / S), i1 = Math.floor((end - 1) / S);
      if (i0 === i1) {
        const s = this.segs[i0];
        if (!s) return new Uint8Array(end - offset);
        const f = await this._segFile(s), a = offset - i0 * S;
        const got = new Uint8Array(await f.slice(a, a + (end - offset)).arrayBuffer());
        if (got.length === end - offset) return got;
        const out = new Uint8Array(end - offset); out.set(got); return out;      // a gap never written: zeros
      }
      const out = new Uint8Array(end - offset);
      for (let i = i0; i <= i1; i++) {
        const s = this.segs[i];
        const a = Math.max(offset, i * S), b = Math.min(end, (i + 1) * S);
        if (!s) continue;
        const f = await this._segFile(s);
        out.set(new Uint8Array(await f.slice(a - i * S, b - i * S).arrayBuffer()), a - offset);
      }
      return out;
    });
  }
  _readSync(offset, length) {
    if (!this.sealed) throw new Error('scratch file: readSync needs seal() first (no writes after it)');
    const end = Math.min(offset + length, this.size);
    if (end <= offset) return new Uint8Array(0);
    const S = this.segBytes, out = new Uint8Array(end - offset), frs = new FileReaderSync();
    for (let i = Math.floor(offset / S); i * S < end; i++) {
      const s = this.segs[i];
      if (!s || !s.file) continue;
      const a = Math.max(offset, i * S), b = Math.min(end, (i + 1) * S);
      out.set(new Uint8Array(frs.readAsArrayBuffer(s.file.slice(a - i * S, b - i * S))), a - offset);
    }
    return out;
  }
  /** No more writes: commit everything and keep each segment's File for read() / readSync(). */
  seal() {
    return this._run(async () => {
      if (this.gone) return;
      for (const s of this.segs) if (s) await this._segFile(s);
      this.sealed = true;
    });
  }
  close() { return this.seal(); }
  remove() {
    return this._run(async () => {
      if (this.gone) return;
      this.gone = true;
      for (const s of this.segs) {
        if (!s) continue;
        if (s.buf) { buffered -= s.buf.length; s.buf = null; }
        if (s.w) { try { await s.w.abort(); } catch (_) { /* gone */ } s.w = null; }
        s.file = null;
        try { await this.d.removeEntry(this._name(s.i)); } catch (e) { if (e && e.name !== 'NotFoundError') throw e; }
      }
      this.segs = [];
    });
  }
}

/**
 * root: the output folder's FileSystemDirectoryHandle (read-write). runId: this run's subfolder name.
 * segBytes: segment size (tests use small ones).
 */
export function folderScratch(root, { runId = 'run', dirName = TEMP_DIR_NAME, segBytes = SEG } = {}) {
  const tag = Math.random().toString(36).slice(2, 6);    // several workers may share one runId
  let seq = 0, dirP = null;
  const dir = () => (dirP ??= (async () => {
    const t = await root.getDirectoryHandle(dirName, { create: true });
    return t.getDirectoryHandle(safe(runId), { create: true });
  })());
  return {
    kind: 'folder', root, runId, dirName,
    async create(name, byteLength) {
      void byteLength;            // no reservation: a user folder's writable would write the zeros for real
      const d = await dir();
      return new FolderFile(d, `${tag}${++seq}-${safe(name).slice(0, 80)}`, segBytes);
    },
    /** Remove this run's temporary folder (and .tiler-tmp itself when nothing else is in it). */
    async cleanup() {
      dirP = null;
      try {
        const t = await root.getDirectoryHandle(dirName);
        try { await t.removeEntry(safe(runId), { recursive: true }); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
        let empty = true;
        for await (const _ of t.keys()) { empty = false; break; }       // eslint-disable-line no-unused-vars
        if (empty) await root.removeEntry(dirName, { recursive: true });
      } catch (e) { if (e.name !== 'NotFoundError') throw e; }
    },
  };
}

/** Remove <root>/.tiler-tmp/ and everything in it (left over by a closed tab or a crash). True if it was there. */
export async function removeTempFolder(root, dirName = TEMP_DIR_NAME) {
  try { await root.removeEntry(dirName, { recursive: true }); return true; }
  catch (e) { if (e && e.name === 'NotFoundError') return false; throw e; }
}
