// Stereo-seq (STOmics SAW) output -> square-bin layers (bin GEF or GEM) + a cells layer (cell bin GEF), as
// prepare.py stereoseq + stereoseq.py (reference/soda-main, pinned). The registered image is an ordinary TIFF
// for the tiler (src/tiff openImage -> src/pyramid); this module needs only its size.
//
//   const r = await buildStereoseq({ gef, gem, cellbin, tissueMask, imageSize: [W, H], imageChannels, bins, tissue,
//                                    imageScale, pixelSize, offset, dnbUm, barcodes, noCells, scratch, log })
//     gef / gem / cellbin / tissueMask: ByteSources ({ name, size, read, readSync? }); GEF/cellbin need readSync
//       (HDF5: open them in a Web Worker in the browser, docs/contracts/input.md).
//     r.layers   ExprLayers [bin020, bin050, bin100, cells] for src/expr/export.js exportExpr
//     r.manifest { pixelSizeUm, stereoseq: block, channel0Color? }   (prepare.py / stereoseq.build manifest edits)
//     r.shapeInputs  the cell bin GEF's cellBorder for the outline hook (cellshapes.stereoseq_sets)
//
// Memory (the design for the 270 M-record raw GEF, bin20 = 206 M nnz): the bin1 table is read in ~8 M-record
// slices of whole genes (h5wasm, 72 MB); each gene's records are summed per bin of every level with a dense
// accumulator (bin20: 1.4 M bins x 8 B), and each finished gene's (bin, value) pairs are appended to two scratch
// files per level (int32 / float32). Nothing grows with the record count except those files; the layer's
// CsrMatrix reads them back by gene range (csr.js), so the export never holds a level in RAM either.
// The tissue mask is one bit per DNB (69 MB for a 23,520^2 chip). Peak ~ 0.5 GB + the h5wasm slice.

import { openH5, csvBatches, sourceStream, gunzipFrom } from '../input/index.js';
import { makeLayer, buildCellLayer } from '../expr/layer.js';
import { CsrMatrix, createCsrBuilder } from '../expr/csr.js';
import { F, median, pyRound } from '../expr/num.js';
import { pyFloat } from '../expr/pyjson.js';
import { mark } from '../sinks/scratch.js';

export const DEFAULT_BINS = [20, 50, 100];
export const DNB_UM_DEFAULT = 0.5;
export const CHUNK = 8_000_000;
const GEM_COUNT_COLS = ['midcount', 'midcounts', 'umicount', 'umicounts', 'umi_count', 'count', 'counts', 'values'];
const DENSE_MAX = 1 << 25;             // a level with more bins than this sums by sorting instead of a dense array

export function parseBins(text) {
  const parts = String(text).replace(/ /g, '').split(',').filter(Boolean);
  if (!parts.every((t) => /^[+-]?\d+$/.test(t))) throw new Error(`--bins wants whole numbers, e.g. 20,50,100 (got ${JSON.stringify(text)})`);
  const bins = [...new Set(parts.map((t) => parseInt(t, 10)))].sort((a, b) => a - b);
  if (!bins.length || bins[0] < 1) throw new Error(`--bins wants whole numbers >= 1 (got ${JSON.stringify(text)})`);
  return bins;
}

// ---------------------------------------------------------------- GEF basics
/** stereoseq._attr: an HDF5 attribute as a plain value (arrays of one -> the value). */
function attr(h, path, name, dflt = null) {
  const a = h.attrs(path);
  if (!(name in a)) return dflt;
  let v = a[name];
  if (ArrayBuffer.isView(v) || Array.isArray(v)) {
    if (!v.length) return dflt;
    v = v.length === 1 ? v[0] : Array.from(v, (x) => (typeof x === 'bigint' ? Number(x) : x));
  }
  if (typeof v === 'bigint') v = Number(v);
  return v;
}
const casefold = (s) => s.toUpperCase().toLowerCase();

/** stereoseq.gene_labels: one distinct label per gene (Name_<id> for repeated names, case-insensitively). */
export function geneLabels(ids, names) {
  const out = [], seen = new Set();
  for (let i = 0; i < ids.length; i++) {
    const gid = ids[i], name = names[i];
    const st = name ? pyStrip(name) : '';
    let lab = name && !['', '*', '-', 'NA', 'nan'].includes(st) ? st : gid;
    if (seen.has(casefold(lab))) {
      lab = gid && gid !== lab ? `${lab}_${gid}` : lab;
      let k = 2;
      while (seen.has(casefold(lab))) { lab = `${lab}.${k}`; k++; }
    }
    seen.add(casefold(lab));
    out.push(lab);
  }
  return out;
}
const pyStrip = (s) => s.replace(/^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/g, '');

/** stereoseq.read_gene_table: ids, names, offsets, row counts. */
function readGeneTable(h, path) {
  const info = h.info(path);
  const fields = (info.compound || []).map((f) => f.name);
  const nameF = fields.includes('geneName') ? 'geneName' : (fields.includes('gene') ? 'gene' : null);
  const idF = fields.includes('geneID') ? 'geneID' : nameF;
  if (idF == null) throw new Error(`[stereoseq] ${path}: no geneID / geneName / gene field (fields: ${fields})`);
  const nF = ['count', 'cellCount'].find((k) => fields.includes(k)) || null;
  const want = [...new Set([idF, nameF, 'offset', nF].filter(Boolean))];
  const t = h.readCompound(path, undefined, want);
  const num = (a) => Float64Array.from(a, Number);
  return { ids: Array.from(t[idF], String), names: nameF ? Array.from(t[nameF], String) : Array.from(t[idF], String),
    offset: num(t.offset), count: nF ? num(t[nF]) : null };
}

function binLevels(h) {
  if (!h.has('geneExp')) return [];
  const out = [];
  for (const k of h.keys('geneExp')) {
    if (/^bin\d+$/.test(k) && h.has(`geneExp/${k}/expression`) && h.has(`geneExp/${k}/gene`)) out.push(parseInt(k.slice(3), 10));
  }
  return out.sort((a, b) => a - b);
}

export function gefKind(h) {
  if (h.has('cellBin')) return 'cellbin';
  if (h.has('geneExp')) return 'bin';
  return 'unknown';
}

/** stereoseq.plan_levels */
export function planLevels(bins, stored) {
  const out = new Map();
  for (const n of bins) {
    const src = stored.filter((m) => n % m === 0);
    if (!src.length) throw new Error(`[stereoseq] bin${n} cannot be made: the file holds bin sizes [${stored.join(', ')}], none of which divides ${n}. Give the raw / tissue GEF (bin1) or change --bins.`);
    out.set(n, Math.max(...src));
  }
  return out;
}

// ---------------------------------------------------------------- tissue mask (stereoseq.TissueMask)
export class TissueMask {
  constructor(bits, width, height, source) { this.bits = bits; this.width = width; this.height = height; this.rb = (width + 7) >> 3; this.source = source; }
  get area() { let n = 0; for (const b of this.bits) n += POP[b]; return n; }
  has(x, y) { return x >= 0 && x < this.width && y >= 0 && y < this.height && ((this.bits[y * this.rb + (x >> 3)] >> (7 - (x & 7))) & 1) === 1; }
  /** (rows, columns) of n x n DNB blocks from (x0, y0): 1 where any DNB is tissue. */
  blocks(n, x0 = 0, y0 = 0) {
    const nbx = Math.max(0, Math.ceil((this.width - x0) / n)), nby = Math.max(0, Math.ceil((this.height - y0) / n));
    const out = new Uint8Array(nbx * nby);
    const rb = this.rb, bits = this.bits;
    for (let y = y0; y < this.height; y++) {
      const o = (Math.floor((y - y0) / n)) * nbx, ro = y * rb;
      for (let q = x0 >> 3; q < rb; q++) {
        const v = bits[ro + q];
        if (!v) continue;
        for (let k = 0; k < 8; k++) {
          if (!((v >> (7 - k)) & 1)) continue;
          const x = (q << 3) + k;
          if (x >= x0 && x < this.width) out[o + Math.floor((x - x0) / n)] = 1;
        }
      }
    }
    return { data: out, nbx, nby };
  }

