// Whole-section UMAP + Leiden clusters: SODA's sectionumap.py (AGPL-3.0, like this project) in the browser.
//
//   expr/<key>/umap/index.json            {nBins, nEmbedded, minUmi, minHvgDetected | modality, [fitOn], bounds,
//                                          params, versions, clusterings: [{resolution, name, source, file, n, sizes,
//                                          markers}], default}
//   expr/<key>/umap/coords.bin            float32 x,y per positions.bin row; NaN,NaN = not embedded
//   expr/<key>/umap/clusters_r<res>.bin   uint16 per positions.bin row; 0xFFFF = not embedded
//
// Exact like SODA: the bins (>= 10 UMI, >= 3 variable genes detected), the 2000 variable genes, log1p CP10k,
// z-score (ddof 1, clip 10), the 30-component PCA (to ~1e-6), the input hash in params, Leiden's
// relabelling, markers and every file format. Same method, not the same numbers (DECISIONS 2026-11-30):
// the UMAP is umap-js's fit (SODA's viewer umapfit.js) started from PC1/PC2 instead of umap-learn, and
// Leiden is SODA's leiden.js on that UMAP's fuzzy graph instead of igraph + leidenalg. Protein layers above
// 200,000 rows are fitted on numpy's very sample (PCG64, bit for bit) and every other row is placed by its
// 15 nearest sampled rows in PCA space (weighted mean of their UMAP places, umap-js transform's start; SODA
// runs umap-learn's transform, which starts there and then optimises) and takes their majority cluster
// (SODA's exact rule).

import { fr, pyRound, sha256Hex, i64le, bytesOf, now } from "./numeric.js";
import { mulberry32, gauss, numpyChoiceSorted } from "./random.js";
import { layerBasics, selectHvg, detectedCount, binMajorLogNorm, MIN_UMI } from "./hvg.js";
import { sparsePca, denseToSparse, CLIP } from "./pca.js";
import { init as umapInit } from "./umapfit.js";
import { leiden } from "./leiden.js";
import { rnaMarkers, proteinMarkers, MIN_PCT, N_MARKERS } from "./markers.js";
import { nearestInSample, placeWeights } from "./place.js";

export const N_HVG = 2000, N_PCS = 30, N_NEIGHBORS = 15, MIN_DIST = 0.3, INIT = "pca", SEED = 42;
export const RESOLUTIONS = [0.3, 0.6, 1.0], DEFAULT_RES = 1, NO_CLUSTER = 0xffff;
export const MIN_HVG_DETECTED = 3, LEIDEN_ITERS = 2;
export const N_PCS_PROTEIN = 15, UMAP_SAMPLE = 200000, SAMPLE_K = 15;
// umap-learn's find_ab_params(spread 1.0, min_dist 0.3) (scipy curve_fit), what SODA's export used
export const UMAP_A = 0.9921756196055869, UMAP_B = 1.1122533842844498;
// Space Ranger barcodes (hvgchunks._BARCODE): none may be written
export const BARCODE_RE = /s_\d{3}um_\d{5}_\d{5}|[ACGT]{16}-1/;
export const VERSIONS = { "umap-js": "1.4.0 (SODA umapfit.js @ 6390b77)", "leiden.js": "SODA @ 6390b77", engine: "browser-tiler analysis 1" };

export function params() {
  return { nHvg: N_HVG, nPcs: N_PCS, nNeighbors: N_NEIGHBORS, minDist: MIN_DIST, init: INIT, seed: SEED,
    normalize: "log1p CP10k", scale: `clip ${CLIP}`,
    cluster: `leiden RBConfiguration on umap fuzzy graph, ${LEIDEN_ITERS} iterations`,
    markers: `log2 fold change of mean expression vs rest, pct >= ${MIN_PCT}, lfc > 0` };
}

