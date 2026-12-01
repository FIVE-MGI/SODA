// The options a user can set per kind, mirroring prepare.py / export.py flags (camelCase), with SODA's defaults.
// The page draws its form from OPTIONS (basic ones first, `more: true` under "More options"); the CLI maps
// --kebab-case flags onto the same keys. normalizeOptions() fills the defaults and checks the values.
//
//   OPTIONS: [{ key, label, type, default, kinds?, more?, help, choices?, min? }]
//     type: 'text' | 'number' | 'bool' | 'select' | 'path' (a file in the input tree) | 'paths' | 'overlays'
//     kinds: the kinds it applies to (all when omitted)

export const IMAGE_KINDS = ['tiff', 'akoya', 'visium', 'xenium', 'merscope', 'cosmx', 'stereoseq', 'omezarr', 'anndata', 'spatialdata', 'geomx'];
const CROP_KINDS = ['tiff', 'akoya', 'visium'];
const OUTLINE_KINDS = ['xenium', 'merscope', 'cosmx', 'stereoseq', 'spatialdata'];
const CELL_KINDS = ['xenium', 'merscope', 'cosmx'];
const GRID_KINDS = ['tiff', 'akoya', 'xenium', 'merscope', 'cosmx', 'omezarr'];
const EXPR_KINDS = ['visium', 'xenium', 'merscope', 'cosmx', 'stereoseq', 'anndata', 'spatialdata', 'geomx'];

