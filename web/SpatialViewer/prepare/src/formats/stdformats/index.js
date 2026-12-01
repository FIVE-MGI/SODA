// Standard formats (OME-Zarr, spatial AnnData, SpatialData) -> SODA's static tree, in one call: prepare.py
// <omezarr|anndata|spatialdata> followed by `prepare.py export` (export_static), the browser way: the image
// pyramid straight from the source (src/pyramid), the expression layers through src/expr/export.js, the
// file's own obs clusterings / X_umap through src/analysis/userclusters.js, then manifest.json.
//
//   const m = await exportStdFormat({ tree, kind, src, id, label, opts, sink, scratch, budgetBytes, hooks, grid, signal, onProgress, log })
//     tree   src/input tree (openInputs)        kind  'omezarr' | 'anndata' | 'spatialdata' | 'auto'
//     src    the path in the tree: an .h5ad file, an AnnData .zarr / SpatialData .zarr / OME-Zarr folder
//     opts   the prepare.py flags of that kind (camelCase: coordsUm, region, coordinateSystem, pixelSize, ...)
//     hooks  extra exportExpr hooks (umap, celltypes, shapes); userClusters is set here from the file's own obs
//     grid   the protein grid layer of an image-only dataset (OME-Zarr), as export.py makes it for an OME-TIFF:
//            { gridUm = 16, tissueSmoothUm, umap: analyseProteinLayer | false, markers, umapSample } (null / gridUm 0:
//            none). Its squares are summed from the level-0 rows on the same pass as the tiles (no second read).
//     signal, onProgress   passed to the tiler and to exportExpr
//   -> the manifest object (also written as manifest.json)
//
// Not done here: SODA's own UMAP / cell types of the expression layers (pass hooks.umap / hooks.celltypes).

import { planExport, channelStats, writeChannelTiles, assembleManifest } from '../../pyramid/index.js';
import { exportExpr } from '../../expr/export.js';
import { pyDumps, pyFloat, utf8 } from '../../expr/pyjson.js';
import { applyUserClusters } from '../../analysis/userclusters.js';
import { gridGeometry, GridChannelAccumulator, writeGridLayer, gridApplies, isPhoto } from '../../protein/index.js';
import { planOmezarr } from './omezarr.js';
import { planAnndata } from './anndata.js';
import { planSpatialdata, isSpatialdata } from './spatialdata.js';
import { readAttrs, zarrVersion, StdFormatError } from './ngff.js';

export { StdFormatError } from './ngff.js';
export { planOmezarr, planAnndata, planSpatialdata };

/** Which standard format a path in the tree is: 'anndata' | 'spatialdata' | 'omezarr' | null. */
export async function detectStdFormat(tree, src) {
  if (tree.has(src)) return /\.h5ad$/i.test(src) ? 'anndata' : null;
  if (zarrVersion(tree, src) === null) return null;
  if (await isSpatialdata(tree, src)) return 'spatialdata';
  const a = await readAttrs(tree, src);
  if (a['encoding-type'] === 'anndata' || tree.children(`${src}/obs`).dirs.length) return 'anndata';
  if ('multiscales' in a || 'bioformats2raw.layout' in a || 'plate' in a || 'well' in a) return 'omezarr';
  return null;
}

const PLANS = { omezarr: planOmezarr, anndata: planAnndata, spatialdata: planSpatialdata };

