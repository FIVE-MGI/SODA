// A lab's own cell segmentation of a protein image -> the "cells" layer: reference/soda-main/protcells.py
// (AGPL-3.0, like this project), in the browser. SODA segments nothing; this reads the lab's label mask TIFF
// (Cellpose, Mesmer, StarDist, QuPath; full resolution or a whole-number downscale) or GeoJSON polygons (QuPath),
// measures every cell on the full-resolution pixels (area, centroid, mean of every channel in the grid's 8-bit
// units) and exports it by the grid's rules: genes / genepack, mat/, outlines (src/expr/shapes), umap hook.
//
//   prepare side (protcells.build):   Frame, maskScale, openMask, maskLabels, maskLabeller, traceMask,
//                                     readGeojson, Polygons, CellChannelAccumulator, measureAreas, buildCells
//   export side (protcells.export_layer): exportCellsLayer, cellsManifestEntry
//
// Memory: per channel one Float64 sum per cell; labels are recomputed per band from the mask (never held
// whole); GeoJSON is parsed whole (as SODA does).

import { pyFloat, pyDumps, pyLoads, utf8, PyFloat, floatRepr } from '../expr/pyjson.js';
import { PackWriter, withIndex } from '../expr/genepack.js';
import { normName } from '../analysis/celltypes.js';
import { sha256Hex, bytesOf } from '../analysis/numeric.js';
import { traceLabels, keepRings, simplify, cleanRings, nextIndex } from '../expr/shapes/geom.js';
import { ShapeSet, TRACE_TOL_PX, attachShapes, shapesHook } from '../expr/shapes/write.js';
import { pyRound, percentileSorted, medianSorted, pairwiseSum64, fmtFixed, fmtG, fmtInt } from './num.js';
import {
  NUCLEAR, HIDDEN, P_HI, P_LO, FLAT_RANGE, NORMALIZE, COFACTOR, CLR_EPS, CLR_MIN_CHANNELS, LOW_SIGNAL_X,
  BRIGHT_PCT, BRIGHT_SHARE, xOf, to8bitFn, writeMatChunks, clrFeatures,
} from './grid.js';

export const KEY = 'cells', LABEL = 'Cells (own segmentation)';
export const TRACE_TILE = 2048, TRACE_HALO = 256, BAND_PX = 1 << 22, LUT_MAX = 1 << 26;
export const SKIP_TYPES = new Set(['annotation', 'tile', 'tma_core', 'tmacore', 'root']);
export const ID_COLUMNS = ['cell_id', 'cell', 'EntityID', 'cellID', 'cell_ID', 'id', 'label', 'name'];

// ------------------------------------------------------------------------------------- geometry
/** protcells.Frame: the image's pixels (after crop / flip) against the pixels of the file as segmented. */
export class Frame {
  /** m: { width, height, crop?: {box, ofFullSize}, flip?: 'h'|'v'|'hv' } (the manifest's image size / crop / flip) */
  constructor(m) {
    this.W = m.width; this.H = m.height;
    const crop = m.crop || {};
    const box = crop.box || [0, 0, this.W, this.H];
    this.x0 = box[0] | 0; this.y0 = box[1] | 0;
    const flip = m.flip || '';
    this.fh = flip.includes('h'); this.fv = flip.includes('v');
  }
  srcCols() {
    const o = new Float64Array(this.W);
    for (let x = 0; x < this.W; x++) o[x] = (this.fh ? this.W - 1 - x : x) + this.x0;
    return o;
  }
  srcRows(y0, y1) {
    const o = new Float64Array(y1 - y0);
    for (let y = y0; y < y1; y++) o[y - y0] = (this.fv ? this.H - 1 - y : y) + this.y0;
    return o;
  }
  /** Points (Float64Array interleaved, pixel corners at integers) of the original image -> the frame (new array). */
  toFrame(xy) {
    const o = new Float64Array(xy.length);
    for (let i = 0; i < xy.length; i += 2) {
      let x = xy[i] - this.x0, y = xy[i + 1] - this.y0;
      if (this.fh) x = this.W - x;
      if (this.fv) y = this.H - y;
      o[i] = x; o[i + 1] = y;
    }
    return o;
  }
}

/** protcells.mask_scale: whole-number downscale s of a mask against the image (1 = same size); throws otherwise. */
export function maskScale([h, w], [H, W], what = 'the label mask') {
  if (h === H && w === W) return 1;
  const s = w ? Math.round(W / w) : 0;     // Python round: W / w is never a .5 tie that matters for s >= 2
  if (s >= 2 && Math.floor(W / s) <= w && w <= Math.ceil(W / s) && Math.floor(H / s) <= h && h <= Math.ceil(H / s)) return s;
  const hint = h === W && w === H ? " (it is the image's size turned by 90 degrees: save it the other way round)" : '';
  throw new Error(`[cells] ${what} is ${w} x ${h} px, the image ${W} x ${H} px: not the image's full-resolution size nor a ` +
    `whole-number downscale of it${hint}. Segment the full-resolution image (or a whole-number downscale of it), or give the mask of this image.`);
}

// ------------------------------------------------------------------------------------- label masks
/**
 * protcells.Mask over an ImageSource of the label TIFF (src/tiff openImage of the one file): rows(y0, y1) ->
 * labels as numbers (Float64Array for float masks after the whole-number check, else the native integer array).
 */
