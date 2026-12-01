// Module worker: opens its own ImageSource from the File objects and runs one task at a time
// (or several, if the page sends several): 'stats' (pass 1) or 'tiles' (write one channel).
//
// Page -> worker:  init {workerId, runId, files, openOpts, sink, plan, stub, grid?}   grid: gridGeometry args (pipeline)
//                  task {taskId, kind: 'stats'|'tiles', c, stats}
//                  abort {taskId?}   ack {id, error?}   close
// Worker -> page:  ready | progress {taskId, frac, bytesRead} | counts {taskId, written, skipped, bytes}
//                  done {taskId, kind, c, result, counts} | error {taskId, c, name, message, aborted}
//                  write {id, path, bytes}   (only for sink.kind === 'proxy': page writes zip / memory)
//                  preview {c, path, bytes}  (copy of each channel's coarsest tile)
//                  closed
import { loadEngine, openFromFiles } from './engine.js';
import { FsAccessSink } from './src/sinks/fsaccess.js';
import { opfsScratch } from './src/sinks/scratch-opfs.js';

let engine = null, cfg = null, rawSink = null, src = null, srcPromise = null;
const aborts = new Map();      // taskId -> AbortController
const acks = new Map();        // write id -> {resolve, reject}
let ackSeq = 0;

const PREVIEW_RE = /^tiles\/(\d+)\/0\/0\/0\.(png|jpg)$/;

function post(msg, transfer) { self.postMessage(msg, transfer || []); }

function proxySink() {
  return {
    has: async () => false,
    write(path, bytes) {
      const id = ++ackSeq;
      const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
      const out = whole ? bytes : bytes.slice();   // never detach a buffer the encoder still uses
      return new Promise((resolve, reject) => {
        acks.set(id, { resolve, reject });
        post({ type: 'write', id, path, bytes: out }, [out.buffer]);
      });
    },
  };
}

function makeSink(counts, taskId) {
  let last = 0;
  const flush = (force) => {
    const now = performance.now();
    if (force || now - last > 150) { last = now; post({ type: 'counts', taskId, ...counts }); }
  };
  return {
    flush,
    sink: {
      has: async (path) => {
        const r = await rawSink.has(path);
        if (r) { counts.skipped++; flush(false); }
        return r;
      },
      write: async (path, bytes) => {
        const m = PREVIEW_RE.exec(path);
        const copy = m ? bytes.slice() : null;
        const n = bytes.length;
        await rawSink.write(path, bytes);
        counts.written++; counts.bytes += n;
        if (copy) post({ type: 'preview', c: +m[1], path, bytes: copy }, [copy.buffer]);
        flush(false);
      },
      close: async () => {},
    },
  };
}

function normProgress(p) {
  if (typeof p === 'number') return { frac: p };
  if (!p) return {};
  let frac = p.fraction ?? p.frac ?? p.progress;
  if (frac == null) {
    const d = p.tilesDone ?? p.done ?? p.rows ?? p.row ?? p.y;
    const t = p.tilesTotal ?? p.total ?? p.totalRows ?? p.height;
    if (d != null && t) frac = d / t;
  }
  return { frac, bytesRead: p.bytesRead ?? p.bytes };
}

function ensureSource() {
  srcPromise ??= (async () => {
    const scratch = (navigator.storage && navigator.storage.getDirectory)
      ? opfsScratch({ dir: 'tiler-scratch', prefix: `${cfg.runId}-w${cfg.workerId}` }) : undefined;
    src = await openFromFiles(engine, cfg.files, { ...cfg.openOpts, scratch });
    return src;
  })();
  return srcPromise;
}

async function runTask(m) {
  const ac = new AbortController();
  aborts.set(m.taskId, ac);
  const counts = { written: 0, skipped: 0, bytes: 0 };
  const { sink, flush } = makeSink(counts, m.taskId);
  let lastP = 0;
  const onProgress = (p) => {
    const now = performance.now();
    if (now - lastP < 100) return;
    lastP = now;
    post({ type: 'progress', taskId: m.taskId, ...normProgress(p) });
  };
  try {
    const s = await ensureSource();
    if (ac.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    const o = { signal: ac.signal, onProgress };
    // the pipeline's protein grid (src/protein): level-0 rows of this channel, on the same pass as the tiles
    let acc = null;
    if (m.kind === 'tiles' && cfg.grid) {
      const { gridGeometry, GridChannelAccumulator } = await import('./src/protein/index.js');
      acc = new GridChannelAccumulator(gridGeometry(cfg.grid), cfg.plan.dtype);
      o.onLevel0Rows = (buf, y0, n, w) => acc.feed(buf, y0, n, w);
    }
    const result = m.kind === 'stats'
      ? await engine.channelStats(s, m.c, cfg.plan, o)
      : await engine.writeChannelTiles(s, m.c, cfg.plan, m.stats ?? null, sink, o);
    if (m.kind === 'tiles') { try { s.release?.(m.c); } catch (_) {} }
    flush(true);
    const grid = acc ? acc.result() : undefined;
    const transfer = [];
    if (grid) for (const v of [grid.sums, grid.satLo, grid.satHi, ...grid.profiles]) if (v && v.buffer && !transfer.includes(v.buffer)) transfer.push(v.buffer);
    post({ type: 'done', taskId: m.taskId, kind: m.kind, c: m.c, result, counts: { ...counts }, grid }, transfer);
  } catch (err) {
    post({
      type: 'error', taskId: m.taskId, c: m.c, kind: m.kind,
      aborted: ac.signal.aborted || err?.name === 'AbortError',
      name: err?.name || 'Error', message: String(err?.message ?? err),
    });
  } finally {
    aborts.delete(m.taskId);
  }
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'init': {
        cfg = m;
        engine = await loadEngine({ stub: m.stub });
        rawSink = m.sink.kind === 'handle'
          ? new FsAccessSink(m.sink.handle, { sync: !!m.sink.sync })
          : m.sink.kind === 'discard'            // tests only: encode everything, keep nothing (big-file memory runs)
            ? { has: async () => false, write: async () => {}, close: async () => {} }
            : proxySink();
        post({ type: 'ready' });
        break;
      }
      case 'task': runTask(m); break;
      case 'abort':
        if (m.taskId != null) aborts.get(m.taskId)?.abort();
        else for (const ac of aborts.values()) ac.abort();
        break;
      case 'ack': {
        const a = acks.get(m.id); acks.delete(m.id);
        if (a) m.error ? a.reject(new Error(m.error)) : a.resolve();
        break;
      }
      case 'close':
        try { if (src) await src.close(); } catch (_) {}
        src = null; srcPromise = null;
        post({ type: 'closed' });
        break;
    }
  } catch (err) {
    post({ type: 'error', taskId: null, c: null, aborted: false, name: err?.name || 'Error',
           message: 'The helper could not start: ' + String(err?.message ?? err) });
  }
};
