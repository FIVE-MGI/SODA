// What kind of dataset did the user give us? A port of the file-pattern rules of SODA's detect.py
// (reference/soda-main/detect.py, pinned; INVENTORY 2.11) onto the src/input tree (folder, files, .zip, .tar,
// .tar.gz members). Only names and sizes are used, plus a few small peeks where SODA peeks too: the first TIFF
// directory, an .h5ad's obsm keys, a zarr store's top attributes, a PNG header, scalefactors_json.json.
// Heavy heuristics that read big files are not ported.
//
//   const rep = await detect(tree, { kind, overrides, peek = true, log })
//   rep = { verdict: 'certain'|'partial'|'ambiguous'|'incomplete'|'unknown', reason, message, say, kind, variant, label,
//           candidates: [cand], datasets: [{ verdict, kind, label, root, candidates, ... }], extras, renamed }
//     say = { found, notFound, todo, unused }: the message for people, three short lines ("Found: ... / Not found: ...
//           / Do this: ..." with one action) plus "Not used: ..."; message = the same as one line.
//     'partial': it can be prepared, but a layer the format usually has is not there (say names it).
//     renamed: names read under their right spelling ('cells (1).csv.gz' as cells.csv.gz): [[from, to]]. detect()
//     renames those files in the tree (tree.renamePaths), so the readers find them too.
//   cand = { kind, variant, label, root, status: 'complete'|'incomplete', evidence: [{what, where, detail}],
//            missing: [{what, layer, todo, into}], lacks: [same: optional layers not found], choices: [{arg, why, options:
//            [{path, size, note}]}], notes, args, say }
//     into: the tree folder files added with "Add more files..." should go to.
//   cand.args holds TREE paths (src, image, outs, gef, cellbin, ...), what the kind's runner reads.
//
// Differences from SODA's detect (on purpose): zip / tar / tar.gz downloads are read as they are (the input
// layer mounts their members as folders), so a zipped Xenium output is a dataset here, not "unzip it first".
// The names, layers and folders of each format are in formats.js (the rule table).
import { FORMATS, formatName, innerFolder, norm, canonicalName } from './formats.js';

