// The pipeline in a module worker (src/pipeline): detection and the whole run happen here, off the page's
// thread. HDF5 (h5wasm) needs synchronous reads, which only a worker has (FileReaderSync / OPFS sync handles).
// Images that can be opened again from plain files (one TIFF, a folder of TIFFs) are tiled by a pool of
// web/worker.js helpers (web/pool.js, nested workers); everything else is tiled here, one channel at a time.
//
// Page -> worker:
//   { type: 'detect', items: [{ path, file }], dirs: [FileSystemDirectoryHandle], kind?, overrides? }
//   { type: 'run', cand (a candidate object), options, output, created?, workers? }
//       output: { kind: 'folder', handle, collection? } | { kind: 'zip', handle? } | { kind: 'opfs', name }
//               | { kind: 'memory' } | { kind: 'hash' } | { kind: 'discard' }
//       output.temp: where the big temporary files go: 'auto' (default: output to a folder -> the browser's own storage
//               (OPFS, the profile's disk) while it has room, else / once it runs short a hidden .tiler-tmp/<run>/
//               folder inside the output folder (src/sinks/scratch.js); output to a zip -> OPFS only) | 'opfs'
//               | 'folder' (big files always in .tiler-tmp) | a FileSystemDirectoryHandle (= 'folder' there).
//               With kind 'opfs' (tests) that OPFS folder stands in for the picked folder.
//       output.tempMargin (tests): bytes to keep free in the browser's storage in 'auto' (< 0: no room check, only a
//               failing write moves a file). output.tempFailAfter (tests): OPFS temporary writes fail with QuotaExceededError
//               past that many bytes ('auto': the files move to the folder). output.hash (kind 'opfs', tests): result.hashes
//               = SHA-256 of every file.
//   { type: 'cancel' }   { type: 'reset' } (close the inputs, remove the temporary files)
// Worker -> page:
//   { type: 'detected', rep, facts, inputBytes, storage }   { type: 'log', text }   { type: 'progress', ... }
//   { type: 'preview', c, ext, bytes }   { type: 'done', manifest, summary, output }   { type: 'error', kind, name, message }
//   summary.scratch: { peakBytes, peakOpfs, peakFolder, writtenBytes, where ('opfs' | 'folder' | 'auto'), moved, movedBytes, io }
//   summary.io: { scratchWriteMs, scratchReadMs, outWriteMs, ... }   summary.timeline: [[seconds, label, scratchWMs,
//   scratchRMs, outMs]] (every log line and mark: per-step timing, tests/pipeline/temp_e2e.mjs --timing)
import { openInputs } from './src/input/index.js';
import { detect, canonicalizeTree, runPipeline, estimateSpace, updateCatalog, handleFolder, explainError } from './src/pipeline/index.js';
import { tileInProcess } from './src/pipeline/image.js';
import { planExport } from './src/pyramid/index.js';
import { opfsScratch, scratchCleanup } from './src/sinks/scratch-opfs.js';
import { folderScratch, removeTempFolder } from './src/sinks/scratch-folder.js';
import { scratchRouter, ioClock } from './src/sinks/scratch.js';
import { FsAccessSink, listTree } from './src/sinks/fsaccess.js';
import { MemorySink } from './src/sinks/memory.js';
import { opfsDir } from './src/sinks/opfs.js';
import { ZipWriter, ZipSink, BufferedTarget } from './src/sinks/zip.js';
import { tilePool } from './pool.js';

const post = (m, t) => self.postMessage(m, t || []);
let S = null;            // { items, fileByPath, tree, rep, runId, scratch (scratchRouter), treeDirty }
let ctl = null;
const PREVIEW_RE = /^tiles\/(\d+)\/0\/0\/0\.(png|jpg)$/;

async function walk(dir, prefix, out) {
  for await (const [name, h] of dir.entries()) {
    if (name.startsWith('.')) continue;
    if (h.kind === 'file') out.push({ path: prefix + name, file: await h.getFile() });
    else await walk(h, prefix + name + '/', out);
  }
}

async function storageInfo() {
  try { const e = await navigator.storage.estimate(); return { free: e.quota - e.usage, quota: e.quota, usage: e.usage }; } catch (_) { return null; }
}