export function openMask(img, what = 'the label mask') {
  if (img.isRgb || img.nchannels !== 1) {
    throw new Error(`[cells] ${what} has ${img.nchannels} channels: one 2-D label image is needed (0 = background, one number per cell)`);
  }
  const dt = String(img.dtype);
  if (dt === 'bool' || !/^(u?int|float)/.test(dt)) throw new Error(`[cells] ${what} holds ${dt} values: a label mask holds one integer per cell`);
  return {
    h: img.height, w: img.width, dtype: dt, img, what,
    async rows(y0, y1) {
      const b = await img.readBand(0, y0, y1);
      if (dt.startsWith('float')) {
        for (let i = 0; i < b.length; i++) if (!Number.isFinite(b[i]) || b[i] !== Math.round(b[i])) {
          throw new Error(`[cells] ${what}: floating-point values that are not whole numbers: not a label mask`);
        }
      } else if (dt.startsWith('int')) {
        for (let i = 0; i < b.length; i++) if (b[i] < 0) throw new Error(`[cells] ${what}: negative labels; 0 = background, cells 1, 2, 3 ...`);
      }
      if (b instanceof BigInt64Array || b instanceof BigUint64Array) return Float64Array.from(b, Number);
      return b;
    },
  };
}

/** protcells._mask_window: mask rows and columns [r0, r1) x [c0, c1) under the frame. */
export function maskWindow(F, s, M) {
  const cols = F.srcCols(), rows = F.srcRows(0, F.H);
  let cmin = Infinity, cmax = -Infinity, rmin = Infinity, rmax = -Infinity;
  for (const c of cols) { const v = Math.floor(c / s); if (v < cmin) cmin = v; if (v > cmax) cmax = v; }
  for (const r of rows) { const v = Math.floor(r / s); if (v < rmin) rmin = v; if (v > rmax) rmax = v; }
  return [Math.max(rmin, 0), Math.min(rmax + 1, M.h), Math.max(cmin, 0), Math.min(cmax + 1, M.w)];
}

/** protcells.Labels: the labels present in a mask window -> rows 0 .. n-1 (ascending label). */
export async function maskLabels(M, win) {
  const [r0, r1, c0, c1] = win;
  const step = Math.max(1, Math.floor(BAND_PX / Math.max(c1 - c0, 1)));
  let present = new Uint8Array(1), set = null;
  for (let y = r0; y < r1; y += step) {
    const y1 = Math.min(y + step, r1);
    const b = await M.rows(y, y1);
    for (let r = 0; r < y1 - y; r++) {
      const o = r * M.w;
      for (let x = c0; x < c1; x++) {
        const v = b[o + x];
        if (set) { set.add(v); continue; }
        if (v > LUT_MAX) {                          // large label numbers: a set of the labels from here on
          set = new Set();
          for (let k = 0; k < present.length; k++) if (present[k]) set.add(k);
          set.add(v);
          continue;
        }
        if (v >= present.length) { const p = new Uint8Array(Math.max(v + 1, present.length * 2)); p.set(present); present = p; }
        present[v] = 1;
      }
    }
  }
  let labels;
  if (set) labels = Float64Array.from([...set].filter((v) => v > 0)).sort();
  else { const a = []; for (let k = 1; k < present.length; k++) if (present[k]) a.push(k); labels = Float64Array.from(a); }
  return labelIndex(labels);
}

/**
 * The label -> row lookup of protcells.Labels from the sorted labels (a lookup table up to LUT_MAX, else a binary
 * search). A worker rebuilds it from maskLabels(...).labels (a transferable Float64Array) without reading the mask.
 */
export function labelIndex(labels) {
  const n = labels.length;
  let lut = null;
  if (n && labels[n - 1] <= LUT_MAX) {
    lut = new Int32Array(labels[n - 1] + 1).fill(-1);
    for (let i = 0; i < n; i++) lut[labels[i]] = i;
  }
  return {
    labels, n, lut,
    /** row of label v (-1 = background or not a label of the window) */
    index(v) {
      if (lut) return v < lut.length ? lut[v] : -1;
      let lo = 0, hi = n;
      while (lo < hi) { const m = (lo + hi) >> 1; if (labels[m] < v) lo = m + 1; else hi = m; }
      return lo < n && labels[lo] === v ? lo : -1;
    },
  };
}

/** protcells.mask_labeller: labelsOf(y0, y1) -> Int32Array((y1 - y0) * F.W) cell rows (-1 none). */
export function maskLabeller(F, s, M, L) {
  const mc = F.srcCols().map((c) => Math.floor(c / s));
  return async function labelsOf(y0, y1) {
    const out = new Int32Array((y1 - y0) * F.W).fill(-1);
    const mr = F.srcRows(y0, y1).map((r) => Math.floor(r / s));
    let lo = Infinity, hi = -Infinity;
    for (const r of mr) if (r >= 0 && r < M.h) { if (r < lo) lo = r; if (r > hi) hi = r; }
    if (lo > hi) return out;
    const blk = await M.rows(lo, hi + 1);
    for (let i = 0; i < mr.length; i++) {
      if (!(mr[i] >= 0 && mr[i] < M.h)) continue;
      const o = (mr[i] - lo) * M.w, oo = i * F.W;
      for (let x = 0; x < F.W; x++) {
        const c = mc[x];
        if (c >= 0 && c < M.w) out[oo + x] = L.index(blk[o + c]);
      }
    }
    return out;
  };
}

/**
 * protcells.trace_mask: outlines of the labels of a mask window, traced in windows of TRACE_TILE mask pixels
 * with a TRACE_HALO border (cellshapes.trace_labels), put in the frame and simplified. rowOf(labels: Float64Array)
 * -> Float64Array rows (-1 = leave out), or null to keep every label as its id.
 * Returns { key: Float64Array, start, xy, info }.
 */
