// cellshapes.write_layer / _prepare / _write_tiles / export_shapes (reference/soda-main/cellshapes.py):
// match one layer's outlines to its rows, clean, simplify, check the frame, and encode the
// `poly-u16-tiles` v1 tiles + index.json, byte for byte as SODA writes them.
//
//   const sets = [new ShapeSet('cell', start, xy, { ids, source }), ...]    (readers.js / platforms.js)
//   attachShapes(layer, sets, pixelSizeUm, { tolUm, log })   prepare time (cellshapes.attach): sets
//        layer.meta.shapes = block (same key position as SODA's cache manifest) and keeps the tiles
//   hooks.shapes = shapesHook                                export time (cellshapes.export_shapes):
//        writes expr/<key>/shapes/<set>/{index.json,<tx>_<ty>.bin} into the sink, returns the block
//
// Memory: the encoded tiles of a layer stay in memory between the two calls (about 60-100 bytes a
// cell and set: 16 MB for a 155 k-cell Xenium section), the working arrays are typed (float64 xy).

import { cleanRings, simplify, signedArea, orient, contains, distance, selfIntersecting, keepRings, MAX_VERTICES } from './geom.js';
import { rint, pyRound, percentileSorted, median } from '../num.js';
import { pyDumps, pyFloat, utf8 } from '../pyjson.js';

export const DIR = 'shapes';
export const FORMAT = 'poly-u16-tiles';
export const VERSION = 1;
export const CHUNK_UM = 500.0;
export const TOLERANCE_UM = 0.1;
export const STEP_MIN = 1.0 / 16;
export const Q = 65535;
export const MIN_PART = 0.02;
export const TRACE_TOL_PX = 1.5;
export const MATCH_MIN = 0.5;
export const MATCH_WARN = 0.9;
export const LABELS = { cell: 'Cell boundaries', nucleus: 'Nucleus boundaries' };

/**
 * One set of outlines for a layer (cellshapes.ShapeSet): start (n + 1 offsets) into xy (Float64Array of
 * interleaved x, y in full-resolution image pixels); per polygon either `rows` (barcode index of the
 * layer, -1 = none) or `ids` (string[] matched to the layer's barcodes). info: reader notes for index.json
 * (Python types: wrap floats with pyFloat). tolPxMin: floor of the tolerance in image pixels.
 */
export class ShapeSet {
  constructor(key, start, xy, { rows = null, ids = null, source = '', tolPxMin = 0.0, info = {}, label = null } = {}) {
    this.key = key; this.label = label || LABELS[key] || key;
    this.start = start instanceof Float64Array ? start : Float64Array.from(start);
    this.xy = xy instanceof Float64Array ? xy : Float64Array.from(xy);
    this.rows = rows == null ? null : (rows instanceof Float64Array ? rows : Float64Array.from(rows));
    this.ids = ids;
    this.source = source; this.tolPxMin = +tolPxMin; this.info = { ...info };
    if (this.start.length < 1 || this.start[this.start.length - 1] !== this.xy.length / 2) throw new Error(`${key}: offsets do not cover the vertices`);
  }
  get n() { return this.start.length - 1; }
}

const fmtInt = (v) => Math.round(v).toLocaleString('en-US');
const pctStr = (v, d) => `${(v * 100).toFixed(d)}%`;

function pct(values, qs) {
  if (!values.length) return [];
  const s = Float64Array.from(values).sort();
  return qs.map((q) => pyFloat(pyRound(percentileSorted(s, q), 3)));
}

