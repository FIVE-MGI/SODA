// The image half of the pipeline: crop / flip views of an ImageSource (pyramid.CropSource / FlipSource), the
// in-process tiler (one channel after the other: stats pass, tiles, the protein grid's level-0 rows on the same
// pass) and the manifest's image block in build_image's Python types.

import { planExport, channelStats, writeChannelTiles, assembleManifest } from '../pyramid/index.js';
import { gridGeometry, GridChannelAccumulator } from '../protein/index.js';
import { pyFloat } from '../expr/pyjson.js';

/** pyramid.CropSource: box clamped to the image, at least 2 px each way. */
export function cropSource(s, box) {
  let [x0, y0, x1, y1] = box.map((v) => Math.round(v));
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(s.width, x1); y1 = Math.min(s.height, y1);
  if (x1 - x0 < 2 || y1 - y0 < 2) throw new Error(`crop ${box.join(',')} is empty against a ${s.width}x${s.height} image`);
  const W = x1 - x0, H = y1 - y0, inner = s;
  return {
    kind: s.kind, nchannels: s.nchannels, names: s.names, dtype: s.dtype, isRgb: s.isRgb, pixelSizeUm: s.pixelSizeUm ?? null,
    width: W, height: H, box: [x0, y0, x1, y1], fullSize: [s.width, s.height],
    async readBand(c, a, b) {
      const band = await inner.readBand(c, a + y0, b + y0);
      if (W === inner.width) return band;
      const out = new band.constructor((b - a) * W);
      for (let r = 0; r < b - a; r++) out.set(band.subarray(r * inner.width + x0, r * inner.width + x1), r * W);
      return out;
    },
    release: (c) => inner.release?.(c), close: () => inner.close?.(), describe: () => inner.describe?.(),
  };
}

/** pyramid.FlipSource: 'h', 'v' or 'hv', applied after any crop. */
export function flipSource(s, flip) {
  const h = flip.includes('h'), v = flip.includes('v'), W = s.width, H = s.height, inner = s;
  return {
    kind: s.kind, nchannels: s.nchannels, names: s.names, dtype: s.dtype, isRgb: s.isRgb, pixelSizeUm: s.pixelSizeUm ?? null,
    width: W, height: H,
    async readBand(c, a, b) {
      const band = v ? await inner.readBand(c, H - b, H - a) : await inner.readBand(c, a, b);
      const n = b - a, out = new band.constructor(n * W);
      for (let r = 0; r < n; r++) {
        const src = band.subarray((v ? n - 1 - r : r) * W, (v ? n - r : r + 1) * W);
        const dst = out.subarray(r * W, (r + 1) * W);
        if (h) for (let x = 0; x < W; x++) dst[x] = src[W - 1 - x]; else dst.set(src);
      }
      return out;
    },
    release: (c) => inner.release?.(c), close: () => inner.close?.(), describe: () => inner.describe?.(),
  };
}

/** prepare.py's crop then flip; returns { src, crop: {box, ofFullSize} | null, flip: '' | 'h' ... }. */
export function applyCropFlip(src, { crop = null, flip = '' } = {}, log = () => {}) {
  let cropBlock = null;
  if (crop) {
    const full = [src.width, src.height];
    src = cropSource(src, crop);
    cropBlock = { box: src.box, ofFullSize: full };
    log(`[image] crop ${src.box.join(',')} of ${full[0]}x${full[1]} -> ${src.width}x${src.height}`);
  }
  if (flip) { src = flipSource(src, flip); log(`[image] flip ${flip}`); }
  return { src, crop: cropBlock, flip: flip || '' };
}

/**
 * Tile every channel of `src` into `sink`, in this thread. grid: { gridUm } feeds the protein grid's level-0
 * accumulators on the same pass (returns their results). onProgress({ step: 'tiles', done, total, channel }).
 * Returns { plan, results, grid: { geom, results } | null, floatScales }.
 */
export async function tileInProcess(src, planOpts, sink, { grid = null, signal, onProgress, concurrency = 4, resume = true, log = () => {} } = {}) {
  const plan = planExport(src, planOpts);
  const geom = grid ? gridGeometry({ width: plan.width, height: plan.height, pixelSizeUm: plan.pixelSizeUm, gridUm: grid.gridUm }) : null;
  const total = plan.tilesPerChannel * plan.nchannels;
  const results = [], gridResults = [], floatScales = [];
  const nch = plan.nchannels;
  // as web/pool.js: with a stats pass, `measured` channels and `overall` (stats 30 %, tiles 70 %) show that pass too
  const report = (done, measured, c) => onProgress?.(plan.needsStatsPass
    ? { step: 'tiles', done, total, channel: c, measured, channels: nch, overall: 0.3 * (measured / nch) + 0.7 * (total ? done / total : 0) }
    : { step: 'tiles', done, total, channel: c });
  for (let c = 0; c < nch; c++) {
    const base = c * plan.tilesPerChannel;
    const stats = plan.needsStatsPass ? await channelStats(src, c, plan, { signal,
      onProgress: (p) => { if (p && p.phase === 'stats' && p.tilesTotal) report(base, c + Math.min(0.99, p.tilesDone / p.tilesTotal), c); } }) : null;
    const acc = geom ? new GridChannelAccumulator(geom, plan.dtype) : null;
    const r = await writeChannelTiles(src, c, plan, stats, sink, {
      signal, concurrency, resume,
      onProgress: (p) => { if (p && p.phase === 'tiles') report(base + p.tilesDone, c + 1, c); },
      onLevel0Rows: acc ? (buf, y0, n, w) => acc.feed(buf, y0, n, w) : undefined,
    });
    results.push(r);
    floatScales.push(r.floatScale || null);
    if (acc) gridResults.push(acc.result());
    log(`[tiles] channel ${c} (${plan.names[c]}): ${r.tilesWritten} written, ${r.tilesSkipped} already there`);
  }
  return { plan, results, grid: geom ? { geom, results: gridResults } : null, floatScales };
}

/** manifest["image"] as pyramid.build_image writes it (window floats, 16-bit bits[1] a float). */
export function imageBlock(plan, results) {
  const image = assembleManifest(plan, results, { created: '' }).image;
  for (const ch of image.channels) {
    ch.window = ch.window.map((v) => pyFloat(v));
    if (image.dtype !== 'uint8') ch.bits = [ch.bits[0], pyFloat(ch.bits[1])];
  }
  return image;
}

/** The channel entries the grid layer needs ({name, bits, dataMax}). */
export const gridChannels = (plan, results) => results.map((r, c) => ({ name: plan.names[c], bits: r.bits, dataMax: r.dataMax }));