export async function traceMask(M, s, F, win, rowOf = null, log = () => {}) {
  const [r0, r1, c0, c1] = win;
  const T = TRACE_TILE, Hh = TRACE_HALO, tol = TRACE_TOL_PX * s;
  const keys = [], starts = [], xys = [];
  let nv = 0, holes = 0;
  const traced = new Set(), cut = new Set();
  for (let wy = r0; wy < r1; wy += T) {
    const cy1 = Math.min(wy + T, r1);
    const ry0 = Math.max(0, wy - Hh), ry1 = Math.min(M.h, cy1 + Hh);
    const rowsBlk = await M.rows(ry0, ry1);                  // every column once per window row
    for (let wx = c0; wx < c1; wx += T) {
      const cx1 = Math.min(wx + T, c1);
      const rx0 = Math.max(0, wx - Hh), rx1 = Math.min(M.w, cx1 + Hh);
      const ww = rx1 - rx0, wh = ry1 - ry0;
      const sub = new Float64Array(ww * wh);
      for (let r = 0; r < wh; r++) for (let x = 0; x < ww; x++) sub[r * ww + x] = rowsBlk[r * M.w + rx0 + x];
      const tr = traceLabels(sub, wh, ww);
      const lb = tr.labels, st = tr.start, xy = tr.xy, nr = lb.length;
      if (!nr) continue;
      holes += tr.holes;
      const ringCut = new Uint8Array(nr), ymin = new Float64Array(nr), xmin = new Float64Array(nr);
      for (let q = 0; q < nr; q++) {
        let yv = Infinity;
        for (let v = st[q]; v < st[q + 1]; v++) {
          const x = xy[2 * v], y = xy[2 * v + 1];
          if ((x === 0 && rx0 > 0) || (x === ww && rx1 < M.w) || (y === 0 && ry0 > 0) || (y === wh && ry1 < M.h)) ringCut[q] = 1;
          if (y < yv) yv = y;
        }
        ymin[q] = yv;
        let xv = Infinity;
        for (let v = st[q]; v < st[q + 1]; v++) if (xy[2 * v + 1] === yv && xy[2 * v] < xv) xv = xy[2 * v];
        xmin[q] = xv;
      }
      // per label: cut anywhere? its anchor = the least (ymin, xmin) of its rings
      const per = new Map();
      for (let q = 0; q < nr; q++) {
        const L = lb[q];
        let e = per.get(L);
        if (!e) { e = { cut: false, y: ymin[q], x: xmin[q] }; per.set(L, e); }
        else if (ymin[q] < e.y || (ymin[q] === e.y && xmin[q] < e.x)) { e.y = ymin[q]; e.x = xmin[q]; }
        if (ringCut[q]) e.cut = true;
      }
      const take = new Uint8Array(nr);
      for (const [L, e] of per) {
        const ax = e.x + rx0, ay = e.y + ry0;
        e.own = ay >= wy && ay < cy1 && ax >= wx && ax < cx1;
        if (e.own && e.cut) cut.add(L);
      }
      const rws = rowOf ? rowOf(lb) : null;
      let any = false;
      for (let q = 0; q < nr; q++) {
        const e = per.get(lb[q]);
        take[q] = e.own && !e.cut && (!rws || rws[q] >= 0) ? 1 : 0;
        if (take[q]) { any = true; traced.add(lb[q]); }
      }
      if (!any) continue;
      const [st2, xy2] = keepRings(st, xy, take);
      for (let i = 0; i < xy2.length; i += 2) { xy2[i] = (xy2[i] + rx0) * s; xy2[i + 1] = (xy2[i + 1] + ry0) * s; }
      const pts0 = F.toFrame(xy2);
      const [st3, pts] = simplify(st2, pts0, tol);
      const kk = [];
      for (let q = 0; q < nr; q++) if (take[q]) kk.push(rws ? rws[q] : lb[q]);
      keys.push(kk);
      const so = new Float64Array(st3.length - 1);
      for (let i = 1; i < st3.length; i++) so[i - 1] = st3[i] + nv;
      starts.push(so);
      xys.push(pts);
      nv += pts.length / 2;
    }
  }
  let big = 0;
  for (const L of cut) if (!traced.has(L)) big++;
  if (big) log(`[cells] ${fmtInt(big)} labels reach more than ${TRACE_HALO} mask pixels beyond a ${TRACE_TILE}-pixel tracing window: no outline (they stay dots)`);
  const nStart = 1 + starts.reduce((a, b) => a + b.length, 0);
  const start = new Float64Array(nStart);
  let o = 1;
  for (const a of starts) { start.set(a, o); o += a.length; }
  const xy = new Float64Array(2 * nv);
  o = 0;
  for (const a of xys) { xy.set(a, o); o += a.length; }
  const key = Float64Array.from(keys.flat());
  const info = { holes, traced: true, traceTolerancePx: pyFloat(TRACE_TOL_PX), maskScale: s, tooLargeToTrace: big };
  return { key, start, xy, info };
}

// ------------------------------------------------------------------------------------- GeoJSON polygons
const pyStr = (v) => (typeof v === 'string' ? v : v instanceof PyFloat ? floatRepr(v.v)
  : typeof v === 'number' ? String(v) : v === true ? 'True' : v === false ? 'False' : v === null ? 'None' : String(v));

/**
 * cellshapes.read_geojson(text, {skipTypes, numberMissing, geometry, idProp}) -> { ids: string[], start, xy, info }
 * (outer ring of every Polygon / MultiPolygon part; holes counted).
 */
export function readGeojson(text, { skipTypes = null, numberMissing = false, geometry = 'geometry', idProp = null } = {}) {
  const gj = typeof text === 'string' ? pyLoads(text) : text;
  const feats = gj && typeof gj === 'object' && !Array.isArray(gj) && gj.type === 'FeatureCollection' ? (gj.features || []) : [gj];
  const ids = [], rings = [];
  let holes = 0, noId = 0, skipped = 0, numbered = 0, k = 0;
  for (const f of feats) {
    const g = (f || {})[geometry] || {};
    const p = f.properties || {};
    if (skipTypes && skipTypes.has(pyStr(p.objectType ?? '').toLowerCase())) { skipped++; continue; }
    k++;
    let cid = idProp ? p[idProp] : undefined;
    if (!idProp) {
      const c = ID_COLUMNS.find((c) => c in p);
      cid = c !== undefined ? p[c] : f.id;
    }
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? (g.coordinates || []) : [];
    if (polys.length && (cid === undefined || cid === null)) {
      if (!numberMissing) { noId++; continue; }
      cid = k; numbered++;
    }
    for (const poly of polys) {
      if (!poly || !poly.length) continue;
      holes += poly.length - 1;
      ids.push(pyStr(cid));
      rings.push(poly[0]);
    }
  }
  const info = { holes, featuresWithoutId: noId };
  if (skipTypes) info.featuresSkipped = skipped;
  if (numberMissing) info.featuresNumbered = numbered;
  let nv = 0;
  for (const r of rings) nv += r.length;
  const start = new Float64Array(rings.length + 1), xy = new Float64Array(2 * nv);
  let o = 0;
  rings.forEach((r, i) => {
    for (const pt of r) { xy[2 * o] = Number(pt[0]); xy[2 * o + 1] = Number(pt[1]); o++; }
    start[i + 1] = o;
  });
  return { ids, start, xy, info };
}