function isoLocalSeconds(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export async function exportStdFormat({ tree, kind = 'auto', src, id, label = null, opts = {}, sink, scratch = null, budgetBytes,
  hooks = {}, grid = null, fmt = 'png', tile = 1024, created = null, signal, onProgress, log = () => {} }) {
  if (kind === 'auto') kind = await detectStdFormat(tree, src);
  if (!PLANS[kind]) throw new StdFormatError(`not an OME-Zarr image, spatial AnnData or SpatialData store: ${kind ?? 'unknown'}`);
  const P = await PLANS[kind]({ tree, src, opts, log, scratch, budgetBytes });
  // prepare.py: --pixel-size or the plan's, else the source's own
  let pixelSizeUm = opts.pixelSize ?? P.pixelSizeUm ?? null;
  if (pixelSizeUm === null && P.source.pixelSizeUm) pixelSizeUm = Number(P.source.pixelSizeUm);
  // ---- the image (pyramid.build_image + export's tiles, straight to the static tree)
  const plan = planExport(P.source, { id, label: label ?? id, kind, pixelSizeUm, colors: P.colors, fmt, tile });
  // the protein grid (protgrid.applies_to: no counts layer, no background, not a photo; the counts layers of
  // AnnData / SpatialData always rule it out, so only an OME-Zarr image is fed)
  const gridUm = grid ? Number(grid.gridUm ?? 16) : 0;
  const geom = gridUm > 0 && kind === 'omezarr' && plan.pixelSizeUm && !P.background && !isPhoto(plan.names.map((name) => ({ name })))
    ? gridGeometry({ width: plan.width, height: plan.height, pixelSizeUm: plan.pixelSizeUm, gridUm }) : null;
  const results = [], gridResults = [];
  for (let c = 0; c < plan.nchannels; c++) {
    const stats = plan.needsStatsPass ? await channelStats(P.source, c, plan, { signal, onProgress }) : null;
    const acc = geom ? new GridChannelAccumulator(geom, plan.dtype) : null;
    results.push(await writeChannelTiles(P.source, c, plan, stats, sink, { signal, onProgress,
      onLevel0Rows: acc ? (buf, y0, n, w) => acc.feed(buf, y0, n, w) : undefined }));
    if (acc) gridResults.push(acc.result());
  }
  if (P.source.close) await P.source.close();
  const image = assembleManifest(plan, results, { created: '' }).image;
  for (const ch of image.channels) {      // build_image's Python types: window floats, 16-bit bits[1] a float
    ch.window = ch.window.map((v) => pyFloat(v));
    if (image.dtype !== 'uint8') ch.bits = [ch.bits[0], pyFloat(ch.bits[1])];
  }
  if (P.background) { image.background = P.background; image.channels[0].color = '#b4b4b4'; }
  log(`[export] ${id}: ${plan.tilesPerChannel * plan.nchannels} tiles (${plan.nchannels} ch x ${plan.nlevels} levels)`);
  // ---- layers, molecules (Plan.finish), then export_static's expression half
  const f = await P.finish({ pixelSizeUm, width: plan.width, height: plan.height });
  const userClusters = async ({ layer, sink: s, dir, umap }) => {
    const spec = f.userSpecs && f.userSpecs.get(layer.key);
    if (!spec) return umap;
    try {
      return (await applyUserClusters(layer, s, spec, { log, dir: `${dir}/umap/`, soda: null })).entry;
    } catch (e) {
      // userclusters.for_layer with spec["auto"]: a message, never a failed export
      log(`[userclusters] ${layer.key}: the file's own clusterings / UMAP were not attached (${e.message || e})`);
      return umap;
    }
  };
  const r = await exportExpr({ layers: f.layers, sink, datasetKind: kind, molecules: f.molecules, moleculesMeta: f.moleculesMeta || {},
    hooks: { ...(f.shapesHook ? { shapes: f.shapesHook } : {}), ...hooks, userClusters }, scratch, budgetBytes, freeLayers: true,
    signal, onProgress, log });
  // ---- manifest.json in the cache manifest's key order (prepare.py + Plan.finish), as export_static writes it
  const m = { id: String(id), label: String(label ?? id), kind, pixelSizeUm: pixelSizeUm === null ? null : pyFloat(pixelSizeUm),
    created: created ?? isoLocalSeconds(), expr: r.expr, overlays: [], image };
  if (P.imaging) m.imaging = true;
  if (r.molecules) {
    // molecules.py: {dir, format, n, nGenes, bytes, **meta's qvMin / platform in meta's order} (+ genePack at export);
    // src/expr/molecules.js puts qvMin first whatever the meta order, so the keys are re-laid here
    const { dir, format, n, nGenes, bytes, genePack, ...rest } = r.molecules;
    const blk = { dir, format, n, nGenes, bytes };
    for (const k of Object.keys(f.moleculesMeta || {})) if (k in rest) blk[k] = rest[k];
    for (const k of Object.keys(rest)) if (!(k in blk)) blk[k] = rest[k];
    if (genePack !== undefined) blk.genePack = genePack;
    m.molecules = blk;
  }
  if (P.block && Object.keys(P.block).length) m[kind] = P.block;
  m.static = true;
  m.tileFormat = plan.ext;
  // ---- the protein grid layer, last in expr (export.py:311-318, 386-387)
  if (geom && gridApplies(m)) {
    if (signal && signal.aborted) throw signal.reason ?? new DOMException('Cancelled', 'AbortError');
    const channels = results.map((r, c) => ({ name: plan.names[c], bits: r.bits, dataMax: r.dataMax }));
    const { entry } = await writeGridLayer({ geom, channels, dtype: plan.dtype, results: gridResults, sink, pixelSizeUm: plan.pixelSizeUm,
      gridUm, tissueSmoothUm: grid.tissueSmoothUm, scratch, umap: grid.umap || false, celltypes: grid.celltypes, markers: grid.markers || null,
      umapSample: grid.umapSample, log });
    if (entry) m.expr = [...m.expr.filter((e) => e.key !== entry.key), entry];
  }
  await sink.write('manifest.json', utf8(pyDumps(m, { indent: 1 })));
  return m;
}