export function proteinParams(channels, extra, fit = "all rows") {
  return { nPcs: `min(${N_PCS_PROTEIN}, channels - 1)`, nNeighbors: N_NEIGHBORS, minDist: MIN_DIST, init: INIT, seed: SEED,
    normalize: "per channel asinh(max(v - bg, 0) / hi / 0.2) / asinh(5); bg = off-tissue median, hi = p99.5 of v - bg " +
      "over the tissue squares (protgrid.normalise_bg_asinh)",
    fit, scale: `z-score per channel, clip ${CLIP}`,
    cluster: `leiden RBConfiguration on umap fuzzy graph, ${LEIDEN_ITERS} iterations`,
    markers: `difference of the mean z-scored x' (cluster - rest, population sd), top ${N_MARKERS} with lfc > 0; pct = ` +
      "share of the cluster's squares whose x' is above that channel's median over all squares",
    channels: [...channels], ...(extra || {}) };
}

const checkAbort = (signal) => { if (signal && signal.aborted) throw signal.reason || new Error("aborted"); };
// With a signal: hand the thread back first (a macrotask), so a worker's "abort" message can be delivered
// while the step runs; then check it.
const pause = async (signal) => { if (signal) { await new Promise((r) => setTimeout(r, 0)); checkAbort(signal); } };

// umap-learn's epoch count (SODA's export): 500 up to 10,000 rows, else 200
export const learnEpochs = (n) => (n <= 10000 ? 500 : 200);

// UMAP of pcs (Float32Array n*D) with umap-js's fit, started from PC1 / PC2 (each axis min-max scaled to
// [0, 10] plus 1e-4 Gaussian jitter, as lasso_worker.js / umap-learn's init="pca"). Returns the fit
// (fit.embedding Float64Array 2n, fit.graph, fit.knn).
export async function fitUmap(pcs, n, D, ctx = {}) {
  const X = Float64Array.from(pcs), rand = mulberry32(SEED), T = {};
  const nEpochs = ctx.nEpochs || learnEpochs(n);
  const fit = umapInit(X, n, D, { nNeighbors: Math.max(2, Math.min(N_NEIGHBORS, n - 1)), random: rand,
    a: UMAP_A, b: UMAP_B, nEpochs, timing: T });
  const E = fit.embedding;
  for (let a = 0; a < 2; a++) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) { const v = D > a ? pcs[i * D + a] : 0; if (v < lo) lo = v; if (v > hi) hi = v; }
    const s = hi > lo ? 10 / (hi - lo) : 0;
    for (let i = 0; i < n; i++) E[2 * i + a] = ((D > a ? pcs[i * D + a] : 0) - lo) * s + 1e-4 * gauss(rand);
  }
  const t = now();
  for (let e = 0; e < fit.nEpochs; e++) {
    fit.step(e);
    if ((e & 7) === 0) { await pause(ctx.signal); ctx.onEpoch && ctx.onEpoch(e / fit.nEpochs); }
  }
  T.layout = now() - t;
  fit.timing = T;
  return fit;
}

// The fuzzy graph as a symmetric CSR for leiden.js (lasso_worker.js fuzzyGraphCSR), with umap-learn's pruning
// of the weak edges (weight < max / n_epochs), which SODA's export applies to reducer.graph_ before Leiden.
export function fuzzyGraphCSR(G, N, cut = 0) {
  const R = G.rows, C = G.cols, V = G.vals, m = G.nnz, deg = new Float64Array(N + 1);
  const keep = (v, r, c) => v > 0 && v >= cut && r !== c;
  for (let e = 0; e < m; e++) if (keep(V[e], R[e], C[e])) { deg[R[e] + 1]++; deg[C[e] + 1]++; }
  for (let i = 0; i < N; i++) deg[i + 1] += deg[i];
  const fill = deg.slice(0, N), col = new Uint32Array(deg[N]), val = new Float64Array(deg[N]);
  for (let e = 0; e < m; e++) {
    const v = V[e], r = R[e], c = C[e];
    if (!keep(v, r, c)) continue;
    col[fill[r]] = c; val[fill[r]++] = v / 2;
    col[fill[c]] = r; val[fill[c]++] = v / 2;
  }
  const indptr = new Uint32Array(N + 1), at = new Float64Array(N).fill(-1);
  const indices = new Uint32Array(deg[N]), weights = new Float64Array(deg[N]);
  let n = 0;
  for (let i = 0; i < N; i++) {
    const start = n;
    for (let p = deg[i]; p < deg[i + 1]; p++) {
      const j = col[p];
      if (at[j] >= start) weights[at[j]] += val[p];
      else { at[j] = n; indices[n] = j; weights[n++] = val[p]; }
    }
    indptr[i + 1] = n;
  }
  return { indptr, indices: indices.slice(0, n), weights: weights.slice(0, n) };
}