/** protcells.read_polygons: GeoJSON -> ids per ring, start, xy in frame pixels. */
export function readPolygons(text, units, um, F, geometry = 'geometry') {
  const r = readGeojson(text, { skipTypes: SKIP_TYPES, numberMissing: true, geometry });
  if (units === 'um') for (let i = 0; i < r.xy.length; i++) r.xy[i] /= um;
  return { ...r, xy: r.xy.length ? F.toFrame(r.xy) : r.xy };
}

/**
 * protcells.Polygons: cells as polygons in frame pixels, rasterised a band of rows at a time (a pixel is in a
 * ring when its centre is: even-odd, centres at x + 0.5, y + 0.5; a pixel inside two cells belongs to neither).
 */
export class Polygons {
  constructor(start, xy, cell) {
    [start, xy] = cleanRings(Float64Array.from(start), Float64Array.from(xy));
    const nr = start.length - 1;
    const ok = new Uint8Array(nr);
    const cellK = [];
    for (let r = 0; r < nr; r++) if (start[r + 1] - start[r] >= 3) { ok[r] = 1; cellK.push(cell[r]); }
    [start, xy] = keepRings(start, xy, ok);
    this.cell = Float64Array.from(cellK);
    this.start = start; this.xy = xy;
    const nv = xy.length / 2;
    const nxt = nv ? nextIndex(start) : new Float64Array(0);
    const E = [];
    for (let r = 0; r < start.length - 1; r++) {
      for (let v = start[r]; v < start[r + 1]; v++) {
        const y0 = xy[2 * v + 1], y1 = xy[2 * nxt[v] + 1];
        if (y0 !== y1) E.push([xy[2 * v], y0, xy[2 * nxt[v]], y1, r]);
      }
    }
    // stable sort by the edge's lower y
    const lo0 = E.map((e) => Math.min(e[1], e[3]));
    const o = E.map((_, i) => i).sort((a, b) => (lo0[a] - lo0[b]) || (a - b));
    const m = o.length;
    this.x0 = new Float64Array(m); this.y0 = new Float64Array(m); this.x1 = new Float64Array(m); this.y1 = new Float64Array(m);
    this.lo = new Float64Array(m); this.hi = new Float64Array(m); this.ring = new Int32Array(m);
    let maxh = 0;
    o.forEach((i, k) => {
      const e = E[i];
      this.x0[k] = e[0]; this.y0[k] = e[1]; this.x1[k] = e[2]; this.y1[k] = e[3]; this.ring[k] = e[4];
      this.lo[k] = Math.min(e[1], e[3]); this.hi[k] = Math.max(e[1], e[3]);
      maxh = Math.max(maxh, this.hi[k] - this.lo[k]);
    });
    this.maxh = m ? maxh : 0.0;
    this.overlap = 0;
  }

  _search(v, right) {
    let lo = 0, hi = this.lo.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (right ? this.lo[m] <= v : this.lo[m] < v) lo = m + 1; else hi = m; }
    return lo;
  }

  labelsOf(y0, y1, W) {
    const R = y1 - y0;
    const out = new Int32Array(R * W).fill(-1);
    const a = this._search(y0 - this.maxh - 1.0, false), b = this._search(y1, true);
    // crossings per (ring, row): [ring, row, x]
    const cr = [];
    for (let e = a; e < b; e++) {
      if (!(this.hi[e] > y0)) continue;
      const ja = Math.max(Math.ceil(this.lo[e] - 0.5), y0), jb = Math.min(Math.ceil(this.hi[e] - 0.5) - 1, y1 - 1);
      for (let j = ja; j <= jb; j++) {
        const yc = j + 0.5;
        const x = this.x0[e] + (yc - this.y0[e]) * (this.x1[e] - this.x0[e]) / (this.y1[e] - this.y0[e]);
        cr.push([this.ring[e], j, x]);
      }
    }
    if (!cr.length) return out;
    cr.sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]) || (p[2] - q[2]));   // lexsort((x, j, ring)); ties equal
    // difference arrays over W + 1 columns per row: count, sum of ids, sum of squared ids
    const W1 = W + 1;
    const dc = new Float64Array(R * W1), ds = new Float64Array(R * W1), dq = new Float64Array(R * W1);
    for (let s = 0; s < cr.length;) {
      let e = s + 1;
      while (e < cr.length && cr[e][0] === cr[s][0] && cr[e][1] === cr[s][1]) e++;
      if ((e - s) % 2 === 0) {
        for (let k = s; k < e; k += 2) {
          const ca = Math.min(Math.max(Math.ceil(cr[k][2] - 0.5), 0), W), cb = Math.min(Math.max(Math.ceil(cr[k + 1][2] - 0.5), 0), W);
          if (!(ca < cb)) continue;
          const row = cr[k][1] - y0, cid = this.cell[cr[k][0]] + 1;
          dc[row * W1 + ca] += 1; dc[row * W1 + cb] -= 1;
          ds[row * W1 + ca] += cid; ds[row * W1 + cb] -= cid;
          dq[row * W1 + ca] += cid * cid; dq[row * W1 + cb] -= cid * cid;
        }
      }
      s = e;
    }
    for (let r = 0; r < R; r++) {
      let c = 0, sm = 0, sq = 0;
      const o = r * W1;
      for (let x = 0; x < W; x++) {
        c += dc[o + x]; sm += ds[o + x]; sq += dq[o + x];
        if (c <= 0) continue;
        const single = c === 1 || (c > 1 && Math.abs(sm * sm - c * sq) < 0.5);
        if (single) out[r * W + x] = Math.round(sm / c) - 1;
        else this.overlap++;
      }
    }
    return out;
  }
}

