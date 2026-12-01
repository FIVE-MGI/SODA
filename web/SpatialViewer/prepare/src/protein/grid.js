// Protein grid layer: reference/soda-main/protgrid.py write_grid_layer (AGPL-3.0, like this project), in the
// browser. Marker means per `gridUm` square of a multiplex image as the "protein" expression layer
// expr/grid<NNN>um/ of the static export:
//
//   positions.bin, genes.json, genepack/*.pack, qc.json, qc_flags.bin, mat/{index.json,<tx>_<ty>.bin},
//   [region.bin: export side, regions.index_bins on positions.bin], [umap/...: analysis hook]
//
// Input: the per-channel results of the full-resolution pass (accumulate.js) + the image's channel entries
// (name, bits, dataMax: the pyramid's stats) + pixel size. Everything after the pass works on per-square
// values recomputed on the fly from the exact integer sums (never a squares x channels float64 matrix), so
// memory stays ~4 B per square and channel. Byte-identical to SODA's export except the noted ulp gaps
// (num.js: np.log1p / np.arcsinh come from the C runtime).

import { pyFloat, pyDumps, utf8 } from '../expr/pyjson.js';
import { PackWriter, withIndex } from '../expr/genepack.js';
import { normName } from '../analysis/celltypes.js';
import { sha256Hex, bytesOf } from '../analysis/numeric.js';
import {
  rint, pyRound, percentileSorted, medianSorted, uniformFilterNearest, otsu, fillHoles, fmtFixed, fmtG, fmtInt,
  pairwiseSum64, meanStdAxis0, colMean,
} from './num.js';
import { findGrid } from './seams.js';
import { DEFAULT_GRID_UM } from './accumulate.js';

export { DEFAULT_GRID_UM };
export const NUCLEAR = /^\s*(dapi|hoechst)(?![\p{L}\p{N}_])/iu;                 // = viewer.js NUCLEAR_CHANNEL
export const HIDDEN = /^\s*(open|blank|empty|unused|none)([\s_-]|$)/i;          // = viewer.js HIDE_CHANNEL default
export const FLAT_RANGE = 2.0, P_LO = 1.0, P_HI = 99.5, HOLE_MAX = 4, DEFAULT_TISSUE_SMOOTH_UM = 100.0;
export const NORMALIZE = 'bg-asinh-v1', COFACTOR = 0.2, CLR_EPS = 0.1, CLR_MIN_CHANNELS = 10, LOW_SIGNAL_X = 0.2;
export const BG_MIN_OFF = 1000, WEAK_SNR = 15.0, SAT_SHARE = 0.01, SAT_SQUARE = 0.5;
export const BRIGHT_PCT = 95.0, BRIGHT_SHARE = 0.8, FLAG_BRIGHT = 1, FLAG_SAT = 2;
export const MAT_SCALE = 100, MAT_CHUNK_UM = 500.0;
// np.arcsinh(1 / 0.2) as numpy computes it (Math.asinh(5) is one ulp lower)
const ASINH_INV_COF = 2.312438341272753;

/** protgrid.layer_key */
export function layerKey(gridUm) {
  const g = Number(gridUm);
  return Number.isInteger(g) ? `grid${String(g).padStart(3, '0')}um` : `grid${fmtG(g).replace('.', 'p')}um`;
}

/** protgrid.is_photo: an RGB photo has no markers. */
export function isPhoto(channels) {
  const names = channels.map((c) => String(c.name ?? '').trim().toLowerCase());
  return names.length > 0 && names.every((n) => ['red', 'green', 'blue'].includes(n.split(' ').pop()));
}

/** protgrid.applies_to(manifest): image datasets only (no counts layer, no density background, not a photo). */
export function gridApplies(m) {
  const expr = (m.expr || []).filter((L) => L.modality !== 'protein');
  return !['visium', 'rnaseq'].includes(m.kind) && !expr.length && !!m.image && !m.image.background
    && !isPhoto(m.image.channels || []);
}

/** protgrid.smooth_squares */
export function smoothSquares(nUm, gridUm) {
  if (!nUm || nUm <= 0) return 1;
  let k = rint(nUm / gridUm);
  if (k % 2 === 0) k = nUm / gridUm >= k ? k + 1 : k - 1;
  return Math.max(k, 1);
}

export function tissueRule(size, gridUm) {
  if (size <= 1) return 'Otsu on log1p of the means';
  return `Otsu on log1p of the means after a ${size}x${size}-square (${fmtG(size * gridUm)} µm) moving average (edges: nearest square)`;
}

