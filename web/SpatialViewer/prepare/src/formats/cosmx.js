// CosMx SMI flat-file export -> FOV mosaic (or a density background) + a cells expression layer + the
// molecules layer, as prepare.py cosmx + cosmx.py + flatfiles.py (reference/soda-main, pinned).
//
//   const P = await planCosmx({ tree, readers, images, z, channels, fovY, pixelSize, noCells, noTranscripts,
//                               backgroundUm, openImage, scratch, budgetBytes, log })
//     P.source      ImageSource (SPEC.md) for the tiler: the FOV mosaic (MosaicSource) or the density background
//     P.pixelSizeUm µm per mosaic pixel, P.frame (mosaic px = a * global + b per axis), P.width / P.height
//   const r = await finishCosmx(P)      after the image is planned
//     r.layers = [ExprLayer 'cells'], r.molecules = MoleculeWriter (exportExpr finishes it), r.moleculesMeta,
//     r.manifest = { pixelSizeUm, frame, background? }, r.shapeInputs (outline hook, see cosmxShapeInputs)
//
// tree = [{ path, size, source }] (layer.md), readers = { csv, parquet } (layer.md "Readers").
// openImage = src/tiff openImage (FOV TIFFs: morphology stacks, CellLabels). CellComposite JPEGs are decoded
// with the libjpeg-turbo-exact decoder of src/tiff/codecs/jpeg.js, streamed a band of rows at a time.

import { createCsrBuilder } from '../expr/csr.js';
import { FileProblem } from '../input/errors.js';
import { buildCellLayer } from '../expr/layer.js';
import { MoleculeWriter } from '../expr/molecules.js';
import { F, cmpCodepoint, median, rint, pyRound } from '../expr/num.js';
import { pyFloat } from '../expr/pyjson.js';
import { Density, backgroundGrid, arraySource, BACKGROUND_UM } from './merscope.js';
import { JpegImage, Win, MemoryCoefStore } from '../tiff/codecs/jpeg.js';

export const PLATFORM = 'cosmx';
export const PIXEL_UM_BY_FOV = new Map([['5472x3648', 0.18], ['4256x4256', 0.12028]]);
export const DEFAULT_PIXEL_UM = 0.12028;
const CONTROL_PREFIXES = ['negprb', 'negative', 'systemcontrol', 'falsecode'];
const IMAGE_DIRS = { morphology2d: 'morphology', rawmorphologyimages: 'zstack', resegmentationimages: 'zstack', cellcomposite: 'composite', celllabels: 'labels' };
const FOV_FILE = /(?:^|_)F(\d{1,5})(?:_Z(\d{1,4}))?\.(?:jpe?g|png|tiff?)$/i;
const FLT_MAX = 3.4028234663852886e38;

export const isControl = (name) => { const s = String(name).trim().toLowerCase(); return CONTROL_PREFIXES.some((p) => s.startsWith(p)); };

// ---------------------------------------------------------------- file tree (flatfiles.find_table, cosmx.find_inputs)
function treeIndex(tree) {
  const files = new Map(), dirs = new Map();
  const ensure = (d) => { if (!dirs.has(d)) dirs.set(d, { files: [], dirs: [] }); return dirs.get(d); };
  ensure('');
  for (const e of tree) {
    const p = e.path.replace(/\\/g, '/');
    files.set(p, e);
    const parts = p.split('/');
    for (let i = 0; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const node = ensure(parent);
      if (i === parts.length - 1) node.files.push(parts[i]);
      else { const d = parts[i]; if (!node.dirs.includes(d)) node.dirs.push(d); ensure(parts.slice(0, i + 1).join('/')); }
    }
  }
  return { files, dirs };
}
const join = (a, b) => (a ? `${a}/${b}` : b);
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const lowerCmp = (a, b) => cmpCodepoint(a.toLowerCase(), b.toLowerCase());

function findTable(T, folder, pattern, depth = 2, skipDirs = []) {
  const rx = new RegExp(`(?:${pattern})\\.(?:parquet|csv\\.gz|csv)$`, 'i');
  let level = [folder];
  for (let k = 0; k <= depth; k++) {
    const nxt = [];
    for (const d of level) {
      const node = T.dirs.get(d);
      if (!node) continue;
      const entries = [...node.files.map((n) => [n, false]), ...node.dirs.map((n) => [n, true])].sort((a, b) => lowerCmp(a[0], b[0]));
      const hits = entries.filter(([n, isDir]) => !isDir && rx.test(n)).map(([n]) => n);
      if (hits.length) {
        const rank = (n) => { const s = n.slice(n.lastIndexOf('.')).toLowerCase(); return s === '.parquet' ? 0 : s === '.gz' ? 1 : s === '.csv' ? 2 : 3; };
        hits.sort((a, b) => rank(a) - rank(b) || lowerCmp(a, b));
        return join(d, hits[0]);
      }
      for (const [n, isDir] of entries) if (isDir && !skipDirs.includes(n.toLowerCase())) nxt.push(join(d, n));
    }
    level = nxt;
  }
  return null;
}

/** cosmx.find_inputs: the four tables, the polygons file and the per-FOV image files. */
export function findInputs(tree) {
  const T = treeIndex(tree);
  const skip = [...Object.keys(IMAGE_DIRS), 'compartmentlabels', 'celloverlay'];
  const inp = {};
  for (const [k, pat] of [['matrix', '.*exprmat_file'], ['cells', '.*metadata_file'], ['fov_positions', '.*fov_positions_file'],
    ['transcripts', '.*tx_file'], ['polygons', '.*[-_]polygons']]) inp[k] = findTable(T, '', pat, 2, skip);
  const images = { morphology: new Map(), zstack: new Map(), composite: new Map(), labels: new Map() };
  let level = [''];
  for (let k = 0; k < 5; k++) {
    const nxt = [];
    for (const d of level) {
      const node = T.dirs.get(d);
      if (!node) continue;
      for (const s of [...node.dirs].sort(lowerCmp)) {
        const kind = IMAGE_DIRS[s.toLowerCase()];
        const sd = join(d, s);
        if (kind === undefined) { nxt.push(sd); continue; }
        const sn = T.dirs.get(sd);
        const names = [...sn.files, ...sn.dirs].sort(cmpCodepoint);      // sorted(s.iterdir()): by path, case-sensitive
        for (const n of names) {
          if (!sn.files.includes(n)) continue;
          const m = FOV_FILE.exec(n);
          if (!m) continue;
          const fov = parseInt(m[1], 10);
          const p = join(sd, n);
          if (kind === 'zstack' || (kind === 'morphology' && m[2])) {
            if (!images.zstack.has(fov)) images.zstack.set(fov, new Map());
            images.zstack.get(fov).set(parseInt(m[2] || '0', 10), p);
          } else if (!images[kind].has(fov)) images[kind].set(fov, p);
        }
      }
    }
    level = nxt;
  }
  inp.images = images;
  inp.T = T;
  return inp;
}