// ------------------------------------------------------------------------------------- measuring
/** Per-channel sums of every cell over its full-resolution pixels (protcells.measure, one channel). */
export class CellChannelAccumulator {
  /** n cells; labelsOf(y0, y1) -> Int32Array rows (async ok). */
  constructor(n, labelsOf) { this.S = new Float64Array(n); this.labelsOf = labelsOf; this.next = 0; }
  async feed(buf, y0, nrows, W) {
    if (y0 !== this.next) throw new Error(`cells: rows must come in order (got ${y0}, expected ${this.next})`);
    this.next = y0 + nrows;
    const lab = await this.labelsOf(y0, y0 + nrows);
    const S = this.S, m = nrows * W;
    for (let i = 0; i < m; i++) { const l = lab[i]; if (l >= 0) S[l] += buf[i]; }
  }
}

/** Area and centroid sums of every cell (a pass over the labels only). Returns { A, SX, SY }. */
export async function measureAreas(labelsOf, n, H, W, bandRows = 1024) {
  const A = new Float64Array(n), SX = new Float64Array(n), SY = new Float64Array(n);
  for (let y0 = 0; y0 < H; y0 += bandRows) {
    const y1 = Math.min(y0 + bandRows, H);
    const lab = await labelsOf(y0, y1);
    for (let r = 0; r < y1 - y0; r++) {
      const yc = y0 + r + 0.5;
      for (let x = 0; x < W; x++) {
        const l = lab[r * W + x];
        if (l >= 0) { A[l] += 1; SX[l] += x + 0.5; SY[l] += yc; }
      }
    }
  }
  return { A, SX, SY };
}

/**
 * protcells.build after the measuring pass: the cells with pixels, their centroid, area and channel means
 * (float32, 8-bit units), the prepare-time manifest entry (meta) and the outline sets.
 * args: { kind: 'mask' | 'geojson', areas: {A, SX, SY}, sums: Float64Array[] per channel, channels: [{name, bits}],
 *   dtype, pixelSizeUm, labels (mask: maskLabels result) | uid (geojson: string[] per cell), seg (extra fields),
 *   shapeSets: (rowsOfCell) => ShapeSet[] }
 * Returns { meta, xy: Float32Array 2n, V: Float32Array n*C (cell-major), barcodes, area, names }.
 */
export function buildCells(args) {
  const { areas: { A, SX, SY }, sums, channels, dtype } = args;
  const um = Number(args.pixelSizeUm);
  const nAll = A.length, C = channels.length;
  const keepIdx = [];
  for (let i = 0; i < nAll; i++) if (A[i] > 0) keepIdx.push(i);
  const n = keepIdx.length;
  const xy = new Float32Array(2 * n), V = new Float32Array(n * C), area = new Float64Array(n);
  const f = channels.map((ch) => to8bitFn(ch, dtype));
  keepIdx.forEach((i, k) => {
    area[k] = A[i];
    xy[2 * k] = SX[i] / A[i]; xy[2 * k + 1] = SY[i] / A[i];
    for (let c = 0; c < C; c++) V[k * C + c] = f[c](sums[c][i] / A[i]);
  });
  const rowsOfCell = new Float64Array(nAll).fill(-1);
  keepIdx.forEach((i, k) => { rowsOfCell[i] = k; });
  const barcodes = args.kind === 'mask' ? keepIdx.map((i) => String(args.labels.labels[i])) : keepIdx.map((i) => args.uid[i]);
  const sa = Float64Array.from(area).sort();
  const dPx = 2.0 * Math.sqrt(medianSorted(sa) / Math.PI);
  const aUm = Float64Array.from(area, (a) => a * um * um).sort();
  const seg = { ...args.seg, cells: n, areaUm2: n ? [25, 50, 75].map((q) => pyFloat(pyRound(percentileSorted(aUm, q), 2))) : [] };
  const names = channels.map((c) => String(c.name));
  const meta = { key: KEY, label: LABEL, kind: 'cells', modality: 'protein', nBins: n, nGenes: names.length, binSizeUm: null,
    cellDiameterUm: pyFloat(pyRound(dPx * um, 2)), spotDiameterPx: pyFloat(dPx), micronsPerPixel: pyFloat(um),
    imageScale: pyFloat(1.0), segmentation: seg };
  return { meta, xy, V, barcodes, area, names, rowsOfCell, n };
}

// ------------------------------------------------------------------------------------- export
export const isCellsLayer = (layer) => layer.kind === 'cells' && layer.modality === 'protein';

/**
 * protcells.export_layer: expr/cells/ (positions.bin, genes.json, genepack, mat/, shapes/, umap hook).
 * cells: buildCells() result (+ .layer for the shapes hook, see prepareCellsLayer). gridBg: {name: bg} from the
 * grid layer of the same export (writeGridLayer's stats.background) or null.
 * Returns { entry (fields merged into the manifest entry), umap (entry or null), genePack, shapes }.
 */
