// The image worker pool for the pipeline (web/pipeline-worker.js): N web/worker.js helpers, each opening the
// image itself from the user's File objects, one channel per task (stats pass, then tiles), the protein grid's
// level-0 accumulators fed on the same pass (worker.js `grid`). Same scheme as runner.js runExport, without
// the manifest: src/pipeline/run.js assembles it after the other layers.
//
//   const r = await tilePool({ files, openOpts, plan, grid, sinkSpec, mainSink, nWorkers, stub, signal, onProgress, onPreview })
//     files     [{ file: File, name }] in the order openImage wants them
//     openOpts  { kind, folderName, rgbSplit, names, crop, flip }  (worker.js applies crop / flip after opening)
//     grid      { width, height, pixelSizeUm, gridUm } | null
//     sinkSpec  { kind: 'handle', handle } (workers write straight to the folder) | { kind: 'proxy' } (writes come
//               back here and go to mainSink) | { kind: 'discard' }
//   -> { results: ChannelResult[], gridResults: [] | null, counts: { written, skipped, bytes } }

function abortError() { return new DOMException('Cancelled', 'AbortError'); }

export async function tilePool({ files, openOpts, plan, grid = null, sinkSpec, mainSink, nWorkers = 2, stub = false, signal,
  onProgress = () => {}, onPreview = () => {} }) {
  const nch = plan.nchannels;
  nWorkers = Math.max(1, Math.min(nch, nWorkers));
  const runId = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const url = new URL('./worker.js', import.meta.url);
  const results = new Array(nch), gridResults = grid ? new Array(nch) : null;
  const ch = Array.from({ length: nch }, () => ({ statsFrac: plan.needsStatsPass ? 0 : 1, tilesDone: 0, written: 0, skipped: 0, bytes: 0, done: false }));
  const workers = [], idle = [], queue = [], taskInfo = new Map();
  let nextTask = 1, outstanding = 0, doneChannels = 0, failed = null, cancelled = false;
  let finish, fail;
  const allDone = new Promise((res, rej) => { finish = res; fail = rej; });
  allDone.catch(() => {});
  const total = plan.tilesPerChannel * nch;
  // 16-bit and float images first measure each channel's brightness (the stats pass: the whole channel read and
  // decoded once, about as long as its tiles) before any tile of it is made. `measured` (channels, fractional) and
  // `overall` (stats 30 %, tiles 70 %, as runner.js) let the page show that pass instead of "0 / N tiles".
  const tick = setInterval(() => {
    const done = ch.reduce((a, x) => a + (x.done ? plan.tilesPerChannel : x.tilesDone), 0);
    if (!plan.needsStatsPass) { onProgress({ step: 'tiles', done, total }); return; }
    const measured = ch.reduce((a, x) => a + x.statsFrac, 0);
    onProgress({ step: 'tiles', done, total, measured, channels: nch, overall: 0.3 * (measured / nch) + 0.7 * (total ? done / total : 0) });
  }, 300);

  const pump = () => {
    while (idle.length && queue.length) {
      const w = idle.pop(), t = queue.shift();
      taskInfo.set(t.taskId, t);
      outstanding++;
      w.postMessage({ type: 'task', ...t });
    }
  };
  const onMessage = (w) => async (e) => {
    const m = e.data;
    switch (m.type) {
      case 'write':
        try { await mainSink.write(m.path, m.bytes); w.postMessage({ type: 'ack', id: m.id }); }
        catch (err) { w.postMessage({ type: 'ack', id: m.id, error: String(err?.message ?? err) }); }
        break;
      case 'preview': onPreview(m); break;
      case 'progress': {            // worker.js: a fraction of the task; only the stats pass needs it (tiles send counts)
        const t = taskInfo.get(m.taskId);
        if (t && t.kind === 'stats' && typeof m.frac === 'number' && isFinite(m.frac)) ch[t.c].statsFrac = Math.max(ch[t.c].statsFrac, Math.min(0.99, m.frac));
        break;
      }
      case 'counts': {
        const t = taskInfo.get(m.taskId); if (!t) break;
        Object.assign(ch[t.c], { written: m.written, skipped: m.skipped, bytes: m.bytes, tilesDone: m.written + m.skipped });
        break;
      }
      case 'done': {
        taskInfo.delete(m.taskId); outstanding--; idle.push(w);
        // a measured channel's tiles go ahead of the stats passes still waiting, so tiles start after the first
        // channel is measured, not after every channel is (same work in total, the output does not change)
        if (m.kind === 'stats') { ch[m.c].statsFrac = 1; queue.unshift({ taskId: nextTask++, kind: 'tiles', c: m.c, stats: m.result }); }
        else {
          results[m.c] = m.result;
          if (gridResults) gridResults[m.c] = m.grid;
          Object.assign(ch[m.c], { done: true, ...m.counts });
          if (++doneChannels === nch) finish();
        }
        pump();
        break;
      }
      case 'error':
        if (m.taskId != null) { taskInfo.delete(m.taskId); outstanding--; }
        if (m.aborted || cancelled || failed) break;
        failed = Object.assign(new Error(m.message), { name: m.name, channel: m.c });
        fail(failed);
        break;
    }
  };
  const onAbort = () => { cancelled = true; fail(abortError()); };
  signal?.addEventListener('abort', onAbort);
  try {
    const ready = [];
    for (let i = 0; i < nWorkers; i++) {
      const w = new Worker(url, { type: 'module', name: 'tiler-' + i });
      w.onmessage = onMessage(w);
      w.onerror = (e) => { if (!failed && !cancelled) { failed = new Error('A helper stopped unexpectedly: ' + (e.message || 'unknown error')); fail(failed); } };
      workers.push(w);
      ready.push(new Promise((res, rej) => {
        const h = (e) => {
          if (e.data.type === 'ready') { w.removeEventListener('message', h); res(); }
          else if (e.data.type === 'error' && e.data.taskId == null) { w.removeEventListener('message', h); rej(new Error(e.data.message)); }
        };
        w.addEventListener('message', h);
      }));
      w.postMessage({ type: 'init', workerId: i, runId, stub, files, plan, openOpts, sink: sinkSpec, grid });
    }
    await Promise.race([Promise.all(ready), allDone]);
    for (let c = 0; c < nch; c++) queue.push({ taskId: nextTask++, kind: plan.needsStatsPass ? 'stats' : 'tiles', c, stats: null });
    for (const w of workers) idle.push(w);
    pump();
    await allDone;
    const counts = ch.reduce((a, x) => ({ written: a.written + x.written, skipped: a.skipped + x.skipped, bytes: a.bytes + x.bytes }), { written: 0, skipped: 0, bytes: 0 });
    return { results, gridResults, counts };
  } finally {
    clearInterval(tick);
    signal?.removeEventListener('abort', onAbort);
    for (const w of workers) w.postMessage({ type: 'abort' });
    const t = performance.now();
    while (outstanding > 0 && performance.now() - t < (cancelled || failed ? 4000 : 200)) await new Promise((r) => setTimeout(r, 50));
    for (const w of workers) { try { w.postMessage({ type: 'close' }); } catch (_) {} }
    await new Promise((r) => setTimeout(r, 100));
    for (const w of workers) w.terminate();
    try {
      const { scratchCleanup } = await import('./src/sinks/scratch-opfs.js');
      for (let i = 0; i < nWorkers; i++) await scratchCleanup('tiler-scratch', `${runId}-w${i}`).catch(() => {});
    } catch (_) { /* no OPFS */ }
  }
}
