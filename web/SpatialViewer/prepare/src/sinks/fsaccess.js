// TileSink that writes into a FileSystemDirectoryHandle (a folder picked with showDirectoryPicker,
// or an OPFS folder). A FileSystemDirectoryHandle can be posted to a Worker, so every worker builds
// its own FsAccessSink on the same handle and writes its own tiles. No DOM use: runs in workers.
//
// Paths are relative to the handle ('tiles/0/3/1/2.png', 'manifest.json').
// Files are written with createWritable(), which stages the data in a swap file and only
// replaces the real file on close(): a tile either exists completely or not at all, so
// "file exists and is not empty" is a safe resume test.
// opts.sync = true (OPFS only, workers only): use createSyncAccessHandle, which is faster but
// not atomic (a killed tab can leave a short file). Never use it for user-picked folders.

export class FsAccessSink {
  constructor(rootHandle, opts = {}) {
    this.root = rootHandle;
    this.sync = !!opts.sync;
    // 'a/b/c' -> Promise<FileSystemDirectoryHandle>, one cache per mode: a lookup (create false) still
    // pending or failed for a folder must never be what a write (create true) into that folder waits on.
    this._dirs = new Map();   // create: true  (resolves once the folder exists)
    this._look = new Map();   // create: false (may reject with NotFoundError; failures are not kept)
  }

  _dir(parts, create) {
    const key = parts.join('/');
    if (!key) return Promise.resolve(this.root);
    const made = this._dirs.get(key);
    if (made) return made;                          // created (or being created): good for both modes
    const cache = create ? this._dirs : this._look;
    let p = cache.get(key);
    if (!p) {
      p = this._dir(parts.slice(0, -1), create).then(
        parent => parent.getDirectoryHandle(parts[parts.length - 1], { create }));
      // do not cache failures (a missing folder may be created later)
      p.catch(() => { if (cache.get(key) === p) cache.delete(key); });
      cache.set(key, p);
    }
    return p;
  }

  async has(path) {
    const parts = path.split('/'); const name = parts.pop();
    try {
      const dir = await this._dir(parts, false);
      const fh = await dir.getFileHandle(name);
      return (await fh.getFile()).size > 0;
    } catch (e) {
      if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) return false;
      throw e;
    }
  }

  async write(path, bytes) {
    const parts = path.split('/'); const name = parts.pop();
    const dir = await this._dir(parts, true);
    const fh = await dir.getFileHandle(name, { create: true });
    if (this.sync && typeof fh.createSyncAccessHandle === 'function') {
      const h = await fh.createSyncAccessHandle();
      try { h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); } finally { h.close(); }
      return;
    }
    const w = await fh.createWritable();
    try { await w.write(bytes); await w.close(); }
    catch (e) { try { await w.abort(); } catch (_) {} throw e; }
  }

  async read(path) {
    const parts = path.split('/'); const name = parts.pop();
    try {
      const dir = await this._dir(parts, false);
      const fh = await dir.getFileHandle(name);
      return new Uint8Array(await (await fh.getFile()).arrayBuffer());
    } catch (e) {
      if (e && e.name === 'NotFoundError') return null;
      throw e;
    }
  }

  // Remove one file if it is there -> true when it was. (A rebuild drops the old manifest.json first, as
  // SODA's prepare.py / export.py do since 2beb4d1: a run that fails part-way must not look finished.)
  async remove(path) {
    const parts = path.split('/'); const name = parts.pop();
    try {
      const dir = await this._dir(parts, false);
      await dir.removeEntry(name);
      return true;
    } catch (e) {
      if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) return false;
      throw e;
    }
  }

  async close() {}
}

// Every file under a directory handle -> Map(relative path -> size). Used by tests / summary.
export async function listTree(dirHandle, prefix = '', out = new Map()) {
  for await (const [name, h] of dirHandle.entries()) {
    if (h.kind === 'directory') await listTree(h, prefix + name + '/', out);
    else out.set(prefix + name, (await h.getFile()).size);
  }
  return out;
}
