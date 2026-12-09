// One entry per kind: how to turn a detected candidate + options into a job for run.js. Adding a format =
// adding an entry here (and its finder in detect.js, its options in options.js).
//
//   entry.plan(ctx) -> job
//     ctx = { tree, cand, o (normalized options), scratch, budgetBytes, log, signal, openImage, entries(root) }
//     job = {
//       kind,                                  manifest "kind"
//       image: { source, colors?, background?, channel0Color?, reopen? } | null
//              reopen: { kind: 'tiff'|'akoya', paths: [tree paths], opts }  (a worker can open the same image itself)
//       pixelSizeUm,                           the plan's pixel size (null: the image's own)
//       head: { crop?, flip? },                manifest keys between "overlays" and "image"
//       overlays: [{ label, path, key?, file? }]   the platform's own overlays (Xenium Custom_annotation.geojson)
//       finish({ width, height, pixelSizeUm }) -> { layers, molecules, moleculesMeta, datasetKind, pixelSizeUm?,
//                                                    tail: { frame?, stereoseq?, ... }, shapes: bool }
//       writesAll(ctx2) -> manifest             (rnaseq, standard formats, GeoMx: the format writes everything)
//       close()
//     }

import { treeEntries, inputReaders } from '../expr/readers.js';
import { FileProblem } from '../input/errors.js';
import { applyCropFlip } from './image.js';
import { pyFloat } from '../expr/pyjson.js';

const baseOf = (p) => String(p).split('/').pop();
const parentOf = (p) => { const i = String(p).lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };

/** The tree's file list restricted to `root` (paths relative to it), as the adapters' entries. */
export function entriesUnder(tree, root) {
  const all = treeEntries(tree);
  if (!root) return all.map((e) => ({ ...e, path: e.source.treePath }));
  const pre = root.replace(/\/$/, '') + '/';
  return all.filter((e) => e.source.treePath.startsWith(pre)).map((e) => ({ ...e, path: e.source.treePath.slice(pre.length) }));
}

async function openTiff(ctx, paths, opts) {
  const srcs = [];
  for (const p of paths) srcs.push(await ctx.tree.file(p));
  return ctx.openImage(srcs, { scratch: ctx.scratch, ...opts });
}

// ------------------------------------------------------------------ image files
async function planTiff(ctx) {
  const { cand, o } = ctx;
  const path = cand.args.src;
  const openOpts = { kind: 'tiff', rgbSplit: true, ...(o.channels ? { names: o.channels.split(',').map((s) => s.trim()) } : {}) };
  const raw = await openTiff(ctx, [path], openOpts);
  const { src, crop, flip } = applyCropFlip(raw, o, ctx.log);
  return { kind: 'tiff', pixelSizeUm: o.pixelSize, head: { ...(crop ? { crop } : {}), ...(flip ? { flip } : {}) },
    image: { source: src, reopen: { kind: 'tiff', paths: [path], opts: openOpts, crop: o.crop, flip: o.flip } },
    finish: async () => ({ layers: [], datasetKind: 'tiff', tail: {} }), close: () => src.close?.() };
}

async function planAkoya(ctx) {
  const { cand, o, tree } = ctx;
  const folder = cand.args.src;
  const paths = tree.children(folder).files.filter((f) => /\.tiff?$/i.test(f.name)).map((f) => f.path);
  if (!paths.length) throw new FileProblem(`There are no .tif images in ${baseOf(folder) || 'this folder'}. Choose the folder of marker images.`);
  const openOpts = { kind: 'akoya', folderName: baseOf(folder) || '', rgbSplit: !!o.rgbSplit };
  const raw = await openTiff(ctx, paths, openOpts);
  ctx.log(`[akoya] ${raw.nchannels} markers: ${raw.names.join(', ')}`);
  const { src, crop, flip } = applyCropFlip(raw, o, ctx.log);
  return { kind: 'akoya', pixelSizeUm: o.pixelSize, head: { ...(crop ? { crop } : {}), ...(flip ? { flip } : {}) },
    image: { source: src, reopen: { kind: 'akoya', paths, opts: openOpts, crop: o.crop, flip: o.flip } },
    finish: async () => ({ layers: [], datasetKind: 'akoya', tail: {} }), close: () => src.close?.() };
}