// ---------------------------------------------------------------- tables (flatfiles.header / pick / read_columns)
export function normHeader(raw) {
  const out = [], seen = new Set();
  raw.forEach((n0, i) => {
    let n = String(n0).trim();
    if (!n) n = `_c${i}`;
    if (seen.has(n)) n = `${n}_${i}`;
    seen.add(n); out.push(n);
  });
  return out;
}
export function pick(names, ...cands) {
  const low = new Map();
  for (const n of names) low.set(n.toLowerCase(), n);
  for (const c of cands) if (low.has(c.toLowerCase())) return low.get(c.toLowerCase());
  return null;
}
const isIndexColumn = (name) => /^(_c\d+|unnamed: ?\d+(_\d+)?|index|__index_level_\d+__)$/i.test(name.trim());

async function openTable(entry, readers) {
  const parquet = /\.parquet$/i.test(entry.path);
  const r = parquet ? await readers.parquet(entry.source) : await readers.csv(entry.source);
  const raw = parquet ? await r.columns() : r.header;
  return { r, names: normHeader(raw), parquet, path: entry.path };
}
async function* tableBatches(t, cols) {
  const spec = cols.map((c) => ({ ...c, index: t.names.indexOf(c.name) }));
  for await (const b of t.r.batches(spec)) yield b;
}
const catF64 = (arrs) => { let n = 0; for (const a of arrs) n += a.length; const o = new Float64Array(n); let k = 0; for (const a of arrs) { o.set(a, k); k += a.length; } return o; };

/** flatfiles.read_columns: whole numeric columns (ints read as float64 then truncated like astype(int64)) + string lists. */
async function readColumns(t, { ints = [], floats = [], strings = [] }) {
  const parts = {}, out = {};
  for (const c of [...ints, ...floats]) parts[c] = [];
  for (const c of strings) out[c] = [];
  const cols = [...ints.map((name) => ({ name, type: 'float64' })), ...floats.map((name) => ({ name, type: 'float64' })), ...strings.map((name) => ({ name, type: 'string' }))];
  for await (const b of tableBatches(t, cols)) {
    for (const c of [...ints, ...floats]) parts[c].push(b.data[c].slice(0, b.n));
    for (const c of strings) for (let i = 0; i < b.n; i++) out[c].push(b.data[c][i] ?? '');
  }
  for (const c of ints) { const a = catF64(parts[c]); for (let i = 0; i < a.length; i++) a[i] = Math.trunc(a[i]); out[c] = a; }
  for (const c of floats) out[c] = catF64(parts[c]);
  return out;
}

// ---------------------------------------------------------------- geometry
const ptp = (a, s, e) => { let lo = Infinity, hi = -Infinity; for (let i = s; i < e; i++) { const v = a[i]; if (v < lo) lo = v; if (v > hi) hi = v; if (v !== v) return NaN; } return hi - lo; };
function stableOrder(keys) {
  const idx = Array.from({ length: keys.length }, (_, i) => i);
  idx.sort((a, b) => keys[a] - keys[b] || a - b);
  return Int32Array.from(idx);
}

/** cosmx.fit_fov_frame: global = sign * local + origin per axis. -> { signs, origins: Map(fov -> [ox, oy]), worst } */
export function fitFovFrame(fov, lx, ly, gx, gy) {
  const n = fov.length;
  const order = stableOrder(fov);
  const fs = new Float64Array(n);
  for (let i = 0; i < n; i++) fs[i] = fov[order[i]];
  const starts = [];
  for (let i = 0; i < n; i++) if (i === 0 || fs[i] !== fs[i - 1]) starts.push(i);
  const ends = starts.slice(1).concat([n]);
  const signs = [], origins = new Map();
  let worst = 0.0;
  for (const [L0, G0] of [[lx, gx], [ly, gy]]) {
    const l = new Float64Array(n), g = new Float64Array(n);
    for (let i = 0; i < n; i++) { l[i] = L0[order[i]]; g[i] = G0[order[i]]; }
    const spread = {};
    const d = new Float64Array(n);
    for (const s of [1, -1]) {
      for (let i = 0; i < n; i++) d[i] = g[i] - s * l[i];
      let tot = 0;
      for (let k = 0; k < starts.length; k++) tot += ptp(d, starts[k], ends[k]);
      spread[s] = tot;
    }
    const s = spread[1] <= spread[-1] ? 1 : -1;
    signs.push(s);
    for (let i = 0; i < n; i++) d[i] = g[i] - s * l[i];
    for (let k = 0; k < starts.length; k++) {
      const a = starts[k], b = ends[k];
      const seg = d.subarray(a, b);
      const o = median(seg);
      let w = -Infinity;
      for (let i = a; i < b; i++) { const v = Math.abs(d[i] - o); if (v > w || v !== v) w = v; }
      worst = Math.max(worst, w);
      const f = fs[a];
      if (!origins.has(f)) origins.set(f, []);
      origins.get(f).push(o);
    }
  }
  return { signs, origins: new Map([...origins].map(([f, o]) => [f, [o[0], o[1]]])), worst };
}

/** cosmx.tx_frame_sample: (fov, lx, ly, gx, gy) of the first ~3 M transcripts, or null. */
async function txFrameSample(entry, readers, maxRows = 3_000_000) {
  const t = await openTable(entry, readers);
  const cols = [pick(t.names, 'fov', 'FOV'), pick(t.names, 'x_local_px', 'x_FOV_px'), pick(t.names, 'y_local_px', 'y_FOV_px'),
    pick(t.names, 'x_global_px', 'x_slide_px'), pick(t.names, 'y_global_px', 'y_slide_px')];
  if (!cols.every(Boolean)) return null;
  const parts = cols.map(() => []);
  let n = 0;
  for await (const b of tableBatches(t, cols.map((name) => ({ name, type: 'float64' })))) {
    cols.forEach((c, i) => parts[i].push(b.data[c].slice(0, b.n)));
    n += b.n;
    if (n >= maxRows) break;
  }
  if (!n) return null;
  const out = parts.map(catF64);
  for (let i = 0; i < out[0].length; i++) out[0][i] = Math.trunc(out[0][i]);
  return out;
}

/** cosmx.read_fov_positions: Map(fov -> [x, y]) in global pixels. */
async function readFovPositions(entry, readers, pixelUm) {
  const t = await openTable(entry, readers);
  const fcol = pick(t.names, 'fov', 'FOV', 'Slide_FOV');
  let xcol = pick(t.names, 'x_global_px', 'x_px', 'X_px', 'x');
  let ycol = pick(t.names, 'y_global_px', 'y_px', 'Y_px', 'y');
  let scale = 1.0;
  if (!(xcol && ycol)) {
    xcol = pick(t.names, 'x_global_mm', 'x_mm', 'X_mm');
    ycol = pick(t.names, 'y_global_mm', 'y_mm', 'Y_mm');
    scale = pixelUm ? 1000.0 / pixelUm : null;
  }
  const out = new Map();
  if (!(fcol && xcol && ycol && scale)) return out;
  const c = await readColumns(t, { ints: [fcol], floats: [xcol, ycol] });
  for (let i = 0; i < c[fcol].length; i++) out.set(c[fcol][i], [c[xcol][i] * scale, c[ycol][i] * scale]);
  return out;
}

