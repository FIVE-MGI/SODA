// Pyramid / tile builder: the browser twin of SODA's build_image (pyramid.py) + export_static
// (export.py), image part only. Streams level 0 band by band through a cascade of 2x2 reductions
// and writes 8-bit tiles as each tile-row completes; no intermediate store, no read-back.
//
//   planExport(src, opts)                                   -> Plan (plain JSON)
//   channelStats(src, c, plan, {signal, onProgress})        -> ChannelStats   (pass 1; uint16/float only)
//   writeChannelTiles(src, c, plan, stats|null, sink, {signal, onProgress, concurrency, resume})
//                                                           -> ChannelResult
//   assembleManifest(plan, results, meta)                   -> export.py static manifest
//   buildStaticExport(src, sink, opts)                      -> manifest (all channels, sequential)

import { planExport, tilePath, JPEG_QUALITY, FLOAT_SAMPLE_SIDE } from './plan.js';
import { IntHistogram, FloatSample, channelEntryFromHistogram } from './stats.js';
import { runCascade, floatScale } from './cascade.js';
import { encodePngGray } from './png.js';
import { encodeJpegGray } from '../vendor/jpeg-encoder.js';

export { planExport, tilePath } from './plan.js';
export { colorFor, reduceFor, levelShapes, storageDtype } from './plan.js';
export { encodePngGray } from './png.js';
export { encodeJpegGray } from '../vendor/jpeg-encoder.js';

function progress(cb, o) {
  if (cb) {
    try { cb(o); } catch (_) { /* a broken progress callback must not kill the export */ }
  }
}

/**
 * Pass 1 for uint16 / float channels: runs the cascade down to the stats level without encoding
 * anything and returns what build_image derives from that level.
 * ChannelStats = { c, bits:[0,top], window:[lo,hi] (8-bit units, rounded to 0.01), dataMax,
 *                  floatScale: {factor, top} | null }
 */
export async function channelStats(src, c, plan, { signal, onProgress } = {}) {
  let fs = null;
  if (plan.needsFloatScale) {
    fs = await floatScale(src, c, plan, {
      signal, FloatSample, sampleSide: FLOAT_SAMPLE_SIDE,
      onBand: (d, n) => progress(onProgress, { c, phase: 'scale', level: 0, tilesDone: d, tilesTotal: n }),
    });
  }
  const hist = new IntHistogram(plan.dtype === 'uint8' ? 255 : 65535);
  const L = plan.statsLevel;
  const w = plan.levelShapes[L][1];
  await runCascade(src, c, plan, {
    maxLevel: L,
    scale: fs ? fs.factor : null,
    signal,
    onTileRow(level, buf, nrows) {
      if (level === L) hist.addRows(buf, nrows * w);
    },
    onBand: (d, n) => progress(onProgress, { c, phase: 'stats', level: 0, tilesDone: d, tilesTotal: n }),
  });
  const e = channelEntryFromHistogram(hist, plan.dtype, plan.isRgb);
  return { c, ...e, floatScale: fs };
}

/** tile_u8's 8-bit mapping for uint16: float32 (v - blo) * (255 / (bhi - blo)), clip, truncate. */
function u16Lut(bits) {
  const blo = bits[0];
  let bhi = bits[1];
  if (bhi <= blo) bhi = blo + 1;
  const lo32 = Math.fround(blo);
  const s32 = Math.fround(255.0 / (bhi - blo));
  const lut = new Uint8Array(65536);
  for (let v = 0; v < 65536; v++) {
    const f = Math.fround(Math.fround(v - lo32) * s32);
    lut[v] = f <= 0 ? 0 : f >= 255 ? 255 : Math.floor(f);
  }
  return lut;
}

const zeroTiles = new Map();
function zeroTile(fmt, T) {
  const k = `${fmt}:${T}`;
  if (!zeroTiles.has(k)) {
    const z = new Uint8Array(T * T);
    zeroTiles.set(k, fmt === 'jpg' ? encodeJpegGray(z, T, T, JPEG_QUALITY) : encodePngGray(z, T, T));
  }
  return zeroTiles.get(k);
}