export async function exportCellsLayer(cells, { sink, gridBg = null, pixelSizeUm, scratch = null, umap = false, markers = null,
  celltypes = true, umapSample, log = () => {} }) {
  const key = cells.meta.key, dir = `expr/${key}`;
  const { n, names, V: V32, xy } = cells;
  const C = names.length;
  await sink.write(`${dir}/positions.bin`, new Uint8Array(xy.buffer, xy.byteOffset, xy.byteLength));
  const col = (c) => { const o = new Float64Array(n); for (let i = 0; i < n; i++) o[i] = V32[i * C + c]; return o; };
  let written = names.map((_, j) => j).filter((j) => !HIDDEN.test(names[j]));
  const dropped = names.map((_, j) => j).filter((j) => !written.includes(j)).map((j) => ({ name: names[j], reason: 'open / blank channel: not written' }));
  if (!written.length || n < 2) { log(`[cells] ${key}: nothing to write (${n} cells, ${written.length} channels)`); return { entry: {}, umap: null }; }
  let bgAll, bgRule;
  if (gridBg && Object.keys(gridBg).length && written.every((j) => Object.prototype.hasOwnProperty.call(gridBg, names[j]))) {
    bgAll = Float64Array.from(names, (nm) => (Object.prototype.hasOwnProperty.call(gridBg, nm) ? gridBg[nm] : 0.0));
    bgRule = "the grid layer's background of the channel (median of its off-tissue squares)";
  } else {
    bgAll = Float64Array.from(names, (_, c) => percentileSorted(col(c).sort(), P_LO));
    bgRule = '1st percentile of the cells (no grid layer in this export to give the slide\'s background)';
  }
  const nonnuc = written.filter((j) => !NUCLEAR.test(names[j]));
  const bright = new Uint8Array(n);
  if (nonnuc.length) {
    const cnt = new Uint16Array(n);
    for (const j of nonnuc) {
      const v = col(j), p = percentileSorted(Float64Array.from(v).sort(), BRIGHT_PCT);
      for (let i = 0; i < n; i++) if (v[i] > p) cnt[i]++;
    }
    for (let i = 0; i < n; i++) bright[i] = cnt[i] / nonnuc.length > BRIGHT_SHARE ? 1 : 0;
  }
  let notBright = 0;
  for (let i = 0; i < n; i++) notBright += 1 - bright[i];
  const useRef = notBright >= Math.max(50, Math.floor(n / 2));
  const hiAll = new Float64Array(C), snrAll = new Float64Array(C);
  for (let c = 0; c < C; c++) {
    const v = col(c), d = [];
    for (let i = 0; i < n; i++) if (!useRef || !bright[i]) d.push(Math.max(v[i] - bgAll[c], 0.0));
    hiAll[c] = percentileSorted(Float64Array.from(d).sort(), P_HI);
    snrAll[c] = hiAll[c] / Math.max(bgAll[c], 0.5);
  }
  const groups = new Map();
  for (const j of written) { const k = normName(names[j]); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(j); }
  for (const js of groups.values()) {
    if (js.length < 2) continue;
    let best = js[0];
    for (const j of js.slice(1)) if (snrAll[j] > snrAll[best]) best = j;
    for (const j of js) {
      if (j === best) continue;
      written = written.filter((w) => w !== j);
      dropped.push({ name: names[j], reason: `duplicate of channel ${best + 1} (${names[best]}), which has the stronger signal: not written` });
    }
  }
  const nW = written.length, wnames = written.map((j) => names[j]);
  const bg = written.map((j) => bgAll[j]), hi = written.map((j) => hiAll[j]);
  const flat = hi.map((h) => h < FLAT_RANGE);
  const embed = [];
  written.forEach((j, k) => {
    if (flat[k]) dropped.push({ name: names[j], reason: `flat over the cells (p99.5 - background = ${fmtFixed(hi[k], 2)}): written, not embedded` });
    else if (NUCLEAR.test(names[j])) dropped.push({ name: names[j], reason: 'nuclear stain: written, not embedded' });
    else embed.push(k);
  });
  log(`[cells] ${key}: ${nW} channels written, ${embed.length} embedded; background: ${bgRule}`);
  // gene files: every cell, in positions.bin order
  const pw = new PackWriter(sink, dir, { unit: 12, scratch, log });
  const where = new Map(), genes = [];
  const embedSet = new Set(embed), lowAny = new Uint8Array(n);
  const vcol = (k) => col(written[k]);
  for (let k = 0; k < nW; k++) {
    const v = vcol(k);
    genes.push({ n: wnames[k], t: pyFloat(pyRound(pairwiseSum64(v) / n, 4)) });
    if (embedSet.has(k)) for (let i = 0; i < n; i++) if (xOf(v[i], bg[k], hi[k]) >= LOW_SIGNAL_X) lowAny[i] = 1;
    if (where.has(wnames[k])) continue;
    const xyv = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) { xyv[3 * i] = xy[2 * i]; xyv[3 * i + 1] = xy[2 * i + 1]; xyv[3 * i + 2] = v[i]; }
    where.set(wnames[k], await pw.add(wnames[k], new Uint8Array(xyv.buffer)));
  }
  const pack = await pw.finish();
  await sink.write(`${dir}/genes.json`, utf8(pyDumps(withIndex(genes, where), { compact: true })));
  let nBright = 0;
  for (let i = 0; i < n; i++) nBright += bright[i];
  const mat = embed.length ? await writeMatChunks(sink, dir, xy, n, embed.length, (j) => vcol(embed[j]), embed.map((k) => wnames[k]),
    embed.map((k) => bg[k]), embed.map((k) => hi[k]), Number(pixelSizeUm), { log }) : null;
  let low = n;
  if (embed.length) { low = 0; for (let i = 0; i < n; i++) low += 1 - lowAny[i]; }
  const entry = { nGenes: nW, channels: embed.map((k) => wnames[k]), normalize: NORMALIZE,
    geneSummary: 'mean intensity per cell (8-bit units, full-resolution pixels)', background: bgRule, dropped,
    lowSignalCells: low, everythingBrightCells: nBright };
  if (mat) entry.mat = mat;
  // outlines (cellshapes.export_shapes for this layer)
  const shapes = cells.layer ? await shapesHook({ layer: cells.layer, sink, dir, nRows: n, log }) : null;
  let u = null;
  if (umap && embed.length) {
    const rawE = embed.map((k) => vcol(k));
    const bgE = embed.map((k) => bg[k]), hiE = embed.map((k) => hi[k]);
    const feats = embed.length >= CLR_MIN_CHANNELS ? clrFeatures(rawE, n, bgE, hiE) : null;
    const keepRows = [];
    for (let i = 0; i < n; i++) if (lowAny[i]) keepRows.push(i);
    log(`[cells] ${fmtInt(n - keepRows.length)} of ${fmtInt(n)} cells low signal (no embedded marker at x >= ${fmtG(LOW_SIGNAL_X)}): not embedded or clustered`);
    const X = new Float64Array(n * nW);
    for (let k = 0; k < nW; k++) { const v = vcol(k); for (let i = 0; i < n; i++) X[i * nW + k] = xOf(v[i], bg[k], hi[k]); }
    let hashIn;
    if (feats) hashIn = bytesOf(feats);
    else {
      const xe = new Float32Array(n * embed.length);
      for (let i = 0; i < n; i++) embed.forEach((k, j) => { xe[i * embed.length + j] = X[i * nW + k]; });
      hashIn = bytesOf(xe);
    }
    const kb = BigInt64Array.from(keepRows, (r) => BigInt(r));
    const input = (await sha256Hex([hashIn, bytesOf(kb)])).slice(0, 16);
    const grid = { key, xp: X, n, nCh: nW, names: wnames, embedCols: embed, markerCols: embed, features: feats, keep: keepRows,
      usable: flat.map((f) => !f), flags: Uint8Array.from(bright, (b) => b ? 1 : 0), sample: umapSample,
      extraParams: { unit: "cell (the lab's own segmentation)", normalize: NORMALIZE, cofactor: pyFloat(COFACTOR), background: bgRule,
        embedFeatures: feats ? `centred log-ratio of max(v - bg, 0) / hi + ${fmtG(CLR_EPS)}` : `x (fewer than ${CLR_MIN_CHANNELS} channels)`,
        lowSignal: `no embedded marker at x >= ${fmtG(LOW_SIGNAL_X)}: not embedded`, input } };
    u = await umap(sink, grid, { markers: celltypes ? markers : null, log });
  }
  return { entry, umap: u, genePack: pack, shapes };
}

