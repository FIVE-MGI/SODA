// Orchestration: inspect inputs, plan, run the worker pool, write manifest.json last.
// No DOM use here (so the same code serves the page and the ?test=1 hook).
import { loadEngine, openFromFiles } from './engine.js';
import { FsAccessSink, listTree } from './src/sinks/fsaccess.js';
import { MemorySink } from './src/sinks/memory.js';
import { opfsDir } from './src/sinks/opfs.js';
import { ZipWriter, ZipSink, BufferedTarget } from './src/sinks/zip.js';
import { opfsScratch, scratchCleanup } from './src/sinks/scratch-opfs.js';

export { loadEngine };

const BPS = { uint8: 1, int8: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, float32: 4, float64: 8 };
export const bytesPerSample = (dtype) => BPS[dtype] ?? 2;

export function sanitizeId(name) {
  let s = String(name ?? '').replace(/\.(ome\.tiff?|tiff?|qptiff|btf)$/i, '').replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '').replace(/_+$/, '');
  return s || 'image';
}

// ---- numbers shown to the user ------------------------------------------------------------
// Pyramid level shapes as [[h, w], ...]. Uses plan.shapes when the planner gives them (any order).
export function levelShapes(plan, info) {
  const T = plan.tile ?? 1024;
  const sh = plan.levelShapes || plan.shapes;
  if (Array.isArray(sh) && sh.length) {
    const out = sh.map(s => Array.isArray(s) ? [s[0], s[1]] : [s.h ?? s.height, s.w ?? s.width]);
    if (out.every(s => s[0] > 0 && s[1] > 0)) return out;
  }
  const nl = Math.max(1, 1 + Math.ceil(Math.log2(Math.max(info.width, info.height) / T)));
  return Array.from({ length: nl }, (_, i) => {
    const f = 2 ** i; return [Math.ceil(info.height / f), Math.ceil(info.width / f)];
  });
}
export function tilesPerChannel(plan, info) {
  if (plan.tilesPerChannel > 0) return plan.tilesPerChannel;
  const T = plan.tile ?? 1024;
  return levelShapes(plan, info).reduce((a, [h, w]) => a + Math.ceil(h / T) * Math.ceil(w / T), 0);
}

export function memoryPerWorkerMB(info, tile = 1024) {
  const band = tile * info.width * bytesPerSample(info.dtype);
  return Math.round((band * 3 + 150e6) / 1048576);
}

export function defaultWorkers(info, tile = 1024, spill = false) {
  if (spill) return 1;
  const hc = navigator.hardwareConcurrency || 4;
  const dm = navigator.deviceMemory || 4;                 // GB, Chrome caps it at 8
  const byMem = Math.max(1, Math.floor((dm * 1024 * 0.6) / memoryPerWorkerMB(info, tile)));
  return Math.max(1, Math.min(info.nchannels, hc - 1, byMem, 8));
}

export function estimate(info, plan, { fmt = 'png', workers = 1, needsStats = true } = {}) {
  const tiles = tilesPerChannel(plan, info) * info.nchannels;
  const T = plan.tile ?? 1024;
  const bytes = tiles * T * T * (fmt === 'jpg' ? 0.08 : 0.3);
  const mpx = info.width * info.height * info.nchannels / 1e6;
  const seconds = mpx * (needsStats ? 1.3 : 1) / (15 * Math.max(1, workers));   // ~15 Mpx/s per worker, a guess
  return { tiles, bytes, seconds };
}

// ---- inspect -------------------------------------------------------------------------------
export function spillBytesOf(info) {
  const s = info.describe?.spill;
  if (!s) return 0;
  if (typeof s === 'number') return s;
  if (typeof s === 'object' && (s.bytes || s.byteLength || s.size)) return s.bytes || s.byteLength || s.size;
  return info.width * info.height * bytesPerSample(info.dtype) * info.nchannels;   // reader gave no number
}