// ------------------------------------------------------------------ Visium / Visium HD
async function planVisium(ctx) {
  const { cand, o, tree, log } = ctx;
  const imagePath = o.image || cand.args.image;
  if (!imagePath) throw new FileProblem("The big microscope image (.tif) you gave Space Ranger is not here. Click 'Add more files...' and choose it.");
  const outs = cand.args.outs ?? '';
  // the download itself may be the outs (Visium_HD_*_binned_outputs.tar.gz): its path equals outs
  if (tree.list().some((i) => i.type === 'tgz' && !i.expanded && (i.path === outs || i.path.startsWith(outs ? outs + '/' : '')))) {
    const { expandVisiumArchives } = await import('../formats/visium.js');
    await expandVisiumArchives(tree, { bins: o.bins, log, signal: ctx.signal,
      onProgress: (p) => ctx.progress?.({ step: 'read', done: p.compressed, total: p.total }) });
  }
  const openOpts = { kind: 'tiff', rgbSplit: true };
  const raw = await openTiff(ctx, [imagePath], openOpts);
  const imagePx = raw.pixelSizeUm ?? null;
  const { src, crop, flip } = applyCropFlip(raw, o, log);
  return { kind: 'visium', pixelSizeUm: o.pixelSize, head: { ...(crop ? { crop } : {}), ...(flip ? { flip } : {}) },
    image: { source: src, reopen: { kind: 'tiff', paths: [imagePath], opts: openOpts, crop: o.crop, flip: o.flip } },
    async finish({ width, height }) {
      const { prepareVisium } = await import('../formats/visium.js');
      const r = await prepareVisium({ tree: entriesUnder(tree, outs), readers: inputReaders(), bins: o.bins, imageScale: o.imageScale ?? 1.0,
        cropBox: crop ? crop.box : null, flip: flip || '', imageSize: [width, height], imagePixelSizeUm: imagePx, pixelSize: o.pixelSize,
        scratch: ctx.scratch, budgetBytes: ctx.budgetBytes, log });
      return { layers: r.layers, datasetKind: r.datasetKind, pixelSizeUm: r.pixelSizeUm, tail: {} };
    },
    close: () => src.close?.() };
}

// ------------------------------------------------------------------ Xenium
async function planXeniumJob(ctx) {
  const { cand, o, tree, log } = ctx;
  const { planXenium, finishXenium } = await import('../formats/xenium.js');
  const P = await planXenium({ tree, src: cand.args.src ?? '', noCells: o.noCells, noTranscripts: o.noTranscripts, qvMin: o.qvMin,
    backgroundUm: o.backgroundUm, pixelSize: o.pixelSize, geojson: (o.overlays || []).length ? o.overlays : null,
    openImage: ctx.openImage, scratch: ctx.scratch, budgetBytes: ctx.budgetBytes, log });
  const bg = P.image.kind === 'density';
  return { kind: 'xenium', pixelSizeUm: P.pixelSizeUm, head: {}, overlays: P.overlays.map((v) => ({ label: v.label, path: v.path, key: v.key, file: v.file })),
    image: { source: P.image.source, background: bg ? P.background : null },
    async finish({ width, height }) {
      const f = await finishXenium(P, { width, height, noOutlines: o.noOutlines, tolUm: o.outlineToleranceUm });
      const tail = {};
      if (f.manifest.frame) tail.frame = f.manifest.frame;
      return { layers: f.layers, molecules: f.molecules, moleculesMeta: f.moleculesMeta, datasetKind: f.datasetKind,
        pixelSizeUm: f.manifest.pixelSizeUm, tail, shapes: true };
    },
    close: () => P.image.source?.close?.() };
}

// ------------------------------------------------------------------ MERSCOPE
async function planMerscopeJob(ctx) {
  const { cand, o, log } = ctx;
  const { planMerscope, finishMerscope } = await import('../formats/merscope.js');
  const { stainSource } = await import('../formats/xenium.js');
  const root = cand.args.src ?? '';
  const P = await planMerscope({ tree: entriesUnder(ctx.tree, root), readers: inputReaders(), z: o.z, cellsDir: rel(root, o.cellsDir || cand.args.cells_dir),
    images: o.images === 'none' ? 'none' : 'auto', noCells: o.noCells, noTranscripts: o.noTranscripts, backgroundUm: o.backgroundUm, pixelSize: o.pixelSize,
    openImage: (inputs, { names }) => stainSource(names.map((n, i) => [n, inputs[i]]), { openImage: ctx.openImage, scratch: ctx.scratch }),
    scratch: ctx.scratch, budgetBytes: ctx.budgetBytes, log });
  const bg = P.image.kind === 'density';
  return { kind: 'merscope', pixelSizeUm: P.pixelSizeUm, head: {},
    image: { source: P.image.source, background: bg ? P.background : null },
    async finish({ width, height }) {
      const f = await finishMerscope(P, { width, height, noOutlines: o.noOutlines });
      return { layers: f.layers, molecules: f.molecules, moleculesMeta: f.moleculesMeta, datasetKind: f.datasetKind,
        pixelSizeUm: f.manifest.pixelSizeUm, tail: { frame: f.manifest.frame }, shapes: true };
    },
    close: () => P.image.source?.close?.() };
}
const rel = (root, p) => (p == null ? null : root && p.startsWith(root + '/') ? p.slice(root.length + 1) : p);