/** cosmx.mm_pixel_size */
async function mmPixelSize(entry, readers) {
  const t = await openTable(entry, readers);
  const px = pick(t.names, 'x_global_px', 'x_px', 'X_px'), mm = pick(t.names, 'x_global_mm', 'x_mm', 'X_mm');
  if (!(px && mm)) return null;
  const c = await readColumns(t, { floats: [px, mm] });
  const dp = ptp(c[px], 0, c[px].length), dm = ptp(c[mm], 0, c[mm].length);
  return dp > 0 && dm > 0 ? pyRound(dm * 1000.0 / dp, 6) : null;
}

/** A whole 2-D label / plane image of one FOV through src/tiff (tifffile.imread). */
async function readWholePlane(openImage, source, c = 0) {
  const src = await openImage([source], { kind: 'tiff', rgbSplit: false });
  try {
    const a = await src.readBand(c, 0, src.height);
    return { data: a, width: src.width, height: src.height };
  } finally { if (src.close) await src.close(); }
}

/** cosmx.check_labels: where local (0, 0) sits in the FOV image. -> { fx, fy, share, all } */
export function checkLabels(lab, W, H, cellId, lx, ly) {
  const n = cellId.length;
  const res = [];
  for (const fx of [false, true]) {
    for (const fy of [false, true]) {
      let hit = 0;
      for (let i = 0; i < n; i++) {
        const x = rint(lx[i]), y = rint(ly[i]);
        let cc = fx ? W - x : x, rr = fy ? H - y : y;
        cc = cc < 0 ? 0 : cc > W - 1 ? W - 1 : cc;
        rr = rr < 0 ? 0 : rr > H - 1 ? H - 1 : rr;
        if (lab[rr * W + cc] === cellId[i]) hit++;
      }
      res.push([fx, fy, n ? hit / n : 0.0]);
    }
  }
  let best = res[0];
  for (const r of res) if (r[2] > best[2]) best = r;
  return { fx: best[0], fy: best[1], share: best[2], all: res };
}

/** cosmx.Frame: mosaic pixel = a * global + b per axis. */
export class Frame {
  constructor(ax, bx, ay, by) { this.ax = +ax; this.bx = +bx; this.ay = +ay; this.by = +by; }
  toPx(gx, gy) { return [gx * this.ax + this.bx, gy * this.ay + this.by]; }
  affine() { return [[pyFloat(this.ax), pyFloat(0.0), pyFloat(this.bx)], [pyFloat(0.0), pyFloat(this.ay), pyFloat(this.by)]]; }
}

/** cosmx.overlap_report (log only). */
function overlapReport(tiles, fw, fh) {
  const xy = [...tiles.values()].map((t) => [t[1], t[2]]);
  if (xy.length < 2) return { maxOverlapPx: 0, gapX: null, gapY: null };
  let maxOv = 0, any = false;
  const gx = [], gy = [];
  for (let j = 0; j < xy.length; j++) {
    let bx = Infinity, by = Infinity;
    for (let i = 0; i < xy.length; i++) {
      const dx = xy[i][0] - xy[j][0], dy = xy[i][1] - xy[j][1];
      if (i !== j) { const ox = fw - Math.abs(dx), oy = fh - Math.abs(dy); if (ox > 0 && oy > 0) { any = true; maxOv = Math.max(maxOv, Math.min(ox, oy)); } }
      if (Math.abs(dy) < fh / 2 && dx > 0) bx = Math.min(bx, dx);
      if (Math.abs(dx) < fw / 2 && dy > 0) by = Math.min(by, dy);
    }
    if (Number.isFinite(bx)) gx.push(bx - fw);
    if (Number.isFinite(by)) gy.push(by - fh);
  }
  return { maxOverlapPx: any ? maxOv : 0, gapX: gx.length ? [Math.min(...gx), Math.max(...gx)] : null, gapY: gy.length ? [Math.min(...gy), Math.max(...gy)] : null };
}

// ---------------------------------------------------------------- the mosaic (cosmx.MosaicSource)
async function readAllBytes(source) {
  const n = source.size;
  return source.read(0, n);
}

/** Header of one FOV image: (width, height, channels, dtype) like cosmx._image_size. */
async function imageSize(path, source, openImage) {
  if (/\.tiff?$/i.test(path)) {
    const s = await openImage([source], { kind: 'tiff', rgbSplit: false });
    try {
      // tifffile: len(pages) when samplesperpixel == 1, else samplesperpixel
      return { w: s.width, h: s.height, n: s.nchannels, dtype: s.dtype };
    } finally { if (s.close) await s.close(); }
  }
  const bytes = await readAllBytes(source);
  const img = new JpegImage(null, { forceRgb: false, start: 0, open: async () => Win.of(bytes) });
  await img.open();
  return { w: img.width, h: img.height, n: img.ncomp, dtype: 'uint8' };
}

/**
 * Per-FOV images pasted unflipped at their integer mosaic origins (later FOVs drawn over earlier ones),
 * read a band of rows at a time. kind 'page': one channel per TIFF page (src/tiff, rows read on demand);
 * kind 'sample': the R, G, B samples of a CellComposite JPEG (streamed rows, libjpeg-turbo-exact).
 */
export class MosaicSource {
  constructor({ tiles, fovSize, names, kind, dtype, width, height, isRgb = false, openImage }) {
    this.tiles = tiles;                                  // Map(fov -> [entry, x0, y0]), fov ascending
    this.fw = fovSize[0]; this.fh = fovSize[1];
    this.names = names; this.nchannels = names.length;
    this.how = kind; this.dtype = dtype; this.width = width; this.height = height; this.isRgb = isRgb;
    this.kind = 'cosmx'; this.pixelSizeUm = null;
    this._open = openImage;
    this._fovs = [...tiles.keys()].sort((a, b) => a - b);
    this._cache = new Map();                             // fov -> open reader (LRU)
    const ys = [...tiles.values()].map((t) => t[2]).sort((a, b) => a - b);
    let perBand = 1;
    // FOVs any 1024-row band touches (an open decoder is ~ the compressed file + 3 MCU rows, so no re-decoding)
    for (let y0 = 0; y0 < height; y0 += 1024) { let k = 0; for (const y of ys) if (y < y0 + 1024 && y + this.fh > y0) k++; perBand = Math.max(perBand, k); }
    this._cap = perBand + 2;
    this._rowbuf = null;
  }