export function infoOf(src) {
  const info = {
    kind: src.kind, width: src.width, height: src.height, nchannels: src.nchannels,
    names: src.names, dtype: src.dtype, isRgb: !!src.isRgb, pixelSizeUm: src.pixelSizeUm ?? null,
    describe: src.describe ? src.describe() : {},
  };
  info.spillBytes = spillBytesOf(info);
  return info;
}

export async function inspectInputs(engine, files) {
  const prefix = 'inspect-' + Math.random().toString(36).slice(2, 8);
  const src = await openFromFiles(engine, files, { scratch: navigator.storage?.getDirectory ? opfsScratch({ prefix }) : undefined });
  try {
    const info = infoOf(src);
    const plan = engine.planExport(src, { tile: 1024, fmt: 'png', id: 'preview', label: 'preview' });
    return { info, plan };
  } finally {
    try { await src.close(); } catch (_) {}
    scratchCleanup('tiler-scratch', prefix).catch(() => {});
  }
}

// ---- the run -------------------------------------------------------------------------------
function abortError() { return new DOMException('Cancelled', 'AbortError'); }

export class RunError extends Error {
  constructor(message, { channel = null, channelName = null, name = 'RunError' } = {}) {
    super(message); this.name = name; this.channel = channel; this.channelName = channelName;
  }
}

async function makeOutput(spec, id) {
  // returns { mainSink, workerSink, zip?, finish(), abort(), describe }
  switch (spec.kind) {
    case 'folder': {                       // spec.handle: folder the user picked; we write <id>/ inside it
      const out = await spec.handle.getDirectoryHandle(id, { create: true });
      return { mainSink: new FsAccessSink(out), workerSink: { kind: 'handle', handle: out }, out, kind: 'folder' };
    }
    case 'opfs': {                         // tests: OPFS folder <name>/<id>/
      const base = await opfsDir(spec.name || 'tiler-out', { reset: spec.reset !== false });
      const out = await base.getDirectoryHandle(id, { create: true });
      return { mainSink: new FsAccessSink(out), workerSink: { kind: 'handle', handle: out, sync: !!spec.sync },
               out, kind: 'opfs', opfsDir: (spec.name || 'tiler-out') + '/' + id };
    }
    case 'discard': {                      // tests only: workers drop tiles; manifest kept in memory
      const m = new MemorySink();
      return { mainSink: m, workerSink: { kind: 'discard' }, memory: m, kind: 'memory' };
    }
    case 'memory': {
      const m = new MemorySink();
      return { mainSink: m, workerSink: { kind: 'proxy' }, memory: m, kind: 'memory' };
    }
    case 'zip': {                          // spec.handle: FileSystemFileHandle from showSaveFilePicker, else OPFS staging
      let writable, opfsName = null;
      if (spec.handle) writable = await spec.handle.createWritable();
      else {
        const dir = await opfsDir('tiler-zip');
        opfsName = `${id}.zip`;
        try { await dir.removeEntry(opfsName); } catch (_) {}
        const fh = await dir.getFileHandle(opfsName, { create: true });
        writable = await fh.createWritable();
        var opfsHandle = fh;
      }
      const zw = new ZipWriter(new BufferedTarget(writable));
      return { mainSink: new ZipSink(zw, id + '/'), workerSink: { kind: 'proxy' }, zw, kind: 'zip',
               opfsName, opfsHandle: opfsHandle ?? null, savedViaPicker: !!spec.handle };
    }
  }
  throw new Error('Unknown output: ' + spec.kind);
}

/**
 * runExport({ engine, files: [{file, name}], opts, output, stub, onEvent, signal })
 *  opts: { id, label, fmt:'png'|'jpg', tile, pixelSizeUm, workers, rgbSplit, names }
 *  output: { kind:'folder'|'opfs'|'memory'|'zip', handle?, name?, sync? }
 * Resolves { manifest, plan, summary, previews: Map(c -> {bytes, ext}), output }.
 * Rejects with AbortError (cancelled) or RunError (which channel failed + plain message).
 */
