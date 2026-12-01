// Where temporary files go, and how much room they took.
//
//   meterScratch(inner)  same store, counting: every file's size (highest byte written), the live total, its peak
//   scratchRouter({ opfs, smallMax, opfsRoom, estimate })   the store the app hands to the pipeline (web/pipeline-worker.js):
//     - before the run (detection) and for a zip output: everything in `opfs` (the browser's own storage);
//     - useFolder(folderStore, { mode: 'auto' }) (the output is a folder, output.temp 'auto'): every file starts in
//       OPFS (the browser profile's disk: local, fast) while the browser's storage has room for it, keeping a margin
//       free (navigator.storage.estimate(), re-read at most once a second while OPFS grows); a file that would
//       go past that room, or whose OPFS write fails with QuotaExceededError / disk full, is MOVED: its bytes so far
//       are copied into the folder's hidden temporary folder (src/sinks/scratch-folder.js), the OPFS copy is
//       removed, and the write (and everything after it) goes on there. New files go straight to the folder while
//       OPFS has no room. So a full system disk / quota never stops a run while the output folder has space.
//     - useFolder(folderStore, { mode: 'folder' }) (output.temp 'folder'): big files in the folder's temporary
//       folder, except small spills (byteLength known and <= smallMax) and files read and rewritten in place
//       (create(name, bytes, { random: true }), e.g. the coefficients of a one-block progressive JPEG) when
//       opfsRoom(bytes) says they fit in OPFS.
//   r.stats() -> { peakBytes, writtenBytes, liveBytes, files, peakOpfs, peakFolder, where, mode, moved, movedBytes, io }
//     where: 'opfs' (no folder) | 'folder' (mode folder) | 'auto'; moved / movedBytes: files moved OPFS -> folder
//
// Both keep the scratch interface of src/sinks/scratch-opfs.js (create(name, byteLength) -> { write, read,
// close, remove, seal?, readSync? }).
//
// ioClock: wall time this thread spent waiting on temporary-file writes / reads (all stores), plus output writes
// counted by the callers' sinks (outMs / outBytes) and mark(label) for a timeline (tests/pipeline speed logs).

export const ioClock = { scratchWMs: 0, scratchRMs: 0, scratchWBytes: 0, scratchRBytes: 0, outMs: 0, outBytes: 0, onMark: null };
/** A point in the timeline (no-op unless a test set ioClock.onMark). */
export function mark(label) { if (ioClock.onMark) { try { ioClock.onMark(label); } catch (_) { /* tests only */ } } }
const now = () => performance.now();

const MOVE_BLOCK = 16 << 20;
const MARGIN_MIN = 1 << 30;           // keep at least 1 GiB of the browser's storage free (auto mode)
const MARGIN_FRAC = 0.1;              // ... or 10% of what was free when the run started, if more
const RECHECK_MS = 1000;

/** A write that failed because the browser's storage (quota) or its disk is full. */
export function isStorageFull(e) {
  if (!e) return false;
  if (e.name === 'QuotaExceededError') return true;
  return /quota|no space|not enough space|disk (is )?full/i.test(String(e.message || ''));
}

function newStats() {
  return { peakBytes: 0, writtenBytes: 0, live: 0, files: 0, created: 0, opfsLive: 0, folderLive: 0, peakOpfs: 0, peakFolder: 0, moved: 0, movedBytes: 0 };
}
const pub = (st, where, mode = null) => ({ peakBytes: st.peakBytes, writtenBytes: st.writtenBytes, liveBytes: st.live, files: st.files,
  created: st.created, peakOpfs: st.peakOpfs, peakFolder: st.peakFolder, where, mode, moved: st.moved, movedBytes: st.movedBytes,
  io: { writeMs: Math.round(ioClock.scratchWMs), readMs: Math.round(ioClock.scratchRMs), writeBytes: ioClock.scratchWBytes, readBytes: ioClock.scratchRBytes } });
function bump(st, which, d) {
  st.live += d; st[which] += d;
  if (st.live > st.peakBytes) st.peakBytes = st.live;
  const pk = which === 'opfsLive' ? 'peakOpfs' : 'peakFolder';
  if (st[which] > st[pk]) st[pk] = st[which];
}