  async _reader(fov) {
    let r = this._cache.get(fov);
    if (r) { this._cache.delete(fov); this._cache.set(fov, r); return r; }
    const entry = this.tiles.get(fov)[0];
    if (this.how === 'page' || /\.tiff?$/i.test(entry.path)) {
      // 'page': one channel per page; a TIFF composite: tifffile.imread(...)[..., idx] = its RGB samples split
      const s = await this._open([entry.source], { kind: 'tiff', rgbSplit: this.how !== 'page' });
      if (s.width !== this.fw || s.height !== this.fh) throw new Error(`${baseOf(entry.path)}: ${s.width}x${s.height} px, the other FOV images are ${this.fw}x${this.fh}`);
      r = { kind: 'tiff', src: s };
    } else {
      const bytes = await readAllBytes(entry.source);
      const img = new JpegImage(null, { forceRgb: false, start: 0, open: async () => Win.of(bytes) });
      await img.open();
      if (!img.streamable) await img.prepare(new MemoryCoefStore(img.frame.comps));
      if (img.width !== this.fw || img.height !== this.fh) throw new Error(`${baseOf(entry.path)}: ${img.width}x${img.height} px, the other FOV images are ${this.fw}x${this.fh}`);
      r = { kind: 'jpeg', img };
    }
    this._cache.set(fov, r);
    while (this._cache.size > this._cap) {
      const [k, old] = this._cache.entries().next().value;
      this._cache.delete(k);
      if (old.kind === 'tiff' && old.src.close) await old.src.close();
    }
    return r;
  }

  /** rows [r0, r1) of channel c of one FOV image */
  async _rows(fov, c, r0, r1) {
    const r = await this._reader(fov);
    if (r.kind === 'tiff') return r.src.readBand(c, r0, r1);
    const img = r.img, nc = img.ncomp, W = img.width;
    // JpegImage.readRows gives wrong pixels when a fresh decoder's first call starts past the first MCU
    // rows (src/tiff/codecs/jpeg.js _haveRows skip path; reported to its owner): keep every decoder's reads
    // contiguous from row 0 by decoding the skipped rows into a scratch buffer.
    r.pos = r.pos || 0;
    while (r.pos < r0) {
      const s1 = Math.min(r0, r.pos + 256);
      if (!this._skipbuf) this._skipbuf = new Uint8Array(256 * W * nc);
      await img.readRows(r.pos, s1, this._skipbuf);
      r.pos = s1;
    }
    r.pos = Math.max(r.pos, r1);
    const need = (r1 - r0) * W * nc;
    if (!this._rowbuf || this._rowbuf.length < need) this._rowbuf = new Uint8Array(need);
    const buf = this._rowbuf.subarray(0, need);
    await img.readRows(r0, r1, buf);
    if (nc === 1) return buf;                            // PIL convert('RGB') of a grey JPEG: R = G = B
    const out = new Uint8Array((r1 - r0) * W);
    for (let i = 0, j = c; i < out.length; i++, j += nc) out[i] = buf[j];
    return out;
  }

  async readBand(c, y0, y1) {
    const W = this.width;
    const band = this.dtype === 'uint16' ? new Uint16Array((y1 - y0) * W) : this.dtype === 'uint8' ? new Uint8Array((y1 - y0) * W)
      : this.dtype === 'float32' ? new Float32Array((y1 - y0) * W) : new Uint16Array((y1 - y0) * W);
    for (const fov of this._fovs) {
      const [, x0, ty0] = this.tiles.get(fov);
      const a0 = Math.max(y0, ty0), a1 = Math.min(y1, ty0 + this.fh);
      if (a1 <= a0) continue;
      const xa = Math.max(x0, 0), xb = Math.min(x0 + this.fw, W);
      if (xb <= xa) continue;
      const src = await this._rows(fov, c, a0 - ty0, a1 - ty0);
      for (let y = a0; y < a1; y++) {
        const so = (y - a0) * this.fw + (xa - x0);
        band.set(src.subarray(so, so + (xb - xa)), (y - y0) * W + xa);
      }
    }
    return band;
  }
  release() {}
  async close() {
    for (const r of this._cache.values()) if (r.kind === 'tiff' && r.src.close) await r.src.close();
    this._cache.clear(); this._rowbuf = null; this._skipbuf = null;
  }
  describe() { return { layout: 'cosmx FOV mosaic', fovs: this._fovs.length, fovSize: [this.fw, this.fh], read: this.how }; }
}

// ---------------------------------------------------------------- cells (cosmx.read_cell_table / read_cells)
export const cellKey = (fov, cid) => fov * 4294967296 + cid;

async function readCellTable(entry, readers) {
  const t = await openTable(entry, readers);
  const N = t.names;
  const want = { fov: pick(N, 'fov', 'FOV'), cell_ID: pick(N, 'cell_ID', 'cell_id'), cell: pick(N, 'cell'), area: pick(N, 'Area', 'area'),
    lx: pick(N, 'CenterX_local_px', 'x_FOV_px'), ly: pick(N, 'CenterY_local_px', 'y_FOV_px'),
    gx: pick(N, 'CenterX_global_px', 'x_slide_px'), gy: pick(N, 'CenterY_global_px', 'y_slide_px') };
  if (!(want.fov && want.cell_ID)) throw new Error(`[cosmx] ${baseOf(entry.path)}: no fov / cell_ID columns (found ${N.slice(0, 8)} ...)`);
  const c = await readColumns(t, { ints: [want.fov, want.cell_ID], floats: ['area', 'lx', 'ly', 'gx', 'gy'].filter((k) => want[k]).map((k) => want[k]),
    strings: want.cell ? [want.cell] : [] });
  const out = {};
  for (const [k, v] of Object.entries(want)) if (v) out[k] = c[v];
  out.meanColumns = N.filter((n) => n.startsWith('Mean.')).map((n) => n.slice(5));
  return out;
}