export const PLATFORM_KINDS = ['visium', 'xenium', 'cosmx', 'merscope', 'element', 'stereoseq', 'geomx'];
export const GENERIC_KINDS = ['akoya', 'tiff', 'rnaseq', 'anndata', 'omezarr', 'spatialdata'];
export const STD_KINDS = ['anndata', 'omezarr', 'spatialdata'];
export const KINDS = [...PLATFORM_KINDS, ...GENERIC_KINDS];
export const ALIASES = {
  proteomics_file: 'tiff', proteomics_markers: 'akoya', scrnaseq: 'rnaseq', qptiff: 'tiff', 'ome-tiff': 'tiff', ometiff: 'tiff',
  he: 'tiff', 'h&e': 'tiff', visiumhd: 'visium', 'visium-hd': 'visium', visium_hd: 'visium', h5ad: 'rnaseq', '10x': 'rnaseq',
  codex: 'tiff', phenocycler: 'tiff', 'stereo-seq': 'stereoseq', saw: 'stereoseq', aviti: 'element', aviti24: 'element', teton: 'element', cells2stats: 'element', 'ome-zarr': 'omezarr', 'ome.zarr': 'omezarr',
  ome_zarr: 'omezarr', ngff: 'omezarr', zarr: 'omezarr', 'spatial-data': 'spatialdata', spatial_data: 'spatialdata',
  sdata: 'spatialdata', 'anndata-zarr': 'anndata', 'spatial-h5ad': 'anndata', squidpy: 'anndata', 'ann-data': 'anndata',
};
export const KIND_WORDS = Object.fromEntries(Object.entries(FORMATS).map(([k, f]) => [k, f.name]));
export const KIND_ARGS = {
  visium: ['image', 'outs'], xenium: ['src'], cosmx: ['src'], merscope: ['src', 'cells_dir'], element: ['src'],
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
/** The first of `names` that is in `files` (a Map name -> size), matched with norm(): its real name, or null. */
function first(files, ...names) {
  for (const n of names) if (files.has(n)) return n;
  const real = new Map();
  for (const k of files.keys()) { const m = norm(k); if (!real.has(m)) real.set(m, k); }
  for (const n of names) { const k = real.get(norm(n)); if (k !== undefined) return k; }
  return null;
}
/** The best table file `<anything><stem>.(parquet|csv.gz|csv)` in `files` (parquet first), matched with norm(). */
function table(files, stem) {
  const rx = new RegExp(`(?:${stem})${TABLE_EXT}`, 'i');
  const rank = (n) => { const s = n.slice(n.lastIndexOf('.')).toLowerCase(); return s === '.parquet' ? 0 : s === '.gz' ? 1 : s === '.csv' ? 2 : 3; };
  const hits = [...files.keys()].filter((n) => rx.test(n) || rx.test(norm(n))).sort((a, b) => rank(a) - rank(b) || lowerCmp(a, b));
  return hits[0] ?? null;
}
/** A sub-folder of `rel` by name, matched with norm(): its real name, or null. */
function subdir(t, rel, name) {
  const d = t.d(rel);
  if (d.has(name)) return name;
  for (const k of d) if (norm(k) === norm(name)) return k;
  return null;
}
export const isTiffName = (n) => TIFF_RX.test(n);

/** Undo copy suffixes and upper case in known names (formats.js), in the tree itself: [[from, to]] of the files moved. */
export function canonicalizeTree(tree) {
  if (!tree || typeof tree.renamePaths !== 'function' || typeof tree.list !== 'function') return [];
  const archives = new Set(tree.list().filter((i) => i.type !== 'file').map((i) => i.path));
  return tree.renamePaths((p) => {
    let pre = '';
    return p.split('/').map((s) => {
      pre = pre ? pre + '/' + s : s;
      return archives.has(pre) ? s : (canonicalName(s) ?? s);
    }).join('/');
  });
}

// ------------------------------------------------------------------------- the listing
/** Folders and files of the tree: archives (.zip, .tar, peeked .tar.gz) are folders too. */
export class Listing {
  constructor() { this.files = new Map(); this.dirs = new Map(); this.nFiles = 0; this.single = null; this.archives = []; this.broken = []; this.partial = []; }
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
      if (info.failed) L.broken.push(info.path);
    } else if (info.type === 'tgz') {
      L.addFile(info.path, info.size);
      L.archives.push(info.path);
      if (peekTgz && !info.expanded) {
        try {
          const members = await tree.peek(info.path, { maxEntries: 2000, maxBytes: 512 << 20 });
          for (const m of members) L.addFile(m.path, m.size);
          L.addDir(info.path);
          if (members.partial) L.partial.push(info.path);   // only its start was looked at: later members are unknown
        } catch (e) { L.broken.push(info.path); log(`[detect] ${info.path}: could not look inside (${e.message || e})`); }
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
  let s = new TextDecoder().decode(b).replace(/^\ufeff/, '');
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
  return { kind, variant, label, root, status: 'complete', evidence: [], missing: [], lacks: [], choices: [], notes: [], args: {}, info: {},
    _file: isFile, _claimDirs: [], _claimFiles: [], _extras: [] };
}
const ev = (c, what, where, detail = '') => c.evidence.push({ what, where: where || '.', detail });
// the one action of a "Do this:" line
const ADD_IT = "Click 'Add more files...' and choose it.";
const ADD_THEM = "Click 'Add more files...' and choose them.";
const addTodo = (files) => (/ and | or /.test(files) || /files|tables/.test(files) ? ADD_THEM : ADD_IT);
const folderTodo = (kind) => `Click 'Choose a folder...' and pick the whole ${formatName(kind)} output folder.`;
/** Something the dataset cannot do without: "Not found: {what}" / "Do this: {todo}". extra: { arg, into }. */
const miss = (c, what, todo, extra = {}) => c.missing.push({ what, todo, arg: null, into: c._file ? parentOf(c.root) : c.root, ...extra });
/** A layer the format usually has, not found: "Not found: {files}, so there will be no {words}." extra: { files, into, todo }. */
function lack(c, key, extra = {}) {
  const L = FORMATS[c.kind].layers[key];
  const files = extra.files || L.files;
  c.lacks.push({ what: files, layer: L.words, todo: extra.todo || (L.folder ? folderTodo(c.kind) : addTodo(files)), into: extra.into ?? c.root, key });
}
const choice = (c, arg, why, options) => c.choices.push({ arg, why, options });
/** A folder from inside an output, chosen on its own ("one level too low"). */
function tooLow(c, format, folder, up) {
  c._say = { found: `the '${folder}' folder from inside a ${format} output.`, notFound: `the rest of the ${format} output.`,
    todo: `Choose the folder ${up === 2 ? 'two levels' : 'one level'} up.` };
  miss(c, c._say.notFound, c._say.todo);
}
/** A file that could not be opened (damaged, cut short, or not what its name says). */
function unreadable(c, name) {
  c._say = { found: `${name}, but it could not be opened.`, notFound: '', todo: 'Copy it again, then choose it again.' };
  miss(c, `${name} could not be opened`, c._say.todo);
}

// ---- xenium
async function findXenium(cx) {
  const t = cx.t, out = [];
  for (const [rel, f] of t.files) {
    if (t.single) break;
    const d = t.d(rel);
    const mf = subdir(t, rel, 'morphology_focus');
    const stains = mf ? [...t.f(join(rel, mf)).keys()].filter((n) => n.toLowerCase().includes('.ome.tif')).sort() : [];
    const cells = first(f, 'cells.parquet', 'cells.csv.gz', 'cells.csv');
    const mx = subdir(t, rel, 'cell_feature_matrix');
    const mdir = mx ? t.f(join(rel, mx)) : new Map();
    const matrix = first(f, 'cell_feature_matrix.h5') || (first(mdir, 'matrix.mtx.gz', 'matrix.mtx') ? 'cell_feature_matrix/' : null);
    const tx = first(f, 'transcripts.parquet', 'transcripts.zarr.zip') || (subdir(t, rel, 'transcripts.zarr') ? 'transcripts.zarr' : null);
    const old = first(f, 'morphology_focus.ome.tif', 'morphology_mip.ome.tif');
    const strong = first(f, 'experiment.xenium') || matrix || tx === 'transcripts.zarr.zip' || tx === 'transcripts.zarr' || first(f, 'cells.zarr.zip') || old;
    const weak = ['transcripts.parquet', 'cells.parquet', 'cells.csv.gz', 'cell_boundaries.parquet', 'nucleus_boundaries.parquet', 'morphology.ome.tif', 'gene_panel.json'].filter((n) => first(f, n)).length;
    if (!(stains.length || strong || weak >= 2)) continue;
    const hasCells = !!(cells && matrix);
    const parts = [...(hasCells ? ['cells'] : []), ...(tx ? ['molecules'] : [])];
    // Xenium Onboard Analysis 1.x: no morphology_focus/ folder, the DAPI image in one file (src/formats/xenium.js reads it)
    const oneFile = !stains.length && old ? old : null;
    const words = [...(stains.length || oneFile ? ['stain images'] : []), ...parts];
    // 10x Atera runs come as Xenium-format files (experiment.xenium says chemistry 'Atera ...'): read as Xenium, named Atera
    const exp = cx.peek && first(f, 'experiment.xenium') ? await smallJson(cx.tree, join(rel, first(f, 'experiment.xenium'))) : null;
    const plat = exp && /atera/i.test(`${exp.chemistry_version || ''} ${exp.panel_name || ''}`) ? 'Atera' : 'Xenium';
    const c = cand('xenium', parts.join('+') || 'stains', words.length ? `${plat}: ${words.join(', ')}` : plat, rel);
    if (plat === 'Atera') c.info.platform = 'atera';
    c.info = { ...c.info, stains: stains.length || (oneFile ? 1 : 0), cells, matrix, transcripts: tx };
    if (stains.length) {
      ev(c, 'stain images', join(rel, mf) + '/', `${stains.length} file${stains.length > 1 ? 's' : ''}`);
      c._claimDirs.push(join(rel, mf));
    } else if (oneFile) {
      ev(c, 'stain images', join(rel, oneFile), '1 file (Xenium Onboard Analysis 1.x)');
      c._claimFiles.push(join(rel, oneFile));
    } else lack(c, 'image');
    if (hasCells) {
      ev(c, 'cells', join(rel, cells), matrix.replace(/\/$/, ''));
      const ol = first(f, 'cell_boundaries.parquet', 'cell_boundaries.csv.gz', 'cell_boundaries.csv', 'cells.zarr.zip');
      if (ol) ev(c, 'cell outlines', join(rel, ol));
    } else lack(c, 'cells', { files: [...(cells ? [] : ['cells.parquet']), ...(matrix ? [] : ['cell_feature_matrix.h5'])].join(' and ') });
    if (mx) c._claimDirs.push(join(rel, mx));
    for (const z of ['transcripts.zarr.zip', 'cells.zarr.zip', 'analysis.zarr.zip', 'transcripts.zarr', 'cells.zarr']) if (d.has(z)) c._claimDirs.push(join(rel, z));
    if (tx) ev(c, 'molecules', join(rel, tx)); else lack(c, 'molecules');
    if (!words.length) miss(c, c.lacks.map((l) => l.what).join(' and '), folderTodo('xenium'));
    const ann = first(f, 'Custom_annotation.geojson');
    if (ann) ev(c, 'drawings', join(rel, ann));
    c.args.src = rel;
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
    // one bin size of a Visium HD run (binned_outputs/square_008um), by its name or by its scale factors (bin_size_um)
    let oneBin = SQUARE.test(name) && parName === 'binned_outputs' && !squares.length;
    if (!oneBin && !squares.length && cx.peek && t.f(join(rel, 'spatial')).has('scalefactors_json.json')) {
      const j = await smallJson(cx.tree, join(rel, 'spatial', 'scalefactors_json.json'));
      oneBin = !!(j && j.bin_size_um != null);
    }
    if (oneBin) {
      const c = cand('visium', 'visium-hd', 'one bin size of a Visium HD output', rel);
      tooLow(c, 'Visium HD', name, 2);
      out.push(c);
      continue;
    }
    const layers = [], bad = [];
    // inside a .tar.gz whose start only was looked at (a 16 GB download): later files are not missing, just unseen
    const inPart = t.partial.some((p) => rel === p || rel.startsWith(p + '/'));
    for (const s of squares) {
      const base = join(rel, 'binned_outputs', s);
      const lk = [...(t.f(base).has('filtered_feature_bc_matrix.h5') ? [] : ['filtered_feature_bc_matrix.h5']),
        ...(t.f(join(base, 'spatial')).has('tissue_positions.parquet') ? [] : ['spatial/tissue_positions.parquet'])];
      if (lk.length && !inPart) bad.push([s, lk.join(' and ')]);
      else layers.push(`${String(parseInt(SQUARE.exec(s)[1], 10)).padStart(3, '0')}um`);
    }
    const pos = first(sp, ...POSITIONS);
    let h5 = f.has('filtered_feature_bc_matrix.h5');
    if (!h5) h5 = [...f.keys()].filter((n) => n.endsWith('_filtered_feature_bc_matrix.h5')).length === 1;
    const lackSpots = [...(h5 ? [] : ['filtered_feature_bc_matrix.h5']), ...(pos ? [] : ['spatial/tissue_positions.parquet'])].join(' and ');
    if (h5 && pos) layers.push('spots');
    const hd = layers.some((k) => k !== 'spots') || squares.length > 0;
    const droot = rel && name.toLowerCase() === 'outs' ? parentOf(rel) : rel;
    const c = cand('visium', hd ? 'visium-hd' : 'visium', hd ? 'Visium HD' : 'Visium', droot);
    c.info = { layers, outs: rel };
    c._claimDirs.push(rel);
    const bins = layers.filter((k) => k !== 'spots').map((k) => `${parseInt(k, 10)} \u00b5m`);
    if (layers.length) {
      ev(c, 'Space Ranger output', rel ? rel + '/' : '.', inPart && squares.length ? 'its bins are read from the .tar.gz when it runs' : bins.length ? `bins of ${bins.join(', ')}` : 'spots');
      for (const [s, files] of bad) c.lacks.push({ what: `${files} in binned_outputs/${s}`, layer: `${parseInt(SQUARE.exec(s)[1], 10)} \u00b5m bins`, todo: folderTodo('visium'), into: c.root });
    } else miss(c, squares.length ? `${bad.map(([s, files]) => `${files} in binned_outputs/${s}`).join('; ')}` : lackSpots,
      "Click 'Choose a folder...' and pick the outs folder Space Ranger made.");
    c.args.outs = rel;
    // the image given to spaceranger: a TIFF near the outs folder (not inside spatial/ or binned_outputs/)
    if (cx.ov.image) { c.args.image = cx.ov.image; ev(c, 'microscope image', cx.ov.image); out.push(c); continue; }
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
      miss(c, FORMATS.visium.layers.image.files, ADD_IT, { arg: 'image', into: droot });
    } else if (expect && good.length === 1) { pick = good[0]; why = 'the size Space Ranger recorded'; }
    else if (expect && good.length > 1) choice(c, 'image', `${good.length} images have the size Space Ranger recorded. Which one did you give Space Ranger?`, good.map(pub));
    else if (tifs.length === 1) { pick = tifs[0]; why = expect && tifs[0].match === false ? 'not the size Space Ranger recorded: check it is the right image' : 'the only .tif here'; }
    else choice(c, 'image', `${tifs.length} .tif images are here. Which one did you give Space Ranger?`, tifs.map(pub));
    if (pick) { c.args.image = pick.path; ev(c, 'microscope image', pick.path, `${mb(pick.size)}; ${why}`); c._claimFiles.push(pick.path); }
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
    else if (full.length > 1) choice(c, 'cells_dir', `${full.length} folders hold cells (cell_by_gene and cell_metadata). Which one should be used?`, full.map((cd) => ({ path: cd, size: [...t.f(cd).values()].reduce((a, b) => a + b, 0) })));
    const useImages = mos.size > 0 && transform && cx.ov.images !== 'none';
    const hasCells = cellsDir !== null || c.choices.length > 0;
    const parts = [...(useImages ? ['images'] : []), ...(hasCells ? ['cells'] : []), ...(tx ? ['molecules'] : [])];
    c.variant = parts.join('+') || 'nothing';
    c.label = parts.length ? 'MERSCOPE: ' + parts.join(', ').replace('images', 'stain images') : 'MERSCOPE';
    c.info = { zPlanes: [...mos.keys()].sort((a, b) => a - b), stains: [...new Set([...mos.values()].flatMap((v) => [...v.keys()]))].sort() };
    if (mos.size) {
      ev(c, 'stain images', imgRel ? imgRel + '/' : '.', `${c.info.stains.join(', ')}`);
      if (imgRel !== r) c._claimDirs.push(imgRel); else for (const v of mos.values()) for (const fn of v.values()) c._claimFiles.push(join(imgRel, fn));
      if (!transform && cx.ov.images !== 'none') lack(c, 'image', { files: 'micron_to_mosaic_pixel_transform.csv', into: tdir, todo: ADD_IT });
    } else if (cx.ov.images !== 'none') lack(c, 'image');
    if (tx) ev(c, 'molecules', join(tx[0], tx[1]), mb(t.f(tx[0]).get(tx[1])));
    else lack(c, 'molecules');
    if (cellsDir !== null && cellsDir !== 'given') {
      ev(c, 'cells', cellsDir || '.', cellAt.get(cellsDir).join(' + '));
      const ol = [...t.f(cellsDir).keys()].sort().find((n) => /^(cell_boundaries|.*micron_space)\.parquet$/i.test(n)) || (t.d(cellsDir).has('cell_boundaries') ? 'cell_boundaries/' : null);
      if (ol) ev(c, 'cell outlines', join(cellsDir, ol));
      if (cellsDir !== r) c.args.cells_dir = cellsDir;
    } else if (!c.choices.length && !cx.ov.cells_dir) {
      const half = mine.find((cd) => cellAt.get(cd).some(Boolean));
      const files = half ? ['cell_by_gene.csv', 'cell_metadata.csv'].filter((_, i) => !cellAt.get(half)[i]).join(' and ') : undefined;
      lack(c, 'cells', { files, into: half ?? r });
    }
    if (cellNote) c.notes.push(cellNote);
    if (!(tx || hasCells || useImages)) miss(c, c.lacks.map((l) => l.what).join(' and '), folderTodo('merscope'));
    c.args.src = r;
    out.push(c);
  }
  return out;
}

// ---- element (AVITI24 cell profiling: Cells2Stats output, as a folder or the .tar Element sends)
function findElement(cx) {
  const t = cx.t, out = [];
  for (const [rel, f] of t.files) {
    const viz = subdir(t, rel, 'visualization');
    const vf = viz ? t.f(join(rel, viz)) : new Map();
    const cyto = vf.has('cyto.viz');
    const cells = first(f, 'RawCellStats.parquet', 'RawCellStats.csv') || (first(vf, 'RawCellStats.parquet') ? `${viz}/RawCellStats.parquet` : null);
    const run = first(f, 'RunManifest.json', 'RunManifest.csv', 'Panel.json');
    if (!cyto && !(cells && run)) continue;
    const zarr = viz ? subdir(t, join(rel, viz), 'multiscale_flowcell.zarr') : null;
    const locs = viz && subdir(t, join(rel, viz), 'locations') ? [...t.f(join(rel, viz, 'locations')).keys()].filter((n) => /_locations\.json(\.gz)?$/i.test(n)) : [];
    const parts = [...(cells && cyto ? ['cells'] : []), ...(locs.length ? ['molecules'] : [])];
    const words = [...(zarr ? ['stain images'] : []), ...(cells ? ['cells'] : []), ...(locs.length ? ['protein dots'] : [])];
    const c = cand('element', parts.join('+') || 'stains', `Element AVITI24: ${words.join(', ') || 'run files'}`, rel);
    if (zarr) ev(c, 'stain images', join(rel, viz, zarr) + '/'); else lack(c, 'image');
    if (cells) {
      ev(c, 'cells', join(rel, cells), mb((cells.includes('/') ? vf.get(baseName(cells)) : f.get(cells)) || 0));
      if (subdir(t, join(rel, viz || 'visualization'), 'cells')) ev(c, 'cell outlines', join(rel, viz, 'cells') + '/');
    } else lack(c, 'cells');
    if (locs.length) ev(c, 'protein dots', join(rel, viz, 'locations') + '/', `${locs.length} targets`); else lack(c, 'molecules');
    if (!cyto) miss(c, 'visualization/cyto.viz (where each tile sits)', folderTodo('element'));
    for (const d of ['visualization', 'Wells', 'CellSegmentation', 'multiqc_data', 'Logs']) { const s = subdir(t, rel, d); if (s) c._claimDirs.push(join(rel, s)); }
    c.args.src = rel;
    out.push(c);
  }
  return out;
}
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

// ---- cosmx
function findCosmx(cx) {
  const t = cx.t;
  const tables = new Map(), prefixOf = new Map(), imgDirs = new Map();
  for (const [rel, f] of t.files) {
    for (const fn of f.keys()) {
      const m = CX_TABLE.exec(norm(fn));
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
        for (const n of names) { const s = norm(n).replace(new RegExp(TABLE_EXT, 'i'), ''); if (!stems.has(s)) stems.set(s, new Map()); stems.get(s).set(n, 0); }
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
    const c = cand('cosmx', parts.join('+') || 'nothing', parts.length ? 'CosMx: ' + parts.join(', ') : 'CosMx', base);
    const words = { matrix: 'counts per cell', cells: 'cell table', fov_positions: 'image positions', transcripts: 'molecules' };
    for (const k of ['matrix', 'cells', 'fov_positions', 'transcripts']) if (have[k]) ev(c, words[k], join(...have[k]), mb(t.f(have[k][0]).get(have[k][1])));
    // the reader takes one table of each kind: files of several slides in one folder cannot be told apart
    const slides = Math.max(1, ...Object.values(roles).map((v) => v.length));
    if (slides > 1) {
      c._say = { found: `files from ${slides} CosMx slides in one folder.`, notFound: '', todo: 'Put each slide in its own folder, then choose one.' };
      miss(c, `one slide per folder (${slides} slides are in this one)`, c._say.todo);
    }
    c.info = { fovs: Math.max(0, ...Object.values(kinds)), imageKinds: Object.keys(kinds) };
    if (Object.keys(kinds).length) ev(c, 'images', base || '.', `${c.info.fovs} fields of view`);
    const pol = [...t.f(base).keys()].sort().find((n) => /[-_]polygons\.(parquet|csv\.gz|csv)$/i.test(n));
    if (hasCells && pol) ev(c, 'cell outlines', join(base, pol));
    else if (hasCells && 'labels' in kinds) ev(c, 'cell outlines', base || '.', 'traced from the CellLabels images');
    for (const r of t.below(base, 5)) if ([...Object.keys(CX_IMG), ...CX_OTHER].includes(nameOf(r).toLowerCase()) && r !== base) c._claimDirs.push(r);
    if (!pictures) lack(c, 'image');
    else if (!placed) lack(c, 'image', { files: 'the fov_positions_file table', todo: ADD_IT });
    if (!hasCells) lack(c, 'cells', { files: [...(have.matrix ? [] : ['the exprMat_file table']), ...(have.cells ? [] : ['the metadata_file table'])].join(' and ') });
    if (!have.transcripts) lack(c, 'molecules');
    if (!(have.transcripts || hasCells || placed)) miss(c, 'the CosMx tables (exprMat_file, metadata_file, tx_file)', folderTodo('cosmx'));
    c.args.src = base;
    out.push(c);
  });
  const loose = new Map();
  for (const [r, [k, nf]] of imgDirs) if (!usedImg.has(r)) { const p = parentOf(r); if (!loose.has(p)) loose.set(p, {}); loose.get(p)[k] = nf; }
  for (const [base, kinds] of [...loose].sort()) {
    const c = cand('cosmx', 'images-only', 'CosMx images without their tables', base);
    ev(c, 'images', base || '.', `${Math.max(...Object.values(kinds))} fields of view`);
    miss(c, 'the CosMx tables (exprMat_file, metadata_file, fov_positions_file, tx_file)', folderTodo('cosmx'));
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
        if (top.length > 1 && !(arg in cx.ov)) { choice(c, arg, `${top.length} files could be the ${what}. Which one should be used?`, top.map(([, rel, fn]) => ({ path: join(rel, fn), size: t.f(rel).get(fn) }))); return 'open'; }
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
      const words = { image: 'registered image', gef: 'bins', gem: 'bins', cellbin: 'cells', tissue_mask: 'tissue outline' };
      for (const [k, val] of Object.entries(got)) {
        if (val && val !== 'open') {
          c.args[k] = join(val[0], val[1]);
          ev(c, words[k], join(val[0], val[1]), k === 'gef' && val[1].toLowerCase().includes('.raw.') ? 'whole chip: cut to the tissue' : '');
          if (val[2].length) c.notes.push(`not used (${words[k].split(' (')[0]}): ` + val[2].slice(0, 4).join(', '));
        }
      }
      if (gef && v.some(([r]) => r === 'gem')) c.notes.push('the GEM file(s) are not needed: the GEF is read');
      const bins = !!(gef || gem), cells = !!cellbin;
      if (!image && !cx.ov.image) miss(c, `the registered image ${sn}_HE_regist.tif (or ${sn}_ssDNA_regist.tif)`, ADD_IT, { arg: 'image' });
      const counted = bins || cells || ['gef', 'gem', 'cellbin'].some((k) => k in cx.ov);
      if (!counted) miss(c, `a count file (${sn}.tissue.gef or ${sn}.cellbin.gef)`, ADD_IT, { arg: 'gef' });
      else if (!bins) lack(c, 'bins', { files: `${sn}.tissue.gef` });
      if (counted && !cells) lack(c, 'cells', { files: `${sn}.cellbin.gef` });
      const parts = [...(bins ? ['bins'] : []), ...(cells ? ['cells'] : [])];
      c.variant = parts.join('+') || 'image-only';
      c.label = parts.length ? `Stereo-seq: ${parts.join(', ')}` : 'Stereo-seq';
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
    const lines = new TextDecoder('utf-8').decode(b).replace(/^\ufeff/, '').split(/\r\n|\r|\n/).slice(0, 400);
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
      choice(c, 'dcc', `${dccZips.length} zips of .dcc files are here. Which one should be used?`,
        dccZips.map((z) => ({ path: lca(zipDirs.filter((d) => zipOf(d) === z).sort()), size: 0, note: z })));
    } else if (!cx.ov.dcc) miss(c, FORMATS.geomx.layers.counts.files, ADD_THEM, { arg: 'dcc' });
    // probe kits: loose .pkc files, else zips of them (each zip is one file to the reader, as in detect.py)
    const pkAll = pkcFiles.filter(([r]) => under(r, top));
    const pkLoose = pkAll.filter(([r]) => !zipOf(r));
    const pkZips = [...new Set(pkAll.filter(([r]) => zipOf(r)).map(([r]) => zipOf(r)))].sort(lowerCmp);
    const membersOf = (z) => pkAll.filter(([r]) => zipOf(r) === z).map(([r, n]) => join(r, n));
    if (pkLoose.length) { c.args.pkc = pkLoose.map(([r, n]) => join(r, n)); ev(c, 'probe kit', lca([...new Set(pkLoose.map(([r]) => r))].sort()) || '.', pkLoose.map(([, n]) => n).join(', ')); }
    else if (pkZips.length) { c.args.pkc = pkZips; ev(c, 'probe kit', pkZips[0], 'a zip of .pkc files (read as it is)'); }
    else if (!cx.ov.pkc) miss(c, FORMATS.geomx.layers.probes.files, ADD_IT, { arg: 'pkc' });
    if (c.args.pkc && !cx.ov.pkc && cx.peek && cx.tree) {     // two versions of one panel stop the reader
      const panels = new Map(), per = new Map();
      for (const path of c.args.pkc) {
        const list = [];
        for (const f of pkLoose.length ? [path] : membersOf(path)) {
          const b = await smallBytes(cx.tree, f, 4096);
          const text = b ? new TextDecoder().decode(b).replace(/^\ufeff/, '') : '';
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
        choice(c, 'pkc', `The same probe kit is here more than once (${which}). Which one should be used?`,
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
      miss(c, FORMATS.geomx.layers.sheet.files, ADD_IT, { arg: 'annotation' });
    }
    const sc = scans(top);
    if (sc.length && !cx.ov.image) { c.args.image = sc.map(([r, n]) => join(r, n)); ev(c, 'scan images', lca([...new Set(sc.map(([r]) => r))].sort()) || '.', sc.slice(0, 6).map(([, n]) => n).join(', ')); for (const [r, n] of sc) c._claimFiles.push(join(r, n)); }
    else if (!sc.length) lack(c, 'image');
    c.variant = sc.length ? 'scans' : 'grid';
    c.label = sc.length ? `GeoMx: ${sc.length} scan image${sc.length > 1 ? 's' : ''}` : 'GeoMx';
    c._claimDirs.push(...dirs);
    out.push(c);
  }
  return out;
}

// ---- rnaseq / anndata (.h5ad, 10x matrix folders)
const isMtxDir = (f) => !!(first(f, 'matrix.mtx', 'matrix.mtx.gz') && first(f, 'barcodes.tsv', 'barcodes.tsv.gz') && first(f, 'features.tsv', 'features.tsv.gz', 'genes.tsv', 'genes.tsv.gz'));

function anndataChecks(c, cx, keys, libraries, where) {
  if (keys.includes('spatial')) ev(c, 'positions', `obsm of ${where}`, keys.join(', '));
  else miss(c, "the cell positions (obsm['spatial']) in this file", 'Ask whoever made it for a copy with them.');
  if (libraries > 1 && !cx.ov.library) choice(c, 'library', `This file holds ${libraries} tissue sections. Which one should be used?`, Array.from({ length: libraries }, (_, i) => ({ path: String(i + 1), note: `section ${i + 1} of ${libraries}` })));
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
        else if (info.error) unreadable(c, n);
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
      else if (info.error) unreadable(c, n);
      else {
        const keys = info.obsm;
        const alt = cx.ov.embedding ? null : pickEmbedding(keys, emb);
        if ([emb, emb.toUpperCase(), 'X_UMAP', 'umap', 'UMAP'].some((k) => keys.includes(k))) ev(c, 'UMAP', `obsm of ${n}`, keys.join(', '));
        else if (alt) ev(c, 'map of the cells', `obsm['${alt}'] of ${n}: there is no X_umap, so SODA shows this as the UMAP`, keys.join(', '));
        else {
          c._say = { found: `${n} (an .h5ad file).`, notFound: 'a UMAP in it.', todo: 'Ask whoever made it for a copy with one.' };
          miss(c, c._say.notFound, c._say.todo, { arg: 'embedding' });
        }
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
    else if (!cx.ov.mtx) choice(c, 'mtx', `${dirs.length} matrix folders are here. Which one should be used?`, dirs.map((r) => ({ path: r, size: [...t.f(r).values()].reduce((a, b) => a + b, 0) })));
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
    else if (!cx.ov.umap) miss(c, 'a UMAP file (umap.csv next to the matrix folder, or analysis/umap/.../projection.csv)', ADD_IT, { arg: 'umap', into: par });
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
      if (info && info.error) unreadable(c, n);
      c.args.src = join(rel, n);
      return c;
    };
    if (want === 'tiff') { for (const n of tifs.slice(0, 40)) out.push(await one(n)); continue; }
    const scans = want !== 'akoya' ? tifs.filter((n) => n.toLowerCase().endsWith('.qptiff')) : [];
    const rest = tifs.filter((n) => !scans.includes(n));
    for (const n of scans) out.push(await one(n));
    const akoyaCand = () => {
      const ak = cand('akoya', 'per-marker', `${FORMATS.akoya.name}: ${rest.length} files`, rel);
      ak.args.src = rel;
      ev(ak, 'marker files', rel ? rel + '/' : '.', `${rest.length} TIFF files: ${rest.slice(0, 4).join(', ')}${rest.length > 4 ? ' ...' : ''}`);
      return ak;
    };
    const oneSize = async (ak, names) => {
      const sizes = new Set();
      for (const n of names) { const i = await cx.tiffOk(join(rel, n)); if (i) sizes.add(`${i.width} x ${i.height}`); }
      if (sizes.size > 1) miss(ak, `marker images of one size (here: ${[...sizes].join(' and ')} px)`, 'Put only images of one size in the folder, then choose it again.');
    };
    if (want === 'akoya') { const ak = akoyaCand(); await oneSize(ak, rest.slice(0, 6)); out.push(ak); continue; }
    if (rest.length === 1) out.push(await one(rest[0]));
    if (rest.length < 2) continue;
    const indexed = rest.filter((n) => /^\d+[_ ]/.test(n)).length;
    const grey = rest.filter((n) => /_(gray|grey)\.tiff?$/i.test(n)).length;
    if (Math.max(indexed, grey) >= 0.8 * rest.length) {
      const ak = akoyaCand();
      await oneSize(ak, rest.length > 2 ? [rest[0], rest[rest.length - 1]] : rest);
      out.push(ak);
      continue;
    }
    // grey images of one size: one marker per file; anything else: each file is its own image (pick one)
    const infos = [];
    for (const n of rest.slice(0, 4)) infos.push(await cx.tiffOk(join(rel, n)));
    const known = infos.filter(Boolean);
    const same = new Set(known.map((i) => `${i.width}x${i.height}`)).size === 1;
    if (known.length && known.length === infos.length && same && known.every((i) => i.channels === 1 && !i.rgb)) out.push(akoyaCand());
    else for (const n of rest.slice(0, 40)) out.push(await one(n));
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
      if ('plate' in a || 'well' in a) miss(c, 'one image (this is a whole plate of wells)', "Choose one field's folder inside it (well, then field).");
      else if ('image-label' in a) {
        c._say = { found: `${nameOf(rel) || 'this folder'}, but it is a label image (a mask), not a picture.`, notFound: '', todo: 'Choose the image itself.' };
        miss(c, 'the image itself', c._say.todo);
      }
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
      if (!(el.tables || []).length) miss(c, 'a table of counts (the tables folder) in this SpatialData folder', 'Ask whoever made it for a copy with one.');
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
  if (c._say && !c.missing.length) delete c._say;     // what it said is fixed (a file given by you)
  return c;
}
const pub = (c) => Object.fromEntries(Object.entries(c).filter(([k]) => !k.startsWith('_')));

// ------------------------------------------------------------------------- what people are told
// Every message is built here: "Found: ... / Not found: ... / Do this: ..." (one action) and "Not used: ...".
// file names that only ever come from inside one instrument's output folder (for a better message when given alone)
const PART_OF = [
  [/^(transcripts\.(parquet|csv\.gz)|cells\.(parquet|csv\.gz)|cell_boundaries\.(parquet|csv\.gz)|nucleus_boundaries\.(parquet|csv\.gz)|experiment\.xenium|gene_panel\.json|morphology(_focus|_mip)?(_\d+)?\.ome\.tif)$/i, 'Xenium'],
  [/^(tissue_positions(_list)?\.(csv|parquet)|scalefactors_json\.json|tissue_(hires|lowres)_image\.png)$/i, 'Space Ranger (Visium)'],
];
const CHOOSE = 'Choose the folder your instrument or Space Ranger made, for example the Xenium output folder.';
const joinAnd = (a) => (a.length < 2 ? (a[0] || '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const listNames = (a, max = 3) => (a.length <= max ? joinAnd(a) : `${a.slice(0, max).join(', ')} and ${a.length - max} more`);
const dot = (s) => (s && !/[.?!]$/.test(s) ? s + '.' : s);
const inFolder = (root) => (root ? ` in '${nameOf(root)}'` : '');
const shortName = (c) => (c._file ? nameOf(c.root) : `${formatName(c.kind, c.variant)}${inFolder(c.root)}`);
/** One message as one line (rep.message, logs). */
export const sayLine = (s) => [s.found && `Found: ${s.found}`, s.notFound && `Not found: ${s.notFound}`, s.todo && `Do this: ${s.todo}`,
  s.unused && `Not used: ${s.unused}`].filter(Boolean).join(' ');

function sayFor(c) {
  const unused = c._extras.length ? `${listNames(c._extras.map(nameOf))}. You can prepare ${c._extras.length > 1 ? 'each' : 'it'} on its own afterwards.` : '';
  if (c._say) return { ...c._say, unused };
  const found = dot(`${c.label}${inFolder(c.root)}`);
  const items = (list) => joinAnd(list.flatMap((x) => x.what.split(' and ')));
  if (c.missing.length) return { found, notFound: dot(items(c.missing)), todo: c.missing[0].todo, unused };
  const notFound = c.lacks.length ? `${items(c.lacks)}, so there will be no ${joinAnd(c.lacks.map((l) => l.layer))}.` : '';
  if (c.choices.length) return { found, notFound, todo: `${c.choices[0].why} Pick one below.`, unused };
  if (c.lacks.length) {
    // one action: choosing the whole folder fixes the most; "Add more files..." cannot add a folder
    let todo = (c.lacks.find((l) => l.todo.startsWith("Click 'Choose a folder")) || c.lacks[0]).todo;
    if (todo === ADD_IT && c.lacks.flatMap((l) => l.what.split(' and ')).length > 1) todo = ADD_THEM;
    // a layer the format usually has is optional: the dataset still works without it
    return { found, notFound, todo: `${todo} Or click Start to go on without ${c.lacks.length > 1 ? 'them' : 'it'}.`, unused };
  }
  return { found, notFound: '', todo: 'Check the dataset name, then click Start.', unused };
}

function unit(cands) {
  const plat = cands.filter((c) => PLATFORM_KINDS.includes(c.kind));
  const main = plat.length ? plat : cands;
  const kinds = [...new Set(main.map((c) => c.kind))].sort();
  for (const c of cands) c.say = sayFor(c);
  const rep = { root: main[0].root, kind: null, variant: null, label: null, candidates: [...main, ...cands.filter((c) => !main.includes(c))].map(pub), suggestions: [] };
  if (main.length > 1) {
    const say = { found: `${main.length} datasets in one folder: ${listNames(main.map(shortName))}.`, notFound: '', todo: 'Pick one below.' };
    return { ...rep, verdict: 'ambiguous', reason: kinds.length > 1 ? 'two-kinds' : 'several-in-one-folder', kind: kinds.length > 1 ? null : kinds[0], say, message: sayLine(say) };
  }
  const c = main[0];
  Object.assign(rep, { kind: c.kind, variant: c.variant, label: c.label, say: c.say, message: sayLine(c.say) });
  if (c.missing.length) return { ...rep, verdict: 'incomplete', reason: 'missing-files', suggestions: [c.missing[0].todo] };
  if (c.choices.length) return { ...rep, verdict: 'ambiguous', reason: 'open-choice' };
  if (c.lacks.length) return { ...rep, verdict: 'partial', reason: 'missing-layers', suggestions: [c.lacks[0].todo] };
  return { ...rep, verdict: 'certain', reason: 'one-kind' };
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
  const renamed = opts.rename === false ? [] : canonicalizeTree(tree);
  const L = await listTree(tree, { log: opts.log });
  const rep = { verdict: 'unknown', reason: '', message: '', say: null, kind: null, variant: null, label: null, candidates: [], datasets: [], suggestions: [],
    renamed, forcedKind: want, scan: { files: L.nFiles, folders: L.files.size, seconds: 0 } };
  const done = (o) => {
    Object.assign(rep, o);
    if (rep.say && !rep.message) rep.message = sayLine(rep.say);
    rep.scan.seconds = (Date.now() - t0) / 1000;
    return rep;
  };
  if (!L.nFiles) return done({ reason: 'empty', say: { found: 'no files (the folder is empty).', notFound: '', todo: CHOOSE } });
  // the folder chosen (below single folders / one archive): one from inside an output, chosen on its own?
  let chosen = '';
  for (;;) {
    const ds = [...L.d(chosen)], fs = [...L.f(chosen).keys()];
    if (ds.length === 1 && (fs.length === 0 || (fs.length === 1 && fs[0] === ds[0]))) chosen = join(chosen, ds[0]); else break;
  }
  const low = chosen && !want ? innerFolder(L, chosen, nameOf(chosen)) : null;
  if (low) {
    const fmt = low.hd ? 'Visium HD' : formatName(low.kind);
    const c = cand(low.kind, '', `the '${nameOf(chosen)}' folder`, chosen);
    tooLow(c, fmt, nameOf(chosen), low.up);
    finish(c, {});
    c.say = sayFor(c);
    return done({ verdict: 'incomplete', reason: 'folder-too-low', kind: low.kind, say: c.say, candidates: [pub(c)], suggestions: [c.say.todo] });
  }
  const cx = new Ctx(tree, L, ov, opts);
  let cands = [];
  const finders = { visium: findVisium, xenium: findXenium, cosmx: findCosmx, merscope: findMerscope, element: findElement, stereoseq: findStereoseq, geomx: findGeomx };
  for (const [k, fn] of Object.entries(finders)) {
    if (want && want !== k) continue;
    cands.push(...await fn(cx));
  }
  for (const c of cands) finish(c, ov);
  // single files chosen (no folders), from an output that has folders: say to choose the whole folder
  if (!want && [...L.d('')].every((d) => L.archives.includes(d))) {
    for (const c of cands) {
      const F = FORMATS[c.kind];
      if (c.root !== '' || !F.folders || F.folders.some((n) => subdir(L, '', n))) continue;
      c._say = { found: `single files from a ${formatName(c.kind, c.variant)} output.`, notFound: `its folders (${joinAnd(F.folders)}).`,
        todo: "Click 'Choose a folder...' and pick the whole output folder." };
    }
  }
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
  // images and .h5ad files inside a complete output that it does not use: "Not used: ..."
  const knownNames = new Set(Object.values(FORMATS).flatMap((F) => (F.names || []).map((n) => n.toLowerCase())));
  const allClaimed = new Set(cands.flatMap((c) => c._claimFiles));
  for (const c of cands) {
    if (c.status !== 'complete' || c._file) continue;
    for (const rel of L.below(c.root)) {
      if (claimDirs.some((d) => under(rel, d)) || (rel !== c.root && cands.some((o) => o !== c && o.root !== c.root && under(rel, o.root) && depthOf(o.root) > depthOf(c.root)))) continue;
      for (const n of L.f(rel).keys()) {
        const p = join(rel, n);
        if (/\.(tiff?|btf|qptiff|h5ad)$/i.test(n) && !allClaimed.has(p) && !knownNames.has(norm(n)) && !c._extras.includes(p)) c._extras.push(p);
      }
    }
  }
  const datasets = [...units].sort((a, b) => depthOf(a[0]) - depthOf(b[0]) || lowerCmp(a[0], b[0])).map(([root, cs]) => ({ ...unit(cs), path: root }));
  rep.datasets = datasets;
  if (!datasets.length) {
    if (want) return done({ verdict: 'incomplete', reason: 'kind-not-found', kind: want, say: { found: `no ${KIND_WORDS[want]} data here.`, notFound: '', todo: CHOOSE } });
    if (L.broken.length) {
      return done({ reason: 'damaged', say: { found: `${listNames(L.broken.map(nameOf))}, but it is damaged or incomplete.`, notFound: '', todo: 'Download or copy it again.' } });
    }
    // one or a few files known to come from an instrument's output folder: name the folder to choose instead
    const part = [];
    for (const [, ff] of L.files) for (const n of ff.keys()) { const k = PART_OF.find(([re]) => re.test(n)); if (k && !part.some((x) => x[0] === n)) part.push([n, k[1]]); }
    const kinds = [...new Set(part.map((x) => x[1]))];
    if (part.length && kinds.length === 1) {
      return done({ reason: 'nothing-recognised', say: { found: `${listNames(part.map((x) => x[0]))}: ${part.length > 1 ? 'files' : 'one file'} from inside a ${kinds[0]} output, not the whole output.`, notFound: '',
        todo: `Click 'Choose a folder...' and pick the whole ${kinds[0]} output folder (the one your instrument or software made).` } });
    }
    return done({ reason: 'nothing-recognised', say: { found: `${L.nFiles} file${L.nFiles > 1 ? 's' : ''}, but no spatial data in ${L.nFiles > 1 ? 'them' : 'it'}.`, notFound: '', todo: CHOOSE } });
  }
  if (datasets.length === 1) {
    const d = datasets[0];
    for (const k of ['verdict', 'reason', 'say', 'message', 'kind', 'variant', 'label', 'candidates', 'suggestions']) rep[k] = d[k];
    return done({});
  }
  const names = datasets.map((d) => `${d.kind ? formatName(d.kind, d.variant) : 'files'} in '${nameOf(d.path) || 'the top folder'}'`);
  return done({ verdict: 'ambiguous', reason: 'several-datasets', say: { found: `${datasets.length} datasets: ${listNames(names, 4)}.`, notFound: '', todo: 'Pick one below.' },
    candidates: datasets.flatMap((d) => d.candidates) });
}

/** The candidate to run: the certain one, or the one the user picked (index into rep.candidates). */
export function chosenCandidate(rep, index = null) {
  if (index != null) return rep.candidates[index] || null;
  if (rep.verdict === 'certain' || rep.verdict === 'partial') return rep.candidates[0];
  return null;
}