/**
 * One temporary file: counts its size (highest byte written) in st, times its I/O, and (when `room` is given)
 * moves itself from OPFS to the folder store when OPFS has no room left or a write there fails as full.
 * room: { auto: true, roomFor(bytes) -> Promise<boolean>, folder() -> folder store } | null
 */
class RoutedFile {
  constructor(f, st, where, name, hint, room) {
    this.f = f; this.st = st; this.where = where; this.name = name; this.hint = hint; this.room = room;
    this.ext = 0; this.gone = false; this.sealed = false;
    this.q = Promise.resolve();
    if (typeof f.readSync === 'function') this.readSync = (o, n) => {
      if (typeof this.f.readSync !== 'function') throw new Error('scratch file: no synchronous reads after it moved');
      return this.f.readSync(o, n);
    };
  }
  get which() { return this.where === 'opfs' ? 'opfsLive' : 'folderLive'; }
  _run(fn) { const p = this.q.then(fn); this.q = p.catch(() => {}); return p; }
  _grow(n) { if (this.gone || n <= this.ext) return; const d = n - this.ext; this.ext = n; bump(this.st, this.which, d); }

  async _move() {
    const folder = this.room.folder();
    const nf = await folder.create(this.name, 0, this.hint);
    try {
      for (let o = 0; o < this.ext; o += MOVE_BLOCK) {
        const n = Math.min(MOVE_BLOCK, this.ext - o);
        let b = await this.f.read(o, n);
        if (b.length < n) { const z = new Uint8Array(n); z.set(b); b = z; }
        await nf.write(o, b);
      }
    } catch (e) { try { await nf.remove(); } catch (_) { /* */ } throw e; }
    const old = this.f;
    this.f = nf;
    try { await old.remove(); } catch (_) { /* the OPFS copy: cleaned up with the run's folder */ }
    const st = this.st;
    st.opfsLive -= this.ext; st.live -= this.ext;
    this.where = 'folder';
    bump(st, 'folderLive', this.ext);
    st.moved++; st.movedBytes += this.ext;
    if (this.sealed && nf.seal) await nf.seal();
  }

  write(offset, bytes) {
    return this._run(async () => {
      const t = now();
      this.sealed = false;
      const end = offset + bytes.length;
      if (this.room && this.where === 'opfs' && end > this.ext && !(await this.room.roomFor(end - this.ext))) await this._move();
      try {
        const fa = this.room && this.where === 'opfs' ? this.room.failAfter : null;      // tests: a full browser storage
        if (fa != null && end > this.ext && this.st.opfsLive + (end - this.ext) > fa) throw new DOMException('test: the browser storage is full', 'QuotaExceededError');
        await this.f.write(offset, bytes);
      }
      catch (e) {
        if (!(this.room && this.where === 'opfs' && isStorageFull(e))) throw e;
        await this._move();
        await this.f.write(offset, bytes);
      }
      this.st.writtenBytes += bytes.length;
      this._grow(end);
      ioClock.scratchWMs += now() - t; ioClock.scratchWBytes += bytes.length;
    });
  }
  read(offset, length) {
    return this._run(async () => {
      const t = now();
      const r = await this.f.read(offset, length);
      ioClock.scratchRMs += now() - t; ioClock.scratchRBytes += r.length;
      return r;
    });
  }
  close() { return this._run(() => this.f.close()); }
  seal() { return this._run(async () => { this.sealed = true; if (this.f.seal) await this.f.seal(); }); }
  remove() {
    return this._run(async () => {
      try { await this.f.remove(); } finally {
        if (!this.gone) { this.gone = true; this.st.live -= this.ext; this.st[this.which] -= this.ext; this.st.files--; }
      }
    });
  }
}

/** Count what a scratch store holds (Node runs and tests: peak temporary space per format). */
export function meterScratch(inner) {
  const st = newStats();
  return {
    async create(name, byteLength, hint) {
      const f = await inner.create(name, byteLength, hint);
      st.files++; st.created++;
      return new RoutedFile(f, st, 'opfs', name, hint, null);
    },
    stats: () => pub(st, 'store'),
    resetPeak() { st.peakBytes = st.live; st.peakOpfs = st.opfsLive; st.peakFolder = st.folderLive; st.writtenBytes = 0; st.moved = 0; st.movedBytes = 0; },
    inner,
  };
}

