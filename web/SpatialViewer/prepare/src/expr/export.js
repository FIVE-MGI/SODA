// The expression half of export.export_static (reference/soda-main/export.py:198-388): every layer's
// per-row files in SODA's order, the molecules, and the manifest's expr[] / molecules entries.
//
//   const r = await exportExpr({ layers, sink, datasetKind, overlays, molecules, hooks, scratch, signal, onProgress, log })
//   r.expr       -> manifest "expr" list (cache meta + regions/regionOverlay, hvg, binQc, umap, genePack, shapes, ids)
//   r.molecules  -> manifest "molecules" block (with genePack), when a MoleculeWriter was given
//   r.overlays   -> [{ file, text }]: the region overlay rewritten with __region_id (export.py:344-355)
//
// Per layer, in export.py's order: positions.bin, region.bin, ids.txt.gz, binqc/, hvg/, [umap hook],
// [celltypes hook], genepack/ + genes.json. Then molecules, then [shapes hook] per layer.
// Hooks (all optional, async, return a manifest block or null):
//   hooks.umap({ layer, sink, dir, hvg })        sectionumap.write_section_umap (analysis agent: umap/)
//   hooks.userClusters({ layer, sink, dir, umap })  userclusters.for_layer
//   hooks.celltypes({ layer, sink, dir, umap })  celltypes.write_celltypes (umap/celltypes.json, celltype.bin)
//   hooks.geomx({ layer, sink, dir })            'rois' layers: { binQc, hvg, umap } (geomx.export_layer)
//   hooks.shapes({ layer, sink, dir, nRows })    cellshapes.export_shapes: { shapes block } for the layer
// The protein grid layer (protgrid.py) is assembled by the image side and appended after these entries.

import { loadRegionOverlay, indexBins, annotateGeojson, DEFAULT_OUTLINE_NAMES } from './regions.js';
import { planIds, writeIds } from './ids.js';
import { writeBinQc } from './binqc.js';
import { writeHvgChunks } from './hvg.js';
import { TwoPassPackWriter, withIndex } from './genepack.js';
import { pyDumps, pyFloat, num, utf8 } from './pyjson.js';
import { mark } from '../sinks/scratch.js';

/** One layer's gene packs + genes.json (export.py:270-301). Two passes over the matrix (hash, then write), so
 *  the packs go straight to the sink: no copy in memory or in the scratch store. */
export async function writeGenes(layer, sink, dir, { scratch = null, log = () => {} } = {}) { 
  const m = layer.matrix, xy = layer.xy;
  const pw = new TwoPassPackWriter(sink, dir, { unit: 12, log });
  const where = new Map();
  let n = 0;
  for (const pass of [1, 2]) {
    const put = new Set();
    for await (const blk of m.iter()) {
      for (let g = blk.m0; g < blk.m1; g++) {
        const a = m.indptr[g] - blk.base, b = m.indptr[g + 1] - blk.base;
        if (b <= a) continue;
        let k = 0;
        for (let t = a; t < b; t++) if (xy[2 * blk.indices[t]] === xy[2 * blk.indices[t]]) k++;
        if (!k) continue;
        const buf = new Float32Array(k * 3);
        let o = 0;
        for (let t = a; t < b; t++) {
          const i = blk.indices[t];
          const x = xy[2 * i];
          if (x !== x) continue;
          buf[o++] = x; buf[o++] = xy[2 * i + 1]; buf[o++] = blk.data[t];
        }
        const name = layer.genes[g];
        const bytes = new Uint8Array(buf.buffer);
        if (pass === 1) {
          if (!where.has(name)) where.set(name, pw.plan(name, bytes));
          n++;
        } else if (!put.has(name)) { put.add(name); await pw.put(bytes); }
      }
    }
    if (pass === 1) mark(`${layer.key} genes pass 1`);
  }
  const pack = await pw.finish();
  const listing = layer.genes.map((name, i) => ({ n: name, t: pyFloat(layer.totals[i]) }));
  await sink.write(`${dir}/genes.json`, utf8(pyDumps(withIndex(listing, where), { compact: true })));
  log(`[export] expr ${layer.key}: ${n} genes` + (pack ? ` -> ${pack.shards.length} pack shard(s), ${(pack.bytes / 1e6).toFixed(1)} MB` : ''));
  return pack;
}