/** cellshapes._prepare: match, clean, simplify and check one set. Returns what the tile writer needs, or null. */
export function prepareSet(s, xyCache, barcodes, um, tolUm, chunkPx, log = () => {}) {
  const tag = `[outlines] ${s.key}`;
  const nIn = s.n;
  if (!nIn) { log(`${tag}: no polygons in ${s.source}`); return null; }
  const nb = xyCache.length / 2;
  const rowOf = new Float64Array(nb);
  let nRows = 0;
  for (let i = 0; i < nb; i++) { const on = xyCache[2 * i] === xyCache[2 * i]; rowOf[i] = on ? nRows : nRows - 1; if (on) nRows++; }
  const pos = new Float64Array(2 * nRows);
  for (let i = 0, r = 0; i < nb; i++) if (xyCache[2 * i] === xyCache[2 * i]) { pos[2 * r] = xyCache[2 * i]; pos[2 * r + 1] = xyCache[2 * i + 1]; r++; }
  let rows = s.rows;
  if (!rows) {
    const bc = barcodes;
    if (!bc) { log(`${tag}: the layer was prepared without cell ids (an older cache): outlines cannot be matched; skipped`); return null; }
    const where = new Map();
    for (let i = 0; i < bc.length; i++) where.set(String(bc[i]), i);
    rows = new Float64Array(nIn);
    for (let p = 0; p < nIn; p++) { const v = where.get(s.ids[p]); rows[p] = v === undefined ? -1 : v; }
  } else rows = Float64Array.from(rows);
  let notIn = 0;
  for (let p = 0; p < nIn; p++) { if (!(rows[p] >= 0 && rows[p] < nb)) rows[p] = -1; if (rows[p] < 0) notIn++; }
  if (nIn - notIn < MATCH_MIN * nIn) {
    log(`${tag}: only ${fmtInt(nIn - notIn)} of ${fmtInt(nIn)} polygons belong to a cell of the count matrix: these are not this dataset's outlines (another run or segmentation?). Not written.`);
    return null;
  }
  const ok = new Uint8Array(nIn);
  let nOk = 0;
  for (let p = 0; p < nIn; p++) if (rows[p] >= 0 && xyCache[2 * rows[p]] === xyCache[2 * rows[p]]) { ok[p] = 1; nOk++; }
  const noPos = nIn - nOk - notIn;
  let [start, xy] = keepRings(s.start, s.xy, ok);
  let rr = new Float64Array(nOk);
  for (let p = 0, k = 0; p < nIn; p++) if (ok[p]) rr[k++] = rowOf[rows[p]];
  const vIn = xy.length / 2;
  [start, xy] = cleanRings(start, xy);
  const tolPx = Math.max(um ? tolUm / um : 0.0, tolUm > 0 ? s.tolPxMin : 0.0);
  let raised;
  [start, xy, raised] = simplify(start, xy, tolPx);
  let area = signedArea(start, xy);
  xy = orient(start, xy, area);
  let n = start.length - 1;
  for (let r = 0; r < n; r++) area[r] = Math.abs(area[r]);
  // degenerate, absurdly large, and crumbs of a cell in several parts
  const bad = new Uint8Array(n), large = new Uint8Array(n), crumb = new Uint8Array(n);
  let nBad = 0, nLarge = 0, nCrumb = 0;
  const tot = new Float64Array(nRows);
  for (let r = 0; r < n; r++) {
    const a = start[r], b = start[r + 1], c = b - a;
    bad[r] = c < 3 || !(area[r] > 0) ? 1 : 0;
    let ext = 0;
    if (c > 0) {
      let lx = Infinity, ly = Infinity, hx = -Infinity, hy = -Infinity;
      for (let v = a; v < b; v++) { const x = xy[2 * v], y = xy[2 * v + 1]; if (x < lx) lx = x; if (x > hx) hx = x; if (y < ly) ly = y; if (y > hy) hy = y; }
      ext = Math.max(hx - lx, hy - ly);
    }
    large[r] = !bad[r] && ext > 2 * chunkPx ? 1 : 0;
    if (bad[r]) nBad++; if (large[r]) nLarge++;
    if (!bad[r] && !large[r]) tot[rr[r]] += area[r];
  }
  const keep = new Uint8Array(n);
  let nKeep = 0;
  for (let r = 0; r < n; r++) {
    crumb[r] = !bad[r] && !large[r] && area[r] < MIN_PART * tot[rr[r]] ? 1 : 0;
    if (crumb[r]) nCrumb++;
    keep[r] = !(bad[r] || large[r] || crumb[r]) ? 1 : 0;
    if (keep[r]) nKeep++;
  }
  [start, xy] = keepRings(start, xy, keep);
  { const r2 = new Float64Array(nKeep), a2 = new Float64Array(nKeep); for (let r = 0, k = 0; r < n; r++) if (keep[r]) { r2[k] = rr[r]; a2[k++] = area[r]; } rr = r2; area = a2; }
  n = nKeep;
  if (!n) { log(`${tag}: no usable polygon in ${s.source}; not written`); return null; }
  const cnt = new Float64Array(n);
  for (let r = 0; r < n; r++) cnt[r] = start[r + 1] - start[r];
  // the frame check: a cell's own centre lies on its own outline
  const cx = new Float64Array(n), cy = new Float64Array(n);
  for (let r = 0; r < n; r++) { cx[r] = pos[2 * rr[r]]; cy[r] = pos[2 * rr[r] + 1]; }
  const inside = contains(start, xy, cx, cy);
  const dAll = distance(start, xy, cx, cy);
  const best = new Float64Array(nRows).fill(Infinity);
  for (let r = 0; r < n; r++) {
    const d = inside[r] ? 0.0 : dAll[r];
    const i = rr[r];
    if (d < best[i] || d !== d) best[i] = d !== d ? NaN : d;   // np.minimum.at: NaN propagates
  }
  const has = new Uint8Array(nRows);
  let nHas = 0;
  for (let i = 0; i < nRows; i++) if (Number.isFinite(best[i])) { has[i] = 1; nHas++; }
  const nearUm = 1.0, scale = um || 1.0;
  let k0 = 0, k1 = 0;
  for (let i = 0; i < nRows; i++) if (has[i]) { if (best[i] === 0) k0++; if (best[i] * scale <= nearUm) k1++; }
  const inShare = k0 / nHas, nearShare = k1 / nHas;
  const areaByRow = new Float64Array(nRows);
  for (let r = 0; r < n; r++) areaByRow[rr[r]] += area[r];
  const hv = [];
  for (let i = 0; i < nRows; i++) if (has[i]) hv.push(areaByRow[i]);
  const medD = Math.sqrt(median(Float64Array.from(hv)) / Math.PI) * 2;
  let k2 = 0;
  for (let i = 0; i < nRows; i++) if (has[i] && best[i] <= medD) k2++;
  const byCell = k2 / nHas;
  const nucleus = s.key === 'nucleus';
  const score = nucleus ? byCell : nearShare;
  const what = nucleus
    ? `${pctStr(inShare, 1)} of the cell centres lie inside their nucleus outline, ${pctStr(byCell, 1)} within a nucleus width of it`
    : `${pctStr(inShare, 2)} of the cell centres lie inside their own outline (${pctStr(nearShare, 2)} within ${nearUm} µm of it)`;
  if (score < MATCH_MIN) { log(`${tag}: ${what}: the outlines do not sit on the cells (wrong units, a flipped axis, or another run). Not written.`); return null; }
  if (score < MATCH_WARN) log(`${tag}: WARNING ${what}: check the alignment before trusting these outlines`);
  const crossing = selfIntersecting(start, xy);
  let nCross = 0; for (const c of crossing) nCross += c;
  const parts = new Float64Array(nRows);
  for (let r = 0; r < n; r++) parts[rr[r]]++;
  let several = 0; for (const p of parts) if (p > 1) several++;
  let cntSum = 0; for (const c of cnt) cntSum += c;
  const areaUm = um ? Array.from(area, (a) => a * um * um) : null;
  const stats = {
    polygonsRead: nIn, polygonsNotInMatrix: notIn, polygonsOfCellsWithoutPosition: noPos,
    dropped: { degenerate: nBad, tooLarge: nLarge, smallParts: nCrumb, holes: Math.trunc(Number(s.info.holes || 0)) },
    rowsInSeveralParts: several, selfIntersecting: nCross,
    centreInside: pyFloat(pyRound(inShare, 5)), centreWithin1um: pyFloat(pyRound(nearShare, 5)),
    centreWithinOneDiameter: pyFloat(pyRound(byCell, 5)),
    verticesRead: vIn, verticesPerPolygon: pct(cnt, [0, 50, 100]), meanVertices: pyFloat(pyRound(cntSum / n, 2)),
    areaUm2: areaUm ? pct(areaUm, [25, 50, 75]) : null,
    simplify: { toleranceUm: pyFloat(tolUm), tolerancePx: pyFloat(pyRound(tolPx, 4)), maxVertices: MAX_VERTICES, toleranceRaised: raised },
  };
  for (const [k, v] of Object.entries(s.info)) if (k !== 'holes') stats[k] = v;
  log(`${tag}: ${fmtInt(n)} polygons for ${fmtInt(nHas)} of ${fmtInt(nRows)} cells from ${s.source} (${fmtInt(notIn)} polygons of cells not in the matrix, ${fmtInt(noPos)} of cells without a position, ${fmtInt(nBad + nLarge + nCrumb)} dropped); ${what}; ${(cntSum / n).toFixed(1)} vertices a polygon (${(vIn / Math.max(1, nIn - notIn - noPos)).toFixed(1)} read), ${fmtInt(nCross)} cross themselves`);
  if (nRows - nHas) log(`${tag}:   ${fmtInt(nRows - nHas)} cells have no ${nucleus ? 'nucleus outline' : 'outline and stay dots'}`);
  return { rows: rr, start, xy, pos, nRows, stats, has };
}

