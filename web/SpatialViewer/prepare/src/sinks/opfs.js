// OPFS (origin private file system) helpers + sink. OPFS works in every modern browser, inside
// workers, and needs no permission prompt. Used (a) by automated tests, (b) as the staging place
// of the zip fallback. Files live in the browser's private storage, not in a user-visible folder.
import { FsAccessSink, listTree } from './fsaccess.js';

export async function opfsRoot() { return navigator.storage.getDirectory(); }

// Open (and optionally empty) a named folder at the top of OPFS.
export async function opfsDir(name, { reset = false } = {}) {
  const root = await opfsRoot();
  if (reset) { try { await root.removeEntry(name, { recursive: true }); } catch (e) { if (e.name !== 'NotFoundError') throw e; } }
  return root.getDirectoryHandle(name, { create: true });
}

export async function opfsRemove(name) {
  const root = await opfsRoot();
  try { await root.removeEntry(name, { recursive: true }); return true; }
  catch (e) { if (e.name === 'NotFoundError') return false; throw e; }
}

export class OpfsSink extends FsAccessSink {
  // handle: a directory handle inside OPFS (use opfsDir()). opts.sync: see FsAccessSink (workers only).
  constructor(handle, opts = {}) { super(handle, opts); }
  list() { return listTree(this.root); }
}

// Read a whole OPFS file (path 'a/b/c') as bytes. For tests.
export async function opfsReadFile(path) {
  let h = await opfsRoot();
  const parts = path.split('/'); const name = parts.pop();
  for (const p of parts) h = await h.getDirectoryHandle(p);
  return new Uint8Array(await (await (await h.getFileHandle(name)).getFile()).arrayBuffer());
}
