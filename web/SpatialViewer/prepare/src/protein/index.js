// Protein layers of a multiplex image dataset (Akoya / PhenoCycler, qptiff, OME-TIFF), as SODA's export writes
// them: the grid layer expr/grid016um/ (protgrid.py) and, with the lab's own segmentation, expr/cells/
// (protcells.py). Byte-identical to SODA except the UMAP / Leiden / cell types (src/analysis, statistical).
//
// The layers read the full-resolution image once more. Two ways to feed them, same results:
//
// 1. Own pass (exportProteinLayers below, or runLevel0Pass per channel): readBand -> storage dtype -> feeders.
//    Peak memory per channel ~ one band of 1024 rows + the accumulators (4 B per grid square, 8 B per cell).
//
// 2. Piggy-back on the tile pass (no extra read of the image). Hook needed in src/pyramid/index.js
//    writeChannelTiles (not edited here; owner: pyramid agent), at the top of its onTileRow:
//
//        async function onTileRow(L, buf, nrows, ty) {
//          if (L === 0 && opts.onLevel0Rows) {                 // level-0 rows in the storage dtype
//            const r = opts.onLevel0Rows(buf, ty * plan.tile, nrows, plan.levels[0].width);
//            if (r && typeof r.then === 'function') await r;
//          }
//          ...
//
//    and the caller passes onLevel0Rows: (buf, y0, n, w) => { gridAcc.feed(buf, y0, n, w); return cellAcc?.feed(buf, y0, n, w); }
//    The rows come in order once per channel (also when tiles are skipped on resume: the cascade still runs).
//    buf is only valid during the call; the accumulators copy nothing. The grid needs the channel's `bits`
//    (stats) only at the end (writeGridLayer), so feeding it during the tile pass is fine for uint16 too.
//    Per worker: gridAcc.result() and cellAcc.S are typed arrays (transfer them back with postMessage).
//
// Then, once every channel is done (main thread or one worker):
//    const { entry, stats } = await writeGridLayer({ geom, channels, dtype, results, sink, pixelSizeUm, ... })
//    cells: finishCells(plan, await measureCellAreas(plan), sums, ...) -> exportCellsLayer(cells, { gridBg: stats.background, ... })
//    manifest expr[]: [...other layers, cells entry (cellsManifestEntry), grid entry LAST] (export.py order).
//    Region overlay (export.py): region.bin of the grid / cells = regions.index_bins on their positions.bin, and
//    {regions, regionOverlay} appended to the grid entry ({...entry, regions, regionOverlay}).

export { DEFAULT_GRID_UM, gridGeometry, GridChannelAccumulator, runLevel0Pass, runGridPass } from './accumulate.js';
export {
  writeGridLayer, gridApplies, layerKey, isPhoto, entryJson, tissueMask, smoothSquares, saturationTop, to8bitFn, xOf,
  writeMatChunks, clrFeatures, NUCLEAR, HIDDEN, DEFAULT_TISSUE_SMOOTH_UM, NORMALIZE,
} from './grid.js';
export {
  KEY as CELLS_KEY, Frame, maskScale, openMask, maskWindow, maskLabels, labelIndex, maskLabeller, traceMask, readGeojson,
  readPolygons, Polygons, CellChannelAccumulator, measureAreas, buildCells, exportCellsLayer, cellsManifestEntry,
  attachCellShapes, planCells, measureCellAreas, finishCells, isCellsLayer,
} from './cells.js';
export { findGrid } from './seams.js';

import { gridGeometry, GridChannelAccumulator, runLevel0Pass, DEFAULT_GRID_UM } from './accumulate.js';
import { writeGridLayer, gridApplies } from './grid.js';
import { CellChannelAccumulator, measureCellAreas, finishCells, exportCellsLayer, cellsManifestEntry } from './cells.js';

/**
 * Convenience: the protein layers of one image dataset with their own level-0 pass.
 *   src: ImageSource; plan: planExport(src, ...) (pixelSizeUm, dtype, srcDtype); channels: [{name, bits, dataMax}]
 *   (the pyramid's channel results); floatScales: per channel {factor} | null (float images).
 * opts: { gridUm = 16, tissueSmoothUm = 100, cells: planCells(...) result | null, cellsText, nuclei, units,
 *         umap: analyseProteinLayer | false, markers, umapSample, scratch, concurrency = 1, kind, log }
 * Returns { expr: [cells entry?, grid entry?] (export.py order), stats }.
 */
export async function exportProteinLayers(src, plan, channels, sink, opts = {}) {
  const log = opts.log || (() => {});
  const gridUm = opts.gridUm ?? DEFAULT_GRID_UM;
  const doGrid = gridUm > 0 && plan.pixelSizeUm && gridApplies({ kind: opts.kind ?? plan.kind, expr: [], image: { channels } });
  const geom = doGrid ? gridGeometry({ width: plan.width, height: plan.height, pixelSizeUm: plan.pixelSizeUm, gridUm }) : null;
  const cplan = opts.cells || null;
  if (!doGrid && !cplan) return { expr: [], stats: {} };
  const results = new Array(plan.nchannels), sums = new Array(plan.nchannels);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency || 1, plan.nchannels)) }, async () => {
    while (next < plan.nchannels) {
      const c = next++;
      const feeders = [];
      const g = geom ? new GridChannelAccumulator(geom, plan.dtype) : null;
      const k = cplan ? new CellChannelAccumulator(cplan.n, cplan.labelsOf) : null;
      if (g) feeders.push(g);
      if (k) feeders.push(k);
      const fs = opts.floatScales && opts.floatScales[c];
      await runLevel0Pass(src, c, plan, feeders, { scale: fs ? fs.factor : null, rows: cplan ? plan.height : geom.hUsed, signal: opts.signal });
      if (g) results[c] = g.result();
      if (k) sums[c] = k.S;
      log(`[protein] channel ${c} measured`);
    }
  }));
  const expr = [];
  let stats = {}, gridEntry = null;
  if (doGrid) {
    const r = await writeGridLayer({ geom, channels, dtype: plan.dtype, results, sink, pixelSizeUm: plan.pixelSizeUm, gridUm,
      tissueSmoothUm: opts.tissueSmoothUm, scratch: opts.scratch, umap: opts.umap, markers: opts.markers, umapSample: opts.umapSample, log });
    gridEntry = r.entry; stats = r.stats;
  }
  if (cplan) {
    const areas = await measureCellAreas(cplan);
    const cells = await finishCells(cplan, areas, sums, { channels, dtype: plan.dtype, cellsText: opts.cellsText, nuclei: opts.nuclei, units: opts.units, log });
    const res = await exportCellsLayer(cells, { sink, gridBg: gridEntry ? stats.background : null, pixelSizeUm: plan.pixelSizeUm,
      scratch: opts.scratch, umap: opts.umap, markers: opts.markers, umapSample: opts.umapSample, log });
    expr.push(cellsManifestEntry(cells.meta, res));
  }
  if (gridEntry) expr.push(gridEntry);
  return { expr, stats };
}