/** cosmx.read_cells: count matrix (cells only, controls out) with each row's cell-table row. */
async function readCells(inp, entries, table, readers, { scratch, budgetBytes, log }) {
  if (!inp.matrix || table == null) {
    const missing = [...(inp.matrix ? [] : ['*exprMat_file.csv']), ...(table != null ? [] : ['*metadata_file.csv'])];
    log(`[cosmx] no cells layer: ${missing.join(' and ')} not found`);
    return null;
  }
  const t = await openTable(entries.get(inp.matrix), readers);
  const names = t.names;
  const intIds = ['fov', 'cell_ID', 'FOV', 'cell_id'].filter((c) => names.includes(c));
  const strIds = ['cell'].filter((c) => names.includes(c));
  const ids = new Set([...intIds, ...strIds]);
  const feats = names.filter((n) => !ids.has(n) && !isIndexColumn(n));
  const fcol = intIds.includes('fov') ? 'fov' : 'FOV';
  const ccol = intIds.includes('cell_ID') ? 'cell_ID' : 'cell_id';
  if (!intIds.includes(fcol) || !intIds.includes(ccol)) throw new Error(`[cosmx] ${baseOf(inp.matrix)}: no fov / cell_ID columns`);
  const keepCol = feats.map((g) => !isControl(g));
  const geneOf = new Int32Array(feats.length).fill(-1);
  const genes = [];
  feats.forEach((g, j) => { if (keepCol[j]) { geneOf[j] = genes.length; genes.push(g); } });
  const bld = createCsrBuilder({ nMajor: genes.length, nMinor: 0, scratch, budgetBytes, name: 'cosmx-cells' });
  const fovs = [], cids = [], cellBc = [];
  let nBg = 0, row = 0;
  const gm = new Int32Array(genes.length), val = new Float32Array(genes.length);
  const cols = [...intIds.map((name) => ({ name, type: 'float64' })), ...strIds.map((name) => ({ name, type: 'string' })),
    ...feats.map((name) => ({ name, type: 'float32' }))];
  for await (const b of tableBatches(t, cols)) {
    const fc = b.data[fcol], cc = b.data[ccol], sc = strIds.length ? b.data.cell : null;
    const fcols = feats.map((f) => b.data[f]);
    for (let i = 0; i < b.n; i++) {
      const cid = Math.trunc(cc[i]);
      if (cid === 0) { nBg++; continue; }
      fovs.push(Math.trunc(fc[i])); cids.push(cid);
      if (sc) cellBc.push(sc[i] == null ? '' : String(sc[i]));
      let n = 0;
      for (let j = 0; j < feats.length; j++) {
        if (geneOf[j] < 0) continue;
        let v = F(fcols[j][i]);
        if (v !== v) v = 0; else if (v === Infinity) v = FLT_MAX; else if (v === -Infinity) v = -FLT_MAX;
        if (v !== 0) { gm[n] = geneOf[j]; val[n] = v; n++; }
      }
      await bld.add(row++, gm, val, n);
    }
  }
  bld.nMinor = row;
  const X = await bld.finish();
  const first = new Map();
  for (let i = 0; i < table.fov.length; i++) { const k = cellKey(table.fov[i], table.cell_ID[i]); if (!first.has(k)) first.set(k, i); }
  const rowOf = new Int32Array(row);
  let hit = 0;
  for (let i = 0; i < row; i++) { const h = first.get(cellKey(fovs[i], cids[i])); rowOf[i] = h === undefined ? -1 : h; if (h !== undefined) hit++; }
  const barcodes = (strIds.length && cellBc.some((v) => v)) ? cellBc : fovs.map((f, i) => `${cids[i]}_${f}`);
  log(`[cosmx] cells: ${row} in the matrix (${nBg} background rows with cell_ID 0 left out), ${table.fov.length} in ${baseOf(inp.cells)}, ${hit} matched; ${genes.length} genes (${feats.length - genes.length} control targets left out), nnz ${X.nnz}`);
  if (row - hit) log(`[cosmx]   WARNING ${row - hit} cells in the counts file are missing from the cell metadata file, so they are left off the map: check the metadata file is complete`);
  return { X, genes, row: rowOf, barcodes, nBackgroundRows: nBg, controls: feats.filter((_, j) => !keepCol[j]),
    fov: Float64Array.from(fovs), cellId: Float64Array.from(cids) };
}

// ---------------------------------------------------------------- transcripts (flatfiles.scan_transcripts / write_molecules)
async function txColumns(entry, readers) {
  const t = await openTable(entry, readers);
  const g = pick(t.names, 'target', 'gene', 'target_name'), x = pick(t.names, 'x_global_px', 'x_slide_px'), y = pick(t.names, 'y_global_px', 'y_slide_px');
  if (!(g && x && y)) throw new Error(`[cosmx] ${baseOf(entry.path)}: needs target, x_global_px and y_global_px columns (found ${t.names})`);
  return { t, g, x, y };
}

async function scanTx(entry, readers, log) {
  const { t, g, x, y } = await txColumns(entry, readers);
  const counts = new Map();
  let n = 0;
  const lim = [Infinity, -Infinity, Infinity, -Infinity];
  const t0 = Date.now();
  for await (const b of tableBatches(t, [{ name: x, type: 'float64' }, { name: y, type: 'float64' }, { name: g, type: 'string' }])) {
    const gs = b.data[g], xs = b.data[x], ys = b.data[y];
    for (let i = 0; i < b.n; i++) { const k = gs[i] ?? ''; counts.set(k, (counts.get(k) || 0) + 1); }
    if (b.n) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;   // np.nanmin / nanmax
      for (let i = 0; i < b.n; i++) { const xv = xs[i], yv = ys[i]; if (xv < x0) x0 = xv; if (xv > x1) x1 = xv; if (yv < y0) y0 = yv; if (yv > y1) y1 = yv; }
      lim[0] = Math.min(lim[0], x0); lim[1] = Math.max(lim[1], x1); lim[2] = Math.min(lim[2], y0); lim[3] = Math.max(lim[3], y1);
    }
    n += b.n;
  }
  log(`[cosmx] transcripts, pass 1: ${n} rows, ${counts.size} features  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  return { names: [...counts.keys()].sort(cmpCodepoint), counts, n, xlim: lim.slice(0, 2), ylim: lim.slice(2) };
}

async function streamTx(P, size, um, density = null) {
  const entry = P.entries.get(P.inp.transcripts);
  if (!P.scan) P.scan = await scanTx(entry, P.readers, P.log);
  const names = P.scan.names;
  const keep = names.map((n) => !!n && !isControl(n));
  P.log(`[cosmx] transcripts from ${baseOf(P.inp.transcripts)}: ${keep.filter(Boolean).length} genes, ${keep.filter((k) => !k).length} control targets left out`);
  const { t, g, x, y } = await txColumns(entry, P.readers);
  const index = new Map(names.map((nm, i) => [nm, i]));
  const w = new MoleculeWriter(names, size, um, { keep, scratch: P.scratch, budgetBytes: P.budgetBytes, log: P.log });
  const fr = P.frame;
  let n = 0;
  const t0 = Date.now();
  for await (const b of tableBatches(t, [{ name: x, type: 'float64' }, { name: y, type: 'float64' }, { name: g, type: 'string' }])) {
    const gs = b.data[g], xs = b.data[x], ys = b.data[y];
    const gid = new Int32Array(b.n), xu = new Float64Array(b.n), yu = new Float64Array(b.n);
    let k = 0;
    for (let i = 0; i < b.n; i++) {
      const px = xs[i] * fr.ax + fr.bx, py = ys[i] * fr.ay + fr.by;
      if (!(Number.isFinite(px) && Number.isFinite(py))) continue;
      const gi = index.has(gs[i]) ? index.get(gs[i]) : -1;
      gid[k] = gi; xu[k] = px * um; yu[k] = py * um; k++;
      if (density && gi >= 0 && keep[gi]) density.add(px, py);
    }
    await w.add(gid, xu, yu, k);
    n += b.n;
  }
  w.rowsRead = n;
  P.log(`[cosmx]   ${n} transcripts read  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  P.writer = w;
  P.molMeta = { platform: PLATFORM, source: 'tx_file' };
  return w;
}