/** Width / height / channels of the image a candidate tiles, when it is a file (tiff, akoya, visium, stereoseq). */
async function imageFacts(tree, cand) {
  const { openImage } = await import('./src/tiff/index.js');
  let paths = null, opts = { kind: 'tiff', rgbSplit: true };
  if (cand.kind === 'tiff') paths = [cand.args.src];
  else if (cand.kind === 'akoya') {
    paths = tree.children(cand.args.src).files.filter((f) => /\.tiff?$/i.test(f.name)).map((f) => f.path);
    opts = { kind: 'akoya', folderName: cand.args.src.split('/').pop(), rgbSplit: false };
  } else if ((cand.kind === 'visium' || cand.kind === 'stereoseq') && cand.args.image) paths = [cand.args.image];
  if (!paths || !paths.length) return null;
  const srcs = [];
  for (const p of paths) srcs.push(await tree.file(p));
  const img = await openImage(srcs, { ...opts, scratch: S.scratch });
  try {
    const d = img.describe ? img.describe() : {};
    return { width: img.width, height: img.height, nchannels: img.nchannels, names: img.names, dtype: img.dtype, isRgb: !!img.isRgb,
      pixelSizeUm: img.pixelSizeUm ?? null, compression: d.compression ?? null, spill: d.spill ? (d.spill.bytes || d.spill) : 0,
      warnings: d.warnings || [] };
  } finally { try { await img.close(); } catch (_) {} }
}

/** Close the inputs and remove this session's temporary files (after a run, on "Do another dataset", on a new detect). */
async function reset() {
  if (S && S.tree) { try { await S.tree.close(); } catch (_) {} }
  if (S) await scratchCleanup('tiler-scratch', S.runId).catch(() => {});
  S = null;
}

async function onDetect(m) {
  await reset();
  const items = [...(m.items || [])];
  for (const d of m.dirs || []) await walk(d, d.name + '/', items);
  const runId = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  // temporary files: the browser's storage until a run says where its output goes (onRun -> useFolder)
  const scratch = scratchRouter({ opfs: opfsScratch({ dir: 'tiler-scratch', prefix: runId }) });
  const tree = await openInputs(items.map((it) => ({ path: it.path, file: it.file })), { scratch });
  const fileByPath = new Map(items.map((it) => [it.path.replace(/\\/g, '/'), it.file]));
  S = { items, fileByPath, tree, runId, scratch, rep: null };
  const rep = await detect(tree, { kind: m.kind || null, overrides: m.overrides || {}, log: (t) => post({ type: 'log', text: t }) });
  S.rep = rep;
  // names read under their right spelling ('cells (1).csv.gz' as cells.csv.gz): the files keep up with the tree
  for (const [a, b] of rep.renamed || []) { const f = fileByPath.get(a); if (f) { fileByPath.delete(a); fileByPath.set(b, f); } }
  let facts = null;
  const first = rep.candidates.find((c) => c.status === 'complete') || rep.candidates[0];
  if (first) { try { facts = await imageFacts(tree, first); } catch (e) { facts = { error: String(e.message || e) }; } }
  const inputBytes = items.reduce((a, it) => a + it.file.size, 0);
  post({ type: 'detected', rep, facts, factsIndex: first ? rep.candidates.indexOf(first) : -1, inputBytes, nFiles: items.length, storage: await storageInfo() });
}

