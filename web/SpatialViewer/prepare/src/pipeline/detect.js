// What kind of dataset did the user give us? A port of the file-pattern rules of SODA's detect.py
// (reference/soda-main/detect.py, pinned; INVENTORY 2.11) onto the src/input tree (folder, files, .zip, .tar,
// .tar.gz members). Only names and sizes are used, plus a few small peeks where SODA peeks too: the first TIFF
// directory, an .h5ad's obsm keys, a zarr store's top attributes, a PNG header, scalefactors_json.json.
// Heavy heuristics that read big files are not ported.
//
//   const rep = await detect(tree, { kind, overrides, peek = true, log })
//   rep = { verdict: 'certain'|'ambiguous'|'incomplete'|'unknown', reason, message, kind, variant, label,
//           candidates: [cand], datasets: [{ verdict, kind, label, root, candidates, ... }], extras, suggestions }
//   cand = { kind, variant, label, root, status: 'complete'|'incomplete', evidence: [{what, where, detail}],
//            missing: [{what, arg, fix}], choices: [{arg, why, options: [{path, size, note}]}], notes, args }
//   cand.args holds TREE paths (src, image, outs, gef, cellbin, ...), what the kind's runner reads.
//
// Differences from SODA's detect (on purpose): zip / tar / tar.gz downloads are read as they are (the input
// layer mounts their members as folders), so a zipped Xenium output is a dataset here, not "unzip it first".

export const PLATFORM_KINDS = ['visium', 'xenium', 'cosmx', 'merscope', 'stereoseq', 'geomx'];
export const GENERIC_KINDS = ['akoya', 'tiff', 'rnaseq', 'anndata', 'omezarr', 'spatialdata'];
export const STD_KINDS = ['anndata', 'omezarr', 'spatialdata'];
export const KINDS = [...PLATFORM_KINDS, ...GENERIC_KINDS];
export const ALIASES = {
  proteomics_file: 'tiff', proteomics_markers: 'akoya', scrnaseq: 'rnaseq', qptiff: 'tiff', 'ome-tiff': 'tiff', ometiff: 'tiff',
  he: 'tiff', 'h&e': 'tiff', visiumhd: 'visium', 'visium-hd': 'visium', visium_hd: 'visium', h5ad: 'rnaseq', '10x': 'rnaseq',
  codex: 'tiff', phenocycler: 'tiff', 'stereo-seq': 'stereoseq', saw: 'stereoseq', 'ome-zarr': 'omezarr', 'ome.zarr': 'omezarr',
  ome_zarr: 'omezarr', ngff: 'omezarr', zarr: 'omezarr', 'spatial-data': 'spatialdata', spatial_data: 'spatialdata',
  sdata: 'spatialdata', 'anndata-zarr': 'anndata', 'spatial-h5ad': 'anndata', squidpy: 'anndata', 'ann-data': 'anndata',
};
export const KIND_WORDS = {
  visium: 'Visium (Space Ranger output)', xenium: 'Xenium output folder', cosmx: 'CosMx flat files',
  merscope: 'MERSCOPE region folder', stereoseq: 'Stereo-seq (SAW output)', geomx: 'GeoMx DSP study',
  akoya: 'one TIFF per marker', tiff: 'one image file', rnaseq: 'single-cell RNA-seq', anndata: 'spatial AnnData',
  omezarr: 'OME-Zarr image', spatialdata: 'SpatialData store',
};
export const NEEDS = {
  visium: "Space Ranger's outs folder (binned_outputs/square_NNNum/ for Visium HD, or filtered_feature_bc_matrix.h5 + spatial/tissue_positions for classic Visium) and the full-resolution image given to spaceranger",
  xenium: 'a Xenium output folder with morphology_focus/*.ome.tif, or with cells (cells table + cell_feature_matrix) and / or transcripts without the stain images',
  cosmx: 'CosMx flat files: *_exprMat_file + *_metadata_file and / or *_tx_file (csv, csv.gz or parquet)',
  merscope: 'a MERSCOPE region folder: detected_transcripts, cell_by_gene + cell_metadata and / or images/mosaic_*.tif',
  stereoseq: 'the registered image <SN>_<stain>_regist.tif and a .gef / .gem(.gz) / .cellbin.gef file',
  geomx: '*.dcc files (or a zip of them), a *.pkc probe kit file and an annotation sheet with a Sample_ID column',
  akoya: 'a folder of TIFF files, one per marker, all the same size',
  tiff: 'one image file (.qptiff, .ome.tif, .tif, .tiff, .btf)',
  rnaseq: 'an .h5ad with a UMAP in obsm, or a 10x matrix folder (matrix.mtx, features.tsv, barcodes.tsv) with a UMAP CSV',
  anndata: "an .h5ad file or an AnnData .zarr folder with the positions in obsm['spatial']",
  omezarr: 'an OME-Zarr image folder (.zattrs with multiscales, or zarr.json)',
  spatialdata: 'a SpatialData .zarr folder with a table in tables/ annotating a shapes element',
};
export const KIND_ARGS = {
  visium: ['image', 'outs'], xenium: ['src'], cosmx: ['src'], merscope: ['src', 'cells_dir'],
  stereoseq: ['image', 'gef', 'gem', 'cellbin', 'tissue_mask'], geomx: ['dcc', 'pkc', 'annotation', 'image'],
  akoya: ['src'], tiff: ['src'], rnaseq: ['h5ad', 'mtx', 'umap', 'obs'], anndata: ['src', 'image'], omezarr: ['src'], spatialdata: ['src'],
};
const OVERRIDE_FLAGS = ['images', 'embedding', 'library', 'series', 'table', 'region', 'coordinate_system', 'image_element'];
const MAX_PEEKS = 60;
const TIFF_RX = /\.(tif|tiff|btf|qptiff)$/i;
const TABLE_EXT = '\\.(?:parquet|csv\\.gz|csv)$';
const SQUARE = /^square_(\d+)um$/;
const POSITIONS = ['tissue_positions.parquet', 'tissue_positions.csv', 'tissue_positions_list.csv'];
const MOSAIC = /^mosaic_(.+)_z(\d+)\.tiff?$/i;
const CX_TABLE = new RegExp('^(.*?)(exprmat_file|metadata_file|fov_positions_file|tx_file)' + TABLE_EXT, 'i');
const CX_ROLE = { exprmat_file: 'matrix', metadata_file: 'cells', fov_positions_file: 'fov_positions', tx_file: 'transcripts' };
const CX_IMG = { morphology2d: 'morphology', rawmorphologyimages: 'zstack', resegmentationimages: 'zstack', cellcomposite: 'composite', celllabels: 'labels' };
const CX_OTHER = ['compartmentlabels', 'celloverlay'];
const CX_FOV = /(?:^|_)F(\d{1,5})(?:_Z(\d{1,4}))?\.(?:jpe?g|png|tiff?)$/i;
const ST_IMG = /^(.+?)_([^_]+)_regist\.tiff?$/i;
const ST_MASK = /^(.+?)_([^_]+)_tissue_cut\.tiff?$/i;
const ST_STAINS = ['he', 'h&e', 'ssdna', 'dapi'];
const SD_ELEMENTS = ['images', 'labels', 'shapes', 'points', 'tables'];

export function normKind(kind) {
  if (!kind) return null;
  let k = String(kind).trim().toLowerCase();
  k = ALIASES[k] || k;
  return KINDS.includes(k) ? k : null;
}