// ---------------------------------------------------------------- plan (cosmx.plan)
export async function planCosmx({ tree, readers, images = 'auto', z = null, channels = null, fovY = 'auto', pixelSize = null,
  noCells = false, noTranscripts = false, backgroundUm = null, openImage = null, scratch = null, budgetBytes, log = () => {} }) {
  const inp = findInputs(tree);
  const entries = new Map(tree.map((e) => [e.path.replace(/\\/g, '/'), e]));
  const P = { inp, entries, readers, scratch, budgetBytes, log, scan: null, writer: null, molMeta: null, background: null,
    noCells, noTranscripts, openImage };
  for (const [k, what] of [['matrix', '*exprMat_file'], ['cells', '*metadata_file'], ['fov_positions', '*fov_positions_file'], ['transcripts', '*tx_file']])
    log(`[cosmx] ${what}: ${inp[k] ? baseOf(inp[k]) : 'not found'}`);
  const img = inp.images;
  log('[cosmx] images: ' + Object.entries(img).map(([k, v]) => `${k} ${v.size} FOVs`).join(', '));

  // ---- the cell table
  const table = P.table = inp.cells ? await readCellTable(entries.get(inp.cells), readers) : null;
  const hasLocal = table != null && 'lx' in table && 'ly' in table;
  const hasGlobal = table != null && 'gx' in table && 'gy' in table;

  // ---- which images
  const want = images || 'auto';
  const stack = new Map();
  for (const [fov, zs] of img.zstack) {
    const zz = [...zs.keys()].sort((a, b) => a - b);
    stack.set(fov, z != null && zs.has(z) ? zs.get(z) : zs.get(zz[Math.floor(zz.length / 2)]));
  }
  const raw = img.morphology.size ? img.morphology : stack;
  const rawKind = img.morphology.size ? 'Morphology2D' : (stack.size ? 'z-stack images' : null);
  const comp = img.composite;
  let use = null, files = new Map();
  if (want === 'none') { /* */ }
  else if (want === 'morphology') {
    if (!raw.size) throw new FileProblem('No Morphology2D images were found. Choose the CosMx folder that has them.');
    use = 'morphology'; files = raw;
  } else if (want === 'composite') {
    if (!comp.size) throw new FileProblem('No CellComposite images were found. Choose the CosMx folder that has them.');
    use = 'composite'; files = comp;
  } else if (raw.size && raw.size >= comp.size) { use = 'morphology'; files = raw; }
  else if (comp.size) {
    use = 'composite'; files = comp;
    if (raw.size) log(`[cosmx] raw morphology images cover ${raw.size} of ${comp.size} FOVs: using CellComposite (--images morphology uses the raw ones and leaves the other FOVs black)`);
  }
  if (use && !openImage && use === 'morphology') throw new Error('[cosmx] planCosmx needs openImage (src/tiff) for the morphology TIFFs');
  let fovSize = null, nch = 0, dt = 'uint8';
  if (files.size) {
    const f0 = Math.min(...files.keys());
    const s = await imageSize(files.get(f0), entries.get(files.get(f0)).source, openImage);
    fovSize = [s.w, s.h]; nch = s.n; dt = s.dtype;
  }

  // ---- pixel size (µm per instrument pixel)
  let um = null, why = '';
  if (pixelSize) { um = +pixelSize; why = '--pixel-size'; }
  if (um == null && inp.fov_positions) { um = await mmPixelSize(entries.get(inp.fov_positions), readers); why = 'mm and pixel columns of the FOV positions file'; }
  if (um == null) {
    let size = fovSize;
    if (size == null && hasLocal && table.lx.length) {
      let mx = -Infinity; for (const v of table.lx) if (v > mx) mx = v;            // np.nanmax
      size = mx > 4300 ? [5472, 3648] : [4256, 4256];
    }
    if (size && PIXEL_UM_BY_FOV.has(`${size[0]}x${size[1]}`)) { um = PIXEL_UM_BY_FOV.get(`${size[0]}x${size[1]}`); why = `${size[0]} x ${size[1]} px FOVs`; }
  }
  if (um == null) { um = DEFAULT_PIXEL_UM; log(`[cosmx] WARNING pixel size unknown, assuming ${um} µm per pixel: give --pixel-size if this is wrong`); }
  else log(`[cosmx] pixel size ${um} µm per instrument pixel (${why})`);
  P.instrumentUm = um;

  // ---- FOV frame: global = sign * local + origin
  const filePos = inp.fov_positions ? await readFovPositions(entries.get(inp.fov_positions), readers, um) : new Map();
  let signs = [1, 1], origins = new Map();
  let fit = null, fitFrom = '';
  if (hasLocal && hasGlobal && table.fov.length) { fit = [table.fov, table.lx, table.ly, table.gx, table.gy]; fitFrom = 'the cell table'; }
  else if (inp.transcripts) { fit = await txFrameSample(entries.get(inp.transcripts), readers); fitFrom = 'the first transcripts'; }
  if (fit != null) {
    const r = fitFovFrame(...fit);
    signs = r.signs; origins = r.origins;
    log(`[cosmx] FOV frame from ${fitFrom}: global x = ${signs[0] > 0 ? '+' : '-'}local x + origin, global y = ${signs[1] > 0 ? '+' : '-'}local y + origin; ${origins.size} FOVs, worst residual ${r.worst.toFixed(2)} px`);
    const common = [...origins.keys()].filter((f) => filePos.has(f)).sort((a, b) => a - b);
    if (common.length) {
      const dx = Float64Array.from(common, (f) => origins.get(f)[0] - filePos.get(f)[0]);
      const dy = Float64Array.from(common, (f) => origins.get(f)[1] - filePos.get(f)[1]);
      const delta = [median(dx), median(dy)];
      let spread = 0; for (let i = 0; i < common.length; i++) spread = Math.max(spread, Math.abs(dx[i] - delta[0]), Math.abs(dy[i] - delta[1]));
      log(`[cosmx] FOV positions file vs fitted origins: offset (${delta[0].toFixed(1)}, ${delta[1].toFixed(1)}) px, spread ${spread.toFixed(2)} px over ${common.length} FOVs`);
      for (const [f, [x, y]] of filePos) if (!origins.has(f)) origins.set(f, [x + delta[0], y + delta[1]]);
    }
  } else if (filePos.size) {
    origins = new Map(filePos);
    log(`[cosmx] FOV frame from the FOV positions file alone (${origins.size} FOVs): ASSUMING global = local + position on both axes (no table with both local and global coordinates to check)`);
  }
  if (hasGlobal) P.cellGlobal = [table.gx, table.gy];
  else if (hasLocal && origins.size) {
    const n = table.fov.length, gx = new Float64Array(n), gy = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const o = origins.get(table.fov[i]) || [NaN, NaN];
      gx[i] = signs[0] * table.lx[i] + o[0]; gy[i] = signs[1] * table.ly[i] + o[1];
    }
    P.cellGlobal = [gx, gy];
    log('[cosmx] cell table has no global centroids: computed from local centroids and FOV origins');
  } else {
    P.cellGlobal = null;
    if (table != null) log('[cosmx] WARNING the cell table has no usable centroid columns: no cells layer');
  }

  // ---- where local (0, 0) sits in the FOV image
  let flipX = false, flipY = true, how = 'assumed: as in the 2021 NSCLC release';
  if (fovY === 'up' || fovY === 'down') { flipY = fovY === 'up'; how = '--fov-y'; }
  else if (img.labels.size && hasLocal && openImage) {
    const cnt = new Map();
    for (const f of table.fov) cnt.set(f, (cnt.get(f) || 0) + 1);
    const cand = [...cnt.keys()].sort((a, b) => a - b).filter((f) => cnt.get(f) >= 20 && img.labels.has(f));
    if (cand.length) {
      const f0 = cand[0];
      const sel = [];
      for (let i = 0; i < table.fov.length; i++) if (table.fov[i] === f0) sel.push(i);
      const lab = await readWholePlane(openImage, entries.get(img.labels.get(f0)).source);
      const r = checkLabels(lab.data, lab.width, lab.height, sel.map((i) => table.cell_ID[i]), sel.map((i) => table.lx[i]), sel.map((i) => table.ly[i]));
      flipX = r.fx; flipY = r.fy;
      how = `CellLabels of FOV ${f0}: the cell's own label is under ${(100 * r.share).toFixed(1)}% of its centroids`;
      if (r.share < 0.8) log(`[cosmx] WARNING CellLabels do not settle the orientation (${JSON.stringify(r.all)}); check the result`);
    }
  }
  log(`[cosmx] local y runs ${flipY ? 'up from the bottom' : 'down from the top'} edge of the FOV image${flipX ? ', local x from the right edge' : ''} (${how})`);
  const tx = signs[0] * (flipX ? -1 : 1), ty = signs[1] * (flipY ? -1 : 1);
  P.fov = { signs, flip: [flipX, flipY], origins };

  P.cells = null;
  if (!noCells && P.cellGlobal != null) P.cells = await readCells(inp, entries, table, readers, { scratch, budgetBytes, log });
  else if (!noCells && table == null) await readCells(inp, entries, null, readers, { scratch, budgetBytes, log });

  if (use) {
    const [fw, fh] = fovSize;
    const tilesF = new Map();
    for (const f of [...new Set([...files.keys(), ...origins.keys()])].sort((a, b) => a - b)) {
      if (!origins.has(f)) continue;
      const [ox, oy] = origins.get(f);
      tilesF.set(f, [tx * (ox + signs[0] * (flipX ? fw : 0)), ty * (oy + signs[1] * (flipY ? fh : 0))]);
    }
    const noOrigin = [...files.keys()].filter((f) => !origins.has(f)).sort((a, b) => a - b);
    if (noOrigin.length) log(`[cosmx] WARNING ${noOrigin.length} FOV images have no position (not in the cell table or the FOV positions file) and are left out: ${noOrigin.slice(0, 8)}`);
    if (!tilesF.size) throw new FileProblem('No image has a position, so the images cannot be placed. Add the fov_positions_file table with \'Add more files...\'.');
    const vs = [...tilesF.values()];
    const bx = -Math.min(...vs.map((v) => v[0])), by = -Math.min(...vs.map((v) => v[1]));
    const tiles = new Map();
    for (const [f, v] of tilesF) if (files.has(f)) tiles.set(f, [entries.get(files.get(f)), rint(v[0] + bx), rint(v[1] + by)]);
    const W = rint(Math.max(...vs.map((v) => v[0])) + bx) + fw;
    const H = rint(Math.max(...vs.map((v) => v[1])) + by) + fh;
    P.frame = new Frame(tx, bx, ty, by);
    P.pixelSizeUm = um;
    let names, kind, dtype, isRgb = false;
    if (use === 'morphology') {
      const given = String(channels || '').split(',').map((c) => c.trim()).filter(Boolean);
      const means = table != null ? table.meanColumns : [];
      let srcNames;
      if (given.length === nch) { names = given; srcNames = '--channels'; }
      else if (means.length === nch) { names = means.slice(); srcNames = 'the Mean.* columns of the cell table, in their order'; }
      else { names = Array.from({ length: nch }, (_, i) => `ch${i}`); srcNames = 'no names found; --channels sets them'; }
      kind = 'page'; dtype = dt;
      log(`[cosmx] image: raw morphology (${rawKind}), ${nch} channels named from ${srcNames}: ${names.join(', ')}`);
    } else {
      names = ['CellComposite red', 'CellComposite green', 'CellComposite blue'].slice(0, Math.max(nch, 1));
      kind = 'sample'; dtype = 'uint8'; isRgb = true;
      log(`[cosmx] image: CellComposite (the vendor's rendered 8-bit colour composite of the stains), ${tiles.size} FOVs`);
    }
    P.source = new MosaicSource({ tiles, fovSize, names, kind, dtype, width: W, height: H, isRgb, openImage });
    P.width = W; P.height = H;
    const rep = overlapReport(tiles, fw, fh);
    log(`[cosmx] mosaic ${W} x ${H} px from ${tiles.size} FOV images of ${fw} x ${fh}; largest overlap ${rep.maxOverlapPx} px, gap to the next FOV x ${JSON.stringify(rep.gapX)}, y ${JSON.stringify(rep.gapY)} px (a later FOV is drawn over an earlier one where they overlap)`);
    P.images = use;
    P.mosaic = { tiles: new Map([...tiles].map(([f, [e, x, y]]) => [f, [e.path, x, y]])), fovSize: [fw, fh], ...rep };
    return P;
  }

  // ---- no images: a neutral background from the transcripts (else the cells)
  const lims = [];
  if (inp.transcripts && !noTranscripts) {
    if (!P.scan) P.scan = await scanTx(entries.get(inp.transcripts), readers, log);
    if (P.scan.n) lims.push([P.scan.xlim, P.scan.ylim]);
  }
  if (P.cellGlobal != null && P.cellGlobal[0].length) {
    const [gx, gy] = P.cellGlobal;
    const nmin = (a) => { let m = Infinity; for (const v of a) if (v < m) m = v; return m; };
    const nmax = (a) => { let m = -Infinity; for (const v of a) if (v > m) m = v; return m; };
    lims.push([[nmin(gx), nmax(gx)], [nmin(gy), nmax(gy)]]);
  }
  if (!lims.length) throw new Error('[cosmx] nothing to import: no images, no transcripts and no cell positions');
  const sort2 = (a, b) => (a <= b ? [a, b] : [b, a]);
  const xl = sort2(tx * Math.min(...lims.map((l) => l[0][0])), tx * Math.max(...lims.map((l) => l[0][1])));
  const yl = sort2(ty * Math.min(...lims.map((l) => l[1][0])), ty * Math.max(...lims.map((l) => l[1][1])));
  const [W, H, bgUm, x0, y0] = backgroundGrid(xl, yl, 1.0 / um, 10.0, backgroundUm || BACKGROUND_UM);
  const k = um / bgUm;
  P.frame = new Frame(tx * k, -x0 * k, ty * k, -y0 * k);
  P.pixelSizeUm = bgUm;
  P.width = W; P.height = H;
  const dens = new Density(W, H);
  let label, sigma;
  if (inp.transcripts && !noTranscripts) {
    await streamTx(P, [W, H], bgUm, dens);
    label = 'Transcript density (no image)'; sigma = 1.5 / bgUm; P.background = 'transcript density';
  } else {
    const [gx, gy] = P.cellGlobal;
    for (let i = 0; i < gx.length; i++) { const [px, py] = P.frame.toPx(gx[i], gy[i]); dens.add(px, py); }
    label = 'Cell density (no image)'; sigma = 5.0 / bgUm; P.background = 'cell density';
  }
  log(`[cosmx] no images${want === 'none' ? ' used (--images none)' : ' found'}: background = ${P.background} at ${bgUm} µm per pixel, ${W} x ${H} px (${dens.n} points)`);
  const im = dens.image(sigma);
  dens.a = null;
  P.source = arraySource(label, im, W, H, bgUm);
  P.densityData = im;
  P.images = null;
  return P;
}