/** protgrid.to_8bit as a function of the raw mean. */
export function to8bitFn(channel, dtype) {
  const b0 = Number(channel.bits[0]), b1 = Number(channel.bits[1]);
  if (dtype === 'uint8' && b0 === 0 && b1 === 255) return (m) => m;
  const s = 255.0 / Math.max(b1 - b0, 1e-9);
  return (m) => Math.max((m - b0) * s, 0.0);
}

/** protgrid.saturation_top */
export function saturationTop(dtype, channels) {
  if (dtype === 'uint8') return 255;
  const dm = channels.filter((c) => c.dataMax != null).map((c) => Number(c.dataMax));
  return dm.length && Math.max(...dm) <= 4095 ? 4095 : 65535;
}

/** normalise_bg_asinh for one value. */
export function xOf(v, bg, hi) {
  if (!(hi > 0)) return 0.0;
  const u = Math.max(v - bg, 0.0) / hi;
  return Math.asinh(u / COFACTOR) / ASINH_INV_COF;
}

const sortedF64 = (a) => Float64Array.from(a).sort();

/**
 * Per-square values of the channels: V64[sq, c] = to_8bit(sums / npx). Columns are computed on demand.
 * results[c] = accumulate result; channels[c] = {name, bits, dataMax}.
 */
export class SquareValues {
  constructor(geom, channels, dtype, results) {
    this.g = geom; this.ch = channels; this.dtype = dtype; this.res = results;
    this.f = channels.map((c) => to8bitFn(c, dtype));
    this.N = geom.ny * geom.nx;
  }
  value(c, sq) { return this.f[c](this.res[c].sums[sq] / this.g.npx[sq]); }
  column(c, rows = null) {
    const n = rows ? rows.length : this.N, out = new Float64Array(n), S = this.res[c].sums, P = this.g.npx, f = this.f[c];
    if (rows) for (let i = 0; i < n; i++) { const s = rows[i]; out[i] = f(S[s] / P[s]); }
    else for (let s = 0; s < n; s++) out[s] = f(S[s] / P[s]);
    return out;
  }
}

/**
 * The tissue mask (protgrid.tissue_mask on tissue_source): returns { keep: Uint8Array, thr, holes, filled }.
 * src: Float64Array of the per-square source values (ny*nx).
 */
export function tissueMask(src, ny, nx, size) {
  const sm = size <= 1 ? Float64Array.from(src) : uniformFilterNearest(src, ny, nx, size);
  const L = new Float64Array(sm.length);
  for (let i = 0; i < sm.length; i++) L[i] = Math.log1p(Math.max(sm[i], 0));
  const t = otsu(L);
  const keep = new Uint8Array(L.length);
  for (let i = 0; i < L.length; i++) keep[i] = L[i] > t ? 1 : 0;
  const { holes, filled } = fillHoles(keep, ny, nx, HOLE_MAX);
  return { keep, thr: Math.expm1(t), holes, filled };
}

/** protgrid.background per channel column (all squares) and the tissue mask. */
function background(col, keep, offCount) {
  if (offCount >= BG_MIN_OFF) {
    const v = [];
    for (let i = 0; i < col.length; i++) if (!keep[i]) v.push(col[i]);
    return medianSorted(sortedF64(v));
  }
  const v = [];
  for (let i = 0; i < col.length; i++) if (keep[i]) v.push(col[i]);
  return percentileSorted(sortedF64(v), P_LO);
}

/**
 * protgrid.write_mat_chunks: expr/<key>/mat/. Vq: Uint16Array n*E (square-major) of round(v * 100) clipped;
 * Vraw: function (i, j) -> raw v (float64) for the median of x. Returns the manifest's mat block.
 */