/**
 * Copy the tile at column x0 (cw columns, nrows rows) out of a level tile-row into u8 (T x T,
 * zero padded), mapped to 8 bits. Returns true when every pixel is 0.
 */
function quantizeTile(buf, w, nrows, x0, cw, T, lut, u8) {
  if (cw < T || nrows < T) u8.fill(0);
  let any = 0;
  for (let r = 0; r < nrows; r++) {
    const so = r * w + x0, o = r * T;
    if (lut) {
      for (let x = 0; x < cw; x++) { const v = lut[buf[so + x]]; u8[o + x] = v; any |= v; }
    } else {
      for (let x = 0; x < cw; x++) { const v = buf[so + x]; u8[o + x] = v; any |= v; }
    }
  }
  return any === 0;
}

/**
 * Write every tile of channel c (all levels) to `sink`.
 * stats: ChannelStats from channelStats (required for uint16 / float; computed here when null).
 * For uint8 the stats are computed while writing (single pass).
 * ChannelResult = { index, name, color, bits, window, dataMax, tilesWritten, tilesSkipped,
 *                   tilesTotal, floatScale }
 */
export async function writeChannelTiles(src, c, plan, stats, sink, opts = {}) {
  const { signal, onProgress } = opts;
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const resume = opts.resume !== false && typeof sink.has === 'function';
  if (plan.needsStatsPass && !stats) stats = await channelStats(src, c, plan, { signal, onProgress });
  let fs = stats ? stats.floatScale : null;
  if (plan.needsFloatScale && !fs) {
    fs = await floatScale(src, c, plan, { signal, FloatSample, sampleSide: FLOAT_SAMPLE_SIDE });
  }
  const T = plan.tile;
  const fmt = plan.fmt;
  const bits = plan.dtype === 'uint8' ? [0, 255] : stats.bits;
  const lut = plan.dtype === 'uint8' ? null : u16Lut(bits);
  const L0 = plan.statsLevel;
  const hist = plan.dtype === 'uint8' && !(stats && stats.window) ? new IntHistogram(255) : null;
  const u8 = new Uint8Array(T * T);
  const tilesTotal = plan.tilesPerChannel;
  let tilesDone = 0, tilesWritten = 0, tilesSkipped = 0;

  const inflight = new Set();
  let failure = null;
  function track(p) {
    const q = p.then(() => { inflight.delete(q); }, (e) => { inflight.delete(q); if (!failure) failure = e; });
    inflight.add(q);
  }

  async function onTileRow(L, buf, nrows, ty) {
    // opts.onLevel0Rows(buf, y0, nrows, width): full-res rows in storage dtype, in order, once per
    // channel (also on resume). The protein grid / cells layers (src/protein) ride on this pass.
    if (L === 0 && opts.onLevel0Rows) {
      const r = opts.onLevel0Rows(buf, ty * T, nrows, plan.levels[0].width);
      if (r && typeof r.then === 'function') await r;
    }
    const lev = plan.levels[L];
    const w = lev.width;
    if (hist && L === L0) hist.addRows(buf, nrows * w);
    for (let tx = 0; tx < lev.nx; tx++) {
      if (failure) throw failure;
      if (signal && signal.aborted) return;
      const path = tilePath(plan, c, L, tx, ty);
      if (resume && await sink.has(path)) {
        tilesSkipped++; tilesDone++;
        progress(onProgress, { c, phase: 'tiles', level: L, tilesDone, tilesTotal });
        continue;
      }
      const x0 = tx * T;
      const cw = Math.min(T, w - x0);
      const zero = quantizeTile(buf, w, nrows, x0, cw, T, lut, u8);
      // encoders are synchronous; only the sink writes overlap (up to `concurrency` in flight)
      const bytes = zero ? zeroTile(fmt, T).slice()
        : fmt === 'jpg' ? encodeJpegGray(u8, T, T, JPEG_QUALITY) : encodePngGray(u8, T, T);
      track(Promise.resolve().then(() => sink.write(path, bytes)).then(() => {
        tilesWritten++; tilesDone++;
        progress(onProgress, { c, phase: 'tiles', level: L, tilesDone, tilesTotal });
      }));
      while (inflight.size >= concurrency) await Promise.race(inflight);
    }
  }

  try {
    await runCascade(src, c, plan, { scale: fs ? fs.factor : null, signal, onTileRow });
  } finally {
    // let in-flight writes settle before reporting (or rethrowing)
    while (inflight.size) await Promise.race(inflight);
  }
  if (failure) throw failure;
  if (signal && signal.aborted) {
    throw signal.reason ?? (typeof DOMException === 'function' ? new DOMException('Aborted', 'AbortError') : new Error('Aborted'));
  }
  if (typeof src.release === 'function') src.release(c);

  let entry;
  if (hist) entry = channelEntryFromHistogram(hist, plan.dtype, plan.isRgb);
  else entry = { bits: stats.bits, window: stats.window, dataMax: stats.dataMax };
  return {
    index: c, name: plan.names[c], color: plan.colors[c],
    bits: entry.bits, window: entry.window, dataMax: entry.dataMax,
    tilesWritten, tilesSkipped, tilesTotal,
    floatScale: fs,
  };
}

