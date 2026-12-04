// The rule table of the Prepare tab's sorting (detect.js). Per format: its name for people, its layers (what each
// gives and the files it needs, as the "Not found" line names them), the folders a whole output has (single files
// chosen without them are missing these), the folders inside its output (chosen on their own = "one level too
// low"), and the file / folder names it uses (used to undo " (1)" / " - Copy" / upper case in copied names).
//
//   FORMATS[kind] = { name, folders?, layers?, inner?, names?, patterns? }
//     layers[key] = { words, files, folder? (true: a folder, so "Choose a folder..." rather than "Add more files...") }
//     inner = [{ name: string | RegExp, up: levels to the folder to choose, sign?(listing, rel): the content test }]
//     names: exact names (their spelling here is the right one); patterns: RegExps a whole name may match
// norm(name): the one form every name match uses: lower case, without a copy suffix, .csv.gz / .tsv.gz as .csv / .tsv.

export const COPY_SUFFIX = /(?: \(\d+\)| - copy(?: \(\d+\))?| copy(?: \d+)?)$/i;
const DOUBLE_EXT = /(\.(?:csv|tsv|mtx|txt|json|gem|tar)\.gz|\.ome\.tiff?|\.zarr\.zip|\.cellbin\.gef|\.tissue\.gef|\.raw\.gef)$/i;

/** [stem, extension] with the double extensions above kept whole ('cells (1).csv.gz' -> ['cells (1)', '.csv.gz']). */
export function splitExt(name) {
  const n = String(name);
  const m = DOUBLE_EXT.exec(n) || /(\.[^./]+)$/.exec(n);
  return m && m.index > 0 ? [n.slice(0, m.index), n.slice(m.index)] : [n, ''];
}
/** The name without a copy suffix: 'cells (1).csv.gz' -> 'cells.csv.gz', 'Lung9_exprMat_file - Copy.csv' -> 'Lung9_exprMat_file.csv'. */
export function stripCopy(name) {
  const [stem, ext] = splitExt(name);
  const s = stem.replace(COPY_SUFFIX, '');
  return s ? s + ext : name;
}
/** The form every name match uses. */
export function norm(name) {
  return stripCopy(name).toLowerCase().replace(/\.(csv|tsv)\.gz$/, '.$1');
}

const MOSAIC = /^mosaic_(.+)_z(\d+)\.tiff?$/i;
const has = (L, rel, rx) => [...L.f(rel).keys()].some((n) => rx.test(n));
const SQUARE_DIR = /^square_\d+um$/i;
const POSITIONS_RX = /^(tissue_positions(_list)?\.(csv|parquet)|scalefactors_json\.json|tissue_hires_image\.png)$/i;