export async function writeMatChunks(sink, dir, pos, n, E, rawCol, names, bg, hi, mpp, { chunkUm = MAT_CHUNK_UM, log = () => {} } = {}) {
  // x per channel (raw values) for the median; q per square (square-major)
  const med = new Float64Array(E);
  const q = new Uint16Array(n * E);
  for (let j = 0; j < E; j++) {
    const v = rawCol(j);
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = xOf(v[i], bg[j], hi[j]);
      q[i * E + j] = Math.min(rint(Math.max(v[i], 0.0) * MAT_SCALE), 65535);
    }
    med[j] = medianSorted(x.sort());
  }
  // mean / std over the squares of the quantized values (numpy axis-0 reductions of the n x E matrices), one
  // column at a time: the same additions in the same order as meanStdAxis0, without two n x E float64 copies
  const ms = { mean: new Float64Array(E), std: new Float64Array(E) }, rawMean = new Float64Array(E);
  const col = new Float64Array(n), colx = new Float64Array(n);
  for (let j = 0; j < E; j++) {
    for (let i = 0; i < n; i++) { col[i] = q[i * E + j] / MAT_SCALE; colx[i] = xOf(col[i], bg[j], hi[j]); }
    if (E === 1) {
      const a = meanStdAxis0(colx, n, 1);
      ms.mean[0] = a.mean[0]; ms.std[0] = a.std[0]; rawMean[0] = meanStdAxis0(col, n, 1).mean[0];
      break;
    }
    let s = 0, r = 0;
    for (let i = 0; i < n; i++) { s += colx[i]; r += col[i]; }
    const mu = s / n;
    let d2 = 0;
    for (let i = 0; i < n; i++) { const d = colx[i] - mu; d2 += d * d; }
    ms.mean[j] = mu; ms.std[j] = Math.sqrt(d2 / n); rawMean[j] = r / n;
  }
  const chunkPx = rint(chunkUm / mpp);
  const tx = new Float64Array(n), ty = new Float64Array(n);
  for (let i = 0; i < n; i++) { tx[i] = Math.floor(pos[2 * i] / chunkPx); ty[i] = Math.floor(pos[2 * i + 1] / chunkPx); }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => (tx[a] - tx[b]) || (ty[a] - ty[b]) || (a - b));
  const chunks = [];
  let total = 0;
  for (let s = 0; s < n;) {
    let e = s + 1;
    while (e < n && tx[order[e]] === tx[order[s]] && ty[order[e]] === ty[order[s]]) e++;
    const k = e - s;
    const buf = new Uint8Array(4 + 4 * k + 2 * k * E);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, k, true);
    for (let a = 0; a < k; a++) {
      const r = order[s + a];
      dv.setUint32(4 + 4 * a, r, true);
      for (let j = 0; j < E; j++) dv.setUint16(4 + 4 * k + 2 * (a * E + j), q[r * E + j], true);
    }
    const cx = tx[order[s]], cy = ty[order[s]];
    await sink.write(`${dir}/mat/${cx}_${cy}.bin`, buf);
    chunks.push({ tx: cx, ty: cy, n: k, bytes: buf.length });
    total += buf.length;
    s = e;
  }
  const r6 = (a) => Array.from(a, (x) => pyFloat(pyRound(x, 6)));
  const index = {
    chunkPx, chunkUm: pyFloat(chunkUm), scale: MAT_SCALE, nChannels: names.length, channels: [...names],
    normalize: NORMALIZE, bg: r6(bg), hi: r6(hi), cofactor: pyFloat(COFACTOR), median: r6(med), nSquares: n,
    mean: r6(ms.mean), sd: r6(ms.std), rawMean: r6(rawMean),
    normalizeRule: 'x = asinh(max(v - bg, 0) / hi / cofactor) / asinh(1 / cofactor), bg and hi over the whole slide',
    chunks,
  };
  await sink.write(`${dir}/mat/index.json`, utf8(pyDumps(index, { compact: true })));
  log(`[grid] mat/: ${names.length} channels, ${chunks.length} chunks of ${fmtG(chunkUm)} um, ${fmtFixed(total / 1e6, 1)} MB`);
  return { nChannels: names.length, chunkPx, chunks: chunks.length, bytes: total };
}

/** clr_features: n x E float32 centred log-ratio of u = max(v - bg, 0) / hi (the UMAP's input). */
export function clrFeatures(rawCols, n, bg, hi) {
  const E = rawCols.length, out = new Float32Array(n * E), L = new Float64Array(E);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < E; j++) {
      const u = hi[j] > 0 ? Math.max(rawCols[j][i] - bg[j], 0) / hi[j] : 0.0;
      L[j] = Math.log(u + CLR_EPS);
    }
    const m = pairwiseSum64(L, 0, E) / E;
    for (let j = 0; j < E; j++) out[i * E + j] = L[j] - m;
  }
  return out;
}

