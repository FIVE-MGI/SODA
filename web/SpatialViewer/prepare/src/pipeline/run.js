// The end-to-end pipeline: inputs -> detected candidate -> options -> SODA's complete static tree
// (prepare.py <kind> + prepare.py export in one go), used by the web page (web/pipeline-worker.js) and the
// Node CLI (tests/pipeline/run.mjs) alike.
//
//   const r = await runPipeline({ tree, cand, options, sink, scratch, budgetBytes, created, signal, onProgress, log,
//                                 openImage, tileImage })
//     tree      src/input Tree holding everything (openInputs)
//     cand      a candidate of detect() (cand.kind, cand.args: tree paths)
//     options   the user's options (src/pipeline/options.js keys; normalized here)
//     sink      { write(path, bytes), has?(path), read?(path) } rooted at the dataset folder <dest>/<id>/
//     openImage (inputs, opts) -> ImageSource   default src/tiff openImage
//     tileImage (job, planOpts, sink, { grid, signal, onProgress }) -> tileInProcess's result   default: this thread
//     onProgress({ step, state: 'start' | 'progress' | 'done', done?, total?, note? })
//       steps: read, tiles, cells, genes, umap, outlines, grid, write
//   -> { manifest, seconds, steps: { name: seconds } }
//
// Order (export.py): tiles, then each expression layer (positions, region, ids, binqc, hvg, UMAP, genes), the
// molecules, the outlines, the protein grid (last in expr), overlays, manifest.json LAST: a folder without a
// manifest.json is an unfinished run. Run again into the same folder to resume: tiles already written are kept
// (the image is still read once to rebuild the channel statistics), the rest is written again.

import { normalizeOptions } from './options.js';
import { REGISTRY } from './kinds.js';
import { tileInProcess, imageBlock, gridChannels, applyCropFlip } from './image.js';
import { loadMarkers, defaultMarkers } from './markers.js';
import { pyDumps, pyLoads, pyFloat, PyFloat, utf8 } from '../expr/pyjson.js';

export class PipelineError extends Error {}