// sectionumap._renumber: 0 = largest, ties by the old id
export function renumber(lab) {
  let k = 0;
  for (let i = 0; i < lab.length; i++) if (lab[i] + 1 > k) k = lab[i] + 1;
  const sizes = new Float64Array(k);
  for (let i = 0; i < lab.length; i++) sizes[lab[i]]++;
  const order = Array.from({ length: k }, (_, c) => c).sort((a, b) => sizes[b] - sizes[a] || a - b);
  const remap = new Int32Array(k);
  order.forEach((c, i) => (remap[c] = i));
  const out = new Int32Array(lab.length);
  for (let i = 0; i < lab.length; i++) out[i] = remap[lab[i]];
  return out;
}

// sectionumap._majority: the most common label among each row's neighbours (lowest label on ties)
function majority(labS, nbIdx, nQ, k) {
  let K = 0;
  for (let i = 0; i < labS.length; i++) if (labS[i] + 1 > K) K = labS[i] + 1;
  const votes = new Int32Array(K), out = new Int32Array(nQ);
  for (let q = 0; q < nQ; q++) {
    votes.fill(0);
    for (let j = 0; j < k; j++) { const s = nbIdx[q * k + j]; if (s >= 0) votes[labS[s]]++; }
    let best = 0;
    for (let c = 1; c < K; c++) if (votes[c] > votes[best]) best = c;
    out[q] = best;
  }
  return out;
}

const resName = (r) => String(r);                       // f"{res:g}" for 0.3 / 0.6 / 1.0
const resFile = (r) => `clusters_r${r.toFixed(1)}.bin`;