export const OPTIONS = [
  // ---- every kind
  { key: 'id', label: 'Dataset name (used in the link)', type: 'text', default: '', help: 'letters, digits, - and _ only' },
  { key: 'label', label: 'Title shown in SODA', type: 'text', default: '', help: 'defaults to the dataset name' },
  { key: 'pixelSize', label: 'Pixel size (µm per pixel)', type: 'number', default: null, kinds: IMAGE_KINDS, min: 0,
    help: 'empty: read from the file. Sets the scale bar and the protein squares' },
  { key: 'noUmap', label: 'Skip the UMAP and clusters', type: 'bool', default: false,
    kinds: [...EXPR_KINDS, ...GRID_KINDS], help: 'the slowest step; SODA works without it' },
  { key: 'fmt', label: 'Tile format', type: 'select', default: 'jpg', choices: ['jpg', 'png'], kinds: IMAGE_KINDS, more: true,
    help: 'jpg is smaller (SODA export default); png is lossless' },
  { key: 'tile', label: 'Tile size (pixels)', type: 'number', default: 1024, kinds: IMAGE_KINDS, more: true, min: 16 },
  { key: 'overlays', label: 'Drawings to show on top (GeoJSON)', type: 'overlays', default: [], kinds: IMAGE_KINDS, more: true,
    help: 'GeoJSON files in image pixel coordinates; a file of regions also labels every spot / cell by region' },
  { key: 'noCelltypes', label: 'Skip the suggested cell types', type: 'bool', default: false, kinds: [...EXPR_KINDS, ...GRID_KINDS], more: true },
  { key: 'markers', label: 'Marker list for the cell types', type: 'select', default: 'auto', more: true,
    choices: ['auto', 'rna_generic.json', 'protein_generic.json', 'brain.json', 'nerve.json', 'akoya_nerve.json'], kinds: [...EXPR_KINDS, ...GRID_KINDS] },
  { key: 'umapSample', label: 'UMAP sample size', type: 'number', default: null, more: true, kinds: [...EXPR_KINDS, ...GRID_KINDS], min: 1 },
  { key: 'noHvg', label: 'Skip the gene chunks for "circle -> UMAP"', type: 'bool', default: false, kinds: EXPR_KINDS, more: true },
  { key: 'ids', label: 'Barcode / cell id files', type: 'select', default: 'auto', choices: ['auto', 'off', 'strict'], kinds: EXPR_KINDS, more: true },
  { key: 'gridUm', label: 'Protein squares (µm; 0 = none)', type: 'number', default: 16, kinds: GRID_KINDS, more: true, min: 0,
    help: 'marker means per square, for image datasets without counts' },
  { key: 'tissueSmoothUm', label: 'Tissue smoothing (µm)', type: 'number', default: 100, kinds: GRID_KINDS, more: true, min: 0 },
  { key: 'userClusters', label: 'Your own UMAP / clusters (CSV)', type: 'userclusters', default: null, kinds: ['visium', 'xenium', 'merscope', 'cosmx', 'stereoseq'], more: true,
    help: 'a CSV of barcode, x, y (embedding) and / or CSVs of barcode, column...; for one layer' },
  // ---- image files
  { key: 'channels', label: 'Channel names (comma list)', type: 'text', default: '', kinds: ['tiff', 'omezarr', 'cosmx'], more: true },
  { key: 'crop', label: 'Crop x0,y0,x1,y1 (pixels)', type: 'text', default: '', kinds: CROP_KINDS, more: true,
    help: 'build only that rectangle (whole slides with several samples)' },
  { key: 'flip', label: 'Mirror', type: 'select', default: '', choices: ['', 'h', 'v', 'hv'], kinds: CROP_KINDS, more: true },
  { key: 'rgbSplit', label: 'RGB files as three channels', type: 'bool', default: false, kinds: ['akoya'], more: true },
  // ---- visium
  { key: 'image', label: 'Full-resolution image given to spaceranger', type: 'path', default: null, kinds: ['visium'] },
  { key: 'bins', label: 'Bin sizes', type: 'text', default: '', kinds: ['visium', 'stereoseq'], more: true,
    help: 'Visium HD: e.g. 008um,016um (default); Stereo-seq: e.g. 20,50,100 (default)' },
  { key: 'imageScale', label: 'Image scale', type: 'number', default: null, kinds: ['visium', 'stereoseq', 'anndata'], more: true },
  // ---- platforms
  { key: 'noCells', label: 'Skip the cells layer', type: 'bool', default: false, kinds: [...CELL_KINDS, 'stereoseq'], more: true },
  { key: 'noTranscripts', label: 'Skip the molecules', type: 'bool', default: false, kinds: [...CELL_KINDS, 'spatialdata'], more: true },
  { key: 'noOutlines', label: 'Skip the cell outlines (dots only)', type: 'bool', default: false, kinds: OUTLINE_KINDS, more: true },
  { key: 'outlineToleranceUm', label: 'Outline simplification (µm)', type: 'number', default: null, kinds: ['xenium'], more: true },
  { key: 'qvMin', label: 'Minimum transcript quality (QV)', type: 'number', default: 20, kinds: ['xenium'], more: true },
  { key: 'backgroundUm', label: 'Background pixel size without images (µm)', type: 'number', default: null,
    kinds: ['xenium', 'merscope', 'anndata', 'spatialdata'], more: true },
  { key: 'images', label: 'Images', type: 'select', default: 'auto', choices: ['auto', 'morphology', 'composite', 'none'], kinds: ['cosmx', 'merscope'], more: true },
  { key: 'z', label: 'z-plane', type: 'number', default: null, kinds: ['cosmx', 'merscope', 'omezarr', 'anndata', 'spatialdata'], more: true },
  { key: 'cellsDir', label: 'Cells folder (segmentation run)', type: 'path', default: null, kinds: ['merscope'], more: true },
  { key: 'fovY', label: 'FOV y direction', type: 'select', default: 'auto', choices: ['auto', 'up', 'down'], kinds: ['cosmx'], more: true },
  { key: 'tissue', label: 'Tissue cut', type: 'select', default: 'auto', choices: ['auto', 'mask', 'contour', 'none'], kinds: ['stereoseq'], more: true },
  { key: 'offset', label: 'Chip offset X,Y', type: 'text', default: '', kinds: ['stereoseq'], more: true },
  { key: 'dnbUm', label: 'DNB pitch (µm)', type: 'number', default: null, kinds: ['stereoseq'], more: true },
  { key: 'barcodes', label: 'Cell barcodes', type: 'select', default: 'xy', choices: ['xy', 'stereopy'], kinds: ['stereoseq'], more: true },
  { key: 'embedding', label: 'Embedding (obsm key)', type: 'text', default: 'X_umap', kinds: ['rnaseq'], more: true },
  // ---- standard formats
  { key: 'series', label: 'Series', type: 'text', default: '', kinds: ['omezarr'], more: true },
  { key: 'library', label: 'Image library', type: 'text', default: '', kinds: ['anndata'], more: true },
  { key: 'spatialKey', label: 'Positions (obsm key)', type: 'text', default: 'spatial', kinds: ['anndata'], more: true },
  { key: 'matrix', label: 'Counts (X, raw or a layer name)', type: 'text', default: '', kinds: ['anndata', 'spatialdata'], more: true },
  { key: 'coordsUm', label: 'Positions are in µm (µm per unit)', type: 'number', default: null, kinds: ['anndata', 'spatialdata'], more: true },
  { key: 'table', label: 'Table', type: 'text', default: '', kinds: ['spatialdata'], more: true },
  { key: 'region', label: 'Region', type: 'text', default: '', kinds: ['spatialdata'], more: true },
  { key: 'coordinateSystem', label: 'Coordinate system', type: 'text', default: '', kinds: ['spatialdata'], more: true },
  { key: 'imageElement', label: 'Image element', type: 'text', default: '', kinds: ['spatialdata'], more: true },
  { key: 'noUserClusters', label: "Ignore the file's own clusters", type: 'bool', default: false, kinds: ['anndata', 'spatialdata'], more: true },
  // ---- geomx
  { key: 'layout', label: 'ROI layout', type: 'select', default: 'auto', choices: ['auto', 'grid'], kinds: ['geomx'], more: true },
  { key: 'sheet', label: 'Sheet name (xlsx)', type: 'text', default: '', kinds: ['geomx'], more: true },
];

