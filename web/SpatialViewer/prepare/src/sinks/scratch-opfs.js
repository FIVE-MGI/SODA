// OPFS scratch store for openImage(inputs, { scratch }): images stored as ONE compressed block
// cannot be streamed, so the reader decodes them once, front to back, into a temporary file here
// and then reads rows from it like an uncompressed file.
//
//   const scratch = opfsScratch({ dir: 'tiler-scratch', prefix: 'run1-w0' });
//   const f = await scratch.create(name, byteLength);   // -> { write(offset, bytes), read(offset, length), close(), remove() }
//
// Inside a worker the fast createSyncAccessHandle is used (it takes an exclusive lock on the file,
// so only ONE ImageSource may use a given scratch file at a time: the app gives such a file one worker).
// On the main thread (no sync handles) it falls back to createWritable/getFile.
// Files are stored in <dir>/<prefix>/<name>; scratchCleanup(dir, prefix) deletes them.

const IN_WORKER = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;

function safe(s) { return String(s).replace(/[^A-Za-z0-9._-]/g, '_'); }

export function opfsScratch({ dir = 'tiler-scratch', prefix = 'run' } = {}) {
  let folderP = null;
  const folder = () => folderP ??= (async () => {
    const root = await navigator.storage.getDirectory();
    const d = await root.getDirectoryHandle(safe(dir), { create: true });
    return d.getDirectoryHandle(safe(prefix), { create: true });
  })();

  return {
    async create(name, byteLength) {
      const d = await folder();
      const fname = safe(name);
      const fh = await d.getFileHandle(fname, { create: true });
      let sync = null;
      if (IN_WORKER && typeof fh.createSyncAccessHandle === 'function') {
        sync = await fh.createSyncAccessHandle();
        sync.truncate(0);
        if (byteLength) sync.truncate(byteLength);   // reserve, so a full disk fails now, not mid-decode
      }
      let writer = null, closed = false;
      const file = {
        async write(offset, bytes) {
          if (sync) { sync.write(bytes, { at: offset }); return; }
          // main-thread fallback: keep one writable open, writes are normally sequential
          if (!writer) writer = await fh.createWritable({ keepExistingData: true });
          await writer.write({ type: 'write', position: offset, data: bytes });
        },
        async read(offset, length) {
          if (sync) {
            const out = new Uint8Array(length);
            const n = sync.read(out, { at: offset });
            return n === length ? out : out.subarray(0, n);
          }
          if (writer) { await writer.close(); writer = null; }   // make written data visible
          const file = await fh.getFile();
          return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
        },
        async close() {
          if (closed) return; closed = true;
          if (sync) { try { sync.flush(); } catch (_) {} sync.close(); sync = null; }
          if (writer) { await writer.close(); writer = null; }
        },
        async remove() {
          await this.close();
          try { await d.removeEntry(fname); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
        },
      };
      // Synchronous reads (needed by the HDF5 reader for a .h5 spilled out of a .tar.gz): only
      // where a sync access handle exists, i.e. inside a worker.
      if (sync) {
        file.readSync = (offset, length) => {
          const out = new Uint8Array(length);
          const n = sync.read(out, { at: offset });
          return n === length ? out : out.subarray(0, n);
        };
      }
      return file;
    },
  };
}

// Delete a run's scratch files (all of <dir> when prefix is omitted). Safe to call when nothing is there.
export async function scratchCleanup(dir = 'tiler-scratch', prefix = null) {
  try {
    const root = await navigator.storage.getDirectory();
    if (prefix == null) { await root.removeEntry(safe(dir), { recursive: true }); return; }
    const d = await root.getDirectoryHandle(safe(dir));
    await d.removeEntry(safe(prefix), { recursive: true });
  } catch (e) { if (e.name !== 'NotFoundError') throw e; }
}