export const FORMATS = {
  xenium: {
    name: 'Xenium',
    folders: ['morphology_focus', 'cell_feature_matrix'],
    layers: {
      image: { words: 'stain images', files: 'the morphology_focus folder', folder: true },
      cells: { words: 'cells', files: 'cells.parquet and cell_feature_matrix.h5' },
      molecules: { words: 'molecules', files: 'transcripts.parquet' },
    },
    inner: [
      { name: 'morphology_focus', up: 1, sign: (L, rel) => has(L, rel, /^(ch\d{4}_.+|morphology_focus_\d{4})\.ome\.tiff?$/i) },
      { name: 'cell_feature_matrix', up: 1 },
    ],
    names: ['experiment.xenium', 'morphology_focus', 'cell_feature_matrix', 'cell_feature_matrix.h5', 'cells.parquet', 'cells.csv.gz', 'cells.csv',
      'transcripts.parquet', 'transcripts.zarr.zip', 'cells.zarr.zip', 'analysis.zarr.zip', 'cell_boundaries.parquet', 'cell_boundaries.csv.gz',
      'nucleus_boundaries.parquet', 'nucleus_boundaries.csv.gz', 'gene_panel.json', 'morphology.ome.tif', 'morphology_focus.ome.tif',
      'morphology_mip.ome.tif', 'Custom_annotation.geojson', 'matrix.mtx.gz', 'barcodes.tsv.gz', 'features.tsv.gz'],
  },
  visium: {
    name: 'Visium',
    folders: ['spatial'],
    layers: {
      image: { words: 'microscope image', files: 'the big microscope image (.tif) you gave Space Ranger' },
      counts: { words: 'counts', files: 'filtered_feature_bc_matrix.h5 and spatial/tissue_positions.parquet', folder: true },
    },
    inner: [
      { name: 'binned_outputs', up: 1, sign: (L, rel) => [...L.d(rel)].some((d) => SQUARE_DIR.test(d)) },
      { name: SQUARE_DIR, up: 2 },
      { name: 'spatial', up: 1, sign: (L, rel) => has(L, rel, POSITIONS_RX) },
    ],
    names: ['binned_outputs', 'filtered_feature_bc_matrix.h5', 'raw_feature_bc_matrix.h5', 'filtered_feature_bc_matrix', 'tissue_positions.parquet',
      'tissue_positions.csv', 'tissue_positions_list.csv', 'scalefactors_json.json', 'tissue_hires_image.png', 'tissue_lowres_image.png',
      'cytassist_image.tiff', 'segmented_outputs'],
    patterns: [SQUARE_DIR],
  },
  merscope: {
    name: 'MERSCOPE',
    folders: ['images'],
    layers: {
      image: { words: 'stain images', files: 'the images folder (mosaic_....tif)', folder: true },
      cells: { words: 'cells', files: 'cell_by_gene.csv and cell_metadata.csv' },
      molecules: { words: 'molecules', files: 'detected_transcripts.csv' },
    },
    inner: [
      { name: 'images', up: 1, sign: (L, rel) => has(L, rel, MOSAIC) },
      { name: /^vpt/i, up: 1 },
    ],
    names: ['detected_transcripts.csv', 'detected_transcripts.csv.gz', 'detected_transcripts.parquet', 'cell_by_gene.csv', 'cell_by_gene.csv.gz',
      'cell_by_gene.parquet', 'cell_metadata.csv', 'cell_metadata.csv.gz', 'cell_metadata.parquet', 'cell_boundaries.parquet',
      'micron_to_mosaic_pixel_transform.csv'],
    patterns: [/(detected_transcripts|cell_by_gene|cell_metadata)\.(csv|csv\.gz|parquet)$/i, MOSAIC, /micron_space\.parquet$/i],
  },
  element: {
    name: 'Element AVITI24',
    folders: ['visualization'],
    layers: {
      image: { words: 'stain images', files: 'visualization/multiscale_flowcell.zarr', folder: true },
      cells: { words: 'cells', files: 'RawCellStats.parquet' },
      molecules: { words: 'protein dots', files: 'the visualization/locations folder', folder: true },
    },
    inner: [
      { name: 'visualization', up: 1, sign: (L, rel) => L.f(rel).has('cyto.viz') },
      { name: 'multiscale_flowcell.zarr', up: 2 },
    ],
    names: ['cyto.viz', 'RawCellStats.parquet', 'RawCellStats.csv', 'RunManifest.json', 'RunManifest.csv', 'RunParameters.json', 'RunStats.json',
      'Panel.json', 'AverageNormWellStats.csv', 'TargetCellAssignmentManifest.csv', 'multiscale_flowcell.zarr', 'visualization', 'CellSegmentation'],
    patterns: [/_locations\.json\.gz$/i],
  },
  cosmx: {
    name: 'CosMx',
    folders: ['CellComposite', 'Morphology2D'],
    layers: {
      image: { words: 'images', files: 'the image folders (CellComposite or Morphology2D)', folder: true },
      cells: { words: 'cells', files: 'the exprMat_file and metadata_file tables' },
      molecules: { words: 'molecules', files: 'the tx_file table' },
    },
    inner: ['CellComposite', 'Morphology2D', 'CellLabels', 'CompartmentLabels', 'CellOverlay', 'RawMorphologyImages', 'ResegmentationImages']
      .map((n) => ({ name: new RegExp(`^${n}$`, 'i'), up: 1, label: n })),
    patterns: [/(exprmat_file|metadata_file|fov_positions_file|tx_file)\.(parquet|csv\.gz|csv)$/i, /[-_]polygons\.(parquet|csv\.gz|csv)$/i],
  },
  stereoseq: {
    name: 'Stereo-seq',
    layers: {
      image: { words: 'image', files: 'the registered image (..._HE_regist.tif, ..._ssDNA_regist.tif or ..._DAPI_regist.tif)' },
      bins: { words: 'bins', files: 'the .tissue.gef file' },
      cells: { words: 'cells', files: 'the .cellbin.gef file' },
    },
    patterns: [/_regist\.tiff?$/i, /_tissue_cut\.tiff?$/i, /\.gef$/i, /\.gem(\.gz)?$/i],
  },
  geomx: {
    name: 'GeoMx',
    layers: {
      counts: { words: 'counts', files: 'the .dcc files' },
      probes: { words: 'probe names', files: 'the .pkc probe kit file' },
      sheet: { words: 'region names', files: 'the annotation sheet (.xlsx with a Sample_ID column)' },
      image: { words: 'scan image (the regions go on a grid instead)', files: 'the scan image (.ome.tiff)' },
    },
    patterns: [/\.dcc$/i, /\.pkc$/i],
  },
  akoya: { name: 'marker images (one TIFF per marker)' },
  tiff: { name: 'an image' },
  rnaseq: { name: 'single-cell RNA-seq' },
  anndata: { name: 'AnnData' },
  omezarr: { name: 'OME-Zarr image' },
  spatialdata: { name: 'SpatialData' },
};