async function sha256Hex(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}
async function gunzipBytes(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** The output: { sink (the dataset folder), workerSink (for the pool), finish(), result() }. */
async function makeOutput(spec, id) {
  switch (spec.kind) {
    case 'folder': {
      const dir = await spec.handle.getDirectoryHandle(id, { create: true });
      return { sink: new FsAccessSink(dir), workerSink: { kind: 'handle', handle: dir }, async finish() {}, result: async () => ({ kind: 'folder' }) };
    }
    case 'opfs': {
      const base = await opfsDir(spec.name || 'pipeline-out', { reset: spec.reset !== false });
      const dir = await base.getDirectoryHandle(id, { create: true });
      return { sink: new FsAccessSink(dir), workerSink: { kind: 'handle', handle: dir }, async finish() {},
        result: async () => {
          const files = await listTree(dir);
          const r = { kind: 'opfs', opfsDir: `${spec.name || 'pipeline-out'}/${id}`, files: Object.fromEntries(files) };
          if (spec.hash) {           // tests: SHA-256 of every file (decompressed .gz), read back from the folder
            r.hashes = {};
            for (const p of [...files.keys()].sort()) {
              let h = dir; const parts = p.split('/');
              for (const d of parts.slice(0, -1)) h = await h.getDirectoryHandle(d);
              const b = new Uint8Array(await (await (await h.getFileHandle(parts[parts.length - 1])).getFile()).arrayBuffer());
              r.hashes[p] = await sha256Hex(p.endsWith('.gz') ? await gunzipBytes(b) : b);
            }
          }
          return r;
        } };
    }
    case 'zip': {
      let writable, fh = null;
      if (spec.handle) writable = await spec.handle.createWritable();
      else {
        const dir = await opfsDir('tiler-zip');
        try { await dir.removeEntry(`${id}.zip`); } catch (_) {}
        fh = await dir.getFileHandle(`${id}.zip`, { create: true });
        writable = await fh.createWritable();
      }
      const zw = new ZipWriter(new BufferedTarget(writable));
      return { sink: new ZipSink(zw, id + '/'), workerSink: { kind: 'proxy' }, zw,
        async finish() { await zw.finish(); },
        async abort() { try { await zw.abort(); } catch (_) {} },
        result: async () => (fh ? { kind: 'zip', file: await fh.getFile(), fileName: `${id}.zip` } : { kind: 'zip', savedViaPicker: true }) };
    }
    case 'hash': {          // tests: SHA-256 of every file (of the decompressed bytes for .gz), nothing kept
      const hashes = new Map(), pending = [];
      let bytes = 0;
      const sink = {
        async has() { return false; },
        async write(path, b) {
          bytes += b.length;
          const p = (async () => hashes.set(path, await sha256Hex(path.endsWith('.gz') ? await gunzipBytes(b) : b.slice())))();
          pending.push(p); await p;
        },
      };
      return { sink, workerSink: { kind: 'proxy' }, async finish() { await Promise.all(pending); },
        result: async () => ({ kind: 'hash', hashes: Object.fromEntries([...hashes].sort()), bytes }) };
    }
    case 'discard': {
      const ms = new MemorySink();
      const sink = { async has() { return false; }, async write(p, b) { if (p === 'manifest.json') ms.write(p, b); } };
      return { sink, workerSink: { kind: 'discard' }, async finish() {}, result: async () => ({ kind: 'discard' }) };
    }
    default: {
      const ms = new MemorySink();
      return { sink: ms, workerSink: { kind: 'proxy' }, async finish() {}, result: async () => ({ kind: 'memory', files: Object.fromEntries(ms.files) }) };
    }
  }
}

function poolWorkers(plan) {
  const hc = navigator.hardwareConcurrency || 4, dm = navigator.deviceMemory || 4;
  const perMB = (plan.tile * plan.width * 2 * 3 + 150e6) / 1048576;
  return Math.max(1, Math.min(plan.nchannels, hc - 1, Math.floor((dm * 1024 * 0.6) / perMB), 8));
}

/** The folder store for this run's temporary files and how it is used ({ store, mode: 'auto' | 'folder' }), or
 *  null (OPFS only: zip / memory outputs, temp 'opfs'). Removes temporary folders left over there. */
async function tempStore(spec) {
  const t = spec.temp ?? 'auto';
  let root = null, mode = 'folder';
  if (t && typeof t === 'object' && t.kind === 'directory') root = t;
  else if (t === 'folder' || t === 'auto') {
    if (spec.kind === 'folder') root = spec.handle;
    else if (spec.kind === 'opfs') root = await opfsDir(spec.name || 'pipeline-out');      // made (and emptied) by makeOutput first
    if (t === 'auto') mode = 'auto';
  }
  if (!root) return null;
  try { await removeTempFolder(root); } catch (_) { /* in use or not allowed: the run's own subfolder is still new */ }
  return { store: folderScratch(root, { runId: S.runId + '-' + Date.now().toString(36) }), mode };
}

async function onRun(m) {
  if (!S || !S.tree) throw new Error('nothing to run: choose the files first');
  ctl = new AbortController();
  const t0 = performance.now();
  const id = m.options.id;
  if (S.treeDirty) {         // an earlier run kept spilled members in a temporary folder that is gone now
    try { await S.tree.close(); } catch (_) {}
    S.tree = await openInputs(S.items.map((it) => ({ path: it.path, file: it.file })), { scratch: S.scratch });
    canonicalizeTree(S.tree);
    S.treeDirty = false;
  }
  const out = await makeOutput(m.output, id);
  let temp = null;
  try { temp = await tempStore(m.output); } catch (e) { if (out.abort) await out.abort(); throw e; }
  const folderTemp = temp ? temp.store : null;
  await S.scratch.useFolder(folderTemp, { mode: temp ? temp.mode : 'folder', margin: m.output.tempMargin ?? null, failOpfsAfter: m.output.tempFailAfter ?? null });
  S.scratch.resetPeak();
  if (temp && temp.mode === 'auto') post({ type: 'log', text: `[temp] temporary files in the browser's storage while it has room, else in ${folderTemp.dirName}/${folderTemp.runId}/ of the output folder` });
  else if (temp) post({ type: 'log', text: `[temp] temporary files in ${folderTemp.dirName}/${folderTemp.runId}/ of the output folder` });
  try { await runInto(m, t0, id, folderTemp, out); }
  finally {
    await S.scratch.useFolder(null);
    if (folderTemp) {
      S.treeDirty = true;
      try { await folderTemp.cleanup(); } catch (e) { post({ type: 'log', text: `[temp] could not remove the temporary folder: ${e.message || e}` }); }
    }
  }
}

async function runInto(m, t0, id, folderTemp, out) {
  const counts = { files: 0, bytes: 0, tiles: 0 };
  let manifestBytes = null;       // the manifest as written (its PyFloat values do not survive postMessage)
  const sink = {
    has: out.sink.has ? (p) => out.sink.has(p) : undefined,
    read: out.sink.read ? (p) => out.sink.read(p) : undefined,
    remove: out.sink.remove ? (p) => out.sink.remove(p) : undefined,
    async write(path, bytes) {
      const mm = PREVIEW_RE.exec(path);
      if (mm) { const copy = bytes.slice(); post({ type: 'preview', c: +mm[1], ext: mm[2], bytes: copy }, [copy.buffer]); }
      counts.files++; counts.bytes += bytes.length;
      if (path.startsWith('tiles/')) counts.tiles++;
      else if (path === 'manifest.json') manifestBytes = bytes.slice();
      const tw = performance.now();
      await out.sink.write(path, bytes);
      ioClock.outMs += performance.now() - tw; ioClock.outBytes += bytes.length;
    },
  };
  // timeline: every log line and mark with the I/O clock (per-step timing for tests / speed logs)
  const timeline = [];
  const io0 = { ...ioClock };
  const stamp = (label) => timeline.push([+((performance.now() - t0) / 1000).toFixed(3), label, Math.round(ioClock.scratchWMs - io0.scratchWMs),
    Math.round(ioClock.scratchRMs - io0.scratchRMs), Math.round(ioClock.outMs - io0.outMs)]);
  ioClock.onMark = (label) => stamp('mark ' + label);
  const log = (t) => { stamp(t); post({ type: 'log', text: t }); };
  // the image engine: the pool when the image is plain files the helpers can open again
  const tileImage = async (job, planOpts, s, opt) => {
    const re = job.image.reopen;
    const files = re ? re.paths.map((p) => S.fileByPath.get(p)) : null;
    const spill = (() => { try { const d = job.image.source.describe?.(); return !!(d && d.spill); } catch (_) { return false; } })();
    if (!re || spill || files.some((f) => !f) || m.inProcess) return tileInProcess(job.image.source, planOpts, s, opt);
    const plan = planExport(job.image.source, planOpts);
    const grid = opt.grid ? { width: plan.width, height: plan.height, pixelSizeUm: plan.pixelSizeUm, gridUm: opt.grid.gridUm } : null;
    const r = await tilePool({ files: re.paths.map((p, i) => ({ file: files[i], name: p.split('/').pop() })),
      openOpts: { ...re.opts, crop: re.crop || null, flip: re.flip || '', names: re.names || re.opts.names },
      plan, grid, sinkSpec: out.workerSink, mainSink: s, nWorkers: m.workers || poolWorkers(plan), signal: opt.signal,
      onProgress: opt.onProgress, onPreview: (p) => post({ type: 'preview', c: p.c, ext: p.path.endsWith('.jpg') ? 'jpg' : 'png', bytes: p.bytes }, [p.bytes.buffer]) });
    if (out.workerSink.kind !== 'proxy') { counts.files += r.counts.written; counts.bytes += r.counts.bytes; counts.tiles += r.counts.written; }
    counts.skipped = (counts.skipped || 0) + r.counts.skipped;
    const { gridGeometry } = await import('./src/protein/index.js');
    return { plan, results: r.results, grid: grid ? { geom: gridGeometry(grid), results: r.gridResults } : null, floatScales: r.results.map((x) => x.floatScale || null) };
  };
  try {
    const r = await runPipeline({ tree: S.tree, cand: m.cand, options: m.options, sink, scratch: S.scratch, created: m.created || null,
      signal: ctl.signal, tileImage, log,
      onProgress: (e) => { if (e.state === 'start') stamp('[step] ' + e.step); post({ type: 'progress', ...e, elapsed: (performance.now() - t0) / 1000 }); } });
    await out.finish();
    // datasets.json of the folder saved to (always, unless a test says not to); a problem with it is a warning, not a failed run
    let catalog = null, catalogWarning = null;
    if (m.output.kind === 'folder' && m.output.collection !== false) {
      try { catalog = await updateCatalog(handleFolder(m.output.handle), { log: (t) => post({ type: 'log', text: t }) }); }
      catch (e) {
        if (e && e.name === 'AbortError') throw e;
        catalogWarning = e && e.name === 'CatalogProblem' ? e.message : `datasets.json in that folder could not be updated (${e?.message || e}). Your dataset is saved.`;
        post({ type: 'log', text: `[catalog] ${catalogWarning}` });
      }
    }
    const output = await out.result();
    const manifest = manifestBytes ? JSON.parse(new TextDecoder().decode(manifestBytes)) : JSON.parse(JSON.stringify(r.manifest));
    post({ type: 'done', manifest, catalog, catalogWarning, output,
      summary: { seconds: (performance.now() - t0) / 1000, steps: r.steps, files: counts.files, bytes: counts.bytes, tiles: counts.tiles,
        skipped: counts.skipped || 0, id, scratch: S.scratch.stats(), timeline,
        io: { scratchWriteMs: Math.round(ioClock.scratchWMs - io0.scratchWMs), scratchReadMs: Math.round(ioClock.scratchRMs - io0.scratchRMs),
          scratchWriteBytes: ioClock.scratchWBytes - io0.scratchWBytes, scratchReadBytes: ioClock.scratchRBytes - io0.scratchRBytes,
          outWriteMs: Math.round(ioClock.outMs - io0.outMs), outWriteBytes: ioClock.outBytes - io0.outBytes } } });
  } catch (e) {
    if (out.abort) await out.abort();
    throw e;
  } finally {
    ctl = null;
    ioClock.onMark = null;
  }
}

function postError(err) {
  const x = explainError(err);     // kind: cancelled | refused (the reader's own message, shown as it is) | bug
  post({ type: 'error', kind: x.kind, name: x.name, message: x.kind === 'refused' ? String(err?.message ?? err) : x.message, stack: (x.detail ? x.detail + '\n' : '') + String(err?.stack || '') });
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'detect') await onDetect(m);
    else if (m.type === 'run') await onRun(m);
    else if (m.type === 'cancel') ctl?.abort(new DOMException('Cancelled', 'AbortError'));
    else if (m.type === 'reset') { await reset(); post({ type: 'reset-done' }); }
  } catch (err) { postError(err); }
};

// an error outside the message handler (a promise nobody waited for, a helper worker): the page hears of it and
// the run stops, instead of the page waiting forever
let failedOnce = false;
const failRun = (err) => {
  if (failedOnce) return;
  failedOnce = true;
  try { ctl?.abort(new DOMException('Stopped after an error', 'AbortError')); } catch (_) {}
  postError(err);
  setTimeout(() => { failedOnce = false; }, 1000);
};
self.addEventListener('unhandledrejection', (ev) => { ev.preventDefault(); if (ev.reason?.name === 'AbortError') return; failRun(ev.reason); });
self.addEventListener('error', (ev) => { ev.preventDefault(); failRun(ev.error || new Error(ev.message || 'error in the worker')); });