// ------------------------------------------------------------------ Element AVITI24 (cell profiling)
async function planElementJob(ctx) {
  const { cand, o, tree, log } = ctx;
  const { planElement, finishElement } = await import('../formats/element.js');
  const P = await planElement({ tree, src: cand.args.src ?? '', noCells: o.noCells, noTranscripts: o.noTranscripts, log });
  return { kind: 'element', pixelSizeUm: P.pixelSizeUm, head: {},
    image: { source: P.image.source, colors: P.image.colors },
    async finish({ width, height }) {
      const f = await finishElement(P, { width, height, noOutlines: o.noOutlines, scratch: ctx.scratch, budgetBytes: ctx.budgetBytes });
      return { layers: f.layers, molecules: f.molecules, moleculesMeta: f.moleculesMeta, datasetKind: f.datasetKind, groups: f.groups,
        pixelSizeUm: f.manifest.pixelSizeUm, tail: { frame: f.manifest.frame }, shapes: true };
    },
    close: () => P.image.source?.close?.() };
}

// ------------------------------------------------------------------ CosMx
async function planCosmxJob(ctx) {
  const { cand, o, log } = ctx;
  const { planCosmx, finishCosmx } = await import('../formats/cosmx.js');
  const P = await planCosmx({ tree: entriesUnder(ctx.tree, cand.args.src ?? ''), readers: inputReaders(), images: o.images, z: o.z,
    channels: o.channels ? o.channels.split(',').map((s) => s.trim()) : null, fovY: o.fovY, pixelSize: o.pixelSize, noCells: o.noCells,
    noTranscripts: o.noTranscripts, openImage: ctx.openImage, scratch: ctx.scratch, budgetBytes: ctx.budgetBytes, log });
  return { kind: 'cosmx', pixelSizeUm: P.pixelSizeUm, head: {},
    image: { source: P.source, background: P.background || null },
    async finish({ width, height }) {
      const f = await finishCosmx(P, { width, height, tree: ctx.tree, outlines: !o.noOutlines });
      return { layers: f.layers, molecules: f.molecules, moleculesMeta: f.moleculesMeta, datasetKind: f.datasetKind,
        pixelSizeUm: f.manifest.pixelSizeUm, tail: { frame: f.manifest.frame }, shapes: true };
    },
    close: () => P.source?.close?.() };
}

// ------------------------------------------------------------------ Stereo-seq
async function planStereoseqJob(ctx) {
  const { cand, o, tree, log } = ctx;
  const { buildStereoseq } = await import('../formats/stereoseq.js');
  const a = cand.args;
  const file = async (p) => (p ? tree.file(p) : null);
  const imagePath = o.image || a.image;
  if (!imagePath) throw new FileProblem("The registered image (..._HE_regist.tif, ..._ssDNA_regist.tif or ..._DAPI_regist.tif) is not here. Click 'Add more files...' and choose it.");
  const openOpts = { kind: 'tiff', rgbSplit: true };
  const src = await openTiff(ctx, [imagePath], openOpts);
  if (src.nchannels === 1) {           // prepare.py: a grey registered image is named by its stain
    const n = baseOf(imagePath).toLowerCase();
    src.names = [['ssDNA', 'DAPI'].find((s) => n.includes(s.toLowerCase())) || 'Image'];
  }
  return { kind: 'stereoseq', pixelSizeUm: null, head: {},
    image: { source: src, reopen: { kind: 'tiff', paths: [imagePath], opts: openOpts, names: src.nchannels === 1 ? src.names : null } },
    async finish({ width, height }) {
      const r = await buildStereoseq({ gef: await file(a.gef), gem: await file(a.gem), cellbin: await file(a.cellbin), tissueMask: await file(a.tissue_mask),
        imageSize: [width, height], imageChannels: src.nchannels, bins: o.bins, tissue: o.tissue, imageScale: o.imageScale, pixelSize: o.pixelSize,
        offset: o.offset, dnbUm: o.dnbUm, barcodes: o.barcodes, noCells: o.noCells, outlines: !o.noOutlines, openImage: ctx.openImage,
        scratch: ctx.scratch, budgetBytes: ctx.budgetBytes, log });
      return { layers: r.layers, datasetKind: r.datasetKind, pixelSizeUm: r.manifest.pixelSizeUm, channel0Color: r.manifest.channel0Color,
        tail: { stereoseq: r.manifest.stereoseq }, shapes: true };
    },
    close: () => src.close?.() };
}