export async function runExport({ engine, files, opts, output, stub = false, onEvent = () => {}, signal }) {
  const t0 = performance.now();
  const id = sanitizeId(opts.id);
  const fmt = opts.fmt === 'jpg' ? 'jpg' : 'png';
  const runId = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const emit = (e) => { try { onEvent(e); } catch (_) {} };
  if (signal?.aborted) throw abortError();

  // 1. open once on this thread to plan, then close
  emit({ type: 'phase', text: 'Reading the image details...' });
  const probe = await openFromFiles(engine, files, {
    rgbSplit: opts.rgbSplit, names: opts.names,
    scratch: navigator.storage?.getDirectory ? opfsScratch({ prefix: runId + '-main' }) : undefined });
  let plan, info;
  try {
    info = infoOf(probe);
    plan = engine.planExport(probe, {
      tile: opts.tile ?? 1024, fmt, id, label: opts.label || id,
      pixelSizeUm: opts.pixelSizeUm ?? undefined, colors: opts.colors,
    });
  } finally { try { await probe.close(); } catch (_) {} scratchCleanup('tiler-scratch', runId + '-main').catch(() => {}); }
  if (signal?.aborted) throw abortError();

  const nch = info.nchannels;
  const spill = info.spillBytes > 0;
  let nWorkers = opts.workers ?? defaultWorkers(info, plan.tile, spill);
  nWorkers = Math.max(1, Math.min(nch, nWorkers));
  if (spill) nWorkers = 1;     // one single-block file: decode it once, in one worker
  const tilesTotal = tilesPerChannel(plan, info);
  const chanBytes = info.width * info.height * bytesPerSample(info.dtype);

  // 2. output
  const out = await makeOutput(output, id);
  // SODA's prepare.py / export.py: a rebuild drops the old manifest.json first (written again last)
  if (out.mainSink.remove) await out.mainSink.remove('manifest.json');
  if (out.kind === 'zip' || out.kind === 'opfs' || spill) { try { await navigator.storage?.persist?.(); } catch (_) {} }

  // per-channel state
  const ch = Array.from({ length: nch }, (_, c) => ({
    c, name: info.names[c] ?? 'Channel ' + (c + 1), state: 'waiting',
    statsFrac: plan.needsStatsPass ? 0 : 1, tilesDone: 0, tilesTotal, written: 0, skipped: 0, bytes: 0, tileFrac: 0,
  }));
  const previews = new Map();
  const results = new Array(nch);
  const stats = new Array(nch).fill(null);
  const samples = [];       // [t, bytesProcessed] for MB/s
  let cancelled = false, failed = null, finishedAll = false;

  // 3. workers
  const workers = [];
  const url = new URL('./worker.js', import.meta.url);
  let nextTask = 1;
  const taskInfo = new Map();     // taskId -> {kind, c, worker}
  const queue = [];
  const idle = [];
  let outstanding = 0, tilesDoneChannels = 0;
  let finish, fail;
  const allDone = new Promise((res, rej) => { finish = res; fail = rej; });
  allDone.catch(() => {});

  const snapshot = () => {
    const now = performance.now();
    let overall = 0, tilesW = 0, skipped = 0, bytes = 0, processed = 0;
    for (const x of ch) {
      const tf = x.tilesTotal ? Math.min(1, x.tilesDone / x.tilesTotal) : 0;
      x.tileFrac = tf;
      x.frac = plan.needsStatsPass ? 0.3 * x.statsFrac + 0.7 * tf : tf;
      if (x.state === 'done') x.frac = 1;
      overall += x.frac; tilesW += x.written; skipped += x.skipped; bytes += x.bytes;
      processed += x.frac * chanBytes;
    }
    overall /= nch;
    const elapsed = (now - t0) / 1000;
    samples.push([now, processed]);
    while (samples.length > 2 && now - samples[0][0] > 6000) samples.shift();
    let mbps = 0;
    if (samples.length > 1) {
      const [ta, pa] = samples[0], [tb, pb] = samples[samples.length - 1];
      if (tb > ta) mbps = (pb - pa) / 1048576 / ((tb - ta) / 1000);
    }
    const eta = overall > 0.02 ? elapsed * (1 - overall) / overall : null;
    return { type: 'progress', channels: ch.map(x => ({ ...x })), overall, elapsed, eta, mbps,
             written: tilesW, skipped, bytes, workers: nWorkers };
  };
  const ticker = setInterval(() => emit(snapshot()), 250);

  const terminateAll = async (grace = 3000) => {
    for (const w of workers) w.postMessage({ type: 'abort' });
    const t = performance.now();
    while (outstanding > 0 && performance.now() - t < grace) await new Promise(r => setTimeout(r, 50));
    for (const w of workers) { try { w.postMessage({ type: 'close' }); } catch (_) {} }
    await new Promise(r => setTimeout(r, 100));
    for (const w of workers) w.terminate();
  };

  const pump = () => {
    while (idle.length && queue.length) {
      const w = idle.pop(), t = queue.shift();
      const x = ch[t.c];
      x.state = 'running';
      taskInfo.set(t.taskId, { ...t, worker: w });
      outstanding++;
      w.postMessage({ type: 'task', ...t });
    }
  };

  const onMessage = (w) => async (e) => {
    const m = e.data;
    switch (m.type) {
      case 'write': {
        try { await out.mainSink.write(m.path, m.bytes); w.postMessage({ type: 'ack', id: m.id }); }
        catch (err) {
          w.postMessage({ type: 'ack', id: m.id, error: String(err?.message ?? err) });
        }
        break;
      }
      case 'preview': previews.set(m.c, { bytes: m.bytes, ext: m.path.endsWith('.jpg') ? 'jpg' : 'png' }); break;
      case 'progress': {
        const t = taskInfo.get(m.taskId); if (!t || m.frac == null) break;
        if (t.kind === 'stats') ch[t.c].statsFrac = Math.max(ch[t.c].statsFrac, Math.min(1, m.frac));
        break;
      }
      case 'counts': {
        const t = taskInfo.get(m.taskId); if (!t) break;
        const x = ch[t.c];
        x.written = m.written; x.skipped = m.skipped; x.bytes = m.bytes; x.tilesDone = m.written + m.skipped;
        break;
      }
      case 'done': {
        const t = taskInfo.get(m.taskId); taskInfo.delete(m.taskId); outstanding--;
        idle.push(w);
        const x = ch[m.c];
        if (m.kind === 'stats') {
          stats[m.c] = m.result; x.statsFrac = 1; x.state = 'waiting';
          queue.push({ taskId: nextTask++, kind: 'tiles', c: m.c, stats: m.result });
        } else {
          results[m.c] = m.result; x.state = 'done';
          x.written = m.counts.written; x.skipped = m.counts.skipped; x.bytes = m.counts.bytes;
          x.tilesDone = x.tilesTotal;
          if (++tilesDoneChannels === nch) { finishedAll = true; finish(); }
        }
        if (!finishedAll) pump();
        break;
      }
      case 'error': {
        if (m.taskId != null) { taskInfo.delete(m.taskId); outstanding--; }
        if (m.aborted || cancelled || failed) break;
        const x = m.c != null ? ch[m.c] : null;
        if (x) x.state = 'error';
        failed = new RunError(m.message, { channel: m.c, channelName: x?.name ?? null, name: m.name });
        fail(failed);
        break;
      }
    }
  };

  const onAbort = () => { cancelled = true; fail(abortError()); };
  signal?.addEventListener('abort', onAbort);

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return; cleaned = true;
    clearInterval(ticker);
    signal?.removeEventListener('abort', onAbort);
    await terminateAll(cancelled || failed ? 4000 : 500);
    for (let i = 0; i < nWorkers; i++) await scratchCleanup('tiler-scratch', `${runId}-w${i}`).catch(() => {});
  };

  try {
    emit({ type: 'phase', text: plan.needsStatsPass ? 'Measuring brightness...' : 'Making tiles...' });
    const ready = [];
    for (let i = 0; i < nWorkers; i++) {
      const w = new Worker(url, { type: 'module', name: 'tiler-' + i });
      w.onmessage = onMessage(w);
      w.onerror = (e) => { if (!failed && !cancelled) { failed = new RunError('A helper stopped unexpectedly: ' + (e.message || 'unknown error')); fail(failed); } };
      workers.push(w);
      ready.push(new Promise((res, rej) => {
        const h = (e) => {
          if (e.data.type === 'ready') { w.removeEventListener('message', h); res(); }
          else if (e.data.type === 'error' && e.data.taskId == null) { w.removeEventListener('message', h); rej(new RunError(e.data.message)); }
        };
        w.addEventListener('message', h);
      }));
      w.postMessage({
        type: 'init', workerId: i, runId, stub, files, plan,
        openOpts: { rgbSplit: opts.rgbSplit, names: opts.names }, sink: out.workerSink,
      });
    }
    await Promise.race([Promise.all(ready), allDone]);
    for (let c = 0; c < nch; c++) {
      queue.push({ taskId: nextTask++, kind: plan.needsStatsPass ? 'stats' : 'tiles', c, stats: null });
    }
    for (const w of workers) idle.push(w);
    pump();
    // a phase label that follows the work
    const phaseTimer = setInterval(() => {
      const anyStats = ch.some(x => x.statsFrac < 1);
      emit({ type: 'phase', text: anyStats && plan.needsStatsPass && ch.every(x => x.tilesDone === 0)
        ? 'Measuring brightness...' : 'Making tiles...' });
    }, 1000);
    try { await allDone; } finally { clearInterval(phaseTimer); }

    // 4. manifest last
    emit({ type: 'phase', text: 'Writing the final file...' });
    const seconds = (performance.now() - t0) / 1000;
    const manifest = engine.assembleManifest(plan, results, {
      id, label: opts.label || id, pixelSizeUm: opts.pixelSizeUm ?? plan.pixelSizeUm ?? null,
      fmt, tile: plan.tile, elapsedSec: seconds, generator: 'browser-tiler',
    });
    await out.mainSink.write('manifest.json', engine.manifestBytes ? engine.manifestBytes(manifest) : new TextEncoder().encode(JSON.stringify(manifest, null, 1)));
    if (out.zw) await out.zw.finish();
    const final = snapshot();
    emit(final);
    const summary = {
      seconds, tiles: final.written + final.skipped, written: final.written, skipped: final.skipped,
      bytes: final.bytes, workers: nWorkers, channels: nch, id,
    };
    const result = { manifest, plan, info, summary, previews, id, output: { kind: out.kind } };
    if (out.kind === 'zip') {
      result.output.savedViaPicker = out.savedViaPicker;
      if (out.opfsHandle) { result.output.file = await out.opfsHandle.getFile(); result.output.fileName = out.opfsName; summary.zipBytes = result.output.file.size; }
    }
    if (out.kind === 'opfs') { result.output.opfsDir = out.opfsDir; result.output.files = await listTree(out.out); }
    if (out.kind === 'memory') { const f = new Map(out.memory.files); result.output.files = f; }
    await cleanup();
    return result;
  } catch (err) {
    const e = cancelled || err?.name === 'AbortError' ? abortError() : err;
    await cleanup();
    if (out.zw) { try { await out.zw.abort(); } catch (_) {} if (out.opfsName) { try { (await opfsDir('tiler-zip')).removeEntry(out.opfsName); } catch (_) {} } }
    throw e;
  }
}