// embed_and_cluster: UMAP of pcs (n x D) + Leiden at every resolution. markersOf(lab Int32Array, k).
// sample: sorted Uint32Array of rows to fit on (null = all). Returns { emb: Float32Array 2n, clusterings, labels }.
export async function embedAndCluster(pcs, n, D, markersOf, ctx = {}, sample = null) {
  const log = ctx.log || (() => {}), prog = ctx.onProgress || (() => {}), t0 = now(), T = ctx.timings || {};
  const emb = new Float32Array(2 * n);
  let fit, rest = null, nb = null, nFit = n;
  prog({ step: "UMAP neighbours", frac: 0 });
  if (!sample) {
    fit = await fitUmap(pcs, n, D, { ...ctx, onEpoch: (f) => prog({ step: "UMAP", frac: f }) });
    for (let i = 0; i < 2 * n; i++) emb[i] = fit.embedding[i];
    log(`[umap] ${ctx.key}: UMAP  ${((now() - t0) / 1000).toFixed(0)}s`);
  } else {
    nFit = sample.length;
    const Y = new Float32Array(nFit * D);
    for (let j = 0; j < nFit; j++) Y.set(pcs.subarray(sample[j] * D, sample[j] * D + D), j * D);
    fit = await fitUmap(Y, nFit, D, { ...ctx, onEpoch: (f) => prog({ step: "UMAP", frac: f }) });
    const isS = new Uint8Array(n);
    for (const i of sample) isS[i] = 1;
    rest = [];
    for (let i = 0; i < n; i++) if (!isS[i]) rest.push(i);
    const nQ = rest.length, Q = new Float64Array(nQ * D), Y64 = Float64Array.from(Y);
    rest.forEach((i, q) => { for (let d = 0; d < D; d++) Q[q * D + d] = pcs[i * D + d]; });
    prog({ step: "Placing the other rows", frac: 0 });
    nb = nearestInSample(Y64, nFit, Q, nQ, D, fit.knn.idx, fit.knn.k, SAMPLE_K, mulberry32((SEED ^ 0x2545f491) >>> 0));
    const w = placeWeights(nb, nQ, SAMPLE_K), E = fit.embedding;
    for (let j = 0; j < nFit; j++) { emb[2 * sample[j]] = E[2 * j]; emb[2 * sample[j] + 1] = E[2 * j + 1]; }
    rest.forEach((i, q) => {
      let x = 0, y = 0;
      for (let j = 0; j < SAMPLE_K; j++) {
        const s = nb.idx[q * SAMPLE_K + j], ww = w[q * SAMPLE_K + j];
        if (s >= 0) { x += ww * E[2 * s]; y += ww * E[2 * s + 1]; }
      }
      emb[2 * i] = x; emb[2 * i + 1] = y;
    });
    log(`[umap] ${ctx.key}: UMAP fitted on ${nFit} of ${n} rows, ${nQ} placed by their ${SAMPLE_K} nearest sampled rows`);
  }
  T.knn = fit.timing.knn; T.graph = fit.timing.graph; T.layout = fit.timing.layout;
  await pause(ctx.signal);
  let t = now();
  let gmax = 0;
  for (let e = 0; e < fit.graph.nnz; e++) if (fit.graph.vals[e] > gmax) gmax = fit.graph.vals[e];
  const csr = fuzzyGraphCSR(fit.graph, nFit, gmax / learnEpochs(nFit));
  const clusterings = [], labels = [];
  T.leiden = 0; T.markers = 0;
  for (const [ri, res] of RESOLUTIONS.entries()) {
    prog({ step: `Leiden ${res}`, frac: ri / RESOLUTIONS.length });
    t = now();
    const l16 = leiden(nFit, csr.indptr, csr.indices, csr.weights, { resolution: res, seed: SEED, maxIter: LEIDEN_ITERS });
    let lab = Int32Array.from(l16);
    if (sample) {
      const full = new Int32Array(n);
      sample.forEach((i, j) => (full[i] = lab[j]));
      const maj = majority(lab, nb.idx, rest.length, SAMPLE_K);
      rest.forEach((i, q) => (full[i] = maj[q]));
      lab = renumber(full);
    }
    T.leiden += now() - t;
    await pause(ctx.signal);
    let k = 0;
    for (let i = 0; i < n; i++) if (lab[i] + 1 > k) k = lab[i] + 1;
    const sizes = new Array(k).fill(0);
    for (let i = 0; i < n; i++) sizes[lab[i]]++;
    t = now();
    const markers = await markersOf(lab, k);
    T.markers += now() - t;
    clusterings.push({ resolution: res, name: `Leiden ${resName(res)}`, source: "soda", file: resFile(res), n: k, sizes, markers });
    labels.push(lab);
    log(`[umap] ${ctx.key}: leiden r=${resName(res)} -> ${k} clusters`);
  }
  return { emb, clusterings, labels };
}

export function checkNoBarcode(txt, what) {
  if (BARCODE_RE.test(txt)) throw new Error(`[umap] REFUSING to write ${what}: it contains a barcode`);
}

// sectionumap._entry: the manifest's view of an index.json
export function manifestEntry(index) {
  const out = { nEmbedded: index.nEmbedded, clusterings: index.clusterings.map((c) => {
    const e = {};
    for (const k of ["id", "resolution", "name", "source"]) if (c[k] != null) e[k] = c[k];
    e.n = c.n;
    return e;
  }), default: index.default };
  if ((index.embedding || {}).source === "user") out.embedding = "user";
  return out;
}