/**
 * write_grid_layer. Returns { entry, stats } (entry = the manifest's expr entry, null when skipped).
 * args: {
 *   geom, channels: [{name, bits, dataMax}], dtype: storage dtype, results: per-channel accumulate results,
 *   sink, pixelSizeUm, gridUm = 16, tissueSmoothUm = 100, scratch, log,
 *   umap: false | async (sink, grid, opts) => umap entry   (src/analysis analyseProteinLayer, or a stand-in)
 *   celltypes = true, markers: {set, file} | null, umapSample
 * }
 * stats.background = {name: bg} for every channel (protcells takes the slide's background from it).
 */
export async function writeGridLayer(args) {
  const { geom, channels, dtype, results, sink, scratch = null } = args;
  const log = args.log || (() => {});
  const pxUm = args.pixelSizeUm;
  const stats = {};
  if (!pxUm) { log('[grid] skipped: the dataset has no pixel size (prepare with --pixel-size)'); return { entry: null, stats }; }
  const gridUm = Number(args.gridUm ?? DEFAULT_GRID_UM);
  const key = layerKey(gridUm);
  const dir = `expr/${key}`;
  const names = channels.map((c) => String(c.name));
  const C = names.length;
  const { ny, nx, npx } = geom;
  const N = ny * nx;

  // ---- 1. channels: open / blank by name
  let written = names.map((_, j) => j).filter((j) => !HIDDEN.test(names[j]));
  const dropped = names.map((nm, j) => j).filter((j) => !written.includes(j))
    .map((j) => ({ name: names[j], reason: 'open / blank channel: not written' }));
  if (!written.length) { log('[grid] skipped: every channel is an open / blank channel'); return { entry: null, stats }; }
  let nuc = written.filter((j) => NUCLEAR.test(names[j]));
  const SV = new SquareValues(geom, channels, dtype, results);

  // ---- 2. tissue mask
  const by = nuc.length ? names[nuc[0]] : 'mean of the channels';
  let src;
  if (nuc.length) src = SV.column(nuc[0]);
  else {
    src = new Float64Array(N);
    const row = new Float64Array(written.length);
    for (let s = 0; s < N; s++) {
      for (let k = 0; k < written.length; k++) row[k] = SV.value(written[k], s);
      src[s] = pairwiseSum64(row, 0, written.length) / written.length;
    }
  }
  const size = smoothSquares(args.tissueSmoothUm ?? DEFAULT_TISSUE_SMOOTH_UM, gridUm);
  const rule = tissueRule(size, gridUm);
  const { keep, thr, holes: nHoles, filled: nFilled } = tissueMask(src, ny, nx, size);
  src = null;
  let n = 0;
  for (let s = 0; s < N; s++) n += keep[s];
  if (n < 2) { log('[grid] skipped: the tissue mask keeps no squares'); return { entry: null, stats }; }
  const rows = new Int32Array(n);
  for (let s = 0, k = 0; s < N; s++) if (keep[s]) rows[k++] = s;
  log(`[grid] tissue mask: ${size > 1 ? `${size}x${size}-square (${fmtG(size * gridUm)} µm) average of the ${by} mean` : `${by} mean`} > ` +
    `${fmtFixed(thr, 2)} (Otsu on log1p over ${fmtInt(N)} squares), + ${nFilled} squares in ${nHoles} enclosed holes of <= ` +
    `${HOLE_MAX} squares: keeps ${fmtInt(n)} (${Math.round(100 * n / N)}%)`);

  // ---- 2b. tile seams (reported only)
  const seam = findGrid(written.map((j) => results[j].profiles), written.map((j) => names[j]), pxUm);
  if (seam.flagged) log('[grid] possible tile seams (camera-tile edges) found: listed in the slide QC; the square means are not corrected');

  // ---- 3. per channel: background, p99.5 above it, signal, saturation
  const off = N - n;
  const bgAll = new Float64Array(C);
  for (let c = 0; c < C; c++) bgAll[c] = background(SV.column(c), keep, off);
  const bgRule = off >= BG_MIN_OFF ? 'median of the off-tissue squares'
    : '1st percentile of the tissue squares (too little background)';
  stats.background = Object.fromEntries(names.map((nm, c) => [nm, bgAll[c]]));
  stats.backgroundRule = bgRule;
  // everything-bright squares, over the non-nuclear written channels
  const brightCols = written.filter((j) => !NUCLEAR.test(names[j]));
  const bright = new Uint8Array(n);
  if (brightCols.length) {
    const cnt = new Uint16Array(n);
    for (const j of brightCols) {
      const v = SV.column(j, rows);
      const p = percentileSorted(sortedF64(v), BRIGHT_PCT);
      for (let i = 0; i < n; i++) if (v[i] > p) cnt[i]++;
    }
    for (let i = 0; i < n; i++) bright[i] = cnt[i] / brightCols.length > BRIGHT_SHARE ? 1 : 0;
  }
  let notBright = 0;
  for (let i = 0; i < n; i++) notBright += 1 - bright[i];
  const useRef = notBright >= Math.max(50, Math.floor(n / 2));
  const hiAll = new Float64Array(C), snrAll = new Float64Array(C), satAll = new Float64Array(C);
  const top = saturationTop(dtype, channels);
  const satOf = (c) => {
    const r = results[c];
    if (top === 65535) return r.satHi;
    if (top === 4095 && r.loDead) throw new Error(`grid: channel ${names[c]} has pixels above 4095 but dataMax <= 4095`);
    return r.satLo;
  };
  let npxT = 0;
  for (let i = 0; i < n; i++) npxT += npx[rows[i]];
  for (let c = 0; c < C; c++) {
    const v = SV.column(c, rows), d = [];
    for (let i = 0; i < n; i++) if (!useRef || !bright[i]) d.push(Math.max(v[i] - bgAll[c], 0.0));
    hiAll[c] = percentileSorted(sortedF64(d), P_HI);
    snrAll[c] = hiAll[c] / Math.max(bgAll[c], 0.5);
    const sat = satOf(c);
    let t = 0;
    if (sat) for (let i = 0; i < n; i++) t += sat[rows[i]];
    satAll[c] = t / Math.max(npxT, 1.0);
  }

  // ---- 4. duplicates (same name after the name cleanup): keep the stronger
  const groups = new Map();
  for (const j of written) {
    const k = normName(names[j]);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  }
  for (const js of groups.values()) {
    if (js.length < 2) continue;
    let best = js[0];
    for (const j of js.slice(1)) if (snrAll[j] > snrAll[best] || (snrAll[j] === snrAll[best] && -j > -best)) best = j;
    for (const j of js) {
      if (j === best) continue;
      written = written.filter((w) => w !== j);
      dropped.push({ name: names[j], reason: `duplicate of channel ${best + 1} (${names[best]}), which has the stronger signal: not written` });
    }
  }
  nuc = written.filter((j) => NUCLEAR.test(names[j]));

  const nW = written.length, wnames = written.map((j) => names[j]);
  const bg = written.map((j) => bgAll[j]), hi = written.map((j) => hiAll[j]);
  const snr = written.map((j) => snrAll[j]), sat = written.map((j) => satAll[j]);
  const flat = hi.map((h) => h < FLAT_RANGE);
  const embed = [], markerCols = [];
  written.forEach((j, k) => {
    if (flat[k]) {
      dropped.push({ name: names[j], reason: `flat over the tissue (p99.5 - background = ${fmtFixed(hi[k], 2)}): written, not embedded` });
      return;
    }
    markerCols.push(k);
    if (NUCLEAR.test(names[j])) dropped.push({ name: names[j], reason: 'nuclear stain: written (and the tissue mask), not embedded' });
    else embed.push(k);
  });
  log(`[grid] ${nW} channels written, ${embed.length} embedded: ${embed.map((k) => wnames[k]).join(', ')}`);
  for (const dr of dropped) log(`[grid]   left out: ${dr.name} - ${dr.reason}`);

  // ---- 5. QC flags
  const flags = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (bright[i]) flags[i] |= FLAG_BRIGHT;
  for (const j of written) {
    const s = satOf(j);
    if (!s) continue;
    for (let i = 0; i < n; i++) if (s[rows[i]] / npx[rows[i]] > SAT_SQUARE) flags[i] |= FLAG_SAT;
  }
  const qcCh = wnames.map((nm, k) => {
    const status = flat[k] ? 'flat' : (markerCols.includes(k) && !embed.includes(k)) ? 'nuclear'
      : sat[k] > SAT_SHARE ? 'saturated' : snr[k] < WEAK_SNR ? 'weak' : 'ok';
    return { name: nm, inUmap: embed.includes(k), status,
      background: pyFloat(pyRound(bg[k], 3)), p99_5AboveBg: pyFloat(pyRound(hi[k], 3)),
      signalToBackground: pyFloat(pyRound(snr[k], 2)), saturatedPct: pyFloat(pyRound(sat[k] * 100, 3)),
      weak: snr[k] < WEAK_SNR, saturated: sat[k] > SAT_SHARE };
  });
  let nBright = 0, nSat = 0;
  for (let i = 0; i < n; i++) { if (flags[i] & FLAG_BRIGHT) nBright++; if (flags[i] & FLAG_SAT) nSat++; }
  const qc = {
    channels: qcCh,
    dropped: dropped.map((d) => ({ name: d.name, reason: d.reason })),
    squares: n,
    everythingBright: { n: nBright, share: pyFloat(pyRound(nBright / n, 5)),
      rule: `more than ${Math.round(BRIGHT_SHARE * 100)}% of the marker channels (all written but the nuclear stain) above ` +
        `their ${fmtG(BRIGHT_PCT)}th percentile over the tissue (folds, bubbles, bright edges); left out of each channel's p99.5` },
    saturatedSquares: { n: nSat, share: pyFloat(pyRound(nSat / n, 5)),
      rule: `more than ${Math.round(SAT_SQUARE * 100)}% of the square's pixels at the detector's limit in any written channel` },
    seams: seam,
    rules: {
      weak: `(p99.5 - background) / background < ${fmtG(WEAK_SNR)}: kept in the UMAP, flagged`,
      saturated: `more than ${Math.round(SAT_SHARE * 100)}% of the in-tissue pixels at the detector's limit ` +
        '(255 for 8-bit images; 4,095 or 65,535 for 16-bit): kept, flagged',
      background: bgRule, limit: [top],
      p99_5: '99.5th percentile of (v - background) over the tissue squares, leaving out the everything-bright squares',
    },
    note: 'UMAPs, clusters and names are per slide: their colours and positions are not comparable across slides.',
    flagsFile: 'qc_flags.bin', flagBits: { everythingBright: FLAG_BRIGHT, saturated: FLAG_SAT },
  };
  const weak = qcCh.filter((c) => c.weak && c.inUmap).map((c) => c.name);
  log(`[grid] QC: weak ${weak.join(', ') || 'none'}; saturated ${qcCh.filter((c) => c.saturated).map((c) => c.name).join(', ') || 'none'}; ` +
    `everything-bright squares ${fmtInt(nBright)}; squares with saturated pixels ${fmtInt(nSat)}; seams ${seam.flagged ? 'FLAGGED' : 'not flagged'}`);

  // ---- files
  const stepFull = gridUm / pxUm;
  const pos = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) {
    const s = rows[i], iy = Math.floor(s / nx), ix = s - iy * nx;
    pos[2 * i] = (ix + 0.5) * stepFull;
    pos[2 * i + 1] = (iy + 0.5) * stepFull;
  }
  await sink.write(`${dir}/positions.bin`, new Uint8Array(pos.buffer));
  const col = (k) => SV.column(written[k], rows);           // Vt[:, k]
  const genes = [];
  const pw = new PackWriter(sink, dir, { unit: 12, scratch, log });
  const where = new Map();
  const lowAny = embed.length ? new Uint8Array(n) : null;   // any embedded x >= LOW_SIGNAL_X
  const embedSet = new Set(embed);
  for (let k = 0; k < nW; k++) {
    const v = col(k);
    genes.push({ n: wnames[k], t: pyFloat(pyRound(pairwiseSum64(v) / n, 4)) });
    if (embedSet.has(k)) for (let i = 0; i < n; i++) if (xOf(v[i], bg[k], hi[k]) >= LOW_SIGNAL_X) lowAny[i] = 1;
    if (where.has(wnames[k])) continue;
    const xyv = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) { xyv[3 * i] = pos[2 * i]; xyv[3 * i + 1] = pos[2 * i + 1]; xyv[3 * i + 2] = v[i]; }
    where.set(wnames[k], await pw.add(wnames[k], new Uint8Array(xyv.buffer)));
  }
  const pack = await pw.finish();
  await sink.write(`${dir}/genes.json`, utf8(pyDumps(withIndex(genes, where), { compact: true })));
  log(`[grid] ${key}: ${fmtInt(n)} squares, ${nW} channels -> ${dir}` + (pack ? ` (${pack.shards.length} pack shard(s))` : ''));
  await sink.write(`${dir}/qc.json`, utf8(pyDumps(qc, { compact: true })));
  await sink.write(`${dir}/qc_flags.bin`, flags);
  const mat = embed.length
    ? await writeMatChunks(sink, dir, pos, n, embed.length, (j) => col(embed[j]), embed.map((k) => wnames[k]),
      embed.map((k) => bg[k]), embed.map((k) => hi[k]), pxUm, { log })
    : null;

  let lowSignal = n;
  if (embed.length) { lowSignal = 0; for (let i = 0; i < n; i++) lowSignal += 1 - lowAny[i]; }
  const tissueSmoothUm = size > 1 ? pyFloat(size * gridUm) : 0;
  const entry = {
    key, label: `${fmtG(gridUm)} µm squares · marker means`, kind: 'protein',
    binSizeUm: pyFloat(gridUm), nBins: n, nGenes: nW, micronsPerPixel: pyFloat(pxUm),
    spotDiameterPx: pyFloat(stepFull), imageScale: 1, channels: embed.map((k) => wnames[k]),
    geneSummary: 'mean intensity per square (8-bit units, full-resolution pixels)',
    grid: { level: 0, levelPixelUm: pyFloat(pxUm), nx, ny, tissueBy: by, tissueThreshold: pyFloat(pyRound(thr, 3)),
      tissueRule: rule, tissueSmoothUm, tissueSmoothSquares: size, holesFilled: nFilled, squares: nx * ny },
    normalize: NORMALIZE,
    qc: { file: 'qc.json', flags: 'qc_flags.bin', everythingBright: nBright, saturatedSquares: nSat,
      lowSignalSquares: lowSignal, lowSignalRule: `no embedded marker at x >= ${fmtG(LOW_SIGNAL_X)}`,
      weak, saturated: qcCh.filter((c) => c.saturated).map((c) => c.name),
      seamsFlagged: !!seam.flagged, seamsCorrected: [] },
    dropped,
  };
  if (mat) entry.mat = mat;
  if (pack) entry.genePack = pack;

  // ---- embedding (analysis hook): sectionumap.write_feature_umap + celltypes.write_celltypes_protein
  if (args.umap) {
    const rawE = embed.map((k) => col(k));
    const feats = embed.length >= CLR_MIN_CHANNELS ? clrFeatures(rawE, n, embed.map((k) => bg[k]), embed.map((k) => hi[k])) : null;
    const keepRows = [];
    if (embed.length) for (let i = 0; i < n; i++) if (lowAny[i]) keepRows.push(i);
    log(`[grid] ${fmtInt(n - keepRows.length)} of ${fmtInt(n)} squares low signal (no embedded marker at x >= ${fmtG(LOW_SIGNAL_X)}): not embedded or clustered`);
    const kb = new BigInt64Array(keepRows.length);
    keepRows.forEach((r, i) => { kb[i] = BigInt(r); });
    const input = (await sha256Hex([feats ? bytesOf(feats) : new Uint8Array(0), bytesOf(kb)])).slice(0, 16);
    // x: n x nW (float64 when it fits comfortably, else float32)
    const X = n * nW <= 40e6 ? new Float64Array(n * nW) : new Float32Array(n * nW);
    for (let k = 0; k < nW; k++) {
      const v = embedSet.has(k) ? rawE[embed.indexOf(k)] : col(k);
      for (let i = 0; i < n; i++) X[i * nW + k] = xOf(v[i], bg[k], hi[k]);
    }
    const grid = {
      key, xp: X, n, nCh: nW, names: wnames, embedCols: embed, markerCols: embed, features: feats, keep: keepRows,
      usable: flat.map((f) => !f), flags, sample: args.umapSample,
      extraParams: {
        gridUm: pyFloat(gridUm), tissueRule: rule, tissueSmoothUm, normalize: NORMALIZE, cofactor: pyFloat(COFACTOR),
        embedFeatures: feats ? `centred log-ratio of max(v - bg, 0) / hi + ${fmtG(CLR_EPS)}` : `x (fewer than ${CLR_MIN_CHANNELS} channels)`,
        lowSignal: `no embedded marker at x >= ${fmtG(LOW_SIGNAL_X)}: not embedded`,
        input,
      },
    };
    const u = await args.umap(sink, grid, { markers: args.celltypes === false ? null : (args.markers || null), log });
    if (u) entry.umap = u;
  }
  log(`[grid] ${key} done`);
  return { entry, stats };
}

/** The entry as SODA's json.dumps(entry, indent=1) (for tests). */
export const entryJson = (entry) => pyDumps(entry, { indent: 1 });