/** cellshapes._write_tiles: encode the tiles. Returns { step, overhangPx, chunks, bytes, nPolygons, nVertices, files: [[name, Uint8Array]] }. */
export function encodeTiles(P, chunkPx, complete) {
  const { rows, start, xy, pos, nRows } = P;
  const n = rows.length;
  const miss = [];
  if (complete) for (let i = 0; i < nRows; i++) if (!P.has[i]) miss.push(i);
  const m = n + miss.length;
  const eRow = new Float64Array(m), eCnt = new Float64Array(m), eStart = new Float64Array(m);
  for (let r = 0; r < n; r++) { eRow[r] = rows[r]; eCnt[r] = start[r + 1] - start[r]; eStart[r] = start[r]; }
  for (let j = 0; j < miss.length; j++) { eRow[n + j] = miss[j]; eCnt[n + j] = 0; eStart[n + j] = 0; }
  const tx = new Float64Array(m), ty = new Float64Array(m);
  for (let k = 0; k < m; k++) {
    tx[k] = Math.floor(Math.fround(pos[2 * eRow[k]]) / chunkPx);
    ty[k] = Math.floor(Math.fround(pos[2 * eRow[k] + 1]) / chunkPx);
  }
  // np.lexsort((arange, e_row, ty, tx))
  const order = new Int32Array(m);
  for (let k = 0; k < m; k++) order[k] = k;
  order.sort((a, b) => (tx[a] - tx[b]) || (ty[a] - ty[b]) || (eRow[a] - eRow[b]) || (a - b));
  // tiles: runs of equal (tx, ty)
  const tiles = [];
  for (let k = 0; k < m;) {
    let e = k + 1;
    while (e < m && tx[order[e]] === tx[order[k]] && ty[order[e]] === ty[order[k]]) e++;
    tiles.push([k, e]);
    k = e;
  }
  let extent = 0.0, over = 0.0;
  const origins = [];
  for (const [a, b] of tiles) {
    const tX = tx[order[a]], tY = ty[order[a]];
    const cX = tX * chunkPx, cY = tY * chunkPx;
    let lx = Infinity, ly = Infinity, hx = -Infinity, hy = -Infinity, nv = 0;
    for (let k = a; k < b; k++) {
      const e = order[k], s0 = eStart[e], c = eCnt[e];
      for (let v = s0; v < s0 + c; v++) { const x = xy[2 * v], y = xy[2 * v + 1]; if (x < lx) lx = x; if (x > hx) hx = x; if (y < ly) ly = y; if (y > hy) hy = y; }
      nv += c;
    }
    let o;
    if (nv > 0) {
      o = [Math.floor(lx), Math.floor(ly)];
      extent = Math.max(extent, Math.max(hx - o[0], hy - o[1]));
      over = Math.max(over, cX - lx, cY - ly, hx - (cX + chunkPx), hy - (cY + chunkPx), 0.0);
    } else o = [cX, cY];
    origins.push(o);
  }
  let step = STEP_MIN;
  while (extent / step > Q) step *= 2;
  const files = [], chunks = [];
  let total = 0;
  tiles.forEach(([a, b], ti) => {
    const o = origins[ti];
    const nT = b - a;
    let nv = 0;
    for (let k = a; k < b; k++) nv += eCnt[order[k]];
    const buf = new Uint8Array(16 + 6 * nT + 4 * nv);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, nT, true); dv.setUint32(4, nv, true);
    dv.setFloat32(8, o[0], true); dv.setFloat32(12, o[1], true);
    let p = 16;
    for (let k = a; k < b; k++) { dv.setUint32(p, eRow[order[k]], true); p += 4; }
    for (let k = a; k < b; k++) { dv.setUint16(p, eCnt[order[k]], true); p += 2; }
    for (let k = a; k < b; k++) {
      const e = order[k], s0 = eStart[e], c = eCnt[e];
      for (let v = s0; v < s0 + c; v++) {
        for (let d = 0; d < 2; d++) {
          let q = rint((xy[2 * v + d] - o[d]) / step);
          q = q < 0 ? 0 : q > Q ? Q : q;
          dv.setUint16(p, q, true); p += 2;
        }
      }
    }
    const tX = tx[order[a]], tY = ty[order[a]];
    files.push([`${tX}_${tY}.bin`, buf]);
    chunks.push({ tx: tX, ty: tY, n: nT, nv, bytes: buf.length });
    total += buf.length;
  });
  return { step, overhangPx: pyRound(over + step, 3), chunks, bytes: total, nPolygons: n, nVertices: xy.length / 2, files };
}

