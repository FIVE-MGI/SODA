// Spatial AnnData (.h5ad / AnnData-Zarr, the Scanpy / Squidpy layout) as SODA input: stdformats.plan_anndata
// (reference/soda-main/stdformats.py, AGPL-3.0 like this project).
//
//   const P = await planAnndata({ tree, src, opts, log, scratch, budgetBytes })
//   P.source (ImageSource), P.pixelSizeUm, P.colors, P.background, P.imaging, P.block
//   const f = await P.finish({ pixelSizeUm, width, height })   -> { layers, userSpecs: Map(key -> spec) }
//
// opts (prepare.py anndata flags): spatialKey ('spatial'), library, imageRes ('hires'), matrix, coordsUm,
// layerKind ('auto' | 'spots' | 'cells'), noUserClusters, backgroundUm, pixelSize, image (a path in the tree:
// an OME-Zarr folder or a TIFF), imageScale, series, z.

import { openAnnFile } from './annstore.js';
import { openImage as openNgff } from './ngff.js';
import { fail, Plan, VISIUM_BC, VISIUM_SPOT_UM, readCounts, obsClusterings, userTables, userSpec, writeLayer,
  medianSpacing, densityBackground, arrayImageSource, fmtG, logName } from './common.js';

const isPhoto = (src) => !!src.isRgb || (src.names.length === 3 && src.names.map((n) => String(n).toLowerCase()).join() === 'red,green,blue');

/** stdformats._image_source: --image, an OME-Zarr folder or a TIFF / OME-TIFF (src/tiff). */
export async function imageSource(tree, path, opts, log, tag) {
  const isDir = !tree.has(path);
  if (isDir) {
    const { img, note } = await openNgff(tree, path, opts.series ?? null, tag);
    if (note) log(`[${tag}] image: ${note}`);
    return { source: await img.source({ z: opts.z ?? null, log }), colors: img.colors };
  }
  const { openImage } = await import('../../tiff/index.js');
  return { source: await openImage([await tree.file(path)], { kind: 'tiff', scratch: opts.scratch }), colors: null };
}