export async function exportExpr({ layers, sink, datasetKind = null, overlays = [], molecules = null, moleculesMeta = {},
  hooks = {}, hvg = true, writeIdsFlag = true, idsStrict = false, outlineNames = DEFAULT_OUTLINE_NAMES,
  scratch = null, budgetBytes, freeLayers = false, signal = null, onProgress = null, log = () => {} }) {
  // signal: checked between the steps (an aborted run stops with signal.reason); onProgress({ step: 'genes' |
  // 'molecules' | 'outlines', layer, done, total }) once per step, done/total counting the layers
  const check = () => { if (signal && signal.aborted) throw signal.reason ?? new DOMException('Cancelled', 'AbortError'); };
  const report = (step, layer, done, total) => { if (onProgress) { try { onProgress({ step, layer, done, total }); } catch (_) { /* the UI's problem */ } } };
  check();
  const region = loadRegionOverlay(overlays, outlineNames, log);
  const L = { regions: new Map(), hvg: new Map(), binQc: new Map(), umap: new Map(), genePack: new Map(), ids: new Map(), shapes: new Map() };
  // ids are read and checked for every layer before anything is written (layerids.plan)
  const idsPlan = new Map();
  if (writeIdsFlag) for (const layer of layers) {
    const ids = planIds(layer, datasetKind, { strict: idsStrict, log });
    if (ids) idsPlan.set(layer.key, ids);
  }
  let li = 0;
  for (const layer of layers) {
    const key = layer.key, dir = `expr/${key}`;
    check(); report('genes', key, li++, layers.length);
    mark(`${key} start`);
    const pos = layer.positions();
    await sink.write(`${dir}/positions.bin`, new Uint8Array(pos.buffer));
    if (region) {
      const { ids, table } = indexBins(pos, region.feats, region.featId);
      if (table.length) {
        await sink.write(`${dir}/region.bin`, new Uint8Array(ids.buffer));
        L.regions.set(key, table);
        let nz = 0; for (const v of ids) if (v) nz++;
        log(`[export] expr ${key}: ${table.length} regions, ${nz}/${ids.length} bins assigned`);
      }
    }
    if (idsPlan.has(key)) L.ids.set(key, await writeIds(idsPlan.get(key), sink, dir, layer.meta, log));
    mark(`${key} positions+ids`);
    const roi = layer.meta.kind === 'rois';
    if (roi && hooks.geomx) {
      const r = await hooks.geomx({ layer, sink, dir });
      for (const [k, v] of Object.entries(r || {})) if (v) L[k].set(key, v);
    }
    const bin = num(layer.meta.binSizeUm);
    const sized = !bin || bin >= 8;
    if (!roi && sized) {
      const q = await writeBinQc(layer, sink, dir, log);
      if (q) L.binQc.set(key, q);
    }
    let hv = null;
    if (hvg && !roi && sized) {
      hv = await writeHvgChunks(layer, sink, dir, num(layer.meta.micronsPerPixel), { scratch, budgetBytes, log });
      if (hv) L.hvg.set(key, hv.entry);
    }
    let u = null;
    if (hooks.umap && !roi && sized) u = await hooks.umap({ layer, sink, dir, hvg: hv });
    if (!roi && hooks.userClusters) u = await hooks.userClusters({ layer, sink, dir, umap: u });
    else if (roi) u = null;
    check();
    if (u) {
      L.umap.set(key, u);
      if (hooks.celltypes) {
        const c = await hooks.celltypes({ layer, sink, dir, umap: u });
        if (c) L.umap.set(key, { ...u, celltypes: c });
      }
    }
    check();
    const pack = await writeGenes(layer, sink, dir, { scratch, log });
    if (pack) L.genePack.set(key, pack);
    if (freeLayers) await layer.free();
  }
  report('genes', null, layers.length, layers.length);
  let molBlock = null;
  if (molecules) { check(); report('molecules', null, 0, 1); molBlock = await molecules.finish(sink, moleculesMeta); report('molecules', null, 1, 1); }
  if (hooks.shapes) {
    let k = 0;
    for (const layer of layers) {
      check(); report('outlines', layer.key, k++, layers.length);
      const s = await hooks.shapes({ layer, sink, dir: `expr/${layer.key}`, nRows: layer.nRows });
      if (s) L.shapes.set(layer.key, s);
    }
  }
  check();
  // manifest expr[]: the same successive {**layer, ...} merges as export.py:361-385
  let expr = layers.map((l) => (L.regions.has(l.key) ? { ...l.meta, regions: L.regions.get(l.key), regionOverlay: region.file } : { ...l.meta }));
  for (const k of ['hvg', 'binQc', 'umap', 'genePack']) expr = expr.map((e) => (L[k].has(e.key) ? { ...e, [k]: L[k].get(e.key) } : e));
  expr = expr.map((e) => {
    if (L.shapes.has(e.key)) return { ...e, shapes: L.shapes.get(e.key) };
    const { shapes, ...rest } = e; return rest;
  });
  expr = expr.map((e) => (L.ids.has(e.key) ? { ...e, ids: L.ids.get(e.key) } : e));
  const outOverlays = [];
  if (region) {
    annotateGeojson(region.geojson, region.feats, region.featId);
    outOverlays.push({ file: region.file, text: pyDumps(region.geojson, { compact: true }) });
  }
  return { expr, molecules: molBlock, overlays: outOverlays };
}