/** The name a kind goes by ("Xenium", "Visium HD"). */
export const formatName = (kind, variant = '') => (kind === 'visium' && /hd/.test(variant || '') ? 'Visium HD' : FORMATS[kind]?.name || kind);

// a folder from inside an output whatever its name, by what is in it alone (strict: nothing else is there)
const onlyFiles = (L, rel, rx) => { const n = [...L.f(rel).keys()]; return n.length > 0 && !L.d(rel).size && n.every((x) => rx.test(x)); };
const BY_CONTENT = [
  { kind: 'xenium', up: 1, test: (L, rel) => onlyFiles(L, rel, /^(ch\d{4}_.+|morphology_focus_\d{4})\.ome\.tiff?$/i) },
  { kind: 'visium', up: 1, test: (L, rel) => onlyFiles(L, rel, /^(tissue_positions(_list)?\.(csv|parquet)|scalefactors_json\.json|tissue_(hires|lowres)_image\.png|aligned_fiducials\.jpg|detected_tissue_image\.jpg|aligned_tissue_image\.jpg|cytassist_image\.tiff|spatial_enrichment\.csv)$/i) && has(L, rel, POSITIONS_RX) },
  { kind: 'merscope', up: 1, test: (L, rel) => onlyFiles(L, rel, /^(mosaic_.+_z\d+\.tiff?|micron_to_mosaic_pixel_transform\.csv|manifest\.json)$/i) && has(L, rel, MOSAIC) },
  { kind: 'visium', up: 1, hd: true, test: (L, rel) => !L.f(rel).size && L.d(rel).size > 0 && [...L.d(rel)].every((d) => SQUARE_DIR.test(d)) },
];

/** inner-folder rule of `name` (a folder chosen on its own), or null: { kind, up, label, hd }. */
export function innerFolder(L, rel, name) {
  for (const [kind, f] of Object.entries(FORMATS)) {
    for (const r of f.inner || []) {
      const hit = typeof r.name === 'string' ? norm(name) === r.name : r.name.test(name);
      if (hit && (!r.sign || r.sign(L, rel))) return { kind, up: r.up, label: name, hd: kind === 'visium' && /binned|square/i.test(name) };
    }
  }
  for (const r of BY_CONTENT) if (r.test(L, rel)) return { kind: r.kind, up: r.up, label: name, hd: !!r.hd };
  return null;
}

// ---- name clean-up: the right spelling of a known name ('Morphology_Focus' -> 'morphology_focus',
// 'cells (1).csv.gz' -> 'cells.csv.gz'), so detection and the readers (which want the exact names) agree
const KNOWN = new Map();
for (const f of Object.values(FORMATS)) for (const n of f.names || []) KNOWN.set(n.toLowerCase(), n);
const PATTERNS = Object.values(FORMATS).flatMap((f) => f.patterns || []);

/** The right spelling of a file / folder name, or null when it is fine as it is (or not one we know). */
export function canonicalName(name) {
  const clean = stripCopy(name);
  const known = KNOWN.get(clean.toLowerCase());
  if (known) return known === name ? null : known;
  if (clean !== name && PATTERNS.some((rx) => rx.test(clean))) return clean;
  return null;
}