export const optionsFor = (kind) => OPTIONS.filter((o) => !o.kinds || o.kinds.includes(kind));

export class OptionError extends Error {}

const ID_RX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

/** A safe dataset id from a file / folder name. */
export function suggestId(name) {
  let s = String(name || '').replace(/\.(ome\.)?(tiff?|qptiff|btf|zarr|h5ad|zip|tar\.gz|tgz|tar)$/i, '');
  s = s.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '').slice(0, 60);
  return s || 'dataset';
}

function parseNums(text, n, what) {
  const v = String(text).replace(/\s+/g, '').split(',').map(Number);
  if (v.length !== n || v.some((x) => !Number.isFinite(x))) throw new OptionError(`${what} wants ${n} numbers separated by commas (got "${text}")`);
  return v;
}

/** Defaults filled in, types checked, empty strings -> null. Returns a new object (only the kind's keys). */
export function normalizeOptions(kind, given = {}) {
  const out = {};
  for (const o of optionsFor(kind)) {
    let v = given[o.key];
    if (v === undefined || v === '' || (v === null && o.default !== null)) v = o.default;
    if (o.type === 'number' && v !== null && v !== '') {
      v = Number(v);
      if (!Number.isFinite(v)) throw new OptionError(`${o.label}: not a number (${given[o.key]})`);
      if (o.min !== undefined && v < o.min) throw new OptionError(`${o.label}: must be at least ${o.min}`);
    }
    if (o.type === 'bool') v = v === true || v === 'true' || v === 1 || v === '1';
    if (o.type === 'select' && !o.choices.includes(v)) throw new OptionError(`${o.label}: one of ${o.choices.filter(Boolean).join(', ')} (got ${v})`);
    if (o.type === 'text' && v === '') v = o.default === '' ? null : o.default;
    out[o.key] = v;
  }
  if (!out.id) throw new OptionError('a dataset name is needed');
  if (!ID_RX.test(out.id)) throw new OptionError(`dataset name "${out.id}": use letters, digits, - and _ only (it goes into the link)`);
  if (out.crop) out.crop = parseNums(out.crop, 4, 'Crop').map((x) => Math.trunc(x));
  if (out.flip && /[^hv]/.test(out.flip)) throw new OptionError(`Mirror takes h, v or hv (got ${out.flip})`);
  if (out.offset) out.offset = parseNums(out.offset, 2, 'Chip offset');
  if (out.fmt === 'jpeg') out.fmt = 'jpg';
  // export.py: no UMAP -> no cell types
  out.celltypes = !(out.noCelltypes || out.noUmap);
  return out;
}

/** CLI flags (--pixel-size 0.5 --no-umap ...) -> option keys. Unknown flags are returned in `rest`. */
export function parseFlags(argv) {
  const byFlag = new Map(OPTIONS.map((o) => ['--' + o.key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()), o]));
  const extra = { '--fmt': 'fmt', '--grid-um': 'gridUm', '--user-umap': 'userUmap', '--user-obs': 'userObs', '--user-layer': 'userLayer',
    '--user-columns': 'userColumns', '--user-barcode-prefix': 'userPrefix', '--user-barcode-suffix': 'userSuffix', '--user-replace': 'userReplace',
    '--geojson': 'geojson', '--outline-tolerance-um': 'outlineToleranceUm', '--tissue-mask': 'tissueMask', '--kind': 'kind' };
  const out = { geojson: [], userObs: [] }, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const o = byFlag.get(a);
    const k = o ? o.key : extra[a];
    if (!k) { rest.push(a); continue; }
    const isBool = (o && o.type === 'bool') || a === '--user-replace';
    if (isBool) { out[k] = true; continue; }
    const v = argv[++i];
    if (Array.isArray(out[k])) out[k].push(v); else out[k] = v;
  }
  if (out.userUmap || out.userObs.length) {
    out.userClusters = { layer: out.userLayer || null, umap: out.userUmap || null, obs: out.userObs, columns: out.userColumns || null,
      prefix: out.userPrefix || null, suffix: out.userSuffix || null, replace: !!out.userReplace };
  }
  if (out.geojson.length) out.overlays = out.geojson.map((g) => { const i = g.indexOf('='); return i > 0 ? { label: g.slice(0, i), path: g.slice(i + 1) } : { label: null, path: g }; });
  for (const k of ['geojson', 'userObs', 'userUmap', 'userLayer', 'userColumns', 'userPrefix', 'userSuffix', 'userReplace']) delete out[k];
  return { options: out, rest };
}