/**
 * opfs: the browser-storage store (opfsScratch). smallMax: spills of a known size up to this stay there (mode folder).
 * opfsRoom(bytes) -> Promise<boolean>: room for a file read and rewritten in place (mode folder; default:
 * navigator.storage.estimate() with a 1 GB margin). estimate() -> Promise<{ quota, usage }> (auto mode; default
 * navigator.storage.estimate()).
 */
export function scratchRouter({ opfs, smallMax = 32 << 20, opfsRoom = null, estimate = null } = {}) {
  let folder = null, mode = null, margin = 0, seq = 0;
  const st = newStats();
  const est = estimate || (() => navigator.storage.estimate());
  const room = opfsRoom || (async (bytes) => {
    try {
      const e = await est();
      return e.quota - e.usage > bytes + 1e9;
    } catch (_) { return false; }
  });
  // auto mode: OPFS may hold up to `limit` bytes of this router's files (re-read from estimate() as it grows)
  const R = { limit: 0, at: -Infinity, pending: null };
  const refresh = () => (R.pending ??= (async () => {
    try {
      const e = await est();
      R.limit = st.opfsLive + (e.quota - e.usage) - margin;      // usage counts our OPFS files as they are now
    } catch (_) { R.limit = -Infinity; }
    R.at = now();
  })().finally(() => { R.pending = null; }));
  const roomFor = async (bytes) => {
    if (st.opfsLive + bytes <= R.limit && now() - R.at < RECHECK_MS) return true;
    await refresh();
    return st.opfsLive + bytes <= R.limit;
  };
  const autoRoom = { auto: true, roomFor, folder: () => folder, failAfter: null };
  return {
    get where() { return folder ? (mode === 'auto' ? 'auto' : 'folder') : 'opfs'; },
    get folder() { return folder; },
    get mode() { return folder ? mode : null; },
    /**
     * From now on: store = a folder store (null: back to OPFS only). mode 'auto': OPFS first, the folder when
     * OPFS runs out of room (moving files over); 'folder': big files in the folder. margin (auto): bytes to keep
     * free in the browser's storage (default: 10% of what is free now, at least 1 GiB; a negative margin turns
     * the room check off, so only a failing write moves a file: tests). failOpfsAfter (tests): OPFS writes fail
     * with QuotaExceededError once this router's OPFS files would hold more than that many bytes.
     */
    async useFolder(store, { mode: m = 'folder', margin: mg = null, failOpfsAfter = null } = {}) {
      folder = store || null; mode = folder ? m : null;
      autoRoom.failAfter = failOpfsAfter;
      R.at = -Infinity;
      if (folder && mode === 'auto') {
        if (mg != null && mg < 0) { margin = -Infinity; return; }
        let free = 0;
        try { const e = await est(); free = Math.max(0, e.quota - e.usage); } catch (_) { /* no estimate: margin = min */ }
        margin = mg != null ? mg : Math.max(MARGIN_MIN, MARGIN_FRAC * free);
      }
    },
    async create(name, byteLength = 0, hint = {}) {
      let target = opfs, where = 'opfs', r = null;
      const oname = `${++seq}-${name}`;        // unique in this run's OPFS folder (a sync handle locks its file)
      if (folder && mode === 'auto') {
        r = autoRoom;
        if (!(await roomFor(byteLength > 0 ? byteLength : 0))) { target = folder; where = 'folder'; }
      } else if (folder) {
        const small = byteLength > 0 && byteLength <= smallMax;
        const keepOpfs = small || (hint && hint.random && byteLength > 0 && await room(byteLength));
        if (!keepOpfs) { target = folder; where = 'folder'; }
      }
      let f;
      if (where === 'opfs') {
        try { f = await opfs.create(oname, byteLength, hint); }
        catch (e) {
          if (!(r && isStorageFull(e))) throw e;          // the reservation itself did not fit: straight to the folder
          f = await folder.create(name, byteLength, hint); where = 'folder';
        }
      } else f = await folder.create(name, byteLength, hint);
      st.files++; st.created++;
      return new RoutedFile(f, st, where, name, hint, r);
    },
    stats() { return pub(st, folder ? (mode === 'auto' ? 'auto' : 'folder') : 'opfs', folder ? mode : null); },
    resetPeak() { st.peakBytes = st.live; st.peakOpfs = st.opfsLive; st.peakFolder = st.folderLive; st.writtenBytes = 0; st.moved = 0; st.movedBytes = 0; },
  };
}