// ------------------------------------------------------------------------- path helpers
const join = (rel, ...names) => [rel, ...names].filter((s) => s !== '' && s != null).join('/');
const parentOf = (rel) => { const i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); };
const nameOf = (rel) => rel.slice(rel.lastIndexOf('/') + 1);
const depthOf = (rel) => (rel ? rel.split('/').length : 0);
const under = (rel, root) => root === '' || rel === root || rel.startsWith(root + '/');
function lca(rels) {
  if (!rels.length) return '';
  let parts = rels[0].split('/');
  for (const r of rels.slice(1)) {
    const q = r.split('/');
    let i = 0;
    while (i < parts.length && i < q.length && parts[i] === q[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.filter(Boolean).join('/');
}
const lowerCmp = (a, b) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; };
const mb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e5 ? `${(n / 1e6).toFixed(1)} MB` : `${n.toLocaleString('en-US')} bytes`);
const first = (files, ...names) => names.find((n) => files.has(n)) ?? null;
function table(files, stem) {
  const rx = new RegExp(`(?:${stem})${TABLE_EXT}`, 'i');
  const rank = (n) => { const s = n.slice(n.lastIndexOf('.')).toLowerCase(); return s === '.parquet' ? 0 : s === '.gz' ? 1 : s === '.csv' ? 2 : 3; };
  const hits = [...files.keys()].filter((n) => rx.test(n)).sort((a, b) => rank(a) - rank(b) || lowerCmp(a, b));
  return hits[0] ?? null;
}
export const isTiffName = (n) => TIFF_RX.test(n);
export const isTranscriptsStore = (n) => String(n).toLowerCase().endsWith('transcripts.zarr.zip');

// ------------------------------------------------------------------------- the listing
/** Folders and files of the tree: archives (.zip, .tar, peeked .tar.gz) are folders too. */
export class Listing {
  constructor() { this.files = new Map(); this.dirs = new Map(); this.nFiles = 0; this.single = null; this.archives = []; }
  _ensure(d) {
    if (this.files.has(d)) return;
    this.files.set(d, new Map()); this.dirs.set(d, new Set());
    if (d !== '') { const p = parentOf(d); this._ensure(p); this.dirs.get(p).add(nameOf(d)); }
  }
  addFile(path, size) { const d = parentOf(path); this._ensure(d); this.files.get(d).set(nameOf(path), size); this.nFiles++; }
  addDir(path) { this._ensure(path); }
  f(d) { return this.files.get(d) || new Map(); }
  d(d) { return this.dirs.get(d) || new Set(); }
  below(root, maxDepth = 99) { return [...this.files.keys()].filter((r) => under(r, root) && depthOf(r) - depthOf(root) <= maxDepth); }
}

export async function listTree(tree, { peekTgz = true, log = () => {} } = {}) {
  const L = new Listing();
  L._ensure('');
  const all = tree.list();
  for (const info of all) {
    if (info.type === 'zip' || info.type === 'tar') {
      L.addFile(info.path, info.size);          // as SODA sees it: a file ...
      if (info.expanded) L.addDir(info.path);   // ... whose members this tree reads as a folder
      L.archives.push(info.path);
    } else if (info.type === 'tgz') {
      L.addFile(info.path, info.size);
      L.archives.push(info.path);
      if (peekTgz && !info.expanded) {
        try {
          const members = await tree.peek(info.path, { maxEntries: 2000, maxBytes: 512 << 20 });
          for (const m of members) L.addFile(m.path, m.size);
          L.addDir(info.path);
        } catch (e) { log(`[detect] ${info.path}: could not look inside (${e.message || e})`); }
      }
    } else L.addFile(info.path, info.size);
  }
  if (all.length === 1 && all[0].type === 'file') L.single = all[0].path;
  return L;
}

// ------------------------------------------------------------------------- small peeks
class Ctx {
  constructor(tree, L, ov, opts) { this.tree = tree; this.t = L; this.ov = ov || {}; this.peeks = 0; this.peek = opts.peek !== false; this.opts = opts; }
  async tiff(path) {
    if (!this.peek || this.peeks >= MAX_PEEKS || !this.tree) return null;
    this.peeks++;
    return tiffInfo(this.tree, path, this.opts.openImage);
  }
  async tiffOk(path) { const i = await this.tiff(path); return i && !i.error ? i : null; }
}

async function tiffInfo(tree, path, openImageFn) {
  try {
    const open = openImageFn || (await import('../tiff/index.js')).openImage;
    const src = await tree.file(path);
    const img = await open([src], { rgbSplit: false, kind: 'tiff' });
    const d = img.describe ? img.describe() : {};
    const info = { width: img.width, height: img.height, rgb: !!img.isRgb, dtype: img.dtype, channels: img.nchannels,
      names: img.names, pixelSizeUm: img.pixelSizeUm ?? null, ome: /ome/i.test(d.format || d.layout || '') || /\.ome\.tiff?$/i.test(path),
      qptiff: /\.qptiff$/i.test(path) || /qptiff|qpi/i.test(String(d.format || '')), compression: d.compression ?? null };
    if (img.close) await img.close();
    return info;
  } catch (e) { return { error: e.name || 'Error', message: e.message }; }
}

function tiffVariant(path, info) {
  const low = path.toLowerCase();
  if (!info || info.error) return low.endsWith('.qptiff') ? ['qptiff', 'QPTIFF scan (not opened)'] : ['tiff', 'TIFF image (not opened)'];
  const size = `${info.width.toLocaleString('en-US')} x ${info.height.toLocaleString('en-US')} px`;
  if (info.qptiff) return ['qptiff', `QPTIFF scan, ${info.channels} channels, ${size}`];
  if (info.rgb && info.channels === 1) return ['he', `RGB image (H&E or other brightfield), ${size}`];
  if (info.channels > 1) return info.ome ? ['ome-tiff', `OME-TIFF, ${info.channels} channels, ${size}`] : ['tiff-stack', `TIFF stack, ${info.channels} channels, ${size}`];
  return ['single-channel', `one grey channel, ${size}`];
}

async function smallBytes(tree, path, n) {
  try { const s = await tree.file(path); return await s.read(0, Math.min(n, s.size)); } catch (_) { return null; }
}
async function smallJson(tree, path) {
  try { return JSON.parse(new TextDecoder().decode(await tree.bytes(path, { gunzip: false, maxBytes: 8 << 20 }))); } catch (_) { return null; }
}
async function pngSize(tree, path) {
  const b = await smallBytes(tree, path, 24);
  if (!b || b.length < 24 || b[0] !== 0x89 || b[1] !== 0x50) return null;
  const v = new DataView(b.buffer, b.byteOffset, 24);
  return [v.getUint32(16), v.getUint32(20)];
}
async function csvFirstCell(tree, path) {
  const b = await smallBytes(tree, path, 4096);
  if (!b) return null;
  let s = new TextDecoder().decode(b).replace(/^﻿/, '');
  s = s.split(/\r?\n/)[0];
  return s.split(',')[0].trim().replace(/^"|"$/g, '').trim().toLowerCase();
}
export function pickEmbedding(keys, want = 'X_umap') {
  keys = keys.filter((k) => !k.toLowerCase().includes('spatial'));
  if (keys.includes(want)) return want;
  const tiers = [['umap'], ['tsne', 't-sne'], ['phate', 'draw_graph', 'fa2', 'forceatlas', 'mde', 'densmap', 'trimap', 'pacmap'], ['pca']];
  for (const words of tiers) {
    const hit = keys.filter((k) => words.some((w) => k.toLowerCase().includes(w))).sort();
    if (hit.length) return hit[0];
  }
  return null;
}
async function h5adObsm(ctx, path) {
  if (!ctx.peek || !ctx.tree) return null;
  let h = null;
  try {
    const src = await ctx.tree.file(path);
    if (typeof src.readSync !== 'function') return null;       // the page's main thread: HDF5 needs a worker
    const { openH5 } = await import('../input/index.js');
    h = await openH5(src);
    if (!h.has('X') && !h.has('obs')) return { error: 'no X / obs group: not an AnnData file' };
    const libs = h.has('uns/spatial') && h.kind('uns/spatial') === 'group' ? h.keys('uns/spatial').filter((k) => h.kind(`uns/spatial/${k}`) === 'group') : [];
    const obsm = h.has('obsm') ? h.keys('obsm').slice().sort() : [];
    let shape = null;
    try {
      if (h.kind('X') === 'dataset') shape = h.info('X').shape;
      else { const a = h.attrs('X'); if (a.shape) shape = Array.from(a.shape, Number); else if (a.h5sparse_shape) shape = Array.from(a.h5sparse_shape, Number); }
    } catch (_) { /* shape is only shown */ }
    return { obsm, libraries: libs.length, shape };
  } catch (e) {
    return { error: `not a readable HDF5 file (${e.name || 'Error'})` };
  } finally { try { if (h) h.close(); } catch (_) {} }
}

// ------------------------------------------------------------------------- candidates
function cand(kind, variant, label, root, isFile = false) {
  return { kind, variant, label, root, status: 'complete', evidence: [], missing: [], choices: [], notes: [], args: {}, info: {},
    _file: isFile, _claimDirs: [], _claimFiles: [] };
}
const ev = (c, what, where, detail = '') => c.evidence.push({ what, where: where || '.', detail });
const miss = (c, what, arg = null, fix = '') => c.missing.push({ what, arg, fix });
const choice = (c, arg, why, options) => c.choices.push({ arg, why, options });

// ---- xenium
function findXenium(cx) {
  const t = cx.t, out = [];
  for (const [rel, f] of t.files) {
    if (t.single) break;
    const d = t.d(rel);
    const stains = d.has('morphology_focus') ? [...t.f(join(rel, 'morphology_focus')).keys()].filter((n) => n.toLowerCase().includes('.ome.tif')).sort() : [];
    const cells = first(f, 'cells.parquet', 'cells.csv.gz', 'cells.csv');
    const mdir = d.has('cell_feature_matrix') ? t.f(join(rel, 'cell_feature_matrix')) : new Map();
    const matrix = f.has('cell_feature_matrix.h5') ? 'cell_feature_matrix.h5' : (first(mdir, 'matrix.mtx.gz', 'matrix.mtx') ? 'cell_feature_matrix/' : null);
    const tx = first(f, 'transcripts.parquet', 'transcripts.zarr.zip') || (d.has('transcripts.zarr') ? 'transcripts.zarr' : null);
    const old = first(f, 'morphology_focus.ome.tif', 'morphology_mip.ome.tif');
    const strong = f.has('experiment.xenium') || matrix || tx === 'transcripts.zarr.zip' || tx === 'transcripts.zarr' || f.has('cells.zarr.zip') || old;
    const weak = ['transcripts.parquet', 'cells.parquet', 'cells.csv.gz', 'cell_boundaries.parquet', 'nucleus_boundaries.parquet', 'morphology.ome.tif', 'gene_panel.json'].filter((n) => f.has(n)).length;
    if (!(stains.length || strong || weak >= 2)) continue;
    const hasCells = !!(cells && matrix);
    const parts = [...(hasCells ? ['cells'] : []), ...(tx ? ['molecules'] : [])];
    const imageFile = old || (f.has('morphology.ome.tif') ? 'morphology.ome.tif' : null);
    const noImage = !stains.length && !!strong && !imageFile && !!(hasCells || tx);
    const c = cand('xenium', parts.join('+') || 'stains', 'Xenium (' + [...(stains.length ? ['stains'] : []), ...parts, ...(noImage ? ['no stain images'] : [])].join(', ') + ')', rel);
    c.info = { stains: stains.length, cells, matrix, transcripts: tx };
    if (stains.length) {
      ev(c, 'stain images', join(rel, 'morphology_focus') + '/', `${stains.length} file(s): ${stains.slice(0, 4).join(', ')}${stains.length > 4 ? ' ...' : ''}`);
      c._claimDirs.push(join(rel, 'morphology_focus'));
    } else if (noImage) c.notes.push(`no stain images (morphology_focus/*.ome.tif): drawn on a ${tx ? 'transcript' : 'cell'} density background instead`);
    else {
      const why = imageFile ? ` (${imageFile} without morphology_focus/ is the single-file layout of Xenium Onboard Analysis 1.x: the xenium reader needs the morphology_focus/ folder of 2.0 and later; the file can be prepared on its own as "one image file")` : '';
      miss(c, 'the stain images morphology_focus/*.ome.tif' + why, null, 'copy the morphology_focus folder of the Xenium output into this folder');
    }
    if (f.has('experiment.xenium')) ev(c, 'pixel size', join(rel, 'experiment.xenium'));
    else if (noImage) c.notes.push("no experiment.xenium: Xenium's usual pixel size (0.2125 µm) is taken for the background's grid");
    else c.notes.push("no experiment.xenium: the pixel size comes from the image's own OME metadata");
    if (hasCells) {
      ev(c, 'cells layer', rel, `${cells} + ${matrix}`);
      const ol = first(f, 'cell_boundaries.parquet', 'cell_boundaries.csv.gz', 'cell_boundaries.csv', 'cells.zarr.zip');
      if (ol) {
        const nuc = first(f, 'nucleus_boundaries.parquet', 'nucleus_boundaries.csv.gz', 'nucleus_boundaries.csv');
        ev(c, 'cell outlines', join(rel, ol), nuc && ol !== 'cells.zarr.zip' ? `+ ${nuc}` : '');
      }
    } else {
      const lack = [['cells.parquet / cells.csv.gz', cells], ['cell_feature_matrix', matrix]].filter(([, v]) => !v).map(([n]) => n);
      c.notes.push('no ' + lack.join(' and no ') + ': no cells layer');
    }
    if (d.has('cell_feature_matrix')) c._claimDirs.push(join(rel, 'cell_feature_matrix'));
    for (const z of ['transcripts.zarr.zip', 'cells.zarr.zip', 'analysis.zarr.zip', 'transcripts.zarr', 'cells.zarr']) if (d.has(z)) c._claimDirs.push(join(rel, z));
    if (tx) ev(c, 'molecules layer', join(rel, tx)); else c.notes.push('no transcripts file: no molecules layer');
    if (f.has('Custom_annotation.geojson')) ev(c, 'overlay', join(rel, 'Custom_annotation.geojson'));
    c.args.src = rel;
    out.push(c);
  }
  // a lone transcripts store given on its own
  if (t.single && isTranscriptsStore(nameOf(t.single))) {
    const c = cand('xenium', 'molecules', 'Xenium (molecules, no stain images)', t.single, true);
    ev(c, 'molecules layer', t.single, 'a Xenium transcripts store on its own');
    c.notes.push('no stain images (morphology_focus/*.ome.tif): drawn on a transcript density background instead');
    c.args.src = t.single;
    out.push(c);
  }
  return out;
}

// ---- visium
async function visiumExpect(cx, outs, squares) {
  const t = cx.t;
  if (!cx.peek) return null;
  for (const sp of [join(outs, 'spatial'), ...squares.map((s) => join(outs, 'binned_outputs', s, 'spatial'))]) {
    const f = t.f(sp);
    if (!f.has('scalefactors_json.json')) continue;
    const png = f.has('tissue_hires_image.png') ? sp : (t.f(join(outs, 'spatial')).has('tissue_hires_image.png') ? join(outs, 'spatial') : null);
    if (png == null) continue;
    const j = await smallJson(cx.tree, join(sp, 'scalefactors_json.json'));
    const sf = j ? Number(j.tissue_hires_scalef) : NaN;
    const size = await pngSize(cx.tree, join(png, 'tissue_hires_image.png'));
    if (size && sf > 0) return { width: size[0] / sf, height: size[1] / sf, tol: 1.0 / sf + 2.0 };
  }
  return null;
}

async function findVisium(cx) {
  const t = cx.t, found = [];
  for (const rel of [...t.files.keys()].sort((a, b) => depthOf(a) - depthOf(b))) {
    if (found.some(([o]) => under(rel, o))) continue;
    const d = t.d(rel);
    const squares = d.has('binned_outputs') ? [...t.d(join(rel, 'binned_outputs'))].filter((s) => SQUARE.test(s)).sort() : [];
    const sp = d.has('spatial') ? t.f(join(rel, 'spatial')) : new Map();
    const classic = [...POSITIONS, 'scalefactors_json.json', 'tissue_hires_image.png'].some((n) => sp.has(n));
    if (squares.length || classic) found.push([rel, squares, sp]);
  }
  const out = [];
  for (const [rel, squares, sp] of found) {
    const f = t.f(rel), d = t.d(rel), name = nameOf(rel);
    const parName = nameOf(parentOf(rel));
    if (SQUARE.test(name) && parName === 'binned_outputs' && !squares.length) {
      const c = cand('visium', 'visium-hd', 'one bin-size folder of a Visium HD run', rel);
      ev(c, 'one Visium HD bin folder', rel + '/');
      miss(c, `this is binned_outputs/${name}, one bin size of a Visium HD run: give the outs folder (two levels up) so that every bin size is read`, null, 'give the outs folder instead');
      out.push(c);
      continue;
    }
    const layers = [], bad = [];
    for (const s of squares) {
      const base = join(rel, 'binned_outputs', s);
      const lack = [...(t.f(base).has('filtered_feature_bc_matrix.h5') ? [] : ['filtered_feature_bc_matrix.h5']),
        ...(t.f(join(base, 'spatial')).has('tissue_positions.parquet') ? [] : ['spatial/tissue_positions.parquet'])];
      if (lack.length) bad.push(`binned_outputs/${s}: no ` + lack.join(' and no '));
      else layers.push(`${String(parseInt(SQUARE.exec(s)[1], 10)).padStart(3, '0')}um`);
    }
    const pos = first(sp, ...POSITIONS);
    let h5 = f.has('filtered_feature_bc_matrix.h5');
    if (!h5) h5 = [...f.keys()].filter((n) => n.endsWith('_filtered_feature_bc_matrix.h5')).length === 1;
    if (h5 && pos) layers.push('spots');
    else if (!squares.length) {
      if (!h5) bad.push('no filtered_feature_bc_matrix.h5' + (d.has('filtered_feature_bc_matrix') ? ' (only the matrix folder filtered_feature_bc_matrix/ is here: the Visium reader reads the .h5 file)' : ''));
      if (!pos) bad.push('no spatial/tissue_positions.parquet (or tissue_positions.csv / tissue_positions_list.csv)');
    }
    const hd = layers.some((k) => k !== 'spots') || squares.length > 0;
    const droot = rel && name.toLowerCase() === 'outs' ? parentOf(rel) : rel;
    const c = cand('visium', hd ? 'visium-hd' : 'visium', hd ? 'Visium HD' : 'Visium (classic, 55 µm spots)', droot);
    c.info = { layers, outs: rel };
    c._claimDirs.push(rel);
    if (layers.length) {
      ev(c, 'Space Ranger output', rel ? rel + '/' : '.', 'layers ' + layers.join(', '));
      c.notes.push(...bad.map((b) => b + ': that layer is skipped'));
      const more = layers.filter((k) => !['008um', '016um', 'spots'].includes(k));
      if (more.length && more.length < layers.filter((k) => k !== 'spots').length) c.notes.push('the 008um / 016um layers are built unless you choose others under "More options" (bins): ' + more.join(', ') + ' can be added');
    } else {
      ev(c, 'Space Ranger output', rel ? rel + '/' : '.', 'no complete count layer');
      for (const b of bad) miss(c, b);
    }
    c.args.outs = rel;
    // the image given to spaceranger: a TIFF near the outs folder (not inside spatial/ or binned_outputs/)
    if (cx.ov.image) { c.args.image = cx.ov.image; ev(c, 'full-resolution image (given by you)', cx.ov.image); out.push(c); continue; }
    const expect = await visiumExpect(cx, rel, squares);
    const tifs = [];
    for (const [r, ff] of t.files) {
      if (!under(r, droot) && !(droot === '' || false)) continue;
      if (/(^|\/)(spatial|binned_outputs|segmented_outputs|analysis)(\/|$)/.test(r.slice(rel.length))) continue;
      for (const [n, sz] of ff) if (isTiffName(n) || /\.btf$/i.test(n)) tifs.push({ path: join(r, n), size: sz });
    }
    // anywhere else in what was given (e.g. the image dropped next to the outs folder)
    if (!tifs.length) for (const [r, ff] of t.files) for (const [n, sz] of ff) if (isTiffName(n) && !/(^|\/)(spatial|binned_outputs)(\/|$)/.test(r)) tifs.push({ path: join(r, n), size: sz });
    const cyt = join(rel, 'spatial');
    for (const o of tifs) {
      if (expect) {
        const info = await cx.tiffOk(o.path);
        o.pixels = info ? `${info.width.toLocaleString('en-US')} x ${info.height.toLocaleString('en-US')}` : null;
        o.match = info ? (Math.abs(info.width - expect.width) <= expect.tol && Math.abs(info.height - expect.height) <= expect.tol) : null;
      }
    }
    const good = tifs.filter((o) => o.match);
    let pick = null, why = '';
    if (!tifs.length && expect && t.f(cyt).has('cytassist_image.tiff')) {
      const o = { path: join(cyt, 'cytassist_image.tiff'), size: t.f(cyt).get('cytassist_image.tiff') };
      const info = await cx.tiffOk(o.path);
      if (info && Math.abs(info.width - expect.width) <= expect.tol) { pick = o; why = 'the CytAssist image (a run without a microscope image)'; }
    }
    const pub = (o) => ({ path: o.path, size: o.size, sizeText: mb(o.size), note: o.match ? 'the size Space Ranger recorded' : o.match === false ? 'not the size Space Ranger recorded' : '' });
    if (pick) { /* chosen above */ } else if (!tifs.length) {
      miss(c, 'the full-resolution image given to `spaceranger count --image` (it is not inside the Space Ranger folder; add it next to the folder)', 'image', 'add the image file too; not tissue_hires_image.png, which is downscaled');
    } else if (expect && good.length === 1) { pick = good[0]; why = `its size ${pick.pixels} px is the one Space Ranger recorded`; }
    else if (expect && good.length > 1) choice(c, 'image', `${good.length} images have the size Space Ranger recorded; which one was given to spaceranger?`, good.map(pub));
    else if (tifs.length === 1) { pick = tifs[0]; why = 'the only TIFF next to the Space Ranger folder' + (expect && tifs[0].match === false ? ' (but not the size Space Ranger recorded: check it, or set the image scale)' : ''); }
    else choice(c, 'image', `${tifs.length} TIFF files are next to the Space Ranger folder; which one was given to spaceranger?`, tifs.map(pub));
    if (pick) { c.args.image = pick.path; ev(c, 'full-resolution image', pick.path, `${mb(pick.size)}; ${why}`); c._claimFiles.push(pick.path); }
    for (const o of tifs) c._claimFiles.push(o.path);
    out.push(c);
  }
  return out;
}

// ---- merscope
function findMerscope(cx) {
  const t = cx.t;
  const skip = ['images', 'result_tiles', 'cell_boundaries'];
  const txAt = new Map(), mosAt = new Map(), cellAt = new Map();
  for (const [rel, f] of t.files) {
    const n = table(f, 'detected_transcripts');
    if (n) txAt.set(rel, n);
    const mos = new Map();
    for (const fn of f.keys()) { const m = MOSAIC.exec(fn); if (m) { const z = parseInt(m[2], 10); if (!mos.has(z)) mos.set(z, new Map()); mos.get(z).set(m[1], fn); } }
    if (mos.size) {
      const root = rel && nameOf(rel) === 'images' ? parentOf(rel) : rel;
      if (!mosAt.has(root) || nameOf(rel) === 'images') mosAt.set(root, [rel, mos]);
    }
    const cbg = table(f, 'cell_by_gene'), cmeta = table(f, 'cell_metadata');
    if (cbg || cmeta) cellAt.set(rel, [cbg, cmeta]);
  }
  const roots = new Set([...txAt.keys(), ...mosAt.keys()]);
  const txOf = new Map([...txAt].map(([r, n]) => [r, [r, n]]));
  for (const r of [...txAt.keys()].sort()) {
    const p = parentOf(r);
    if (r && mosAt.has(p) && !txAt.has(p) && !skip.includes(nameOf(r).toLowerCase()) && [...txAt.keys()].filter((q) => q && parentOf(q) === p).length === 1) {
      roots.delete(r); txOf.set(p, [r, txAt.get(r)]); txOf.delete(r);
    }
  }
  const runs = new Map();
  for (const cd of [...cellAt.keys()].sort((a, b) => depthOf(a) - depthOf(b))) {
    let anc = cd, owner = null;
    for (let i = 0; i < 3; i++) { if (roots.has(anc)) { owner = anc; break; } if (!anc) break; anc = parentOf(anc); }
    if (owner === null) { roots.add(cd); owner = cd; }
    const restParts = cd.slice(owner.length).replace(/^\/+/, '').split('/').filter(Boolean);
    if (!restParts.some((p) => skip.includes(p.toLowerCase()))) { if (!runs.has(owner)) runs.set(owner, []); runs.get(owner).push(cd); }
  }
  const out = [];
  for (const r of [...roots].sort()) {
    const [imgRel, mos] = mosAt.get(r) || [null, new Map()];
    const tdir = imgRel !== null ? imgRel : join(r, 'images');
    const transform = t.f(tdir).has('micron_to_mosaic_pixel_transform.csv');
    const tx = txOf.get(r);
    const mine = runs.get(r) || [];
    const full = mine.filter((cd) => cellAt.get(cd).every(Boolean));
    let cellsDir = null, cellNote = null;
    const c = cand('merscope', '', '', r);
    if (cx.ov.cells_dir) cellsDir = 'given';
    else if (mine.includes(r) && cellAt.get(r).every(Boolean)) {
      cellsDir = r;
      const others = full.filter((cd) => cd !== r);
      if (others.length) cellNote = 'other segmentation runs here are not used: ' + others.map((o) => o.slice(r.length).replace(/^\//, '')).join(', ') + ' (the "cells folder" option picks one)';
    } else if (full.length === 1) cellsDir = full[0];
    else if (full.length > 1) choice(c, 'cells_dir', `${full.length} folders hold cell_by_gene + cell_metadata (segmentation runs); which one?`, full.map((cd) => ({ path: cd, size: [...t.f(cd).values()].reduce((a, b) => a + b, 0) })));
    const useImages = mos.size > 0 && transform && cx.ov.images !== 'none';
    const hasCells = cellsDir !== null || c.choices.length > 0;
    const parts = [...(useImages ? ['images'] : []), ...(hasCells ? ['cells'] : []), ...(tx ? ['molecules'] : [])];
    c.variant = parts.join('+') || 'nothing';
    c.label = 'MERSCOPE (' + (parts.join(', ') || 'nothing usable') + ')';
    c.info = { zPlanes: [...mos.keys()].sort((a, b) => a - b), stains: [...new Set([...mos.values()].flatMap((v) => [...v.keys()]))].sort() };
    if (mos.size) {
      ev(c, 'mosaic images', imgRel ? imgRel + '/' : '.', `${[...mos.values()].reduce((a, v) => a + v.size, 0)} file(s), z-planes ${c.info.zPlanes.join(', ')}, stains ${c.info.stains.join(', ')}`);
      if (imgRel !== r) c._claimDirs.push(imgRel); else for (const v of mos.values()) for (const fn of v.values()) c._claimFiles.push(join(imgRel, fn));
      if (transform) ev(c, 'pixel positions', join(tdir, 'micron_to_mosaic_pixel_transform.csv'));
      else if (cx.ov.images !== 'none') miss(c, `micron_to_mosaic_pixel_transform.csv next to the mosaic images (${tdir}/): without it the images cannot be placed`, 'images', 'copy it into the images folder, or set "images" to none under More options');
    } else c.notes.push('no images/mosaic_<stain>_z<k>.tif: a grey transcript-density background is used');
    if (tx) ev(c, 'molecules layer', join(tx[0], tx[1]), mb(t.f(tx[0]).get(tx[1])));
    else c.notes.push('no detected_transcripts file: no molecules layer');
    if (cellsDir !== null && cellsDir !== 'given') {
      ev(c, 'cells layer', cellsDir || '.', cellAt.get(cellsDir).join(' + '));
      const ol = [...t.f(cellsDir).keys()].sort().find((n) => /^(cell_boundaries|.*micron_space)\.parquet$/i.test(n)) || (t.d(cellsDir).has('cell_boundaries') ? 'cell_boundaries/' : null);
      if (ol) ev(c, 'cell outlines', join(cellsDir, ol));
      if (cellsDir !== r) c.args.cells_dir = cellsDir;
    } else if (!c.choices.length && !cx.ov.cells_dir) {
      const half = mine.filter((cd) => cellAt.get(cd).some(Boolean));
      c.notes.push((half.length ? 'only one of cell_by_gene / cell_metadata is here' : 'no cell_by_gene + cell_metadata') + ': no cells layer');
    }
    if (cellNote) c.notes.push(cellNote);
    if (!(tx || hasCells || useImages) && !c.missing.length) miss(c, 'detected_transcripts, or cell_by_gene + cell_metadata, or mosaic images with their transform file');
    c.args.src = r;
    out.push(c);
  }
  return out;
}

// ---- cosmx
function findCosmx(cx) {
  const t = cx.t;
  const tables = new Map(), prefixOf = new Map(), imgDirs = new Map();
  for (const [rel, f] of t.files) {
    for (const fn of f.keys()) {
      const m = CX_TABLE.exec(fn);
      if (m) {
        if (!tables.has(rel)) tables.set(rel, {});
        const role = CX_ROLE[m[2].toLowerCase()];
        (tables.get(rel)[role] ||= []).push(fn);
        if (!prefixOf.has(rel)) prefixOf.set(rel, new Set());
        prefixOf.get(rel).add(m[1].toLowerCase());
      }
    }
    const kind = rel ? CX_IMG[nameOf(rel).toLowerCase()] : null;
    if (kind) {
      const fovs = new Set([...f.keys()].map((fn) => CX_FOV.exec(fn)).filter(Boolean).map((m) => parseInt(m[1], 10)));
      if (fovs.size) imgDirs.set(rel, [kind, fovs.size]);
    }
  }
  const groups = [];
  for (const rel of [...tables.keys()].sort()) {
    const hit = groups.find((g) => [...g].some((o) => {
      const shared = [...prefixOf.get(rel)].filter((p) => p !== '' && prefixOf.get(o).has(p));
      const roles = Object.keys(tables.get(rel)).filter((k) => k in tables.get(o));
      return shared.length && !roles.length;
    }));
    if (hit) hit.add(rel); else groups.push(new Set([rel]));
  }
  const out = [], usedImg = new Set();
  const bases = groups.map((g) => lca([...g].sort()));
  groups.forEach((g, gi) => {
    let base = bases[gi];
    const imagesUnder = (root) => [...imgDirs].filter(([r]) => under(r, root) && r !== root);
    if (!imagesUnder(base).length) {
      let anc = base;
      for (let i = 0; i < 2; i++) {
        if (!anc) break;
        anc = parentOf(anc);
        const others = bases.filter((b) => b !== base && under(b, anc));
        if (imagesUnder(anc).length && !others.length && [...g].every((r) => depthOf(r) - depthOf(anc) <= 2)) { base = anc; break; }
      }
    }
    const roles = {};
    for (const rel of [...g].sort((a, b) => depthOf(a) - depthOf(b) || lowerCmp(a, b))) {
      for (const [role, names] of Object.entries(tables.get(rel))) {
        const stems = new Map();
        for (const n of names) { const s = n.replace(new RegExp(TABLE_EXT, 'i'), '').toLowerCase(); if (!stems.has(s)) stems.set(s, new Map()); stems.get(s).set(n, 0); }
        for (const s of [...stems.keys()].sort()) (roles[role] ||= []).push([rel, table(stems.get(s), '.*')]);
      }
    }
    const imgs = imagesUnder(base);
    for (const [r] of imgs) usedImg.add(r);
    const have = Object.fromEntries(['matrix', 'cells', 'fov_positions', 'transcripts'].map((k) => [k, (roles[k] || [null])[0]]));
    const kinds = {};
    for (const [, [k, nf]] of imgs) kinds[k] = Math.max(kinds[k] || 0, nf);
    const pictures = ['morphology', 'zstack', 'composite'].some((k) => k in kinds);
    const hasCells = !!(have.matrix && have.cells);
    const placed = pictures && !!(have.fov_positions || have.cells);
    const parts = [...(placed ? ['images'] : []), ...(hasCells ? ['cells'] : []), ...(have.transcripts ? ['molecules'] : [])];
    const c = cand('cosmx', parts.join('+') || 'nothing', 'CosMx (' + (parts.join(', ') || 'nothing usable') + ')', base);
    const words = { matrix: 'counts per cell', cells: 'cell table', fov_positions: 'FOV positions', transcripts: 'molecules layer' };
    for (const k of ['matrix', 'cells', 'fov_positions', 'transcripts']) {
      if (have[k]) ev(c, words[k], join(...have[k]), mb(t.f(have[k][0]).get(have[k][1])));
      if ((roles[k] || []).length > 1) choice(c, null, `${roles[k].length} *${k} tables are in this folder and the CosMx reader would take the first: keep one slide per folder`, roles[k].map((x) => ({ path: join(...x), size: t.f(x[0]).get(x[1]) })));
    }
    c.info = { fovs: Math.max(0, ...Object.values(kinds)), imageKinds: Object.keys(kinds) };
    if (Object.keys(kinds).length) ev(c, 'FOV images', base || '.', Object.entries(kinds).sort().map(([k, n]) => `${k} (${n} FOVs)`).join(', '));
    const pol = [...t.f(base).keys()].sort().find((n) => /[-_]polygons\.(parquet|csv\.gz|csv)$/i.test(n));
    if (hasCells && pol) ev(c, 'cell outlines', join(base, pol));
    else if (hasCells && 'labels' in kinds) ev(c, 'cell outlines', base || '.', 'traced from the CellLabels images');
    for (const r of t.below(base, 5)) if ([...Object.keys(CX_IMG), ...CX_OTHER].includes(nameOf(r).toLowerCase()) && r !== base) c._claimDirs.push(r);
    if (!pictures) c.notes.push('no FOV images (Morphology2D / CellComposite ...): a grey transcript-density background is used');
    else if (!placed) c.notes.push('FOV images but no *_fov_positions_file or *_metadata_file to place them: they are left out');
    if (!hasCells) c.notes.push('no cells layer (needs *_exprMat_file AND *_metadata_file)');
    if (!have.transcripts) c.notes.push('no *_tx_file: no molecules layer');
    if (!(have.transcripts || hasCells || placed)) miss(c, '*_tx_file, or *_exprMat_file with *_metadata_file, or FOV images with *_fov_positions_file');
    c.args.src = base;
    out.push(c);
  });
  const loose = new Map();
  for (const [r, [k, nf]] of imgDirs) if (!usedImg.has(r)) { const p = parentOf(r); if (!loose.has(p)) loose.set(p, {}); loose.get(p)[k] = nf; }
  for (const [base, kinds] of [...loose].sort()) {
    const c = cand('cosmx', 'images-only', 'CosMx FOV images without tables', base);
    ev(c, 'FOV images', base || '.', Object.entries(kinds).sort().map(([k, n]) => `${k} (${n} FOVs)`).join(', '));
    miss(c, 'the flat files (*_fov_positions_file or *_metadata_file place the FOV images; *_exprMat_file and *_tx_file give cells and molecules)');
    for (const r of t.below(base, 1)) if ([...Object.keys(CX_IMG), ...CX_OTHER].includes(nameOf(r).toLowerCase()) && r !== base) c._claimDirs.push(r);
    c.args.src = base;
    out.push(c);
  }
  return out;
}

// ---- stereoseq
function findStereoseq(cx) {
  const t = cx.t;
  const items = new Map();
  const add = (sn, x) => { if (!items.has(sn)) items.set(sn, []); items.get(sn).push(x); };
  for (const [rel, f] of t.files) {
    for (const fn of f.keys()) {
      const low = fn.toLowerCase();
      let m = ST_IMG.exec(fn);
      if (m) { add(m[1], ['image', rel, fn, m[2]]); continue; }
      m = ST_MASK.exec(fn);
      if (m) add(m[1], ['mask', rel, fn, m[2]]);
      else if (low.endsWith('.gef')) add(fn.split('.')[0], [low.includes('cellbin') ? 'cellbin' : 'gef', rel, fn, '']);
      else if (low.endsWith('.gem') || low.endsWith('.gem.gz')) add(fn.split('.')[0], ['gem', rel, fn, '']);
    }
  }
  for (const [sn, v] of [...items]) if (!v.some(([r]) => r !== 'mask')) items.delete(sn);
  const byRoot = new Map();
  for (const [sn, v] of items) { const r = lca([...new Set(v.map((x) => x[1]))].sort()); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(sn); }
  for (const [, sns] of byRoot) {
    const onlyImg = sns.filter((s) => items.get(s).every(([r]) => r === 'image' || r === 'mask'));
    const onlyCnt = sns.filter((s) => !items.get(s).some(([r]) => r === 'image'));
    if (sns.length === 2 && onlyImg.length === 1 && onlyCnt.length === 1) {
      items.get(onlyCnt[0]).push(...items.get(onlyImg[0])); items.delete(onlyImg[0]); sns.splice(sns.indexOf(onlyImg[0]), 1);
    }
  }
  const out = [];
  for (const [root, sns] of [...byRoot].sort()) {
    for (const sn of sns.sort()) {
      const v = items.get(sn);
      const c = cand('stereoseq', '', '', root);
      c.info.sn = sn;
      const pick = (role, rank, arg, what) => {
        const hits = v.filter(([r]) => r === role).map(([, rel, fn, st]) => [rank(fn, st), rel, fn]);
        if (!hits.length) return null;
        const best = Math.min(...hits.map((h) => h[0]));
        const top = hits.filter((h) => h[0] === best).sort((a, b) => depthOf(a[1]) - depthOf(b[1]) || lowerCmp(a[2], b[2]));
        if (top.length > 1 && !(arg in cx.ov)) { choice(c, arg, `${top.length} files could be the ${what}; which one?`, top.map(([, rel, fn]) => ({ path: join(rel, fn), size: t.f(rel).get(fn) }))); return 'open'; }
        return [top[0][1], top[0][2], hits.map((h) => h[2]).filter((fn) => fn !== top[0][2])];
      };
      const stainRank = (fn, st) => (ST_STAINS.includes(st.toLowerCase()) ? ST_STAINS.indexOf(st.toLowerCase()) : ST_STAINS.length);
      const nameRank = (...suf) => { const want = suf.map((s) => `${sn}${s}`.toLowerCase()); return (fn) => { const i = want.findIndex((w) => fn.toLowerCase() === w || fn.toLowerCase() === w + '.gz'); return i < 0 ? want.length : i; }; };
      const image = pick('image', stainRank, 'image', 'registered image');
      const gef = pick('gef', nameRank('.tissue.gef', '.raw.gef', '.gef'), 'gef', 'bin GEF');
      const gem = gef === null ? pick('gem', nameRank('.tissue.gem', '.gem'), 'gem', 'GEM file') : null;
      const cellbin = pick('cellbin', nameRank('.cellbin.gef', '.adjusted.cellbin.gef'), 'cellbin', 'cell bin GEF');
      const stain = image && image !== 'open' ? ST_IMG.exec(image[1] ? image[1] : '')?.[2]?.toLowerCase() || (ST_IMG.exec(image[1]) || [])[2] || '' : '';
      const mask = pick('mask', (fn, st) => (st.toLowerCase() === stain ? 0 : 1), 'tissue_mask', 'tissue mask');
      for (const [r, rel, fn] of v) if (r === 'image' || r === 'mask') c._claimFiles.push(join(rel, fn));
      const got = { image, gef, gem, cellbin, tissue_mask: mask };
      const words = { image: 'registered image', gef: 'bin layers', gem: 'bin layers (GEM text: slower than a GEF)', cellbin: 'cells layer', tissue_mask: 'tissue mask' };
      for (const [k, val] of Object.entries(got)) {
        if (val && val !== 'open') {
          c.args[k] = join(val[0], val[1]);
          ev(c, words[k], join(val[0], val[1]), k === 'gef' && val[1].toLowerCase().includes('.raw.') ? 'whole chip: cut to the tissue' : '');
          if (val[2].length) c.notes.push(`not used (${words[k].split(' (')[0]}): ` + val[2].slice(0, 4).join(', '));
        }
      }
      if (gef && v.some(([r]) => r === 'gem')) c.notes.push('the GEM file(s) are not needed: the GEF is read');
      const bins = !!(gef || gem), cells = !!cellbin;
      if (!image && !cx.ov.image) miss(c, `the registered image ${sn}_HE_regist.tif (or ${sn}_ssDNA_regist.tif / ${sn}_DAPI_regist.tif): one pixel per DNB, not the raw microscope image`, 'image', 'add the registered image');
      if (!(bins || cells) && !['gef', 'gem', 'cellbin'].some((k) => k in cx.ov)) miss(c, `a count file: ${sn}.tissue.gef / ${sn}.raw.gef, ${sn}.tissue.gem.gz or ${sn}.cellbin.gef`, 'gef', 'add a .gef, .gem or .cellbin.gef file');
      if (!bins) c.notes.push('no .gef / .gem: no bin layers');
      if (!cells) c.notes.push('no .cellbin.gef: no cells layer');
      const parts = [...(bins ? ['bins'] : []), ...(cells ? ['cells'] : [])];
      c.variant = parts.join('+') || 'image-only';
      c.label = `Stereo-seq (${parts.join(', ') || 'image only'})`;
      out.push(c);
    }
  }
  return out;
}

// ---- geomx
// detect.geomx_sheet_roles: the GeoMx column roles in the header of an annotation file, read with geomx's own
// header rules from the top of the file. null: could not be checked (no peeking); empty set: unreadable.
const normHead = (h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
function headRoles(cells, ROLES) {
  const n = cells.map(normHead), out = new Set();
  for (const [role, names] of Object.entries(ROLES)) if (names.some((nm) => n.includes(nm))) out.add(role);
  return out;
}
function headRow(rows, clean, ROLES) {
  for (const want of [['sample_id'], ['roi', 'segment']]) {
    for (let i = 0; i < Math.min(rows.length, 400); i++) {
      const cl = rows[i].map(clean), ro = headRoles(cl, ROLES);
      if (want.every((w) => ro.has(w)) && cl.filter((x) => x).length >= 2) return i;
    }
  }
  return null;
}
async function geomxSheetRoles(cx, path) {
  if (!cx.peek || !cx.tree) return null;
  let gx;
  try { gx = await import('../formats/geomx.js'); } catch (_) { return null; }
  const { openXlsx, clean, ROLES } = gx;
  try {
    if (/\.xls[xm]$/i.test(path)) {
      const wb = await openXlsx(await cx.tree.file(path));
      let best = null;
      for (const s of wb.sheets) {
        const top = await wb.rows(s.path, 60);
        const h = headRow(top, clean, ROLES);
        if (h === null) continue;
        const r = headRoles(top[h].map(clean), ROLES);
        if (r.has('sample_id')) return r;
        if (!best || !best.size) best = r;
      }
      return best || new Set();
    }
    const b = await smallBytes(cx.tree, path, 4 << 20);
    if (!b) return new Set();
    const lines = new TextDecoder('utf-8').decode(b).replace(/^﻿/, '').split(/\r\n|\r|\n/).slice(0, 400);
    const head = lines.slice(0, 60);
    const count = (ch) => head.reduce((a, ln) => a + ln.split(ch).length - 1, 0);
    const { parseCsv } = await import('../analysis/userclusters.js');
    const rows = parseCsv(lines.join('\n'), count('\t') > count(',') ? '\t' : ',');
    const h = headRow(rows, clean, ROLES);
    return h === null ? new Set() : headRoles(rows[h].map(clean), ROLES);
  } catch (_) { return new Set(); }
}

// the .zip a tree path is inside (the input layer opens zips as folders), or null
const zipOf = (rel) => { const m = /^((?:[^/]*\/)*?[^/]*\.zip)(?:\/|$)/i.exec(rel || ''); return m ? m[1] : null; };

async function findGeomx(cx) {
  const t = cx.t;
  const dccDirs = new Map();
  for (const [rel, f] of t.files) { const n = [...f.keys()].filter((x) => x.toLowerCase().endsWith('.dcc')).length; if (n) dccDirs.set(rel, n); }
  const pkcFiles = [];
  for (const [rel, f] of t.files) for (const n of [...f.keys()].sort()) if (n.toLowerCase().endsWith('.pkc')) pkcFiles.push([rel, n]);
  if (!dccDirs.size && !pkcFiles.length) return [];
  // a zip of .dcc files is mounted as a folder by the input layer: it is a dcc folder here
  const hasPkc = (root) => pkcFiles.some(([r]) => under(r, root));
  const roots = new Map();
  for (const src of [...dccDirs.keys()].sort()) {
    let anc = src;
    while (!hasPkc(anc) && anc) anc = parentOf(anc);
    const root = hasPkc(anc) ? anc : src;
    if (!roots.has(root)) roots.set(root, []);
    roots.get(root).push(src);
  }
  if (!roots.size) for (const [rel] of pkcFiles) if (!roots.has(rel)) roots.set(rel, []);
  const out = [];
  const sheetRx = /\.(xlsx|xlsm|csv|tsv)$|labworksheet.*\.txt$/i;
  for (const root of [...roots.keys()].sort()) {
    const dirs = roots.get(root);
    const scans = (r) => t.below(r, 4).flatMap((rel) => [...t.f(rel).keys()].sort().filter((n) => /\.ome\.tiff?$/i.test(n)).map((n) => [rel, n]));
    let top = root;
    if (!scans(top).length) {
      let anc = root;
      for (let i = 0; i < 3; i++) {
        if (!anc) break;
        anc = parentOf(anc);
        if ([...roots.keys()].some((r) => under(r, anc) && !under(r, root))) break;
        if (scans(anc).length) { top = anc; break; }
      }
    }
    const c = cand('geomx', '', '', top);
    const nDcc = dirs.reduce((a, d) => a + dccDirs.get(d), 0);
    // detect.py: loose .dcc folders first (a zip of them beside is not needed), else one zip read as it is
    const looseDirs = dirs.filter((d) => !zipOf(d)), zipDirs = dirs.filter((d) => zipOf(d));
    const dccZips = [...new Set(zipDirs.map(zipOf))].sort();
    if (looseDirs.length) {
      const dccRel = lca(looseDirs.slice().sort());
      c.args.dcc = dccRel;
      ev(c, 'DCC count files', dccRel ? dccRel + '/' : '.', `${looseDirs.reduce((a, d) => a + dccDirs.get(d), 0)} file(s)`);
      if (zipDirs.length) c.notes.push('the DCC zip here is not needed: the unzipped .dcc files are read');
    } else if (dccZips.length === 1) {
      c.args.dcc = lca(zipDirs.slice().sort());
      ev(c, 'DCC count files', dccZips[0], `a zip of ${nDcc} .dcc files (read as it is)`);
    } else if (dccZips.length > 1 && !cx.ov.dcc) {
      choice(c, 'dcc', `${dccZips.length} zips of .dcc files; which one?`,
        dccZips.map((z) => ({ path: lca(zipDirs.filter((d) => zipOf(d) === z).sort()), size: 0, note: z })));
    } else if (!cx.ov.dcc) miss(c, 'the *.dcc count files (a folder or a zip of them)', 'dcc', 'add the .dcc files');
    // probe kits: loose .pkc files, else zips of them (each zip is one file to the reader, as in detect.py)
    const pkAll = pkcFiles.filter(([r]) => under(r, top));
    const pkLoose = pkAll.filter(([r]) => !zipOf(r));
    const pkZips = [...new Set(pkAll.filter(([r]) => zipOf(r)).map(([r]) => zipOf(r)))].sort(lowerCmp);
    const membersOf = (z) => pkAll.filter(([r]) => zipOf(r) === z).map(([r, n]) => join(r, n));
    if (pkLoose.length) { c.args.pkc = pkLoose.map(([r, n]) => join(r, n)); ev(c, 'probe kit', lca([...new Set(pkLoose.map(([r]) => r))].sort()) || '.', pkLoose.map(([, n]) => n).join(', ')); }
    else if (pkZips.length) { c.args.pkc = pkZips; ev(c, 'probe kit', pkZips[0], 'a zip of .pkc files (read as it is)'); }
    else if (!cx.ov.pkc) miss(c, 'the probe kit file(s) *.pkc of the panel(s) on the slide', 'pkc', 'add the .pkc file');
    if (c.args.pkc && !cx.ov.pkc && cx.peek && cx.tree) {     // two versions of one panel stop the reader
      const panels = new Map(), per = new Map();
      for (const path of c.args.pkc) {
        const list = [];
        for (const f of pkLoose.length ? [path] : membersOf(path)) {
          const b = await smallBytes(cx.tree, f, 4096);
          const text = b ? new TextDecoder().decode(b).replace(/^﻿/, '') : '';
          const n = /"Name"[ ]*:[ ]*"([^"]*)"/.exec(text), v = /"Version"[ ]*:[ ]*"?([^",}]+)/.exec(text);
          list.push([n ? n[1] : nameOf(f).replace(/\.[^.]*$/, ''), v ? v[1].trim() : '']);
        }
        per.set(path, list);
        for (const [name, ver] of list) {
          if (!panels.has(name)) panels.set(name, []);
          panels.get(name).push([nameOf(path), ver]);
        }
      }
      const clash = [...panels].filter(([, v]) => v.length > 1);
      if (clash.length) {
        const which = clash.map(([k, v]) => `'${k}' is in ` + v.map(([fn, ver]) => `${fn} (version ${ver || '?'})`).join(' and ')).join('; ');
        choice(c, 'pkc', `the same panel is in more than one probe kit file (${which}); the GeoMx reader takes one version of each panel, so choose the file(s) to use`,
          c.args.pkc.map((path) => ({ path, size: 0, note: 'holds ' + per.get(path).map(([n, v]) => `${n} v${v || '?'}`).join(', ') })));
        delete c.args.pkc;
      }
    }
    const cands = t.below(top, 5).flatMap((rel) => [...t.f(rel)].filter(([n, sz]) => sheetRx.test(n) && !n.startsWith('~$') && sz < 50e6).map(([n]) => [rel, n]));
    cands.sort((a, b) => ((/annot|labworksheet|segment/i.test(a[1]) ? 0 : 1) - (/annot|labworksheet|segment/i.test(b[1]) ? 0 : 1)) || depthOf(a[0]) - depthOf(b[0]) || lowerCmp(a[1], b[1]));
    // annotation sheets: Sample_ID is what names each AOI's DCC file (detect.py: the header is read with geomx's rules)
    const bases = [], joins = [], unchecked = [];
    for (const [rel, n] of cands.slice(0, 16)) {
      const roles = await geomxSheetRoles(cx, join(rel, n));
      if (roles === null) {
        if (depthOf(rel) - depthOf(top) === 0 && /\.(xlsx|csv|tsv)$|labworksheet/i.test(n)) unchecked.push([rel, n]);
      } else if (roles.has('sample_id') && ['roi', 'segment', 'scan', 'slide', 'aoi'].some((r) => roles.has(r))) bases.push([rel, n]);
      else if (roles.has('roi') && roles.has('segment')) joins.push([rel, n]);
    }
    if (cx.ov.annotation) { /* given */ }
    else if (bases.length || unchecked.length) {
      const use = (bases.length ? bases : unchecked).concat(joins.length === 1 ? joins : []);
      c.args.annotation = use.map(([r, n]) => join(r, n));
      ev(c, 'annotation sheet', lca([...new Set(use.map(([r]) => r))].sort()) || '.', use.map(([, n]) => n).join(', ') + (bases.length ? '' : ' (header not checked)'));
      if (joins.length > 1) c.notes.push(`${joins.length} sheets with ROI + segment columns but no Sample_ID were not added (add the one you want as an annotation sheet): ` + joins.slice(0, 4).map(([, n]) => n).join(', '));
    } else {
      miss(c, "an annotation sheet with a Sample_ID column (*.xlsx, *.csv or the readout package's *_LabWorksheet.txt)" +
        (joins.length ? `; ${joins.length} sheet(s) here have ROI + segment columns but no Sample_ID` : ''), 'annotation', 'add the annotation sheet');
    }
    const sc = scans(top);
    if (sc.length && !cx.ov.image) { c.args.image = sc.map(([r, n]) => join(r, n)); ev(c, 'scan images', lca([...new Set(sc.map(([r]) => r))].sort()) || '.', sc.slice(0, 6).map(([, n]) => n).join(', ')); for (const [r, n] of sc) c._claimFiles.push(join(r, n)); }
    else if (!sc.length) c.notes.push('no scan image (*.ome.tiff): the ROIs are drawn on a labelled grid, not at their real positions');
    c.variant = sc.length ? 'scans' : 'grid';
    c.label = 'GeoMx DSP (' + (sc.length ? `${sc.length} scan image(s)` : 'no scan image: ROIs on a grid') + ')';
    c._claimDirs.push(...dirs);
    out.push(c);
  }
  return out;
}

// ---- rnaseq / anndata (.h5ad, 10x matrix folders)
const isMtxDir = (f) => !!(first(f, 'matrix.mtx', 'matrix.mtx.gz') && first(f, 'barcodes.tsv', 'barcodes.tsv.gz') && first(f, 'features.tsv', 'features.tsv.gz', 'genes.tsv', 'genes.tsv.gz'));

function anndataChecks(c, cx, keys, libraries, where) {
  if (keys.includes('spatial')) ev(c, 'positions', `obsm of ${where}`, keys.join(', '));
  else miss(c, `positions: no obsm['spatial'] (obsm holds: ${keys.join(', ') || 'nothing'})`, null, 'an AnnData without positions is single-cell data: choose "single-cell RNA-seq" (with a UMAP in obsm)');
  if (libraries > 1 && !cx.ov.library) choice(c, 'library', `uns['spatial'] holds ${libraries} image libraries (sections); which one?`, Array.from({ length: libraries }, (_, i) => ({ path: String(i + 1), note: `library ${i + 1} of ${libraries}` })));
  else if (libraries === 1) ev(c, 'image library', `uns['spatial'] of ${where}`, '1 library');
}

async function findRnaseq(cx, skipDir, skipFile, want = null) {
  const t = cx.t, out = [];
  const emb = cx.ov.embedding || 'X_umap';
  for (const [rel, f] of t.files) {
    if (skipDir(rel)) continue;
    for (const n of [...f.keys()].sort()) {
      if (!n.toLowerCase().endsWith('.h5ad') || skipFile(rel, n)) continue;
      const p = join(rel, n);
      const info = await h5adObsm(cx, p);
      const spatial = !!(info && info.obsm && info.obsm.includes('spatial'));
      if (want === 'anndata' || (want !== 'rnaseq' && spatial)) {
        const c = cand('anndata', 'h5ad', 'spatial AnnData (.h5ad)', p, true);
        ev(c, 'AnnData file', p, mb(f.get(n)));
        c.info = info || {};
        if (info === null) c.notes.push("the file was not opened: its positions (obsm['spatial']) are not checked");
        else if (info.error) miss(c, `${n}: ${info.error}`);
        else anndataChecks(c, cx, info.obsm, info.libraries || 0, n);
        c.args.src = p;
        out.push(c);
        continue;
      }
      if (want === 'anndata') continue;
      const c = cand('rnaseq', 'h5ad', 'single-cell RNA-seq (AnnData .h5ad)', p, true);
      ev(c, 'AnnData file', p, mb(f.get(n)));
      c.info = info || {};
      if (info === null) c.notes.push('the file was not opened: its UMAP (obsm) is not checked');
      else if (info.error) miss(c, `${n}: ${info.error}`);
      else {
        const keys = info.obsm;
        const alt = cx.ov.embedding ? null : pickEmbedding(keys, emb);
        if ([emb, emb.toUpperCase(), 'X_UMAP', 'umap', 'UMAP'].some((k) => keys.includes(k))) ev(c, 'UMAP', `obsm of ${n}`, keys.join(', '));
        else if (alt) ev(c, 'map of the cells', `obsm['${alt}'] of ${n}: there is no X_umap, so SODA shows this as the UMAP`, keys.join(', '));
        else miss(c, `a map of the cells (a UMAP or t-SNE) in the file: its obsm holds ${keys.join(', ') || 'nothing'}`, 'embedding', 'save a UMAP into the file first (scanpy: sc.pp.neighbors(adata); sc.tl.umap(adata))');
      }
      c.args.h5ad = p;
      out.push(c);
    }
  }
  if (want === 'anndata') return out;
  const mtx = [...t.files].filter(([rel, f]) => isMtxDir(f) && !skipDir(rel)).map(([rel]) => rel);
  const byParent = new Map();
  for (const rel of mtx) { const p = rel ? parentOf(rel) : ''; if (!byParent.has(p)) byParent.set(p, []); byParent.get(p).push(rel); }
  for (const [par, dirs] of [...byParent].sort()) {
    const own = dirs.length === 1 && dirs[0] === '';
    const c = cand('rnaseq', '10x-matrix', 'single-cell RNA-seq (10x matrix folder + UMAP CSV)', par);
    const names = new Map(dirs.map((r) => [nameOf(r).toLowerCase(), r]));
    let use = null;
    if (dirs.length === 1) use = dirs[0];
    else if (names.has('filtered_feature_bc_matrix')) { use = names.get('filtered_feature_bc_matrix'); c.notes.push('the filtered matrix is used; not used: ' + dirs.filter((r) => r !== use).map(nameOf).join(', ')); }
    else if (!cx.ov.mtx) choice(c, 'mtx', `${dirs.length} matrix folders are here; which one?`, dirs.map((r) => ({ path: r, size: [...t.f(r).values()].reduce((a, b) => a + b, 0) })));
    if (use !== null) { c.args.mtx = use; ev(c, '10x matrix', use ? use + '/' : '.', 'matrix.mtx, features.tsv, barcodes.tsv'); }
    const beside = own ? new Map() : t.f(par);
    let umap = null;
    const udir = join(par, 'analysis', 'umap');
    if (!own) {
      const proj = [...t.d(udir)].filter((d) => t.f(join(udir, d)).has('projection.csv'));
      const pref = proj.includes('gene_expression_2_components') ? ['gene_expression_2_components'] : proj;
      if (pref.length === 1) umap = join(udir, pref[0], 'projection.csv');
    }
    if (umap === null && beside.has('umap.csv')) umap = join(par, 'umap.csv');
    if (umap) { c.args.umap = umap; ev(c, 'UMAP', umap); }
    else if (!cx.ov.umap) miss(c, 'the UMAP: analysis/umap/gene_expression_2_components/projection.csv or a umap.csv (barcode,UMAP1,UMAP2) next to the matrix folder', 'umap', 'add the UMAP CSV');
    const obs = [];
    if (!own && t.f(join(par, 'analysis', 'clustering', 'gene_expression_graphclust')).has('clusters.csv')) obs.push(join(par, 'analysis', 'clustering', 'gene_expression_graphclust', 'clusters.csv'));
    for (const n of [...beside.keys()].sort()) {
      if (n.toLowerCase().endsWith('.csv') && n !== 'umap.csv') {
        const fc = await csvFirstCell(cx.tree, join(par, n));
        if (['barcode', 'barcodes', ''].includes(fc)) obs.push(join(par, n));
        else c.notes.push(`${n} is not used as colour-by columns (its first column is not 'barcode')`);
      }
    }
    if (obs.length && !cx.ov.obs) { c.args.obs = obs; ev(c, 'colour-by columns', par || '.', obs.map(nameOf).join(', ')); }
    out.push(c);
  }
  return out;
}

// ---- loose images
async function findImages(cx, skipDir, skipFile, want = null) {
  const t = cx.t, out = [];
  for (const rel of [...t.files.keys()].sort()) {
    if (skipDir(rel)) continue;
    const f = t.f(rel);
    const tifs = [...f.keys()].filter((n) => isTiffName(n) && !skipFile(rel, n)).sort(lowerCmp);
    if (!tifs.length) continue;
    const one = async (n) => {
      const info = await cx.tiff(join(rel, n));
      const [variant, words] = tiffVariant(n, info);
      const c = cand('tiff', variant, words, join(rel, n), true);
      c.info = info || {};
      ev(c, 'image file', join(rel, n), mb(f.get(n)));
      if (info && info.error) miss(c, `${n} is not a TIFF that can be opened (${info.message || info.error})`);
      if (variant === 'single-channel') c.notes.push('one grey channel: if it is one marker of several, give the folder of marker files (one TIFF per marker) instead');
      c.args.src = join(rel, n);
      return c;
    };
    if (want === 'tiff') { for (const n of tifs.slice(0, 40)) out.push(await one(n)); continue; }
    const scans = want !== 'akoya' ? tifs.filter((n) => n.toLowerCase().endsWith('.qptiff')) : [];
    const rest = tifs.filter((n) => !scans.includes(n));
    for (const n of scans) out.push(await one(n));
    const akoyaCand = () => {
      const ak = cand('akoya', 'per-marker', `one TIFF per marker (${rest.length} files)`, rel);
      ak.args.src = rel;
      ev(ak, 'marker files', rel ? rel + '/' : '.', `${rest.length} TIFF file(s): ${rest.slice(0, 4).join(', ')}${rest.length > 4 ? ' ...' : ''}`);
      return ak;
    };
    if (want === 'akoya') {
      const ak = akoyaCand();
      const sizes = new Set();
      for (const n of rest.slice(0, 6)) { const i = await cx.tiffOk(join(rel, n)); if (i) sizes.add(`${i.width} x ${i.height}`); }
      if (sizes.size > 1) miss(ak, `marker files of one size: ${[...sizes].join(' and ')} px were found, and the per-marker reader needs every file to be the same width and height`);
      out.push(ak);
      continue;
    }
    if (rest.length === 1) out.push(await one(rest[0]));
    if (rest.length < 2) continue;
    const indexed = rest.filter((n) => /^\d+[_ ]/.test(n)).length;
    const grey = rest.filter((n) => /_(gray|grey)\.tiff?$/i.test(n)).length;
    const ak = akoyaCand();
    const probe = rest.length > 2 ? [rest[0], rest[rest.length - 1]] : rest;
    if (Math.max(indexed, grey) >= 0.8 * rest.length) {
      const sizes = new Set();
      for (const n of probe) { const i = await cx.tiffOk(join(rel, n)); if (i) sizes.add(`${i.width} x ${i.height}`); }
      if (sizes.size > 1) miss(ak, `marker files of one size: ${[...sizes].join(' and ')} px were found, and the per-marker reader needs every file to be the same width and height`);
      ak.notes.push('these files rarely store a pixel size: fill in the pixel size (µm per pixel) for the scale bar and the protein squares');
      out.push(ak);
      continue;
    }
    const infos = [];
    for (const n of rest.slice(0, 4)) infos.push(await cx.tiffOk(join(rel, n)));
    const known = infos.filter(Boolean);
    const same = new Set(known.map((i) => `${i.width}x${i.height}`)).size === 1;
    if (known.length && known.length === infos.length && same && known.every((i) => i.channels === 1 && !i.rgb)) {
      ak.notes.push('the names do not follow NN_Marker_..._gray.tif, so this was not assumed');
      out.push(ak);
      const alt = cand('tiff', 'single-channel', `${rest.length} separate one-channel images`, rel);
      ev(alt, 'image files', rel ? rel + '/' : '.', `${rest.length} grey TIFF files of ${known[0].width} x ${known[0].height} px`);
      choice(alt, 'src', 'each file would be its own dataset: give one file', rest.slice(0, 20).map((n) => ({ path: join(rel, n), size: f.get(n) })));
      out.push(alt);
    } else {
      for (const n of rest.slice(0, 40)) out.push(await one(n));
    }
  }
  return out;
}

// ---- zarr stores
async function zarrKind(cx, rel) {
  const t = cx.t, f = t.f(rel);
  let ver, a;
  if (f.has('.zgroup') || f.has('.zattrs')) { ver = 2; a = f.has('.zattrs') ? (await smallJson(cx.tree, join(rel, '.zattrs'))) || {} : {}; }
  else if (f.has('zarr.json')) { ver = 3; const j = (await smallJson(cx.tree, join(rel, 'zarr.json'))) || {}; const at = j.attributes || {}; a = { ...(at.ome || {}), ...Object.fromEntries(Object.entries(at).filter(([k]) => k !== 'ome')) }; }
  else return [null, 0, {}];
  if (['multiscales', 'bioformats2raw.layout', 'plate', 'well', 'image-label'].some((k) => k in a)) return ['omezarr', ver, a];
  if (a['encoding-type'] === 'anndata') return ['anndata', ver, a];
  const subs = [...t.d(rel)];
  const low = new Set(subs.map((d) => d.toLowerCase()));
  if ('spatialdata_attrs' in a || SD_ELEMENTS.some((e) => low.has(e)) || (low.has('table') && !low.has('obs'))) return ['spatialdata', ver, a];
  if (low.has('obs') && low.has('var')) return ['anndata', ver, a];
  if (subs.includes('OME') && subs.some((d) => /^\d+$/.test(d))) return ['omezarr', ver, a];
  return [null, ver, a];
}

async function findStdformats(cx, skipDir, want = null) {
  const t = cx.t, out = [];
  let stores = [];
  for (const [rel, f] of t.files) {
    if (skipDir(rel)) continue;
    if (f.has('.zgroup') || f.has('zarr.json')) { stores.push(rel); continue; }
    for (const dn of t.d(rel)) if (dn.toLowerCase().endsWith('.zarr') && !dn.startsWith('.')) stores.push(join(rel, dn));
  }
  stores = [...new Set(stores)].sort((a, b) => depthOf(a) - depthOf(b) || lowerCmp(a, b));
  for (const rel of stores) {
    if (stores.some((s) => s !== rel && under(rel, s))) continue;
    if (/\.zarr\.zip$/i.test(rel)) continue;       // a zipped zarr (e.g. Xenium's stores) is not a standard-format dataset here
    const [kind, ver, a] = await zarrKind(cx, rel);
    if (kind === null || (want && want !== kind)) continue;
    const label = { omezarr: 'OME-Zarr image', anndata: 'spatial AnnData (.zarr)', spatialdata: 'SpatialData store (.zarr)' }[kind];
    const c = cand(kind, ver === 3 ? 'zarr-v3' : 'zarr', label, rel);
    c.args.src = rel;
    ev(c, `zarr v${ver} store`, rel || '.', Object.keys(a).slice(0, 6).join(', ') || 'no attributes');
    if (kind === 'omezarr') {
      if ('plate' in a || 'well' in a) miss(c, 'an HCS plate / well: SODA reads one image', null, 'give one field\'s image folder (<well>/<field>)');
      else if ('image-label' in a) miss(c, 'a label image (segmentation mask), not an image');
      else if ('multiscales' in a) { const ms = (a.multiscales || [{}])[0] || {}; ev(c, 'multiscales', rel || '.', `NGFF ${ms.version || a.version || '?'}, ${(ms.datasets || []).length} level(s)`); }
      else ev(c, 'bioformats2raw layout', rel || '.', 'series 0 is read');
    } else if (kind === 'anndata') {
      anndataChecks(c, cx, [...t.d(join(rel, 'obsm'))], [...t.d(join(rel, 'uns', 'spatial'))].length, nameOf(rel) || rel);
    } else {
      const subs = new Map([...t.d(rel)].map((d) => [d.toLowerCase(), d]));
      const el = {};
      for (const k of SD_ELEMENTS) if (subs.has(k)) el[k] = [...t.d(join(rel, subs.get(k)))];
      if (subs.has('table') && !el.tables) el.tables = ['table'];
      ev(c, 'elements', rel || '.', Object.entries(el).map(([k, v]) => `${v.length} ${k}`).join(', ') || 'none');
      c.info = { elements: el };
      if (!(el.tables || []).length) miss(c, 'a table (tables/): SODA needs a table of counts annotating shapes', null, (el.images || []).length ? 'an image on its own: choose "OME-Zarr image" for its images/ element' : '');
      else if (el.tables.length > 1 && !cx.ov.table) c.notes.push(`${el.tables.length} tables: each one that annotates shapes becomes a layer (the "table" option picks one)`);
    }
    out.push(c);
  }
  return out;
}

// ------------------------------------------------------------------------- verdicts
function finish(c, ov) {
  for (const [k, v] of Object.entries(ov)) {
    if (KIND_ARGS[c.kind].includes(k)) { c.args[k] = v; ev(c, `${k.replace(/_/g, ' ')} (given by you)`, Array.isArray(v) ? v.join(', ') : String(v)); }
    if (KIND_ARGS[c.kind].includes(k) || OVERRIDE_FLAGS.includes(k)) {
      c.missing = c.missing.filter((m) => m.arg !== k);
      c.choices = c.choices.filter((ch) => ch.arg !== k);
    }
  }
  if (c.kind === 'stereoseq' && c.args.gef && c.args.gem && ov.gem && !ov.gef) delete c.args.gef;
  c.args = Object.fromEntries(KIND_ARGS[c.kind].filter((k) => k in c.args).map((k) => [k, c.args[k]]));
  c.status = c.missing.length ? 'incomplete' : 'complete';
  return c;
}
const pub = (c) => Object.fromEntries(Object.entries(c).filter(([k]) => !k.startsWith('_')));

function unit(cands, extras) {
  const plat = cands.filter((c) => PLATFORM_KINDS.includes(c.kind));
  const main = plat.length ? plat : cands;
  const kinds = [...new Set(main.map((c) => c.kind))].sort();
  const rep = { root: main[0].root, kind: null, variant: null, label: null, candidates: [...main, ...cands.filter((c) => !main.includes(c))].map(pub), extras, suggestions: [] };
  if (kinds.length > 1) return { ...rep, verdict: 'ambiguous', reason: 'two-kinds', message: `files of more than one kind are here (${kinds.map((k) => KIND_WORDS[k]).join(', ')}): say which one to prepare` };
  if (main.length > 1) return { ...rep, verdict: 'ambiguous', reason: 'several-in-one-folder', kind: kinds[0], message: `${main.length} ${KIND_WORDS[kinds[0]]} datasets share this folder: choose one` };
  const c = main[0];
  Object.assign(rep, { kind: c.kind, variant: c.variant, label: c.label });
  if (c.missing.length) {
    rep.suggestions = c.missing.map((m) => m.fix).filter(Boolean);
    return { ...rep, verdict: 'incomplete', reason: 'missing-files', message: `this looks like ${c.label}, but something it needs is missing: ` + c.missing.map((m) => m.what).join('; ') };
  }
  if (c.choices.length) return { ...rep, verdict: 'ambiguous', reason: 'open-choice', message: `this is ${c.label}, but a choice is open: ` + c.choices.map((ch) => ch.why).join('; ') };
  return { ...rep, verdict: 'certain', reason: 'one-kind', message: `this is ${c.label}` };
}

/**
 * Detect what `tree` holds. opts: { kind (force a kind; aliases ok), overrides ({ image: treePath, cells_dir, images: 'none', ... }),
 * peek = true (open small headers), openImage (src/tiff openImage or a stand-in), log }.
 */
export async function detect(tree, opts = {}) {
  const t0 = Date.now();
  const ov = { ...(opts.overrides || {}) };
  let want = null;
  if (opts.kind) { want = normKind(opts.kind); if (!want) throw new Error(`unknown kind ${JSON.stringify(opts.kind)}: one of ${KINDS.join(', ')}`); }
  const L = await listTree(tree, { log: opts.log });
  const rep = { verdict: 'unknown', reason: '', message: '', kind: null, variant: null, label: null, candidates: [], datasets: [], extras: [], suggestions: [],
    forcedKind: want, scan: { files: L.nFiles, folders: L.files.size, seconds: 0 } };
  const done = (o) => { Object.assign(rep, o); rep.scan.seconds = (Date.now() - t0) / 1000; return rep; };
  if (!L.nFiles) return done({ reason: 'empty', message: 'nothing was given (no files)' });
  const cx = new Ctx(tree, L, ov, opts);
  let cands = [];
  const finders = { visium: findVisium, xenium: findXenium, cosmx: findCosmx, merscope: findMerscope, stereoseq: findStereoseq, geomx: findGeomx };
  for (const [k, fn] of Object.entries(finders)) {
    if (want && want !== k) continue;
    cands.push(...await fn(cx));
  }
  for (const c of cands) finish(c, ov);
  const completeRoots = cands.filter((c) => c.status === 'complete').map((c) => c.root);
  const claimDirs = cands.flatMap((c) => c._claimDirs);
  const claimFiles = new Set(cands.filter((c) => c.status === 'complete').flatMap((c) => c._claimFiles));
  const forcedGeneric = GENERIC_KINDS.includes(want);
  const skipDir = (rel) => !forcedGeneric && (claimDirs.some((d) => under(rel, d)) || completeRoots.some((r) => under(rel, r)));
  const skipFile = (rel, n) => !forcedGeneric && claimFiles.has(join(rel, n));
  let generic = [];
  if (!want || want === 'tiff' || want === 'akoya') generic.push(...(await findImages(cx, skipDir, skipFile, want)).filter((c) => !want || c.kind === want));
  if (!want || want === 'rnaseq' || want === 'anndata') generic.push(...await findRnaseq(cx, skipDir, skipFile, want));
  if (!want || STD_KINDS.includes(want)) generic.push(...await findStdformats(cx, skipDir, want));
  for (const c of generic) finish(c, ov);
  // inside an .h5ad-only or zarr store: the store's own files are not loose images
  const units = new Map();
  for (const c of cands) { if (!units.has(c.root)) units.set(c.root, []); units.get(c.root).push(c); }
  const incompleteRoots = [...units].filter(([, cs]) => cs.every((x) => x.status !== 'complete')).map(([r]) => r).sort((a, b) => depthOf(b) - depthOf(a));
  for (const c of generic) {
    const home = !forcedGeneric ? incompleteRoots.find((r) => under(c.root, r)) : undefined;
    const k = home !== undefined ? home : c.root;
    if (!units.has(k)) units.set(k, []);
    units.get(k).push(c);
  }
  const notes = [];
  const datasets = [...units].sort((a, b) => depthOf(a[0]) - depthOf(b[0]) || lowerCmp(a[0], b[0])).map(([root, cs]) => ({ ...unit(cs, []), path: root }));
  rep.datasets = datasets;
  rep.extras = notes;
  if (!datasets.length) {
    if (want) return done({ verdict: 'incomplete', reason: 'kind-not-found', message: `no ${KIND_WORDS[want]} was found here. It needs: ${NEEDS[want]}`, kind: want });
    const exts = new Map();
    for (const f of L.files.values()) for (const n of f.keys()) { const m = /(\.[^./]+){1,2}$/.exec(n); const e = m ? m[0].toLowerCase() : '(no extension)'; exts.set(e, (exts.get(e) || 0) + 1); }
    const top = [...exts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([e, n]) => `${n} ${e}`).join(', ');
    return done({ reason: 'nothing-recognised', message: `${L.single ? 'this file is not' : 'nothing here is'} recognised as a dataset that can be prepared${top ? ` (files here: ${top})` : ''}. If you know what it is, choose the kind yourself` });
  }
  if (datasets.length === 1) {
    const d = datasets[0];
    for (const k of ['verdict', 'reason', 'message', 'kind', 'variant', 'label', 'candidates', 'suggestions']) rep[k] = d[k];
    return done({});
  }
  const kinds = [...new Set(datasets.map((d) => d.kind).filter(Boolean))].sort();
  return done({ verdict: 'ambiguous', reason: 'several-datasets', message: `what you gave holds ${datasets.length} datasets${kinds.length ? ` (${kinds.join(', ')})` : ''}: choose one`,
    candidates: datasets.flatMap((d) => d.candidates) });
}

/** The candidate to run: the certain one, or the one the user picked (index into rep.candidates). */
export function chosenCandidate(rep, index = null) {
  if (index != null) return rep.candidates[index] || null;
  if (rep.verdict === 'certain') return rep.candidates[0];
  return null;
}