  /** TissueMask.from_contour: fill SAW's contour rings like PIL ImageDraw.polygon in 2048-row strips. */
  static fromContour(text, width, height, strip = 2048) {
    const j = JSON.parse(text);
    let geoms = j.geometries || (j.features || []).map((f) => f.geometry || f);
    if (!geoms || !geoms.length) geoms = [j];
    const rings = [];
    for (const g of geoms) {
      const co = g.coordinates || [];
      const polys = g.type === 'MultiPolygon' ? co : [co];
      for (const poly of polys) for (const ring of poly) {
        const flat = ring.flat(Infinity).map((v) => Math.trunc(Number(v)));
        if (flat.length / 2 >= 3) rings.push(Int32Array.from(flat));
      }
    }
    if (!rings.length) throw new Error('no polygon in the tissue contour');
    const shoelace = (a) => {
      const n = a.length / 2;
      let s1 = 0, s2 = 0;
      for (let i = 0; i < n; i++) { const k = (i + 1) % n; s1 += a[2 * i] * a[2 * k + 1]; s2 += a[2 * i + 1] * a[2 * k]; }
      return Math.abs(s1 - s2) / 2;
    };
    const areas = rings.map(shoelace);
    const order = rings.map((_, i) => i).sort((a, b) => areas[b] - areas[a] || a - b);   // sort(key, reverse=True): stable
    const rb = (width + 7) >> 3;
    const bits = new Uint8Array(rb * height);
    const getBit = (x, y) => (bits[y * rb + (x >> 3)] >> (7 - (x & 7))) & 1;
    for (const ri of order) {
      const a = rings[ri], n = a.length / 2;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < n; i++) { const x = a[2 * i], y = a[2 * i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      const fx = a[0], fy = a[1];
      const inside = fx >= 0 && fx < width && fy >= 0 && fy < height && getBit(fx, fy) === 1;
      for (let s0 = Math.max(0, y0); s0 < Math.min(height, y1 + 1); s0 += strip) {
        const s1 = Math.min(height, y1 + 1, s0 + strip);
        const w = Math.min(width, x1 + 1) - Math.max(0, x0);
        if (w <= 0) continue;
        const ox = Math.max(0, x0);
        const pts = new Int32Array(2 * n);
        for (let i = 0; i < n; i++) { pts[2 * i] = a[2 * i] - ox; pts[2 * i + 1] = a[2 * i + 1] - s0; }
        const sh = s1 - s0;
        if (!inside) {
          pilFillPolygon(pts, w, sh, (x, yy, xe) => { const y = yy + s0; for (let xx = x + ox; xx <= xe + ox; xx++) bits[y * rb + (xx >> 3)] |= 0x80 >> (xx & 7); });
        } else {
          const tmp = new Uint8Array(w * sh);
          pilFillPolygon(pts, w, sh, (x, yy, xe) => tmp.fill(1, yy * w + x, yy * w + xe + 1));
          pilPolygonOutline(pts, w, sh, (x, yy) => { tmp[yy * w + x] = 2; });
          for (let yy = 0; yy < sh; yy++) {
            const y = yy + s0, o = yy * w;
            for (let x = 0; x < w; x++) if (tmp[o + x] === 1) { const xx = x + ox; bits[y * rb + (xx >> 3)] &= ~(0x80 >> (xx & 7)); }
          }
        }
      }
    }
    return new TissueMask(bits, width, height, `GEF contour (${rings.length} ring${rings.length !== 1 ? 's' : ''})`);
  }

  /** TissueMask.from_image: a mask TIFF (non-zero = tissue, max over the non-YX axes), read in bands. */
  static async fromImage(openImage, source, strip = 1024) {
    const src = await openImage([source], { kind: 'tiff', rgbSplit: false });
    try {
      const W = src.width, H = src.height, rb = (W + 7) >> 3;
      const bits = new Uint8Array(rb * H);
      for (let y0 = 0; y0 < H; y0 += strip) {
        const y1 = Math.min(H, y0 + strip);
        for (let c = 0; c < src.nchannels; c++) {
          const band = await src.readBand(c, y0, y1);
          for (let r = 0; r < y1 - y0; r++) {
            const o = r * W, bo = (y0 + r) * rb;
            for (let x = 0; x < W; x++) if (band[o + x] > 0) bits[bo + (x >> 3)] |= 0x80 >> (x & 7);
          }
        }
      }
      return new TissueMask(bits, W, H, 'mask image');
    } finally { if (src.close) await src.close(); }
  }
}
const POP = Uint8Array.from({ length: 256 }, (_, i) => { let n = 0; for (let v = i; v; v >>= 1) n += v & 1; return n; });

// ---------------------------------------------------------------- PIL ImageDraw.polygon (Pillow Draw.c), exact
const f32 = Math.fround;
/**
 * Filled polygon as Pillow's ImagingDrawPolygon(fill=1) -> polygon_generic(hline8): spans (x0, y, x1) inclusive,
 * already clipped to the w x h image. Integer vertices; edge slopes and crossings in float32 like the C code.
 */
export function pilFillPolygon(xy, w, h, span) {
  const count = xy.length / 2;
  if (count < 1) return;
  const E = [];
  const addEdge = (x0, y0, x1, y1) => {
    const e = { xmin: Math.min(x0, x1), xmax: Math.max(x0, x1), ymin: Math.min(y0, y1), ymax: Math.max(y0, y1), x0, y0, dx: 0, d: 0 };
    if (y0 !== y1) { e.dx = f32(f32(x1 - x0) / f32(y1 - y0)); e.d = y0 === e.ymin ? 1 : -1; }
    E.push(e);
  };
  let i;
  for (i = 0; i < count - 1; i++) {
    const x0 = xy[2 * i], y0 = xy[2 * i + 1], x1 = xy[2 * i + 2], y1 = xy[2 * i + 3];
    if (y0 === y1 && i !== 0 && y0 === xy[2 * i - 1]) {
      const last = E[E.length - 1];
      if (x1 > x0 && x0 > xy[2 * i - 2]) { last.xmax = x1; continue; }
      if (x1 < x0 && x0 < xy[2 * i - 2]) { last.xmin = x1; continue; }
    }
    addEdge(x0, y0, x1, y1);
  }
  if (xy[2 * i] !== xy[0] || xy[2 * i + 1] !== xy[1]) addEdge(xy[2 * i], xy[2 * i + 1], xy[0], xy[1]);
  polygonGeneric(E, w, h, span);
}

function hline(span, w, h, x0, y0, x1) {
  if (y0 < 0 || y0 >= h) return;
  if (x0 < 0) x0 = 0; else if (x0 >= w) return;
  if (x1 < 0) return; else if (x1 >= w) x1 = w - 1;
  if (x0 <= x1) span(x0, y0, x1);
}
const ROUND_UP = (f) => (f >= 0.0 ? Math.floor(f32(f + 0.5)) : -Math.floor(f32(Math.abs(f) + 0.5)));
const ROUND_DOWN = (f) => (f >= 0.0 ? Math.ceil(f32(f - 0.5)) : -Math.ceil(f32(Math.abs(f) - 0.5)));
const roundf = (v) => (v >= 0 ? Math.floor(v + 0.5) : -Math.floor(-v + 0.5));   // C roundf: half away from zero
const xAt = (e, y) => f32(f32(f32(y - e.y0) * e.dx) + e.x0);

function polygonGeneric(edges, w, h, span) {
  const n = edges.length;
  if (n <= 0) return;
  let ymin = h - 1, ymax = 0;
  const table = [];
  for (let i = 0; i < n; i++) {
    const e = edges[i];
    if (ymin > e.ymin) ymin = e.ymin;
    if (ymax < e.ymax) ymax = e.ymax;
    if (e.ymin === e.ymax) { hline(span, w, h, e.xmin, e.ymin, e.xmax); continue; }
    table.push(e);
  }
  if (ymin < 0) ymin = 0;
  if (ymax > h) ymax = h;
  const xx = new Float32Array(table.length * 2);
  for (; ymin <= ymax; ymin++) {
    let j = 0;
    for (let i = 0; i < table.length; i++) {
      const cur = table[i];
      if (ymin < cur.ymin || ymin > cur.ymax) continue;
      xx[j++] = xAt(cur, ymin);
      if (ymin === cur.ymax && ymin < ymax) {
        xx[j] = xx[j - 1]; j++;
      } else if ((ymin === cur.ymin || ymin === cur.ymax) && cur.dx !== 0) {
        for (let k = 0; k < i; k++) {
          const other = table[k];
          if ((ymin !== other.ymin && ymin !== other.ymax) || other.dx === 0) continue;
          if (roundf(xx[j - 1]) !== roundf(xAt(other, ymin))) continue;
          const off = ymin === cur.ymax ? -1 : 1;
          const yo = ymin + off;
          const adj = xAt(cur, yo);
          if (yo >= other.ymin && yo <= other.ymax) {
            const adjO = xAt(other, yo);
            const v = xx[j - 1];
            if (v > f32(adj + 1) && v > f32(adjO + 1)) xx[j - 1] = f32(roundf(Math.max(adj, adjO)) + 1);
            else if (v < f32(adj - 1) && v < f32(adjO - 1)) xx[j - 1] = f32(roundf(Math.min(adj, adjO)) - 1);
            break;
          }
        }
      }
    }
    const s = xx.subarray(0, j).sort();
    for (let i = 1; i < j; i += 2) hline(span, w, h, ROUND_UP(s[i - 1]), ymin, ROUND_DOWN(s[i]));
  }
}

/** Polygon outline as Pillow (width 1): line8 for every edge and the closing one (end point excluded). */
export function pilPolygonOutline(xy, w, h, point) {
  const count = xy.length / 2;
  const pt = (x, y) => { if (x >= 0 && x < w && y >= 0 && y < h) point(x, y); };
  const line = (x0, y0, x1, y1) => {
    let dx = x1 - x0, dy = y1 - y0, xs = 1, ys = 1;
    if (dx < 0) { dx = -dx; xs = -1; }
    if (dy < 0) { dy = -dy; ys = -1; }
    if (dx === 0) { for (let i = 0; i < dy; i++) { pt(x0, y0); y0 += ys; } }
    else if (dy === 0) { for (let i = 0; i < dx; i++) { pt(x0, y0); x0 += xs; } }
    else if (dx > dy) {
      const n = dx; dy += dy; let e = dy - dx; dx += dx;
      for (let i = 0; i < n; i++) { pt(x0, y0); if (e >= 0) { y0 += ys; e -= dx; } e += dy; x0 += xs; }
    } else {
      const n = dy; dx += dx; let e = dx - dy; dy += dy;
      for (let i = 0; i < n; i++) { pt(x0, y0); if (e >= 0) { x0 += xs; e -= dy; } e += dx; y0 += ys; }
    }
  };
  let i;
  for (i = 0; i < count - 1; i++) line(xy[2 * i], xy[2 * i + 1], xy[2 * i + 2], xy[2 * i + 3]);
  line(xy[2 * i], xy[2 * i + 1], xy[0], xy[1]);
}

// ---------------------------------------------------------------- appendable int32 / float32 columns (memory or scratch)
class Column {
  constructor(Type, scratch, name, bufN = 1 << 20) {
    this.Type = Type; this.scratch = scratch; this.name = name;
    this.buf = new Type(bufN); this.n = 0; this.total = 0; this.file = null; this.parts = scratch ? null : [];
  }
  async push(v) {
    this.buf[this.n++] = v;
    if (this.n === this.buf.length) await this.flush();
  }
  async append(arr) {           // arr: same element type (values are converted on set)
    let o = 0;
    while (o < arr.length) {
      const k = Math.min(arr.length - o, this.buf.length - this.n);
      this.buf.set(arr.subarray(o, o + k), this.n);
      this.n += k; o += k;
      if (this.n === this.buf.length) await this.flush();
    }
  }
  async flush() {
    if (!this.n) return;
    const piece = this.buf.slice(0, this.n);
    if (this.scratch) {
      if (!this.file) this.file = await this.scratch.create(this.name, 0);
      await this.file.write(this.total * 4, new Uint8Array(piece.buffer));
    } else this.parts.push(piece);
    this.total += this.n; this.n = 0;
  }
  async read(a, b) {           // elements [a, b) after flush
    if (b <= a) return new this.Type(0);
    if (this.file) { const u = await this.file.read(a * 4, (b - a) * 4); const c = (u.byteOffset % 4 || u.buffer.byteLength !== u.length) ? u.slice() : u; return new this.Type(c.buffer, 0, b - a); }
    if (!this.whole) { this.whole = new this.Type(this.total); let k = 0; for (const p of this.parts) { this.whole.set(p, k); k += p.length; } this.parts = [this.whole]; }
    return this.whole.subarray(a, b);
  }
  async remove() { if (this.file) await this.file.remove(); this.whole = null; this.parts = []; }
}

// ---------------------------------------------------------------- bin accumulation (stereoseq.BinAccumulator)
class Level {
  constructor(n, src, nbx, nby, scratch) {
    this.n = n; this.src = src; this.nbx = nbx; this.nby = nby; this.nb = nbx * nby;
    this.dense = this.nb <= DENSE_MAX ? new Float64Array(this.nb) : null;
    this.touched = new Int32Array(1 << 16); this.outV = new Float32Array(1 << 16);
    this.occ = new Uint8Array(Math.ceil(this.nb / 8));      // occupied bins (a bit each), marked as entries are added
    this.idx = new Column(Int32Array, scratch, `stereoseq-bin${n}-idx`);
    this.val = new Column(Float32Array, scratch, `stereoseq-bin${n}-val`);
    this.segs = [];           // [gene, start, count] in write order
    this.nnz = 0; this.total = 0;
  }
}

class BinAccumulator {
  constructor(bins, srcOf, width, height, scratch) {
    this.levels = new Map();
    for (const n of bins) {
      const nbx = Math.ceil(width / n), nby = Math.ceil(height / n);
      if (nbx * nby >= 2 ** 31) throw new Error(`[stereoseq] bin${n}: ${nbx} x ${nby} bins is more than a layer can index`);
      this.levels.set(n, new Level(n, srcOf.get(n), nbx, nby, scratch));
    }
  }
  /** One run of records of one gene (x, y in the source level's file coordinates, kept records only). */
  async addGene(src, gene, x, y, c, k) {
    if (!k) return;
    for (const L of this.levels.values()) {
      if (L.src !== src) continue;
      const n = L.n, nbx = L.nbx;
      if (L.touched.length < k) { L.touched = new Int32Array(Math.max(k, 2 * L.touched.length)); L.outV = new Float32Array(L.touched.length); }
      const t = L.touched, ov = L.outV;
      let m = 0;
      if (L.dense) {
        // sparse.csr_matrix((count.astype(uint32), (gene, bin))).sum_duplicates(): uint32 sums (explicit 0 kept)
        const acc = L.dense;
        for (let i = 0; i < k; i++) {
          const b = ((y[i] / n) | 0) * nbx + ((x[i] / n) | 0);
          if (acc[b] === 0) { t[m++] = b; acc[b] = c[i] + 0.5; } else acc[b] += c[i];   // +0.5 marks a touched bin
        }
        t.subarray(0, m).sort();
        for (let i = 0; i < m; i++) {
          const b = t[i];
          const v = (acc[b] - 0.5) % 4294967296; acc[b] = 0;
          ov[i] = v; L.total += v;
        }
      } else {
        const keys = new Float64Array(k);
        for (let i = 0; i < k; i++) keys[i] = ((y[i] / n) | 0) * nbx + ((x[i] / n) | 0);
        const ord = Int32Array.from({ length: k }, (_, i) => i).sort((a, b) => keys[a] - keys[b] || a - b);
        for (let s = 0; s < k;) {
          let e = s, v = 0;
          while (e < k && keys[ord[e]] === keys[ord[s]]) { v += c[ord[e]]; e++; }
          v %= 4294967296;
          t[m] = keys[ord[s]]; ov[m] = v; L.total += v; m++;
          s = e;
        }
      }
      const occ = L.occ;
      for (let i = 0; i < m; i++) { const b = t[i]; occ[b >>> 3] |= 1 << (b & 7); }
      await L.idx.append(t.subarray(0, m)); await L.val.append(ov.subarray(0, m));
      L.segs.push([gene, L.nnz, m]);
      L.nnz += m;
    }
  }
}

/** Finish one level: per-gene CSR (merging a gene's runs when the input was not gene-sorted), occupied bins
 *  compacted to rows. Returns { matrix (CsrMatrix genes x rows), cells (Float64Array bin ids of the rows) }.
 *  The spilled index column is never rewritten: the bin id -> row map is applied as the matrix is read
 *  (CsrMatrix minorMap). (Rewriting it in place cost a 64 MB segment copy per block in a folder store.) */
async function finishLevel(L, G, scratch, log) {
  mark(`bin${L.n} finish`);
  await L.idx.flush(); await L.val.flush();
  let ordered = true;
  for (let i = 1; i < L.segs.length; i++) if (L.segs[i][0] <= L.segs[i - 1][0]) { ordered = false; break; }
  let idx = L.idx, val = L.val;
  const perGene = new Float64Array(G);
  if (ordered) for (const [g, , m] of L.segs) perGene[g] += m;
  else {
    // stereoseq BinAccumulator.finish (not ordered): sum what several runs hold for the same (gene, bin)
    log(`[stereoseq]   bin${L.n}: records were not gene by gene: merging each gene's runs`);
    const byGene = new Map();
    for (const s of L.segs) { if (!byGene.has(s[0])) byGene.set(s[0], []); byGene.get(s[0]).push(s); }
    const idx2 = new Column(Int32Array, scratch, `stereoseq-bin${L.n}-idx2`), val2 = new Column(Float32Array, scratch, `stereoseq-bin${L.n}-val2`);
    const acc = new Map();
    for (const g of [...byGene.keys()].sort((a, b) => a - b)) {
      acc.clear();
      for (const [, a, m] of byGene.get(g)) {
        const bi = await idx.read(a, a + m), bv = await val.read(a, a + m);
        for (let i = 0; i < m; i++) acc.set(bi[i], (acc.get(bi[i]) || 0) + bv[i]);
      }
      const keys = Float64Array.from(acc.keys()).sort();
      for (const b of keys) { await idx2.push(b); await val2.push(F(acc.get(b))); }
      perGene[g] = keys.length;
    }
    await idx2.flush(); await val2.flush();
    await idx.remove(); await val.remove();
    idx = idx2; val = val2;
  }
  const indptr = new Float64Array(G + 1);
  for (let g = 0; g < G; g++) indptr[g + 1] = indptr[g] + perGene[g];
  const nnz = indptr[G];
  // occupied bins (marked by addGene) -> rows, in np.flatnonzero order
  const occ = L.occ;
  let B = 0;
  for (let i = 0; i < occ.length; i++) { let x = occ[i]; while (x) { x &= x - 1; B++; } }
  const cells = new Float64Array(B);
  const lut = new Int32Array(L.nb);
  for (let b = 0, r = 0; b < L.nb; b++) if (occ[b >>> 3] & (1 << (b & 7))) { lut[b] = r; cells[r++] = b; }
  L.occ = null;
  mark(`bin${L.n} occupied`);
  L.dense = null;
  let matrix;
  if (idx.file) {
    matrix = new CsrMatrix({ nMajor: G, nMinor: B, indptr, idxFile: idx.file, valFile: val.file, files: [idx.file, val.file], minorMap: lut });
  } else {
    const ind = await idx.read(0, nnz);
    for (let i = 0; i < ind.length; i++) ind[i] = lut[ind[i]];
    matrix = new CsrMatrix({ nMajor: G, nMinor: B, indptr, indices: ind, data: await val.read(0, nnz) });
  }
  mark(`bin${L.n} remap`);
  return { matrix, cells, nnz };
}

// ---------------------------------------------------------------- GEF source (stereoseq.gef_chunks)
async function* gefRuns(h, level, chunk = CHUNK) {
  const path = `geneExp/bin${level}`;
  const gt = readGeneTable(h, `${path}/gene`);
  const off = gt.offset, cnt = gt.count, G = off.length;
  const order = Array.from({ length: G }, (_, i) => i).sort((a, b) => off[a] - off[b] || a - b);
  let a = 0;
  while (a < G) {
    let b = a, n = 0;
    while (b < G && (n === 0 || n + cnt[order[b]] <= chunk)) { n += cnt[order[b]]; b++; }
    const genes = order.slice(a, b);
    const r0 = off[genes[0]], r1 = off[genes[genes.length - 1]] + cnt[genes[genes.length - 1]];
    a = b;
    if (r1 - r0 === n) {
      if (!n) continue;
      const rec = h.readCompound(`${path}/expression`, [[r0, r1]], ['x', 'y', 'count']);
      for (const g of genes) {
        const s = off[g] - r0, e = s + cnt[g];
        if (e > s) yield { gene: g, x: rec.x.subarray(s, e), y: rec.y.subarray(s, e), c: rec.count.subarray(s, e) };
      }
    } else {
      for (const g of genes) {
        if (!cnt[g]) continue;
        const rec = h.readCompound(`${path}/expression`, [[off[g], off[g] + cnt[g]]], ['x', 'y', 'count']);
        yield { gene: g, x: rec.x, y: rec.y, c: rec.count };
      }
    }
  }
}

// ---------------------------------------------------------------- GEM source (stereoseq.gem_header / gem_chunks)
const isGz = (s) => /\.gz$/i.test(s.name || '');
async function textStream(source) {
  if (source.stream) return source.stream({ gunzip: isGz(source) });
  return isGz(source) ? gunzipFrom(() => sourceStream(source)) : sourceStream(source);
}

export async function gemHeader(source) {
  const rd = (await textStream(source)).getReader();
  const dec = new TextDecoder('utf-8');
  const comments = {};
  let nSkip = 0, cols = null, text = '';
  try {
    outer: for (;;) {
      const { done, value } = await rd.read();
      text += done ? dec.decode() : dec.decode(value, { stream: true });
      let nl;
      while ((nl = text.indexOf('\n')) >= 0) {
        const ln = text.slice(0, nl + 1); text = text.slice(nl + 1);
        if (ln.startsWith('#')) {
          nSkip++;
          if (ln.includes('=')) { const body = pyStrip(ln.slice(1)); const k = body.indexOf('='); comments[pyStrip(body.slice(0, k))] = pyStrip(body.slice(k + 1)); }
          continue;
        }
        cols = ln.replace(/[\r\n]+$/, '').split('\t');
        break outer;
      }
      if (done) { if (text && !text.startsWith('#')) cols = text.replace(/[\r\n]+$/, '').split('\t'); break; }
    }
  } finally { try { await rd.cancel(); } catch (_) { /* */ } }
  const nm = source.name || 'GEM';
  if (!cols || cols.length < 4) throw new Error(`[stereoseq] ${nm}: no tab-separated GEM column row (geneID x y MIDCount) found`);
  const low = cols.map((c) => pyStrip(c).toLowerCase());
  const ix = low.indexOf('x'), iy = low.indexOf('y');
  if (ix < 0 || iy < 0) throw new Error(`[stereoseq] ${nm}: the GEM column row has no x / y columns: ${cols}`);
  const cc = GEM_COUNT_COLS.find((c) => low.includes(c));
  if (!cc) throw new Error(`[stereoseq] ${nm}: the GEM column row has no MIDCount / UMICount column: ${cols}`);
  const ic = low.indexOf(cc);
  const iid = low.includes('geneid') ? low.indexOf('geneid') : 0;
  const iname = low.includes('genename') ? low.indexOf('genename') : null;
  const num = (key, dflt = 0) => { const v = comments[key] ?? dflt; const f = Number(v); return Number.isFinite(f) && String(v).trim() !== '' ? Math.trunc(f) : dflt; };
  return { comments, skip: nSkip, columns: cols, id: cols[iid], name: iname != null ? cols[iname] : null, x: cols[ix], y: cols[iy], count: cols[ic],
    idIndex: iid, nameIndex: iname, xIndex: ix, yIndex: iy, countIndex: ic,
    binSize: Math.max(1, num('BinSize', 1)), offset: [num('OffsetX'), num('OffsetY')], binType: comments.BinType ?? null };
}

/** gem_chunks as gene runs: consecutive records of one gene (a gene-sorted GEM gives one run per gene). */
async function* gemRuns(source, hdr, genes) {
  const pos = hdr.columns.map((_, i) => `c${i}`);
  const want = [hdr.idIndex, hdr.nameIndex, hdr.xIndex, hdr.yIndex, hdr.countIndex].filter((v) => v != null);
  const types = {};
  types[pos[hdr.xIndex]] = 'f64'; types[pos[hdr.yIndex]] = 'f64'; types[pos[hdr.countIndex]] = 'f64';
  types[pos[hdr.idIndex]] = 'cat';
  if (hdr.nameIndex != null) types[pos[hdr.nameIndex]] = 'cat';
  const stream = await textStream(source);
  let idSeen = 0;            // categories of the id column seen so far (codes are first-appearance order)
  const lutCode = [];        // id code -> gene index
  let pend = null;           // the run still open at a batch end
  for await (const b of csvBatches(stream, { names: pos, skipLines: hdr.skip + 1, header: false, delimiter: '\t', columns: [...new Set(want)].map((i) => pos[i]), types, batchRows: 1 << 20 })) {
    const n = b.rows;
    if (!n) continue;
    const code = b.data[pos[hdr.idIndex]], cats = b.categories[pos[hdr.idIndex]];
    const ncode = hdr.nameIndex != null ? b.data[pos[hdr.nameIndex]] : null, ncats = hdr.nameIndex != null ? b.categories[pos[hdr.nameIndex]] : null;
    for (let i = 0; i < n; i++) {
      const k = code[i];
      if (k >= idSeen) {          // a new id: its name is the name on its first row
        for (let q = idSeen; q <= k; q++) lutCode[q] = -1;
        idSeen = k + 1;
      }
      if (lutCode[k] < 0) {
        const gid = cats[k];
        let gi = genes.index.get(gid);
        if (gi === undefined) {
          gi = genes.ids.length; genes.index.set(gid, gi); genes.ids.push(gid);
          const nm = ncats ? ncats[ncode[i]] : null;
          genes.names.push(nm || gid);
        }
        lutCode[k] = gi;
      }
    }
    const xs = b.data[pos[hdr.xIndex]], ys = b.data[pos[hdr.yIndex]], cs = b.data[pos[hdr.countIndex]];
    const gi = new Int32Array(n);
    let sorted = true;
    for (let i = 0; i < n; i++) { gi[i] = lutCode[code[i]]; if (i && gi[i] < gi[i - 1]) sorted = false; }
    if (!sorted) {
      // not gene by gene (an unsorted GEM): one run per gene of this batch (stable), merged per gene at the end
      if (pend) { yield joinRuns(pend); pend = null; }
      const G = genes.ids.length, cnt = new Int32Array(G + 1);
      for (let i = 0; i < n; i++) cnt[gi[i] + 1]++;
      for (let g = 0; g < G; g++) cnt[g + 1] += cnt[g];
      const at = cnt.slice(0, G), X = new Float64Array(n), Y = new Float64Array(n), C = new Float64Array(n);
      for (let i = 0; i < n; i++) { const k = at[gi[i]]++; X[k] = xs[i]; Y[k] = ys[i]; C[k] = cs[i]; }
      for (let g = 0; g < G; g++) if (cnt[g + 1] > cnt[g]) yield { gene: g, x: X.subarray(cnt[g], cnt[g + 1]), y: Y.subarray(cnt[g], cnt[g + 1]), c: C.subarray(cnt[g], cnt[g + 1]) };
      continue;
    }
    let s = 0;
    while (s < n) {
      const g = gi[s];
      let e = s + 1;
      while (e < n && gi[e] === g) e++;
      const part = [Float64Array.from(xs.subarray(s, e)), Float64Array.from(ys.subarray(s, e)), Float64Array.from(cs.subarray(s, e))];
      if (pend && pend.gene === g) pend.parts.push(part);
      else { if (pend) yield joinRuns(pend); pend = { gene: g, parts: [part] }; }
      s = e;
    }
  }
  if (pend) yield joinRuns(pend);
}

/** One gene's records gathered over several batches -> { gene, x, y, c }. */
function joinRuns(p) {
  if (p.parts.length === 1) { const [x, y, c] = p.parts[0]; return { gene: p.gene, x, y, c }; }
  const n = p.parts.reduce((t, q) => t + q[0].length, 0);
  const out = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  let o = 0;
  for (const q of p.parts) { for (let k = 0; k < 3; k++) out[k].set(q[k], o); o += q[0].length; }
  return { gene: p.gene, x: out[0], y: out[1], c: out[2] };
}

// ---------------------------------------------------------------- the bin layers (stereoseq.build_bin_layers)
export async function buildBinLayers({ bins, gef = null, gem = null, mask = null, dnbUm = DNB_UM_DEFAULT, imageScale = 1.0, offset = [0, 0],
  imageSize = null, barcodes = 'xy', scratch = null, log = () => {} }) {
  const t0 = Date.now();
  const stats = { records: 0, mid: 0, recordsKept: 0, midKept: 0, outside: 0 };
  let info = {}, h = null, genes, srcOf, ext = null, fo, hdr = null, stored;
  try {
    if (gef) {
      h = await openH5(gef);
      stored = binLevels(h);
      srcOf = planLevels(bins, stored);
      const e0 = `geneExp/bin${stored[0]}/expression`;
      fo = [Math.trunc(attr(h, e0, 'minX', 0) || 0), Math.trunc(attr(h, e0, 'minY', 0) || 0)];
      for (const m of [...new Set(srcOf.values())].sort((a, b) => a - b)) {
        const em = `geneExp/bin${m}/expression`;
        if (Math.trunc(attr(h, em, 'minX', 0) || 0) !== fo[0] || Math.trunc(attr(h, em, 'minY', 0) || 0) !== fo[1])
          throw new Error(`[stereoseq] ${gef.name}: bin${m} and bin${stored[0]} have different minX / minY`);
      }
      ext = [Math.trunc(attr(h, e0, 'maxX', 0)) + stored[0], Math.trunc(attr(h, e0, 'maxY', 0)) + stored[0]];
      const gt = readGeneTable(h, `geneExp/bin${Math.min(...srcOf.values())}/gene`);
      genes = { ids: gt.ids, names: gt.names };
      info = { source: 'gef', gefVersion: attr(h, '', 'version'), levelsStored: stored };
      log(`[stereoseq] bin GEF version ${attr(h, '', 'version')}: stored bin sizes [${stored}]; ${gt.ids.length} genes; extent x ${attr(h, e0, 'minX', 0)}-${attr(h, e0, 'maxX')}, y ${attr(h, e0, 'minY', 0)}-${attr(h, e0, 'maxY')} (DNB), resolution ${attr(h, e0, 'resolution')} nm` + (fo[0] || fo[1] ? `; file offset minX, minY = [${fo}]: added to every x, y` : ''));
    } else {
      hdr = await gemHeader(gem);
      if (hdr.binType && !['bin', 'bins'].includes(String(hdr.binType).toLowerCase())) log(`[stereoseq] WARNING ${gem.name}: #BinType=${hdr.binType} (a square-bin GEM is expected)`);
      stored = [hdr.binSize];
      srcOf = planLevels(bins, stored);
      genes = { ids: [], names: [], index: new Map() };
      fo = [hdr.offset[0], hdr.offset[1]];
      info = { source: 'gem', gemFormat: hdr.comments.FileFormat ?? null, levelsStored: stored };
      log(`[stereoseq] GEM ${hdr.comments.FileFormat || ''}: bin size ${hdr.binSize}, columns ${hdr.columns.join(', ')}; header #OffsetX, #OffsetY = [${fo}]` + (fo[0] || fo[1] ? ': added to every x, y' : ''));
    }
    let lo = [0, 0], hi;
    if (imageSize && imageScale) {
      hi = [Math.ceil(imageSize[0] / imageScale + offset[0]), Math.ceil(imageSize[1] / imageScale + offset[1])];
      lo = [Math.max(0, Math.trunc(offset[0])), Math.max(0, Math.trunc(offset[1]))];
    } else if (ext) hi = ext;
    else throw new Error('[stereoseq] a GEM without an image has no known extent');
    const width = hi[0] - fo[0], height = hi[1] - fo[1];
    if (width <= 0 || height <= 0) throw new Error(`[stereoseq] the file's offset [${fo}] lies beyond the image (${hi[0]} x ${hi[1]} DNB): is --image the registered image of this chip?`);
    if (mask && (mask.width !== hi[0] || mask.height !== hi[1])) log(`[stereoseq] WARNING tissue mask is ${mask.width} x ${mask.height} DNB, the image covers ${hi[0]} x ${hi[1]}`);
    const acc = new BinAccumulator(bins, srcOf, width, height, scratch);
    const blockMasks = new Map();
    if (mask) for (const m of [...new Set(srcOf.values())].sort((a, b) => a - b)) if (m > 1) blockMasks.set(m, mask.blocks(m, fo[0], fo[1]));
    for (const n of bins) log(`[stereoseq] bin${n} (${pyG(n * dnbUm)} µm): ` + (srcOf.get(n) === n ? 'stored level, used as it is' : `summed from bin${srcOf.get(n)}`));

    let kx = new Float64Array(1 << 16), ky = new Float64Array(1 << 16), kc = new Float64Array(1 << 16);
    const feed = async (src, runs) => {
      const bm = blockMasks.get(src) || null;
      let nRuns = 0;
      for await (const r of runs) {
        const n = r.x.length;
        if (kx.length < n) { const m2 = Math.max(n, 2 * kx.length); kx = new Float64Array(m2); ky = new Float64Array(m2); kc = new Float64Array(m2); }
        let k = 0;
        for (let i = 0; i < n; i++) {
          const x = r.x[i], y = r.y[i], c = r.c[i];
          stats.records++; stats.mid += c;
          const ax = x + fo[0], ay = y + fo[1];
          if (x < 0 || y < 0 || ax < lo[0] || ay < lo[1] || ax >= hi[0] || ay >= hi[1]) { stats.outside++; continue; }
          if (mask) {
            if (src === 1) { if (!mask.has(ax, ay)) continue; }
            else {
              const bj = Math.floor(y / src), bi = Math.floor(x / src);
              if (!(bj < bm.nby && bi < bm.nbx && bm.data[bj * bm.nbx + bi])) continue;
            }
          }
          kx[k] = x; ky[k] = y; kc[k] = c; k++;
          stats.recordsKept++; stats.midKept += c;
        }
        await acc.addGene(src, r.gene, kx, ky, kc, k);
        if (++nRuns % 4000 === 0) log(`[stereoseq]   ${stats.records} records read  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
      }
    };
    const perSrc = new Map();
    if (gef) {
      for (const src of [...new Set(srcOf.values())].sort((a, b) => a - b)) {
        const before = { ...stats };
        await feed(src, gefRuns(h, src));
        perSrc.set(src, Object.fromEntries(['records', 'mid', 'recordsKept', 'midKept'].map((k) => [k, stats[k] - before[k]])));
      }
    } else {
      const src = stored[0];
      await feed(src, gemRuns(gem, hdr, genes));
      perSrc.set(src, Object.fromEntries(['records', 'mid', 'recordsKept', 'midKept'].map((k) => [k, stats[k]])));
    }
    for (const [src, s] of [...perSrc].sort((a, b) => a[0] - b[0])) {
      log(`[stereoseq] bin${src} source: ${s.records} records, ${s.mid} MID read; ` + (mask ? `${s.recordsKept} records, ${s.midKept} MID inside the tissue (${mask.source})` : 'no tissue cut applied (whole file kept)'));
    }
    if (stats.outside) log(`[stereoseq] WARNING ${stats.outside} records lie outside the image (chip DNB ${lo[0]}-${hi[0] - 1} x ${lo[1]}-${hi[1] - 1}) and were left out: is --image the registered image of this chip (or is an --offset needed)?`);
    const labels = geneLabels(genes.ids, genes.names);
    let nDup = 0; labels.forEach((lab, i) => { if (lab !== genes.names[i] && genes.names[i]) nDup++; });
    if (nDup) log(`[stereoseq] ${nDup} genes share a name with another gene id: shown as Name_<geneID>`);
    const G = labels.length;
    const layers = [];
    for (const n of bins) {
      const L = acc.levels.get(n);
      const total = L.total;
      const { matrix, cells, nnz } = await finishLevel(L, G, scratch, log);
      if (!nnz) { log(`[stereoseq] bin${n}: no counts left (nothing in the file, or nothing under the tissue cut): layer skipped`); await matrix.free(); continue; }
      const B = cells.length;
      const xy = new Float32Array(2 * B);
      const names = new Array(B);
      for (let r = 0; r < B; r++) {
        const bx = cells[r] % L.nbx, by = Math.floor(cells[r] / L.nbx);
        xy[2 * r] = ((bx + 0.5) * n + fo[0] - offset[0]) * imageScale;
        xy[2 * r + 1] = ((by + 0.5) * n + fo[1] - offset[1]) * imageScale;
        names[r] = barcodes === 'stereopy' ? String(BigInt(bx * n) << 32n | BigInt(by * n)) : `${bx * n}_${by * n}`;
      }
      const um = n * dnbUm;
      const key = `bin${String(n).padStart(3, '0')}`;
      const meta = { key, label: `bin${n} (${pyG(um)} µm)`, nBins: B, nGenes: G, binSizeUm: pyFloat(um), spotDiameterPx: pyFloat(n * imageScale),
        micronsPerPixel: pyFloat(dnbUm / imageScale), imageScale: pyFloat(imageScale), platform: 'stereoseq', binDnb: n, midCount: total };
      layers.push(await makeLayer({ meta, xy, barcodes: names, genes: labels, matrix }));
      log(`[stereoseq] ${key}: ${B} bins x ${G} genes, nnz ${nnz}, ${total} MID  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    }
    if (stats.outside) info.recordsOffImage = stats.outside;
    const base = perSrc.get(Math.min(...perSrc.keys()));
    Object.assign(info, { midRead: base.mid, midInTissue: base.midKept, recordsRead: base.records, recordsInTissue: base.recordsKept,
      tissueCut: mask ? mask.source : 'none (source kept whole)', nGenes: G, fileOffsetDnb: [fo[0], fo[1]] });
    if (perSrc.size > 1) info.perSourceLevel = Object.fromEntries([...perSrc].sort((a, b) => a[0] - b[0]).map(([k, v]) => [`bin${k}`, v]));
    return { layers, info };
  } finally { if (h) h.close(); }
}

/** Python f"{x:g}" for the small positive floats used in labels. */
function pyG(x) {
  if (Number.isInteger(x)) return String(x);
  return String(Number(x.toPrecision(6)));
}

// ---------------------------------------------------------------- cells (stereoseq.read_cellbin / build_cells)
export async function readCellbin(source, log = () => {}) {
  const t0 = Date.now();
  const h = await openH5(source);
  try {
    if (!h.has('cellBin')) throw new Error(`[stereoseq] ${source.name}: no cellBin group (is this a bin GEF? give it as --gef)`);
    const cf = (h.info('cellBin/cell').compound || []).map((f) => f.name);
    const cell = h.readCompound('cellBin/cell', undefined, ['id', 'x', 'y', 'offset', 'geneCount', ...(cf.includes('area') ? ['area'] : [])]);
    const gt = readGeneTable(h, 'cellBin/gene');
    const res = attr(h, '', 'resolution');
    const head = { version: attr(h, '', 'version'), offset: [attr(h, '', 'offsetX', 0), attr(h, '', 'offsetY', 0)], hasBorders: h.has('cellBin/cellBorder') };
    const n = cell.id.length, G = gt.ids.length;
    const off = Float64Array.from(cell.offset, Number), ng = Float64Array.from(cell.geneCount, Number);
    const nExp = h.info('cellBin/cellExp').shape[0];
    // the counts, read in slices: gene ids (uint32) and counts as float32
    const gidx = new Int32Array(nExp), data = new Float32Array(nExp);
    const STEP = 1 << 23;
    for (let a = 0; a < nExp; a += STEP) {
      const b = Math.min(nExp, a + STEP);
      const e = h.readCompound('cellBin/cellExp', [[a, b]], ['geneID', 'count']);
      for (let i = 0; i < b - a; i++) { gidx[a + i] = Number(e.geneID[i]); data[a + i] = Number(e.count[i]); }
    }
    let contiguous = n > 0 && off[0] === 0 && off[n - 1] + ng[n - 1] === nExp;
    for (let i = 1; contiguous && i < n; i++) if (off[i] !== off[i - 1] + ng[i - 1]) contiguous = false;
    let gmax = -1; for (let i = 0; i < nExp; i++) if (gidx[i] > gmax) gmax = gidx[i];
    if (nExp && gmax >= G) throw new Error(`[stereoseq] ${source.name}: cellExp names gene ${gmax} but there are ${G} genes`);
    const area = cf.includes('area') ? Float64Array.from(cell.area, Number) : new Float64Array(n).fill(NaN);
    let mid = 0;
    let rowStart;
    if (contiguous) rowStart = off;
    else { rowStart = off; /* rows gathered below through (off, ng) */ }
    for (let i = 0; i < n; i++) for (let k = rowStart[i]; k < rowStart[i] + ng[i]; k++) mid += data[k];
    const out = { gidx, data, off: rowStart, ng, n, G, ids: Float64Array.from(cell.id, Number), x: Float64Array.from(cell.x, Number), y: Float64Array.from(cell.y, Number),
      area, geneIds: gt.ids, geneNames: gt.names, resolutionNm: res, mid: Math.trunc(mid), nnz: contiguous ? nExp : ng.reduce((s, v) => s + v, 0), ...head };
    log(`[stereoseq] cell bin GEF version ${head.version}: ${n} cells x ${G} genes, nnz ${out.nnz}, ${out.mid} MID; resolution ${res} nm; offset [${head.offset}]  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    return out;
  } finally { h.close(); }
}

export async function buildCells({ source, dnbUm, imageScale = 1.0, offset = [0, 0], barcodes = 'xy', imageSize = null, scratch = null, budgetBytes, log = () => {} }) {
  const c = await readCellbin(source, log);
  const pxUm = dnbUm / imageScale;
  const fo = [Math.trunc(c.offset[0] || 0), Math.trunc(c.offset[1] || 0)];
  if (fo[0] || fo[1]) log(`[stereoseq] cell bin GEF offsetX, offsetY = [${fo}]: added to every cell x, y`);
  const n = c.n;
  const xyUm = new Float64Array(2 * n);
  let nOut = 0;
  for (let i = 0; i < n; i++) {
    let x = (c.x[i] + fo[0] + 0.5 - offset[0]) * dnbUm, y = (c.y[i] + fo[1] + 0.5 - offset[1]) * dnbUm;
    if (imageSize && (x < 0 || y < 0 || x > imageSize[0] * pxUm || y > imageSize[1] * pxUm)) { x = NaN; y = NaN; nOut++; }
    xyUm[2 * i] = x; xyUm[2 * i + 1] = y;
  }
  if (nOut) log(`[stereoseq] WARNING ${nOut} cells lie outside the image and get no position: is --image the registered image of this chip (or is an --offset needed)?`);
  const finite = c.area.filter((v) => Number.isFinite(v));
  const med = finite.length ? median(finite) : null;
  const diam = med ? 2.0 * Math.sqrt(med * dnbUm * dnbUm / Math.PI) : null;   // Python (...) ** 0.5: UCRT pow (gap list)
  const ids = barcodes === 'stereopy' ? Array.from({ length: n }, (_, i) => String(BigInt(c.x[i]) << 32n | BigInt(c.y[i])))
    : Array.from(c.ids, (v) => String(v));
  // genes x cells: X.T.tocsr() (each gene's cells ascending, explicit zeros kept)
  const counts = new Float64Array(c.G);
  for (let i = 0; i < n; i++) for (let k = c.off[i]; k < c.off[i] + c.ng[i]; k++) counts[c.gidx[k]]++;
  const bld = createCsrBuilder({ nMajor: c.G, nMinor: n, majorCounts: counts, scratch, budgetBytes, name: 'stereoseq-cells' });
  for (let i = 0; i < n; i++) {
    const a = c.off[i], m = c.ng[i];
    await bld.add(i, c.gidx.subarray(a, a + m), c.data.subarray(a, a + m), m);
  }
  const matrix = await bld.finish();
  c.gidx = null; c.data = null;
  const layer = await buildCellLayer({ xyUm, pixelSizeUm: pxUm, matrix, genes: geneLabels(c.geneIds, c.geneNames), key: 'cells', label: 'Cells (cell bin)',
    cellDiameterUm: diam, extra: { platform: 'stereoseq', midCount: c.mid, medianAreaUm2: med ? pyFloat(pyRound(med * dnbUm * dnbUm, 2)) : null, fileOffsetDnb: [fo[0], fo[1]] },
    barcodes: ids, log });
  return { layer, fileOffset: fo, hasBorders: c.hasBorders };
}

// ---------------------------------------------------------------- outlines (cellshapes.stereoseq_sets + attach)
/** cellshapes.attach(..., stereoseq_sets(cellbin, fo, offset, scale)) through the shapes port (src/expr/shapes/,
 *  other agent), loaded on demand: without it the cells stay dots. */
export async function attachStereoseqOutlines(layer, si, pxUm, log = () => {}) {
  let plat, wr;
  try { [plat, wr] = await Promise.all([import('../expr/shapes/platforms.js'), import('../expr/shapes/write.js')]); }
  catch (e) { log(`[outlines] the outline module is not available (${e.message}): cells are drawn as dots`); return null; }
  const sets = await plat.stereoseqSets({ source: si.source, fileOffset: si.fileOffset, offset: si.offset, imageScale: si.imageScale, log });
  return wr.attachShapes(layer, sets, pxUm, { log });
}

// ---------------------------------------------------------------- prepare.py glue (stereoseq.resolution_um / precheck / build)
async function resolutionUm({ gef, cellbin, dnbUm }) {
  for (const [src, where] of [[gef, 'geneExp'], [cellbin, 'root']]) {
    if (!src) continue;
    try {
      const h = await openH5(src);
      try {
        let r = null;
        if (where === 'geneExp') { const lv = binLevels(h); r = lv.length ? attr(h, `geneExp/bin${lv[0]}/expression`, 'resolution') : null; }
        else r = attr(h, '', 'resolution');
        if (r) return [Number(r) / 1000.0, `resolution ${r} nm in ${src.name}`];
      } finally { h.close(); }
    } catch (_) { /* not HDF5 */ }
  }
  if (dnbUm) return [+dnbUm, '--dnb-um'];
  return [DNB_UM_DEFAULT, 'no file states it: the Stereo-seq DNB pitch of 500 nm is assumed (--dnb-um to change)'];
}

async function kindOf(src) {
  try { const h = await openH5(src); try { return gefKind(h); } finally { h.close(); } } catch (_) { return 'not hdf5'; }
}

/** stereoseq.precheck: drop inputs of the wrong kind, swap GEFs given the wrong way round, check --bins. */
export async function precheck(a, log = () => {}) {
  const kinds = {};
  for (const k of ['gef', 'cellbin']) if (a[k]) kinds[k] = await kindOf(a[k]);
  if (kinds.gef === 'cellbin' && (kinds.cellbin ?? 'bin') === 'bin') {
    log(`[stereoseq] --gef ${a.gef.name} is a cell bin GEF` + (a.cellbin ? ` and --cellbin ${a.cellbin.name} a bin GEF: swapped` : ': used as --cellbin'));
    [a.gef, a.cellbin] = [a.cellbin, a.gef];
    kinds.gef = kinds.cellbin; kinds.cellbin = 'cellbin';
  }
  if (a.gef && kinds.gef !== 'bin') { log(`[stereoseq] --gef ${a.gef.name} is not a bin GEF (no geneExp group; ${kinds.gef}): skipped`); a.gef = null; }
  if (a.cellbin && kinds.cellbin !== 'cellbin') { log(`[stereoseq] --cellbin ${a.cellbin.name} is not a cell bin GEF (no cellBin group; ${kinds.cellbin}): skipped`); a.cellbin = null; }
  const bins = parseBins(a.bins ?? DEFAULT_BINS.join(','));
  if (a.gef) { const h = await openH5(a.gef); try { planLevels(bins, binLevels(h)); } finally { h.close(); } }
  else if (a.gem) planLevels(bins, [(await gemHeader(a.gem)).binSize]);
  return a;
}

/** The files of a SAW `outs` folder (names as SAW writes them). tree = [{ path, size, source }]. */
export function findStereoseqInputs(tree) {
  const byName = (rx) => { const e = tree.filter((t) => rx.test(t.path.split('/').pop())).sort((a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : 1)); return e.length ? e[0] : null; };
  return {
    image: byName(/_regist\.tiff?$/i),
    gef: byName(/\.tissue\.gef$/i) || byName(/\.raw\.gef$/i) || byName(/^(?!.*cellbin).*\.gef$/i),
    cellbin: byName(/\.cellbin\.gef$/i),
    gem: byName(/\.gem(\.gz)?$/i),
    tissueMask: byName(/_tissue_cut\.tiff?$/i),
  };
}

/**
 * stereoseq.build: everything after the image pyramid. args (all optional except imageSize):
 *   { gef, gem, cellbin, tissueMask (ByteSources), imageSize: [W, H], imageChannels, imageName, bins = '20,50,100',
 *     tissue: 'auto'|'mask'|'contour'|'none', imageScale, pixelSize, offset: [x, y], dnbUm, barcodes: 'xy'|'stereopy',
 *     noCells, openImage (for a tissue mask TIFF), scratch, budgetBytes, log }
 */
export async function buildStereoseq(args) {
  const { imageSize, imageChannels = 3, tissue = 'auto', pixelSize = null, barcodes = 'xy', noCells = false, openImage = null,
    outlines = true, scratch = null, budgetBytes, log = () => {} } = args;
  const t0 = Date.now();
  const a = await precheck({ ...args }, log);
  const [W, H] = imageSize;
  const [dnbUm, why] = await resolutionUm(a);
  let scale = args.imageScale ?? null;
  if (scale == null) scale = pixelSize ? dnbUm / pixelSize : 1.0;
  const offset = args.offset ? args.offset.map((v) => Math.trunc(v)) : [0, 0];
  const pxUm = dnbUm / scale;
  const manifest = { pixelSizeUm: pyFloat(pxUm) };
  if (imageChannels === 1) manifest.channel0Color = '#ffffff';
  log(`[stereoseq] ${pyG(dnbUm)} µm per DNB (${why}); image ${W} x ${H} px at ${pyG(scale)} px per DNB -> ${pyG(pxUm)} µm per pixel; offset [${offset}]`);
  const bins = parseBins(a.bins ?? DEFAULT_BINS.join(','));
  const block = { dnbUm: pyFloat(dnbUm), imageScale: pyFloat(scale), offsetDnb: [offset[0], offset[1]] };
  const layers = [];
  if (a.gef || a.gem) {
    let mask = null;
    if (tissue !== 'none') {
      let fileOff = [0, 0];
      if (a.gef) { const h = await openH5(a.gef); try { const lv = binLevels(h); if (lv.length) { const e = `geneExp/bin${lv[0]}/expression`; fileOff = [Math.trunc(attr(h, e, 'minX', 0) || 0), Math.trunc(attr(h, e, 'minY', 0) || 0)]; } } finally { h.close(); } }
      if (a.tissueMask && (tissue === 'auto' || tissue === 'mask')) {
        if (!openImage) throw new Error('[stereoseq] a tissue mask TIFF needs openImage (src/tiff)');
        mask = await TissueMask.fromImage(openImage, a.tissueMask);
      } else if (tissue === 'mask') log('[stereoseq] --tissue mask needs --tissue-mask <tif>: no tissue cut applied');
      else if (a.gef && tissue === 'auto' && (fileOff[0] || fileOff[1])) log(`[stereoseq] ${a.gef.name} is cut to a region (minX, minY = [${fileOff}]): taken as already cut to the tissue, its contour is not applied (--tissue contour applies it, in chip DNBs)`);
      else if (a.gef) {
        const h = await openH5(a.gef);
        let contour = null;
        try { if (h.has('contour/tissueContour')) { let v = h.read('contour/tissueContour'); if (Array.isArray(v)) v = v[0]; contour = v instanceof Uint8Array ? new TextDecoder().decode(v) : String(v); } } finally { h.close(); }
        if (contour != null) {
          const gw = Math.ceil(W / scale + offset[0]), gh = Math.ceil(H / scale + offset[1]);
          try { mask = TissueMask.fromContour(contour, gw, gh); } catch (e) { log(`[stereoseq] WARNING the GEF's tissue contour could not be read (${e.message}): no tissue cut`); }
        } else if (tissue === 'contour') log(`[stereoseq] --tissue contour: ${a.gef.name} has no contour/tissueContour: no tissue cut`);
      }
    }
    if (mask) log(`[stereoseq] tissue from ${mask.source}${mask.source === 'mask image' ? ` ${a.tissueMask.name}` : ''}: ${mask.area} of ${mask.width * mask.height} DNBs  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    else log('[stereoseq] no tissue mask or contour: every record of the source is kept (a tissue.gef / tissue.gem is already cut to the tissue; a raw.gef is the whole chip)');
    if (a.gef && a.gem) log(`[stereoseq] both --gef and --gem given: counts are read from the GEF, ${a.gem.name} is not used`);
    const r = await buildBinLayers({ bins, gef: a.gef, gem: a.gef ? null : a.gem, mask, dnbUm, imageScale: scale, offset, imageSize: [W, H], barcodes, scratch, log });
    mask = null;
    layers.push(...r.layers);
    Object.assign(block, r.info);
  } else log('[stereoseq] no --gef / --gem: no bin layers');
  let shapeInputs = null;
  if (a.cellbin && !noCells) {
    const c = await buildCells({ source: a.cellbin, dnbUm, imageScale: scale, offset, barcodes, imageSize: [W, H], scratch, budgetBytes, log });
    shapeInputs = { kind: 'cellBorder', source: a.cellbin, fileOffset: c.fileOffset, offset, imageScale: scale };
    if (outlines) await attachStereoseqOutlines(c.layer, shapeInputs, pxUm, log);
    layers.push(c.layer);
  } else if (!a.cellbin) log('[stereoseq] no --cellbin: no cells layer');
  manifest.stereoseq = block;
  log(`[stereoseq] layers done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  return { layers, manifest, datasetKind: 'stereoseq', shapeInputs };
}

/** Internals for tests/stereoseq (benchmarks, unit checks). */
export const _internals = { BinAccumulator, gefRuns, gemRuns, finishLevel, readGeneTable };