export async function planAnndata({ tree, src, opts = {}, log = () => {}, scratch = null, budgetBytes } = {}) {
  const tag = 'anndata';
  const o = { spatialKey: 'spatial', imageRes: 'hires', layerKind: 'auto', imageScale: 1.0, ...opts };
  const ad = await openAnnFile(tree, src, tag);
  const P = new Plan(tag);
  let xy, rows, libs, sf, barcodes, visiumBc, mppFull = null, how = '', scale = 1.0, toPx, X, cols, colors, umap = null;
  try {
    const pos = await ad.obsm(o.spatialKey);
    if (!pos) fail(`[${tag}] no obsm['${o.spatialKey}'] (positions): obsm holds ${(await ad.obsmKeys()).join(', ') || 'nothing'}. Without positions this is single-cell data: prepare it with --kind rnaseq, or name the key with --spatial-key`);
    if (pos.shape.length !== 2 || pos.shape[1] < 2 || pos.n !== ad.nObs) fail(`[${tag}] obsm['${o.spatialKey}'] has shape [${pos.shape.join(', ')}]: not (cells, 2)`);
    // ---- libraries (uns['spatial'])
    libs = [];
    if (await ad.isGroup('uns/spatial')) for (const k of await ad.keys('uns/spatial')) if (await ad.isGroup(`uns/spatial/${k}`)) libs.push(k);
    let lib = null;
    let rowList = null;
    if (libs.length > 1 && !o.library) fail(`[${tag}] uns['spatial'] holds ${libs.length} image libraries (sections merged into one object). SODA prepares one section at a time: give --library <name or number> (its rows are taken by obs['library_id']), or save each section to its own file`);
    if (libs.length) {
      if (o.library) {
        const s = String(o.library);
        lib = /^\d+$/.test(s) && Number(s) > 0 && Number(s) <= libs.length ? libs[Number(s) - 1] : s;
        if (!libs.includes(lib)) fail(`[${tag}] --library ${logName(o.library)}: not one of the ${libs.length} libraries (give a number 1 .. ${libs.length})`);
      } else lib = libs[0];
      if (libs.length > 1) {
        if (!(await ad.keys('obs')).includes('library_id')) fail(`[${tag}] several libraries but no obs['library_id'] to say which rows belong to which: save each section to its own file`);
        const lid = (await ad.column('obs', 'library_id')).strings();
        rowList = [];
        lid.forEach((v, i) => { if (v === lib) rowList.push(i); });
        if (!rowList.length) fail(`[${tag}] no row has obs['library_id'] == the library asked for`);
        log(`[${tag}] library ${libs.indexOf(lib) + 1} of ${libs.length}: ${rowList.length} of ${ad.nObs} rows`);
      }
    }
    rows = rowList ? Int32Array.from(rowList) : null;
    const nR = rows ? rows.length : ad.nObs;
    const rowAt = (i) => (rows ? rows[i] : i);
    sf = {};
    if (lib) {
      const d = (await ad.dict(`uns/spatial/${lib}/scalefactors`)) || {};
      for (const [k, v] of Object.entries(d)) {
        if (typeof v === 'number' || typeof v === 'boolean') sf[k] = Number(v);
        else if (Array.isArray(v) && v.length && (typeof v[0] === 'number' || typeof v[0] === 'boolean')) sf[k] = Number(v[0]);
      }
    }
    barcodes = Array.from({ length: nR }, (_, i) => ad.obsNames[rowAt(i)]);
    xy = new Float64Array(2 * nR);
    for (let i = 0; i < nR; i++) { const r = rowAt(i); xy[2 * i] = pos.data[r * pos.k]; xy[2 * i + 1] = pos.data[r * pos.k + 1]; }
    const head = barcodes.slice(0, 2000);
    visiumBc = barcodes.length > 0 && head.filter((b) => VISIUM_BC.test(b)).length >= 0.95 * Math.min(barcodes.length, 2000);
    // ---- µm per full-resolution pixel
    if (sf.microns_per_pixel) { mppFull = sf.microns_per_pixel; how = 'scalefactors microns_per_pixel'; }
    else if (visiumBc && sf.spot_diameter_fullres) {
      mppFull = VISIUM_SPOT_UM / sf.spot_diameter_fullres;
      how = 'classic Visium assumed (Visium barcodes and a spot diameter in the scale factors): 55 µm spots';
    } else if (o.coordsUm) { mppFull = o.coordsUm; how = '--coords-um'; }
    // ---- the image
    if (o.image) {
      const r = await imageSource(tree, o.image, { ...o, scratch }, log, tag);
      P.source = r.source; P.colors = r.colors;
      scale = Number(o.imageScale || 1.0);
      const s = scale;
      toPx = (x, y) => [x * s, y * s];
      log(`[${tag}] image: --image, ${P.source.width} x ${P.source.height} px; positions x ${fmtG(scale)}`);
    } else {
      let img = null, res = null;
      if (lib) {
        for (const r of [o.imageRes, ...['hires', 'lowres'].filter((x) => x !== o.imageRes)]) {
          img = await ad.image(`uns/spatial/${lib}/images/${r}`);
          if (img) { res = r; break; }
        }
      }
      if (img) {
        const sfk = `tissue_${res}_scalef`;
        if (!sf[sfk]) fail(`[${tag}] the ${res} image has no scalefactors ${sfk}: its pixels cannot be matched to obsm['spatial']; give the full-resolution image with --image`);
        scale = sf[sfk];
        P.source = arrayImageSource(img, tag);
        const s = scale;
        toPx = (x, y) => [x * s, y * s];
        log(`[${tag}] image: uns['spatial'] ${res} image, ${P.source.width} x ${P.source.height} px, positions x ${fmtG(scale)} (${sfk})`
          + (res !== o.imageRes ? ' - the other one is not used' : ''));
      } else {
        const spacing = medianSpacing(xy);
        const bg = densityBackground(xy, mppFull, spacing, o.backgroundUm, sf.spot_diameter_fullres ? 'spot' : 'cell', log, tag);
        P.source = bg.source; toPx = bg.toPx; P.background = bg.background;
        scale = (bg.um && mppFull) ? 1.0 / (bg.um / mppFull) : null;
      }
    }
    if (o.pixelSize) {
      P.pixelSizeUm = Number(o.pixelSize); how = '--pixel-size';
      log(`[${tag}] pixel size ${P.pixelSizeUm.toFixed(4)} µm (--pixel-size)`);
    } else if (mppFull && scale) {
      P.pixelSizeUm = mppFull / scale;
      log(`[${tag}] pixel size ${P.pixelSizeUm.toFixed(4)} µm (${how})`);
    } else if (P.source.pixelSizeUm && o.image) {
      P.pixelSizeUm = Number(P.source.pixelSizeUm); how = 'the --image file';
      log(`[${tag}] pixel size ${P.pixelSizeUm.toFixed(4)} µm (from the --image file)`);
    } else if (!P.background) {
      log(`[${tag}] no pixel size from the file (no microns_per_pixel, not classic Visium): give --pixel-size or --coords-um for the scale bar`);
    }
    P.imaging = !isPhoto(P.source) && !P.background;
    // ---- counts, genes, clusterings
    const rc = await readCounts(ad, o.matrix, tag, log, { rows, scratch, budgetBytes });
    X = rc;
    ({ cols, colors } = o.noUserClusters ? { cols: new Map(), colors: new Map() } : await obsClusterings(ad, rows));
    if (!o.noUserClusters) {
      const u = await ad.obsm('X_umap');
      if (u && u.shape.length === 2 && u.k >= 2 && u.n === ad.nObs) {
        umap = new Float64Array(2 * nR);
        for (let i = 0; i < nR; i++) { const r = rowAt(i); umap[2 * i] = u.data[r * u.k]; umap[2 * i + 1] = u.data[r * u.k + 1]; }
      }
    }
  } finally {
    ad.close();
  }
  const nR = barcodes.length;
  const xyPx = new Float64Array(2 * nR);
  for (let i = 0; i < nR; i++) { const [a, b] = toPx(xy[2 * i], xy[2 * i + 1]); xyPx[2 * i] = a; xyPx[2 * i + 1] = b; }
  // ---- what the rows are
  const hdBin = sf.bin_size_um;
  let kind = o.layerKind;
  if (kind === 'auto') kind = (sf.spot_diameter_fullres || hdBin) ? 'spots' : 'cells';
  let spotPx;
  if (sf.spot_diameter_fullres && scale) spotPx = sf.spot_diameter_fullres * scale;
  else if (hdBin && P.pixelSizeUm) spotPx = hdBin / P.pixelSizeUm;
  else spotPx = medianSpacing(xyPx);
  let key, label, binUm;
  if (kind === 'spots' && hdBin) { key = `${String(Math.round(hdBin)).padStart(3, '0')}um`; label = `${fmtG(hdBin)} µm bins`; binUm = Number(hdBin); }
  else if (kind === 'spots') { key = 'spots'; binUm = null; label = how.startsWith('classic Visium') ? 'Visium spots (55 µm)' : 'Spots'; }
  else { key = 'cells'; label = 'Cells'; binUm = null; }
  const plat = (visiumBc && key === 'spots' && !hdBin) ? 'visium' : 'anndata';
  P.block = { source: ad.kind === 'h5ad' ? 'h5ad' : 'zarr', counts: X.where, countsAreIntegers: X.counts,
    positions: `obsm ${o.spatialKey}`, libraries: libs.length, pixelSize: how || null, rows: nR, rowsTotal: ad.nObs };
  P.finish = async ({ pixelSizeUm }) => {
    const layer = await writeLayer({ key, label, xyPx, matrix: X.matrix, genes: X.genes, barcodes, spotPx, mpp: pixelSizeUm,
      kind: kind === 'cells' ? 'cells' : null, binUm, extra: { platform: plat }, log, tag });
    const t = userTables(barcodes, cols, colors, umap, log, tag, key);
    const userSpecs = new Map();
    if (t) userSpecs.set(key, userSpec(t));
    return { layers: [layer], userSpecs, molecules: null };
  };
  return P;
}