// ------------------------------------------------------------------ formats that write their whole tree
async function planRnaseq(ctx) {
  const { cand, o, tree } = ctx;
  return { kind: 'rnaseq', image: null,
    async writesAll({ sink, hooks }) {
      const { exportRnaseq } = await import('../formats/rnaseq.js');
      const a = cand.args;
      const input = a.h5ad ? { h5ad: await tree.file(a.h5ad) } : { tree, mex: a.mtx, umap: a.umap, obs: a.obs || [] };
      const r = await exportRnaseq({ input, sink, id: o.id, label: o.label || o.id, embedding: o.embedding || 'X_umap', scratch: ctx.scratch,
        budgetBytes: ctx.budgetBytes, hooks, log: ctx.log });
      return r.manifest;
    } };
}

function planStd(kind) {
  return async (ctx) => {
    const { cand, o, tree } = ctx;
    const opts = {};
    for (const k of ['series', 'z', 'channels', 'library', 'spatialKey', 'matrix', 'coordsUm', 'table', 'region', 'coordinateSystem', 'imageElement',
      'noUserClusters', 'backgroundUm', 'imageScale', 'noTranscripts', 'noOutlines', 'pixelSize']) if (o[k] != null && o[k] !== false) opts[k] = o[k];
    if (cand.args.image) opts.image = cand.args.image;
    return { kind, image: null,
      async writesAll({ sink, hooks, grid, created, signal, onProgress }) {
        const { exportStdFormat } = await import('../formats/stdformats/index.js');
        return exportStdFormat({ tree, kind, src: cand.args.src, id: o.id, label: o.label || o.id, opts, sink, scratch: ctx.scratch,
          budgetBytes: ctx.budgetBytes, hooks, grid: kind === 'omezarr' ? grid : null, fmt: o.fmt, tile: o.tile, created, signal, onProgress, log: ctx.log });
      } };
  };
}

async function planGeomx(ctx) {
  const { cand, o, tree } = ctx;
  const a = cand.args;
  return { kind: 'geomx', image: null,
    async writesAll({ sink, hooks, created, signal, onProgress }) {
      const { exportGeomx } = await import('../formats/geomx.js');
      return exportGeomx({ tree, dcc: a.dcc, pkc: a.pkc, annotation: a.annotation, image: a.image || [], id: o.id, label: o.label || o.id,
        sheet: o.sheet, layout: o.layout, pixelSize: o.pixelSize, sink, fmt: o.fmt, tile: o.tile, scratch: ctx.scratch, created, signal, onProgress,
        hooks, log: ctx.log });
    } };
}

export const REGISTRY = {
  tiff: { plan: planTiff, words: 'one image file' },
  akoya: { plan: planAkoya, words: 'one TIFF per marker' },
  visium: { plan: planVisium, words: 'Visium / Visium HD' },
  xenium: { plan: planXeniumJob, words: 'Xenium' },
  merscope: { plan: planMerscopeJob, words: 'MERSCOPE' },
  element: { plan: planElementJob, words: 'Element AVITI24' },
  cosmx: { plan: planCosmxJob, words: 'CosMx' },
  stereoseq: { plan: planStereoseqJob, words: 'Stereo-seq' },
  geomx: { plan: planGeomx, words: 'GeoMx DSP' },
  rnaseq: { plan: planRnaseq, words: 'single-cell RNA-seq' },
  anndata: { plan: planStd('anndata'), words: 'spatial AnnData' },
  omezarr: { plan: planStd('omezarr'), words: 'OME-Zarr image' },
  spatialdata: { plan: planStd('spatialdata'), words: 'SpatialData' },
};

export { pyFloat, parentOf };