/** cosmx.Plan.finish: the cells layer and the molecules writer. */
export async function finishCosmx(P, { width = P.width, height = P.height, tree = null, outlines = true } = {}) {
  const um = P.pixelSizeUm;
  const manifest = { pixelSizeUm: pyFloat(um),
    frame: { from: 'x_global_px, y_global_px (instrument pixels)', affine: P.frame.affine(), instrumentPixelUm: pyFloat(P.instrumentUm) } };
  if (P.background) manifest.background = P.background;          // -> image.background, channel 0 color '#b4b4b4'
  const layers = [];
  const cells = P.cells;
  if (cells && !P.noCells) {
    const t = P.table, [gx, gy] = P.cellGlobal, n = cells.row.length;
    const xyUm = new Float64Array(2 * n).fill(NaN);
    for (let i = 0; i < n; i++) {
      const r = cells.row[i];
      if (r < 0) continue;
      xyUm[2 * i] = (gx[r] * P.frame.ax + P.frame.bx) * um;
      xyUm[2 * i + 1] = (gy[r] * P.frame.ay + P.frame.by) * um;
    }
    let diam = null;
    if (t.area && t.area.length) {
      const a = median(t.area.filter((v) => v === v)) * (P.instrumentUm * P.instrumentUm);   // np.nanmedian, px^2 -> µm^2
      diam = a > 0 ? 2.0 * Math.sqrt(a / Math.PI) : null;      // Python (a / pi) ** 0.5: UCRT pow, see the gap list
    }
    const layer = await buildCellLayer({ xyUm, pixelSizeUm: um, matrix: cells.X, genes: cells.genes, key: 'cells', label: 'Cells',
      cellDiameterUm: diam, extra: { platform: PLATFORM }, barcodes: cells.barcodes, log: P.log });
    if (outlines && tree) await attachCosmxOutlines(P, layer, tree, um);
    layers.push(layer);
  }
  let molecules = null, moleculesMeta = null;
  if (!P.noTranscripts) {
    if (!P.writer && P.inp.transcripts) await streamTx(P, [width, height], um);
    if (P.writer) { molecules = P.writer; moleculesMeta = { ...P.molMeta, read: P.writer.rowsRead }; }
    else if (!P.inp.transcripts) P.log('[cosmx] no molecules layer: *tx_file.csv not found');
  }
  return { layers, molecules, moleculesMeta, manifest, datasetKind: 'cosmx', shapeInputs: cosmxShapeInputs(P) };
}