// write_umap_files: coords.bin, clusters_r*.bin, then index.json (last: its presence means complete).
// emb: Float32Array 2n (row order of `rows`), labels: Int32Array per embedded row.
// Returns { index, entry, coords: Float32Array 2*nRows, rowLabels: [Uint16Array nRows] }.
export async function writeUmapFiles(sink, dir, head, prm, emb, clusterings, labels, nRows, rows, ctx = {}) {
  const n = rows.length;
  let fin = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const lab = labels.map((l) => Int32Array.from(l));
  for (let i = 0; i < n; i++) {
    const x = emb[2 * i], y = emb[2 * i + 1];
    if (Number.isFinite(x) && Number.isFinite(y)) {
      fin++;
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
    } else { emb[2 * i] = NaN; emb[2 * i + 1] = NaN; for (const l of lab) l[i] = -1; }
  }
  if (!fin) throw new Error(`[umap] ${ctx.key}: no row has a place in the UMAP`);
  if (fin < n) head = { ...head, nEmbedded: fin };
  const index = { ...head, bounds: [x0, y0, x1, y1].map((v) => pyRound(v, 4)), params: prm, versions: { ...VERSIONS },
    clusterings, default: DEFAULT_RES };
  const txt = JSON.stringify(index);
  checkNoBarcode(txt, "index.json");
  const coords = new Float32Array(2 * nRows).fill(NaN);
  for (let i = 0; i < n; i++) { coords[2 * rows[i]] = emb[2 * i]; coords[2 * rows[i] + 1] = emb[2 * i + 1]; }
  await sink.write(`${dir}coords.bin`, bytesOf(coords));
  const rowLabels = [];
  for (let c = 0; c < clusterings.length; c++) {
    const cl = new Uint16Array(nRows).fill(NO_CLUSTER);
    for (let i = 0; i < n; i++) cl[rows[i]] = lab[c][i] >= 0 ? lab[c][i] : NO_CLUSTER;
    rowLabels.push(cl);
    await sink.write(`${dir}${clusterings[c].file}`, bytesOf(cl));
  }
  await sink.write(`${dir}index.json`, new TextEncoder().encode(txt));
  return { index, entry: manifestEntry(index), coords, rowLabels };
}

// write_section_umap for one RNA layer. dir: "expr/<key>/umap/". Returns null when skipped, else
// { index, entry, coords, rowLabels, state: { bins, embRows, lib, nRows, basics } } (state feeds
// celltypes / userclusters in the same session).
export async function writeSectionUmap(layer, sink, opts = {}) {
  const key = layer.key, log = opts.log || (() => {}), T = opts.timings || {};
  const dir = opts.dir || `expr/${key}/umap/`;
  let t = now();
  const basics = opts.basics || await layerBasics(layer);
  const { onImage, rowOf, nRows, lib } = basics;
  const B = layer.nBins, ok = new Uint8Array(B);
  let nOk = 0;
  for (let b = 0; b < B; b++) if (onImage[b] && lib[b] >= MIN_UMI) { ok[b] = 1; nOk++; }
  if (nOk < 50) { log(`[umap] ${key}: only ${nOk} bins with >= ${MIN_UMI} UMI, skipped`); return null; }
  const cols = opts.hvgCols || await selectHvg(layer, lib, ok, N_HVG);
  const det = await detectedCount(layer, cols);
  let nFew = 0;
  for (let b = 0; b < B; b++) if (ok[b] && det[b] < MIN_HVG_DETECTED) { ok[b] = 0; nFew++; }
  const binsArr = [];
  for (let b = 0; b < B; b++) if (ok[b]) binsArr.push(b);
  const bins = Uint32Array.from(binsArr), n = bins.length;
  T.hvg = now() - t;
  const libB = new Float32Array(n), detB = new Array(n);
  for (let i = 0; i < n; i++) { libB[i] = lib[bins[i]]; detB[i] = det[bins[i]]; }
  const hash = (await sha256Hex([i64le(bins), bytesOf(libB), i64le(cols), i64le(detB)])).slice(0, 16);
  const prm = { ...params(), minHvgDetected: MIN_HVG_DETECTED, input: hash };
  log(`[umap] ${key}: ${n} bins >= ${MIN_UMI} UMI, ${cols.length} HVGs` +
    (nFew ? `, ${nFew} bins with < ${MIN_HVG_DETECTED} of them detected left out` : ""));
  await pause(opts.signal);
  opts.onProgress && opts.onProgress({ step: "PCA", frac: 0 });
  t = now();
  const X = await binMajorLogNorm(layer, lib, bins, cols);
  const pca = sparsePca(X, N_PCS);
  T.pca = now() - t;
  log(`[umap] ${key}: PCA ${pca.k}`);
  await pause(opts.signal);
  const markersOf = (lab, k) => rnaMarkers(layer, lib, bins, lab, k);
  const { emb, clusterings, labels } = await embedAndCluster(pca.scores, n, pca.k, markersOf,
    { key, log, onProgress: opts.onProgress, signal: opts.signal, timings: T });
  const embRows = new Int32Array(n);
  for (let i = 0; i < n; i++) embRows[i] = rowOf[bins[i]];
  const res = await writeUmapFiles(sink, dir, { nBins: nRows, nEmbedded: n, minUmi: MIN_UMI, minHvgDetected: MIN_HVG_DETECTED },
    prm, emb, clusterings, labels, nRows, embRows, { key });
  res.state = { bins, embRows, lib, nRows, basics, hvgCols: cols, pcs: pca.scores, nPcs: pca.k };
  return res;
}

