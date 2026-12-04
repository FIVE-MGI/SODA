// How much room a run needs, before it starts: the output (tiles + expression files) and the temporary files
// (big tables and matrices spilled while they are rebuilt, members spilled out of a .tar.gz / .zip, one-block
// images decoded once). On purpose on the high side. The page shows it next to the free space of the disk the
// temporary files come from (web/app.js: the output folder's disk, or the browser's storage for a .zip).
//
// The factors are per kind, measured with tests/pipeline/run.mjs (metered scratch store; the page's pipeline
// worker places the same files) on the cases of tests/pipeline/cases.json, then rounded up:
//
//   case                kind        input     output (tiles + rest)          peak temporary   what is temporary
//   c04042e3            stereoseq    5.8 GB   7.21 GB (0.98 + 6.22)         3.82 GB          bin20/50/100 (bin, value) columns: 456 M nonzeros, ~8.4 B each at the peak
//   visiumhd_crc        visium      10.5 GB   4.84 GB (0 + 4.84)             1.08 GB          8 µm count matrix (216 M nonzeros) over the 256 MB budget: CSR spill, ~5 B per nonzero
//   lung9               cosmx        2.9 GB   1.06 GB (0.76 + 0.30)          0                molecules (26 M x 4 B) under the 256 MB budget
//   soa_e11             geomx        2.3 GB   0.61 GB (0.58 + 0.03)          0
//   visium_mouse_brain  visium       438 MB   494 MB (293 + 201)             0
//   merscope_vizgen_..  merscope     203 MB    27 MB (20 + 7)                0
//   crc20k              rnaseq        50 MB   161 MB (0 + 161)               134 MB           gene packs wait in scratch until their names are known
//   sd_visium           spatialdata   68 MB   177 MB (8.5 + 168)             0
//   squidpy_crop        anndata       94 MB    47 MB                         0
//   ome_tiled_lzw / akoya_small / idr_v04 / xdemo_ann / gxt_xlsx   tiles only or tiny tables   0
//
// PNG tiles: 146-203 kB per fluorescence tile, 454-504 kB per photo / RGB tile (1024 x 1024). The old single
// factor (output 0.6x input + tiles, temporary 1.2x input) put Stereo-seq at 4.0 GB of output (7.2 real).

const TILE_BYTES = { png: [220e3, 520e3], jpg: [60e3, 120e3] };     // [grey fluorescence, photo / RGB]

// expr: output besides the tiles, per input byte. all: the whole output per input byte, used when the image
// size is not known before the run (the kinds whose image is found while reading). scratch: peak temporary
// bytes per input byte. mol: share of scratch that is molecules / transcripts (dropped by noTranscripts).
const KIND = {
  tiff:        { expr: 0,    all: 0.5,  scratch: 0 },
  akoya:       { expr: 0,    all: 0.5,  scratch: 0 },
  omezarr:     { expr: 0.1,  all: 0.5,  scratch: 0 },
  visium:      { expr: 0.6,  all: 0.8,  scratch: 0.15 },
  xenium:      { expr: 0.6,  all: 0.6,  scratch: 0.1,  mol: 0.8 },
  merscope:    { expr: 0.1,  all: 0.4,  scratch: 0.1,  mol: 0.8 },
  element:     { expr: 0.05, all: 0.2,  scratch: 0.05, mol: 0.9 },
  cosmx:       { expr: 0.15, all: 0.5,  scratch: 0.06, mol: 0.9 },
  stereoseq:   { expr: 1.3,  all: 1.5,  scratch: 0.8 },
  geomx:       { expr: 0.05, all: 0.4,  scratch: 0.02 },
  rnaseq:      { expr: 4,    all: 4,    scratch: 3.5 },
  anndata:     { expr: 3,    all: 3,    scratch: 0.5 },
  spatialdata: { expr: 3,    all: 3,    scratch: 0.5 },
};

export function tileCount(width, height, tile = 1024) {
  let n = 0, w = width, h = height;
  for (;;) {
    n += Math.ceil(w / tile) * Math.ceil(h / tile);
    if (w <= tile && h <= tile) break;
    w = Math.ceil(w / 2); h = Math.ceil(h / 2);
  }
  return n;
}

/**
 * { kind, width, height, nchannels, fmt, tile, isRgb, inputBytes, archiveBytes, spillBytes, noTranscripts, noCells, bins }
 *   -> { tiles, outputBytes, scratchBytes, text }
 * inputBytes: everything given. archiveBytes: the part of it in .tar.gz / .tgz / .zip files (members are spilled
 * to temporary files to be read). spillBytes: a one-block image decoded once into temporary space (the image facts).
 * width/height/nchannels: the image, when known before the run (0: use the kind's whole-output factor).
 */
export function estimateSpace({ kind, width = 0, height = 0, nchannels = 0, fmt = 'jpg', tile = 1024, isRgb = false,
  inputBytes = 0, archiveBytes = 0, spillBytes = 0, noTranscripts = false, noCells = false, bins = null }) {
  const k = KIND[kind] || { expr: 0.6, all: 0.8, scratch: 1 };
  const tiles = width && height ? tileCount(width, height, tile) * (nchannels || 1) : 0;
  const per = (TILE_BYTES[fmt] || TILE_BYTES.jpg)[isRgb ? 1 : 0] * Math.min(1, (tile * tile) / (1024 * 1024));
  let outputBytes = tiles ? tiles * per + k.expr * inputBytes : k.all * inputBytes;
  let scratch = k.scratch * inputBytes;
  if (noTranscripts && k.mol) { scratch *= 1 - k.mol; outputBytes *= 0.7; }
  if (noCells && kind === 'stereoseq') outputBytes *= 0.9;
  if (kind === 'stereoseq' && bins) {                 // fewer / other bin sizes: scale by how many levels are kept
    const n = String(bins).split(/[\s,]+/).filter(Boolean).length;
    if (n) { const f = Math.min(1.5, n / 3); scratch *= f; outputBytes *= Math.max(0.4, f); }
  }
  scratch += 3 * archiveBytes + (spillBytes || 0);   // a .tar.gz member is about 3x its packed size
  outputBytes = Math.round(outputBytes + 50e6);
  const scratchBytes = Math.round(scratch);
  const gb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
  return { tiles, outputBytes, scratchBytes,
    text: `about ${gb(outputBytes)} of output${tiles ? ` (${tiles.toLocaleString('en-US')} tiles)` : ''} and up to ${gb(scratchBytes)} of temporary space` };
}
