// Export plan: everything about the pyramid that is known before any pixel is read.
// Mirrors reference/soda-main/pyramid.py build_image (shapes, storage dtype, reduce rule,
// stats level, colors) and prepare.py (id / label / kind / pixelSizeUm). Plain JSON, so it
// can be posted to a worker.

export const TILE = 1024;
export const STATS_MAX_SIDE = 4096;          // build_image: stats from the first level with max side <= 4096
export const FLOAT_SAMPLE_SIDE = 4096;       // pyramid.FLOAT_SAMPLE_SIDE
export const JPEG_QUALITY = 88;              // PyramidReader.tile_bytes

const BY_NAME = [
  ['dapi', '#4040ff'], ['hoechst', '#4040ff'],
  ['red', '#ff0000'], ['green', '#00ff00'], ['blue', '#0000ff'], ['hoechst', '#4040ff'],
];
const PALETTE = ['#00ff00', '#ff00ff', '#ffff00', '#00ffff', '#ff8000',
  '#ff4080', '#80ff80', '#8080ff', '#ffffff', '#ff0000'];

/** pyramid.color_for */
export function colorFor(name, idx) {
  const n = String(name || '').toLowerCase();
  for (const [key, col] of BY_NAME) if (n.includes(key)) return col;
  return PALETTE[((idx % PALETTE.length) + PALETTE.length) % PALETTE.length];
}

/** pyramid._reduce_for: photos average, fluorescence takes the max. */
export function reduceFor(names) {
  if (names.length !== 3) return 'max';
  // Python: {n.strip().lower() for n in names} == {"red", "green", "blue"}
  const s = new Set(names.map((n) => pyStrip(String(n)).toLowerCase()));
  return s.size === 3 && s.has('red') && s.has('green') && s.has('blue') ? 'mean' : 'max';
}

function pyStrip(s) {
  // str.strip() with no argument strips Unicode whitespace; JS trim() is close enough for names
  return s.trim();
}

const FLOAT_DTYPES = new Set(['float16', 'float32', 'float64']);
const INT_DTYPES = new Set(['uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32', 'uint64', 'int64', 'bool']);

/** build_image: uint8 and uint16 are kept, everything else is stored as uint16. */
export function storageDtype(srcDtype) {
  return srcDtype === 'uint8' || srcDtype === 'uint16' ? srcDtype : 'uint16';
}

/** build_image level shapes: halve (rounding up) until the coarsest level fits in one tile. */
export function levelShapes(H, W, tile) {
  const shapes = [[H, W]];
  while (Math.max(shapes[shapes.length - 1][0], shapes[shapes.length - 1][1]) > tile) {
    const [h, w] = shapes[shapes.length - 1];
    shapes.push([Math.floor((h + 1) / 2), Math.floor((w + 1) / 2)]);
  }
  return shapes;
}

/**
 * planExport(src, opts) -> Plan (plain JSON).
 * opts: { tile=1024, fmt='png'|'jpg', id, label?, pixelSizeUm?, colors?, kind? }
 */
export function planExport(src, opts = {}) {
  const tile = opts.tile ?? TILE;
  if (!Number.isInteger(tile) || tile < 1) throw new Error(`tile must be a positive integer (got ${tile})`);
  const fmt = opts.fmt === 'jpg' || opts.fmt === 'jpeg' ? 'jpg' : 'png';
  if (opts.id == null || String(opts.id) === '') throw new Error('planExport: opts.id is required');
  const H = src.height, W = src.width;
  if (!(H >= 1 && W >= 1)) throw new Error(`image has no pixels (${W}x${H})`);
  const names = Array.from(src.names, (n) => String(n));
  const C = names.length;
  const srcDtype = String(src.dtype);
  if (!FLOAT_DTYPES.has(srcDtype) && !INT_DTYPES.has(srcDtype)) {
    throw new Error(`unsupported pixel type ${srcDtype}`);
  }
  const dtype = storageDtype(srcDtype);
  const shapes = levelShapes(H, W, tile);
  const nlevels = shapes.length;
  let statsLevel = shapes.findIndex(([h, w]) => Math.max(h, w) <= STATS_MAX_SIDE);
  if (statsLevel < 0) statsLevel = nlevels - 1;
  const colors = names.map((n, c) => (opts.colors && c < opts.colors.length && opts.colors[c]) ? String(opts.colors[c]) : colorFor(n, c));
  const levels = shapes.map(([h, w], L) => ({
    level: L, z: nlevels - 1 - L, height: h, width: w,
    nx: Math.ceil(w / tile), ny: Math.ceil(h / tile),
  }));
  const tilesPerChannel = levels.reduce((s, l) => s + l.nx * l.ny, 0);
  // prepare.py: --pixel-size wins, else the file's own resolution tag (pyramid.TiffStackSource._pixel_size)
  let pixelSizeUm = opts.pixelSizeUm ?? null;
  if (pixelSizeUm == null && src.pixelSizeUm) pixelSizeUm = Number(src.pixelSizeUm);
  return {
    version: 1,
    id: String(opts.id),
    label: (opts.label != null && String(opts.label) !== '') ? String(opts.label) : String(opts.id),
    kind: opts.kind ?? src.kind ?? 'tiff',
    pixelSizeUm,
    width: W, height: H, nchannels: C, names, colors,
    srcDtype, dtype,
    isRgb: !!src.isRgb,
    reduce: reduceFor(names),
    tile, fmt, ext: fmt,
    levelShapes: shapes,
    levels,
    nlevels,
    statsLevel,
    // uint8 tiles do not depend on the stats (bits = [0, 255]): one pass computes both.
    needsStatsPass: dtype !== 'uint8',
    needsFloatScale: FLOAT_DTYPES.has(srcDtype),
    tilesPerChannel,
  };
}

export function tilePath(plan, c, level, tx, ty) {
  return `tiles/${c}/${plan.nlevels - 1 - level}/${tx}/${ty}.${plan.ext}`;
}