// sectionumap.sample_rows: sorted seeded rows to fit on, or null for all
export function sampleRows(n, size) {
  size = size == null ? UMAP_SAMPLE : Math.trunc(size);
  if (size <= 0 || n <= size) return null;
  return numpyChoiceSorted(SEED, n, size);
}

// write_feature_umap for a dense (protein) layer. xp: Float32Array|Float64Array n*nCh (row-major, every
// positions.bin row, normalised x), names: channel names, embedCols / markerCols: channel indices.
// opts: { key, dir, features (Float64Array n*E for the embedded channels, e.g. protgrid CLR), keep (row
// indices), sample (null = UMAP_SAMPLE, 0 = all), extraParams, log, onProgress, signal }.
export async function writeFeatureUmap(sink, xp, n, nCh, names, embedCols, markerCols, opts = {}) {
  const key = opts.key || "", log = opts.log || (() => {}), dir = opts.dir || `expr/${key}/umap/`;
  embedCols = embedCols.map(Number);
  let keep = opts.keep;
  if (!keep) {
    const k = [];
    for (let i = 0; i < n; i++) if (embedCols.some((c) => xp[i * nCh + c] > 0)) k.push(i);
    keep = k;
  }
  keep = Uint32Array.from(keep);
  const ne = keep.length;
  const rowsFit = sampleRows(ne, opts.sample);
  const fit = rowsFit == null ? "all rows" :
    // SODA says "placed with umap transform"; here the rest go to umap transform's starting point (the
    // weighted mean of their nearest sampled rows' positions) without its refinement epochs, so the text says that
    `UMAP fitted on ${rowsFit.length} rows (seeded random sample), the rest placed at the weighted mean of ` +
    `their ${SAMPLE_K} nearest sampled rows (PCA space; umap transform's starting point); ` +
    `Leiden on the sample's graph, the rest take the most common cluster of their ${SAMPLE_K} nearest ` +
    "sampled rows (PCA space); clusters renumbered by size over all rows";
  const prm = proteinParams(embedCols.map((c) => names[c]), opts.extraParams, fit);
  if (!("lowSignal" in prm)) prm.lowSignal = "at background in every embedded channel: not embedded";
  if (ne < 50 || embedCols.length < 3) {
    log(`[umap] ${key}: ${ne} rows x ${embedCols.length} channels - too few to embed (3 channels or more), skipped`);
    return null;
  }
  const nPcs = Math.min(N_PCS_PROTEIN, embedCols.length - 1), E = embedCols.length;
  const fk = new Float64Array(ne * E);
  for (let q = 0; q < ne; q++) {
    const i = keep[q];
    for (let j = 0; j < E; j++) fk[q * E + j] = opts.features ? opts.features[i * E + j] : xp[i * nCh + embedCols[j]];
  }
  const pca = sparsePca(denseToSparse(fk, ne, E), nPcs);
  const xk = new Float64Array(ne * nCh);
  for (let q = 0; q < ne; q++) for (let j = 0; j < nCh; j++) xk[q * nCh + j] = xp[keep[q] * nCh + j];
  const markersOf = (lab, k) => proteinMarkers(xk, ne, nCh, lab, k, names, markerCols);
  const { emb, clusterings, labels } = await embedAndCluster(pca.scores, ne, pca.k, markersOf,
    { key, log, onProgress: opts.onProgress, signal: opts.signal, timings: opts.timings }, rowsFit);
  const head = { nBins: n, nEmbedded: ne, modality: "protein" };
  if (rowsFit) head.fitOn = rowsFit.length;
  const res = await writeUmapFiles(sink, dir, head, prm, emb, clusterings, labels, n, keep, { key });
  res.state = { keep, nRows: n, pcs: pca.scores, nPcs: pca.k, rowsFit };
  return res;
}