const pending = new WeakMap();     // layer -> { block, sets: [{ key, files, index }] }

/**
 * cellshapes.write_layer for an in-memory layer ({ meta, xy: Float32Array, barcodes }): every set that
 * passes its checks. Returns { block (manifest `shapes`), sets: [{ key, index (JSON text), files }] } or null.
 */
export function buildLayerShapes(layer, sets, pixelSizeUm, { tolUm = null, log = () => {} } = {}) {
  const tol = tolUm == null ? TOLERANCE_UM : Math.max(0.0, +tolUm);
  const um = pixelSizeUm ? +pixelSizeUm : null;
  const chunkPx = um ? rint(CHUNK_UM / um) : 1024;
  const blocks = [], out = [], seen = new Set();
  const t0 = Date.now();
  for (const s of sets) {
    if (seen.has(s.key)) continue;
    const P = prepareSet(s, layer.xy, layer.barcodes, um, tol, chunkPx, log);
    if (!P) continue;
    seen.add(s.key);
    const complete = !blocks.length;
    const T = encodeTiles(P, chunkPx, complete);
    let nWith = 0; for (const h of P.has) nWith += h;
    const index = {
      format: FORMAT, version: VERSION, set: s.key, label: s.label, units: 'full-resolution image pixels',
      pixelSizeUm: um == null ? null : pyFloat(um), chunkPx, chunkUm: um ? pyFloat(CHUNK_UM) : null,
      step: pyFloat(T.step), overhangPx: pyFloat(T.overhangPx),
      rings: 'open (first vertex not repeated), clockwise on screen, outer rings only',
      nRows: P.nRows, nRowsWithShape: nWith, complete, nPolygons: T.nPolygons, nVertices: T.nVertices, bytes: T.bytes,
      source: s.source, stats: P.stats, chunks: T.chunks,
    };
    out.push({ key: s.key, nRows: P.nRows, index: pyDumps(index, { compact: true }), files: T.files });
    blocks.push({ key: s.key, label: s.label, nPolygons: T.nPolygons, nRowsWithShape: nWith, nVertices: T.nVertices,
      chunks: T.chunks.length, bytes: T.bytes, source: s.source });
    log(`[outlines] ${s.key}: ${T.chunks.length} tiles of ${chunkPx} px, ${(T.bytes / 1e6).toFixed(1)} MB (${(T.bytes / Math.max(1, nWith)).toFixed(0)} bytes a cell), vertex step ${T.step} px, reach outside a tile ${T.overhangPx.toFixed(0)} px  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
  if (!blocks.length) return null;
  return { block: { version: VERSION, format: FORMAT, dir: DIR, chunkPx, sets: blocks }, sets: out };
}

/**
 * cellshapes.attach: build the outlines of `layer` now and note them on its manifest entry
 * (layer.meta.shapes, appended like SODA's cache manifest). A failure never stops the import.
 */
export function attachShapes(layer, sets, pixelSizeUm = null, { tolUm = null, log = () => {} } = {}) {
  delete layer.meta.shapes;
  pending.delete(layer);
  if (!sets || !sets.length) return null;
  let r;
  try {
    r = buildLayerShapes(layer, sets, pixelSizeUm || Number(layer.meta.micronsPerPixel), { tolUm, log });
  } catch (e) {
    log(`[outlines] WARNING could not write the outlines (${e.name}: ${e.message}); the cells stay dots`);
    return null;
  }
  if (r) { layer.meta.shapes = r.block; pending.set(layer, r); }
  return r ? r.block : null;
}

/**
 * The export hook (cellshapes.export_shapes for one layer): hooks.shapes = shapesHook in exportExpr.
 * Writes <dir>/shapes/<set>/<tx>_<ty>.bin + index.json; returns the manifest block, or null.
 */
export async function shapesHook({ layer, sink, dir, nRows, log = () => {} }) {
  const r = pending.get(layer);
  if (!r || !layer.meta.shapes) return null;
  const done = [];
  for (const s of r.sets) {
    const blk = layer.meta.shapes.sets.find((b) => b.key === s.key);
    if (!blk) continue;
    if (s.nRows !== nRows) {
      log(`[export] outlines ${layer.key}/${s.key}: made for ${s.nRows} rows, the layer has ${nRows}: left out`);
      continue;
    }
    for (const [name, bytes] of s.files) await sink.write(`${dir}/${DIR}/${s.key}/${name}`, bytes);
    await sink.write(`${dir}/${DIR}/${s.key}/index.json`, utf8(s.index));
    done.push(blk);
  }
  if (!done.length) return null;
  log(`[export] outlines ${layer.key}: ` + done.map((s) => `${s.key} ${s.nPolygons} polygons in ${s.chunks} tiles (${(s.bytes / 1e6).toFixed(1)} MB)`).join(', '));
  return { ...layer.meta.shapes, sets: done };
}

/** A hook bound to a logger. */
export const makeShapesHook = (log) => (args) => shapesHook({ ...args, log });