/**
 * The cells layer's export manifest entry, in export.py's merge order: prepare meta (with shapes as exported or
 * without), [regions, regionOverlay], the export fields, [umap], [genePack], [ids].
 */
export function cellsManifestEntry(meta, res, { regions = null, regionOverlay = null, ids = null } = {}) {
  let e = { ...meta };
  if (regions) e = { ...e, regions, regionOverlay };
  e = { ...e, ...res.entry };
  if (res.umap) e.umap = res.umap;
  if (res.genePack) e.genePack = res.genePack;
  if (res.shapes) e.shapes = res.shapes; else delete e.shapes;
  if (ids) e.ids = ids;
  return e;
}

/**
 * Outline sets of the cells layer (protcells.build), attached to an in-memory layer for the shapes hook.
 * Returns the layer object ({ key, meta, xy, barcodes }) to pass as cells.layer.
 */
export function attachCellShapes(cells, sets, pixelSizeUm, log = () => {}) {
  const layer = { key: cells.meta.key, meta: cells.meta, xy: cells.xy, barcodes: cells.barcodes };
  attachShapes(layer, sets, pixelSizeUm, { log });
  if (!cells.meta.shapes) log('[cells] no outlines written: the cells are drawn as dots');
  cells.layer = layer;
  return layer;
}

export { ShapeSet };

// ------------------------------------------------------------------------------------- orchestration
/**
 * Before the full-resolution pass: what labels every pixel (protcells.build, first half).
 * input: { type: 'mask', img: ImageSource of the label TIFF } | { type: 'geojson', text }
 * frame: Frame; full: [W, H] of the image file as segmented (before crop); units 'px' | 'um'; pixelSizeUm.
 * Returns plan { kind, n, labelsOf(y0, y1), ... } for CellChannelAccumulator / measureCellAreas / finishCells.
 */
export async function planCells(input, { frame: F, full, units = 'px', pixelSizeUm, log = () => {} }) {
  const um = Number(pixelSizeUm);
  if (!um) throw new Error("[cells] --cells needs the image's pixel size (µm per pixel)");
  const [Wf, Hf] = full || [F.W, F.H];
  if (input.type === 'mask') {
    const M = openMask(input.img, 'the --cells mask');
    const s = maskScale([M.h, M.w], [Hf, Wf], 'the --cells mask');
    const win = maskWindow(F, s, M);
    const L = await maskLabels(M, win);
    if (L.n === 0) throw new Error('[cells] the --cells mask holds no cell under the image (every pixel 0)');
    if (L.n === 1) throw new Error('[cells] the --cells mask holds one label only: a yes / no mask, not one number per cell');
    log(`[cells] ${fmtInt(L.n)} labels in the mask (largest ${fmtInt(L.labels[L.n - 1])})`);
    return { kind: 'mask', n: L.n, M, s, win, L, F, um, labelsOf: maskLabeller(F, s, M, L) };
  }
  const { ids, start, xy, info } = readPolygons(input.text, units, um, F);
  if (!ids.length) throw new Error('[cells] no Polygon / MultiPolygon features');
  const first = new Map(), cell = new Float64Array(ids.length), uid = [];
  ids.forEach((id, i) => { if (!first.has(id)) { first.set(id, uid.length); uid.push(id); } cell[i] = first.get(id); });
  const P = new Polygons(start, xy, cell);
  return { kind: 'geojson', n: uid.length, uid, P, info, F, um, labelsOf: async (y0, y1) => P.labelsOf(y0, y1, F.W) };
}