function isoLocalSeconds(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * export.py's static manifest for an image-only dataset (prepare.py tiff / akoya):
 * { id, label, kind, pixelSizeUm, created, expr: [], overlays: [], image: {...}, static: true, tileFormat }
 * meta: { created?, expr?, overlays? }   created: ISO local time, seconds (default now)
 *
 * TODO(extra layers): SODA's export_static also writes, for akoya / tiff, the protein grid layer
 * (protgrid.write_grid_layer: marker means per 16 um square, qc.json, umap/, cell types) and puts
 * its manifest entry LAST in `expr` (export.py: sm["expr"] = [... not grid ...] + [grid_layer]);
 * a lab's own cells (protcells) and overlays likewise. The user wants all of it produced by this
 * tool eventually. Hook: a later module computes those layers (e.g. a per-square accumulator fed
 * by the level-0 tile-rows of runCascade) and passes their manifest entries in meta.expr /
 * meta.overlays, in export.py's order (grid layer last). Not implemented yet, so a default
 * `export.py` run has one more expr layer than this manifest (compare with grid_um=0).
 */
export function assembleManifest(plan, results, meta = {}) {
  const byIndex = new Map(results.map((r) => [r.index, r]));
  const channels = [];
  for (let c = 0; c < plan.nchannels; c++) {
    const r = byIndex.get(c);
    if (!r) throw new Error(`assembleManifest: no result for channel ${c}`);
    channels.push({
      index: c, name: plan.names[c], color: plan.colors[c],
      bits: r.bits, window: r.window, dataMax: r.dataMax,
    });
  }
  return {
    id: plan.id,
    label: plan.label,
    kind: plan.kind,
    pixelSizeUm: plan.pixelSizeUm,
    created: meta.created ?? isoLocalSeconds(),
    expr: Array.isArray(meta.expr) ? meta.expr : [],
    overlays: Array.isArray(meta.overlays) ? meta.overlays : [],
    image: {
      width: plan.width, height: plan.height, levels: plan.nlevels, tileSize: plan.tile,
      dtype: plan.dtype, levelShapes: plan.levelShapes.map(([h, w]) => [h, w]), channels,
    },
    static: true,
    tileFormat: plan.ext,
  };
}

export function manifestBytes(manifest) {
  return new TextEncoder().encode(JSON.stringify(manifest, null, 1));
}

/**
 * All channels, one after the other, then manifest.json. opts = planExport opts +
 * { signal, onProgress, concurrency, resume, created, closeSink = true }.
 */
export async function buildStaticExport(src, sink, opts = {}) {
  const plan = planExport(src, opts);
  const results = [];
  for (let c = 0; c < plan.nchannels; c++) {
    const stats = plan.needsStatsPass
      ? await channelStats(src, c, plan, { signal: opts.signal, onProgress: opts.onProgress })
      : null;
    results.push(await writeChannelTiles(src, c, plan, stats, sink, opts));
  }
  const manifest = assembleManifest(plan, results, { created: opts.created });
  await sink.write('manifest.json', manifestBytes(manifest));
  if (opts.closeSink !== false && typeof sink.close === 'function') await sink.close();
  return manifest;
}