// ---------------------------------------------------------------- outlines (cellshapes.cosmx_sets + attach)
/**
 * cellshapes.attach(..., cosmx_sets(plan, cells)) through the shapes port (src/expr/shapes/, other agent),
 * loaded on demand: without it the cells stay dots. tree = the src/input Tree the plan's paths live in.
 */
export async function attachCosmxOutlines(P, layer, tree, um = P.pixelSizeUm) {
  let plat, wr;
  try { [plat, wr] = await Promise.all([import('../expr/shapes/platforms.js'), import('../expr/shapes/write.js')]); }
  catch (e) { P.log(`[outlines] the outline module is not available (${e.message}): cells are drawn as dots`); return null; }
  const obj = (m) => Object.fromEntries([...(m || new Map())].map(([k, v]) => [String(k), v]));
  const plan = {
    inp: { polygons: P.inp.polygons || null, images: { labels: obj(P.inp.images && P.inp.images.labels) } },
    frame: { ax: P.frame.ax, bx: P.frame.bx, ay: P.frame.ay, by: P.frame.by },
    fov: P.fov ? { signs: P.fov.signs, flip: P.fov.flip, origins: obj(P.fov.origins) } : null,
    mosaic: P.mosaic ? { tiles: obj(P.mosaic.tiles), fovSize: P.mosaic.fovSize } : null,
  };
  const cells = { fov: P.cells.fov, cell_ID: P.cells.cellId };
  const readLabels = async (path) => readWholePlane(P.openImage, P.entries.has(path) ? P.entries.get(path).source : await tree.file(path));
  const sets = await plat.cosmxSets({ plan, cells, tree, readLabels, log: P.log });
  return wr.attachShapes(layer, sets, um, { log: P.log });
}

// ---------------------------------------------------------------- outlines hook (cellshapes.cosmx_sets)
/**
 * What cellshapes.cosmx_sets needs, for the shapes module (src/expr/shapes/, other agent):
 *   { kind: 'polygons', entry, frame, rowOf(fov, cid) }                     newer exports' *polygons.csv
 *   { kind: 'labels', fovs: [{ fov, entry, tile: [x0, y0] | null, origin }], fovSize, signs, flip, frame, rowOf,
 *     readLabels(entry) -> { data: Uint16Array|Uint32Array, width, height } }   trace CellLabels (pixel edges), then
 *     X = tile[0] + x (or the frame path when the label size differs from the mosaic FOV size), simplify at
 *     TRACE_TOL_PX * |frame.ax|, rows = rowOf(fov, label).
 *   null when there is nothing to draw (cells drawn as dots).
 * rowOf(fov, cid) -> matrix row (the cells layer's barcode index) or -1, as cosmx_sets.row_of.
 */
export function cosmxShapeInputs(P) {
  const cells = P.cells;
  if (!cells) return null;
  const first = new Map();
  for (let i = 0; i < cells.fov.length; i++) { const k = cellKey(cells.fov[i], cells.cellId[i]); if (!first.has(k)) first.set(k, i); }
  const rowOf = (fov, cid) => { const r = first.get(cellKey(fov, cid)); return r === undefined ? -1 : r; };
  if (P.inp.polygons) return { kind: 'polygons', entry: P.entries.get(P.inp.polygons), frame: P.frame, rowOf, readers: P.readers };
  const labels = P.inp.images.labels;
  if (!labels.size || !P.fov) return null;
  const tiles = (P.mosaic && P.mosaic.tiles) || new Map();
  const fovs = [];
  for (const f of [...labels.keys()].sort((a, b) => a - b)) {
    if (!P.fov.origins.has(f)) continue;
    const t = tiles.get(f);
    fovs.push({ fov: f, entry: P.entries.get(labels.get(f)), tile: t ? [t[1], t[2]] : null, origin: P.fov.origins.get(f) });
  }
  return { kind: 'labels', fovs, fovSize: P.mosaic ? P.mosaic.fovSize : null, signs: P.fov.signs, flip: P.fov.flip, frame: P.frame, rowOf,
    readLabels: (entry) => readWholePlane(P.openImage, entry.source) };
}