/** The labels-only pass (area, centroid; for GeoJSON also the pixels inside two cells). */
export async function measureCellAreas(plan) {
  if (plan.P) plan.P.overlap = 0;
  const r = await measureAreas(plan.labelsOf, plan.n, plan.F.H, plan.F.W);
  if (plan.P) plan.overlap = plan.P.overlap;
  return r;
}

/**
 * After the pass: protcells.build's second half. sums: Float64Array per channel (CellChannelAccumulator.S).
 * nuclei: null | { type: 'mask', img } | { type: 'geojson', text } (QuPath's nucleusGeometry of the cells' own
 * GeoJSON is used when no nuclei are given and the file mentions it).
 * Returns cells (buildCells result, with .layer for the outlines hook).
 */
export async function finishCells(plan, areas, sums, { channels, dtype, cellsText = null, nuclei = null, units = 'px', log = () => {} }) {
  const F = plan.F, um = plan.um;
  const seg = { from: plan.kind === 'mask' ? 'label mask' : 'GeoJSON polygons',
    measured: "mean of every channel over the cell's full-resolution pixels (8-bit units, as the grid squares)",
    segmentedBy: 'the lab (SODA does not segment)' };
  let nKeep = 0;
  for (const a of areas.A) if (a > 0) nKeep++;
  if (plan.kind === 'geojson') {
    if (nKeep < 0.5 * plan.n) throw new Error(`[cells] only ${fmtInt(nKeep)} of ${fmtInt(plan.n)} cells cover a pixel of the image: wrong units, another image, or another crop. Nothing written.`);
    if (nKeep < plan.n) log(`[cells] WARNING ${fmtInt(plan.n - nKeep)} of ${fmtInt(plan.n)} cells cover no pixel of the image and are left out`);
    if (plan.overlap) log(`[cells] ${fmtInt(plan.overlap)} pixels lie inside the polygons of two cells: left out of both`);
    Object.assign(seg, { featuresSkipped: plan.info.featuresSkipped || 0, featuresNumbered: plan.info.featuresNumbered || 0,
      pixelsInTwoCells: plan.overlap || 0 });
  } else seg.maskScale = plan.s;
  const cells = buildCells({ kind: plan.kind, areas, sums, channels, dtype, pixelSizeUm: um, labels: plan.L, uid: plan.uid, seg });
  const sets = [];
  if (plan.kind === 'mask') {
    const rowOf = (lb) => Float64Array.from(lb, (v) => { const i = plan.L.index(v); return i >= 0 ? cells.rowsOfCell[i] : -1; });
    const t = await traceMask(plan.M, plan.s, F, plan.win, rowOf, log);
    if (t.key.length) sets.push(new ShapeSet('cell', t.start, t.xy, { rows: t.key, source: 'label mask (own file, traced)', tolPxMin: TRACE_TOL_PX * plan.s, info: t.info }));
  } else {
    const P = plan.P;
    const ringRows = Float64Array.from(P.cell, (c) => cells.rowsOfCell[c]);
    const ok = Uint8Array.from(ringRows, (r) => (r >= 0 ? 1 : 0));
    if (ok.some((v) => v)) {
      const [st2, xy2] = keepRings(P.start, P.xy, ok);
      sets.push(new ShapeSet('cell', st2, xy2, { rows: ringRows.filter((r) => r >= 0), source: 'GeoJSON polygons (own file)', info: { holes: plan.info.holes || 0 } }));
    }
  }
  // nuclei: by id (the cells' mask labels / feature ids), or QuPath's nucleusGeometry of the cells' own file
  const where = new Map(cells.barcodes.map((b, i) => [b, i]));
  let nuc = null;
  if (nuclei && nuclei.type === 'mask') {
    const Mn = openMask(nuclei.img, 'the --nuclei mask');
    const s = maskScale([Mn.h, Mn.w], [F.H, F.W], 'the --nuclei mask');
    const t = await traceMask(Mn, s, F, maskWindow(F, s, Mn), null, log);
    nuc = { ids: Array.from(t.key, (v) => String(v)), start: t.start, xy: t.xy, info: t.info, what: 'label mask (own file, traced)', tmin: TRACE_TOL_PX * s };
  } else if (nuclei || (plan.kind === 'geojson' && cellsText && cellsText.includes('"nucleusGeometry"'))) {
    const [text, geo] = nuclei ? [nuclei.text, 'geometry'] : [cellsText, 'nucleusGeometry'];
    const r = readPolygons(text, units, um, F, geo);
    nuc = { ids: r.ids, start: r.start, xy: r.xy, info: r.info, what: nuclei ? 'GeoJSON polygons (own file)' : 'QuPath nucleusGeometry (own file)', tmin: 0.0 };
    if (!nuclei) log('[cells] nucleus outlines from the nucleusGeometry of the cells file');
  }
  if (nuc) {
    const rws = Float64Array.from(nuc.ids, (i) => (where.has(i) ? where.get(i) : -1));
    const hit = Uint8Array.from(rws, (r) => (r >= 0 ? 1 : 0));
    let nHit = 0;
    for (const h of hit) nHit += h;
    if (nHit < rws.length) log(`[cells] ${fmtInt(rws.length - nHit)} of ${fmtInt(rws.length)} nucleus outlines have no cell of --cells with their id: left out`);
    if (nHit) {
      const [stK, xyK] = keepRings(nuc.start, nuc.xy, hit);
      const info = Object.fromEntries(Object.entries(nuc.info).filter(([k]) => k !== 'tooLargeToTrace'));
      sets.push(new ShapeSet('nucleus', stK, xyK, { rows: rws.filter((r) => r >= 0), source: nuc.what, tolPxMin: nuc.tmin, info }));
    } else log('[cells] no nucleus outline belongs to a cell of --cells (the ids differ): none written');
  }
  attachCellShapes(cells, sets, um, log);
  log(`[cells] layer '${KEY}': ${fmtInt(cells.n)} cells x ${channels.length} channels`);
  return cells;
}