function isoLocalSeconds(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const numOf = (v) => (v instanceof PyFloat ? v.v : v);
const pf = (v) => (v == null ? null : v instanceof PyFloat ? v : pyFloat(Number(v)));
const stemOf = (p) => { const b = String(p).split('/').pop(); return b.replace(/\.[^.]*$/, ''); };

/** export.py: user overlays (or the platform's own) -> [{ key, label, file, path }] in prepare.py's naming. */
function overlayList(user, platform) {
  const items = (user && user.length) ? user : (platform || []);
  return items.map((it, i) => {
    const label = it.label || stemOf(it.path);
    const file = `${String(i).padStart(2, '0')}_${label.replace(/[^A-Za-z0-9_.-]+/g, '_')}.geojson`;
    return { key: file.replace(/\.geojson$/, ''), label, file, path: it.path, text: it.text ?? null };
  });
}

/** molecules.py's block key order: {dir, format, n, nGenes, bytes, <meta keys in meta order>, genePack}. */
function moleculesBlock(mol, meta) {
  const { dir, format, n, nGenes, bytes, genePack, ...rest } = mol;
  const blk = { dir, format, n, nGenes, bytes };
  for (const k of Object.keys(meta || {})) if (k in rest) blk[k] = rest[k];
  for (const k of Object.keys(rest)) if (!(k in blk)) blk[k] = rest[k];
  if (genePack !== undefined) blk.genePack = genePack;
  return blk;
}

async function userClustersSpec(tree, uc, log) {
  if (!uc) return null;
  const text = async (p) => tree.bytes(p, { gunzip: false });
  const spec = { columns: uc.columns ? String(uc.columns).split(',').map((s) => s.trim()).filter(Boolean) : null,
    prefix: uc.prefix || null, suffix: uc.suffix || null, replace: !!uc.replace };
  if (uc.umap) spec.umap = { name: String(uc.umap).split('/').pop(), data: await text(uc.umap) };
  spec.obs = [];
  for (const p of uc.obs || []) spec.obs.push({ name: String(p).split('/').pop(), data: await text(p) });
  if (!spec.umap && !spec.obs.length) return null;
  log(`[userclusters] your files for layer ${uc.layer || '(the only layer)'}: ${[uc.umap, ...(uc.obs || [])].filter(Boolean).join(', ')}`);
  return { layer: uc.layer || null, spec };
}

export async function runPipeline({ tree, cand, options, sink, scratch = null, budgetBytes, created = null, signal, onProgress,
  log = () => {}, openImage = null, tileImage = null }) {
  const t0 = Date.now();
  const kind = cand.kind;
  const entry = REGISTRY[kind];
  if (!entry) throw new PipelineError(`no pipeline for kind ${kind}`);
  const o = normalizeOptions(kind, options);
  if (!openImage) openImage = (await import('../tiff/index.js')).openImage;
  created = created ?? isoLocalSeconds();
  const steps = {};
  let cur = null, curT = 0;
  const emit = (e) => { try { onProgress?.(e); } catch (_) { /* the UI's problem */ } };
  const step = (name, note) => {
    const now = Date.now();
    if (cur) { steps[cur] = (steps[cur] || 0) + (now - curT) / 1000; emit({ step: cur, state: 'done' }); }
    cur = name; curT = now;
    if (name) emit({ step: name, state: 'start', note });
  };
  const progress = (p) => emit({ ...p, state: 'progress' });
  const checkAbort = () => { if (signal && signal.aborted) throw signal.reason || new Error('cancelled'); };

  // prepare.py drop_manifest / export.py (SODA 2beb4d1): a rebuild into a folder that holds a finished dataset
  // removes its old manifest.json first; it is written again as the very last file, so a run that fails or is
  // cancelled part-way leaves no manifest.json behind and is not taken for a finished one (catalog, resume).
  if (sink.remove && await sink.remove('manifest.json')) {
    log(`[prepare] removed the old manifest.json of ${o.id || 'this dataset'}; written again when this run finishes`);
  }

  const ctx = { tree, cand, o, scratch, budgetBytes, log, signal, openImage, progress };
  step('read');
  const job = await entry.plan(ctx);
  checkAbort();

  // ---- hooks for the expression export (UMAP / clusters / cell types / outlines)
  let user = await userClustersSpec(tree, o.userClusters, log);
  const rnaMarkers = o.celltypes && o.markers ? await loadMarkers(o.markers === 'auto' ? defaultMarkers('rna') : o.markers) : null;
  const protMarkers = o.celltypes && o.markers ? await loadMarkers(o.markers === 'auto' ? defaultMarkers('protein') : o.markers) : null;
  const hooks = {};
  const userFor = (layer, nLayers) => (user && (user.layer ? user.layer === layer.key : nLayers === 1) ? user.spec : null);
  let nLayers = 0;
  if (!o.noUmap && !['rnaseq', 'geomx'].includes(kind)) {
    const { analyseLayer } = await import('../analysis/index.js');
    hooks.umap = async ({ layer, sink: s }) => {
      step('umap', layer.key);
      try {
        return await analyseLayer(layer, s, { markers: rnaMarkers, user: userFor(layer, nLayers), log, signal,
          onProgress: (p) => progress({ step: 'umap', note: p && (p.step || p.phase), frac: p && p.frac }) });
      } finally { step('genes'); }
    };
  } else if (user) {
    const { applyUserClusters } = await import('../analysis/index.js');
    hooks.userClusters = async ({ layer, sink: s, dir, umap }) => {
      const spec = userFor(layer, nLayers);
      return spec ? (await applyUserClusters(layer, s, spec, { log, dir: `${dir}/umap/`, soda: null })).entry : umap;
    };
  }

  // ---- formats that write their whole tree (rnaseq, standard formats, GeoMx)
  if (job.writesAll) {
    step(job.kind === 'rnaseq' ? 'genes' : 'tiles');
    // the protein grid of an OME-Zarr image: on the tile pass, inside exportStdFormat (export.py's default grid)
    const grid = o.gridUm > 0 ? { gridUm: o.gridUm, tissueSmoothUm: o.tissueSmoothUm, celltypes: o.celltypes, markers: protMarkers, umapSample: o.umapSample,
      umap: o.noUmap ? false : (await import('../analysis/index.js')).analyseProteinLayer } : null;
    const m = await job.writesAll({ sink, hooks: job.kind === 'rnaseq' ? {} : hooks, grid, created, signal,
      onProgress: (p) => {
        if (p && ['genes', 'molecules', 'outlines'].includes(p.step)) {     // exportExpr's steps: the page's "genes" row
          if (cur !== 'genes') step('genes');
          progress({ step: 'genes', done: p.done, total: p.total, note: p.layer || undefined });
        } else progress({ ...p, step: 'tiles' });
      } });
    checkAbort();
    step(null);
    return { manifest: m, seconds: (Date.now() - t0) / 1000, steps };
  }

  // ---- the image: tiles (+ the protein grid's level-0 accumulators on the same pass)
  const img = job.image;
  const src = img.source;
  let pixelSizeUm = o.pixelSize ?? numOf(job.pixelSizeUm) ?? null;
  if (pixelSizeUm == null && src.pixelSizeUm) pixelSizeUm = Number(src.pixelSizeUm);
  const planOpts = { id: o.id, label: o.label || o.id, kind: job.kind, pixelSizeUm, colors: img.colors || undefined, fmt: o.fmt, tile: o.tile };
  const photo = src.names.length > 0 && src.names.every((n) => ['red', 'green', 'blue'].includes(String(n).trim().toLowerCase().split(' ').pop()));
  const gridMaybe = o.gridUm > 0 && pixelSizeUm && !img.background && !photo && !['visium', 'rnaseq'].includes(job.kind);
  step('tiles');
  const tiler = tileImage || ((j, po, s, opt) => tileInProcess(j.image.source, po, s, opt));
  const T = await tiler(job, planOpts, sink, { grid: gridMaybe ? { gridUm: o.gridUm } : null, signal, log,
    onProgress: (p) => progress({ ...p, step: 'tiles' }) });
  checkAbort();
  const { plan, results } = T;
  const image = imageBlock(plan, results);
  if (img.background) { image.background = img.background; image.channels[0].color = '#b4b4b4'; }
  const width = plan.width, height = plan.height;
  try { await job.close?.(); } catch (_) { /* closed */ }

  // ---- the platform's layers (cells, bins, spots), molecules
  step('cells');
  const f = await job.finish({ width, height, pixelSizeUm });
  checkAbort();
  if (f.channel0Color) image.channels[0].color = f.channel0Color;
  nLayers = f.layers.length;
  // the platform's own cell groups (Element: wells), as your-own-clusters CSVs, when you gave none (they go on SODA's UMAP)
  if (!user && f.groups && f.groups.obs && f.groups.obs.length && hooks.umap) {
    user = { layer: null, spec: { columns: null, prefix: null, suffix: null, replace: false, platform: true, obs: f.groups.obs } };
    log(`[prepare] cell groups from the platform's files: ${f.groups.obs.map((x) => x.name).join(', ')}`);
  }
  if (user && !user.layer && nLayers !== 1) throw new PipelineError(`your own clusters: say which layer they belong to (${f.layers.map((l) => l.key).join(', ')})`);
  if (user && user.layer && !f.layers.some((l) => l.key === user.layer)) throw new PipelineError(`your own clusters: there is no layer ${user.layer} (${f.layers.map((l) => l.key).join(', ')})`);

  // ---- overlays
  const ovs = overlayList(o.overlays, job.overlays);
  for (const ov of ovs) {
    if (ov.text == null) ov.text = await tree.bytes(ov.path, { gunzip: false });
    ov.geojson = pyLoads(new TextDecoder().decode(ov.text));
  }

  // ---- expression export (export.py)
  step('genes');
  const exprHooks = { ...hooks };
  if (f.shapes) {
    const { makeShapesHook } = await import('../expr/shapes/index.js');
    const sh = makeShapesHook(log);
    exprHooks.shapes = async (a) => { if (cur !== 'outlines') step('outlines'); return sh(a); };
  }
  const r = await exportExpr({ layers: f.layers, sink, datasetKind: f.datasetKind, overlays: ovs.map((v) => ({ file: v.file, geojson: v.geojson })),
    molecules: f.molecules || null, moleculesMeta: f.moleculesMeta || {}, hooks: exprHooks, hvg: !o.noHvg, writeIdsFlag: o.ids !== 'off',
    scratch, budgetBytes, freeLayers: true, signal, log });
  checkAbort();
  for (const ov of ovs) {
    const w = r.overlays.find((x) => x.file === ov.file);
    await sink.write(`overlays/${ov.file}`, w ? utf8(w.text) : ov.text);
  }

  // ---- manifest (prepare.py key order + export.py's), the protein grid last in expr
  const finalPx = numOf(f.pixelSizeUm) ?? pixelSizeUm;
  const m = { id: o.id, label: o.label || o.id, kind: job.kind, pixelSizeUm: pf(finalPx), created, expr: r.expr,
    overlays: ovs.map((v) => ({ key: v.key, label: v.label, file: v.file })) };
  Object.assign(m, job.head || {});
  m.image = image;
  if (f.tail && f.tail.frame) m.frame = f.tail.frame;
  if (r.molecules) m.molecules = moleculesBlock(r.molecules, f.moleculesMeta);
  for (const [k, v] of Object.entries(f.tail || {})) if (k !== 'frame') m[k] = v;
  m.static = true;
  m.tileFormat = plan.ext;

  const { gridApplies } = await import('../protein/index.js');
  if (o.gridUm > 0 && finalPx && gridApplies(m)) {
    step('grid');
    let gres = T.grid;
    if (!gres) {      // not fed during the tiles (e.g. a worker engine without the hook): its own pass
      const { exportProteinLayers } = await import('../protein/index.js');
      const again = job.reopen ? await job.reopen() : null;
      if (!again) log('[grid] the image cannot be read again: no protein grid layer');
      else {
        const pr = await exportProteinLayers(again, plan, gridChannels(plan, results), sink, { floatScales: T.floatScales, gridUm: o.gridUm,
          tissueSmoothUm: o.tissueSmoothUm, umap: o.noUmap ? false : (await import('../analysis/index.js')).analyseProteinLayer, markers: protMarkers,
          umapSample: o.umapSample, scratch, kind: job.kind, log, signal });
        m.expr = [...m.expr, ...pr.expr];
      }
    } else {
      const entryG = await writeGrid({ geom: gres.geom, gridResults: gres.results, plan, results, sink, o, pixelSizeUm: finalPx, scratch, protMarkers, log });
      if (entryG) m.expr = [...m.expr.filter((e) => e.key !== entryG.key), await gridRegions(entryG, ovs, sink, log)];
    }
  }
  checkAbort();
  step('write');
  await sink.write('manifest.json', utf8(pyDumps(m, { indent: 1 })));
  step(null);
  return { manifest: m, seconds: (Date.now() - t0) / 1000, steps };
}

async function exportExpr(args) {
  const { exportExpr: run } = await import('../expr/export.js');
  return run(args);
}

async function writeGrid({ geom, gridResults, plan, results, sink, o, pixelSizeUm, scratch, protMarkers, log }) {
  const { writeGridLayer } = await import('../protein/index.js');
  const umap = o.noUmap ? false : (await import('../analysis/index.js')).analyseProteinLayer;
  const { entry } = await writeGridLayer({ geom, channels: gridChannels(plan, results), dtype: plan.dtype, results: gridResults, sink,
    pixelSizeUm, gridUm: o.gridUm, tissueSmoothUm: o.tissueSmoothUm, scratch, umap, celltypes: o.celltypes, markers: protMarkers,
    umapSample: o.umapSample, log });
  return entry;
}

/** export.py: the region overlay's ids for the grid squares too (region.bin + {regions, regionOverlay}). */
async function gridRegions(entry, ovs, sink, log) {
  if (!ovs.length) return entry;
  const { loadRegionOverlay, indexBins } = await import('../expr/regions.js');
  const region = loadRegionOverlay(ovs.map((v) => ({ file: v.file, geojson: pyLoads(new TextDecoder().decode(v.text)) })), undefined, () => {});
  if (!region) return entry;
  if (typeof sink.read !== 'function') { log('[grid] region overlay: this output cannot be read back, the grid squares get no region ids'); return entry; }
  const b = await sink.read(`expr/${entry.key}/positions.bin`);
  const pos = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const { ids, table } = indexBins(pos, region.feats, region.featId);
  if (!table.length) return entry;
  await sink.write(`expr/${entry.key}/region.bin`, new Uint8Array(ids.buffer));
  log(`[export] expr ${entry.key}: ${table.length} regions`);
  return { ...entry, regions: table, regionOverlay: region.file };
}

export { applyCropFlip };
