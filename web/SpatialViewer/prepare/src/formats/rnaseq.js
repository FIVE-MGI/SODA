// Single-cell / single-nucleus RNA-seq -> the viewer's static "rnaseq" tree, as reference/soda-main/rnaseq.py
// (prepare.py rnaseq). No image, no cache: everything is written straight to the sink.
//
//   const r = await exportRnaseq({ input, sink, id, label, embedding = 'X_umap', streaming = 'auto',
//                                  scratch, budgetBytes, hooks, log })
//   input = { h5ad: ByteSource (with readSync: open it in a worker) }
//         | { tree /* src/input Tree */, mex: '<folder in the tree>', umap: '<csv path>', obs: ['<csv path>', ...] }
//   r = { manifest, dir }  (files: manifest.json, umap.bin, obs/NN.bin, genes.json, genepack/<hash>-<i>.pack)
//
// Two reference code paths, mirrored separately because their numbers differ:
//   - read_h5ad / read_10x + export_rnaseq (every .h5ad up to 2e9 bytes, every MEX):
//       counts test on the first 200,000 stored values (all integral) and the max of all values (> 20);
//       counts -> fround(fround(1e4 / rowsum_f32) * x), exact zeros dropped (scipy csr_matmat), log1p;
//       every gene with >= 1 non-zero is listed.
//   - export_h5ad_streaming (.h5ad over 2e9 bytes; prepare.py:448): raw/X if present, CSR only,
//       var[_index] names, numeric obs only for QC columns, uns/<col>_colors kept, counts test on the first
//       2,000,000 stored values, row sums by np.add.reduceat in the stored dtype (or obs total_counts with
//       raw/X), stored zeros kept, genes in fewer than 3 cells dropped.
// Both build the gene-major matrix with the expression core's CSR builder (src/expr/csr.js): in memory up to
// budgetBytes, else per-gene-range buckets in the scratch store (OPFS), so a 10^9-entry .h5ad needs ~ the
// budget in RAM plus 8 B/entry of scratch.
//
// Not ported (docs/DECISIONS.md): deid.* (sample-ID replacement of labels, column names and values). With
// deid as the identity the output is byte-identical to the reference except the float32 log1p (see
// log1pF32 in src/expr/num.js: numpy uses the C library's log1pf; this uses the correctly rounded value).
//
// Hooks: hooks.embedding({ nCells, genes, rows }) -> Float32Array(2n) | null, called only when the input
// has no embedding (rnaseq.py stops with an error there; src/analysis could compute a UMAP instead).

import { openH5, openMex } from '../input/index.js';
import { createCsrBuilder } from '../expr/csr.js';
import { PackWriter, withIndex } from '../expr/genepack.js';
import { pyDumps, pyFloat, floatRepr, utf8 } from '../expr/pyjson.js';
import { F, log1pF32, pyRound, cmpCodepoint, reduceatSegF32, Grow } from '../expr/num.js';

export const MAX_CATEGORIES = 200;
export const STREAM_BYTES = 2e9;
export const QC_COLUMNS = new Set(['n_genes', 'n_genes_by_counts', 'total_counts', 'pct_counts_mt', 'doublet_score']);
const BLOCK = 1 << 22;

export class RnaseqError extends Error {}

// ---------------------------------------------------------------------------------------------------------
// small numerics
/** int64 -> Float64Array from the 32-bit words (exact below 2^53; 5x faster than BigInt -> Number). */
function toNumbers(a) {
  if (!(a instanceof BigInt64Array || a instanceof BigUint64Array)) return a;
  const w = new Int32Array(a.buffer, a.byteOffset, a.length * 2);
  const out = new Float64Array(a.length);
  if (a instanceof BigInt64Array) for (let i = 0; i < a.length; i++) out[i] = w[2 * i + 1] * 4294967296 + (w[2 * i] >>> 0);
  else for (let i = 0; i < a.length; i++) out[i] = (w[2 * i + 1] >>> 0) * 4294967296 + (w[2 * i] >>> 0);
  return out;
}
/** np.percentile(float32 array, q) (linear): lerp in float32 with a float64 gamma, as numpy 2's _lerp. */
export function percentileF32(sorted, q) {
  const n = sorted.length;
  const virt = (n - 1) * (q / 100);
  if (virt >= n - 1) return sorted[n - 1];
  if (virt < 0) return sorted[0];
  const prev = Math.floor(virt);
  const g = virt - prev;
  const a = sorted[prev], b = sorted[prev + 1];
  const d = F(b - a);
  return g >= 0.5 ? F(b - F(d * F(1 - g))) : F(a + F(d * F(g)));
}
function pairwiseSumF64(a, s, n) {
  if (n < 8) { let r = -0; for (let i = 0; i < n; i++) r += a[s + i]; return r; }
  if (n <= 128) {
    const r = new Float64Array(8);
    for (let j = 0; j < 8; j++) r[j] = a[s + j];
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j] += a[s + i + j];
    let res = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
    for (; i < n; i++) res += a[s + i];
    return res;
  }
  let n2 = Math.floor(n / 2); n2 -= n2 % 8;
  return pairwiseSumF64(a, s, n2) + pairwiseSumF64(a, s + n2, n - n2);
}
/** np.add.reduceat over one segment in the array's own dtype (float32 / float64 / integers). */
function reduceatSeg(a, s, e) {
  if (a instanceof Float32Array) return reduceatSegF32(a, s, e);
  if (a instanceof Float64Array && !a._int) return a[s] + pairwiseSumF64(a, s + 1, e - s - 1);
  let t = 0; for (let i = s; i < e; i++) t += a[i]; return t;
}
/** Python str() of a numpy scalar read from HDF5. */
function pyStr(v, floaty) {
  if (typeof v === 'string') return v;
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (floaty) return floatRepr(v);
  return String(v);
}
/** str(int(x)) of a finite float. */
const intStr = (x) => (Math.abs(x) < 2 ** 53 ? String(Math.trunc(x) || 0) : BigInt(x).toString());
/** rnaseq._safe_max: largest finite value, round(.., 3); 0.0 when none. */
function safeMax(vals, a = 0, b = vals.length) {
  let m = -Infinity;
  for (let i = a; i < b; i++) { const v = vals[i]; if (v > m && v !== Infinity) m = v; }
  return pyFloat(m === -Infinity ? 0 : pyRound(m, 3));
}

// ---------------------------------------------------------------------------------------------------------
// obs columns (rnaseq.write_obs, deid as the identity)
const DIGITS = /^-?[0-9]+$/;
function catKey(c) { const s = c.replace(/^-+/, ''); return /^[0-9]+$/.test(s) && DIGITS.test(c) ? BigInt(c) : null; }
function sortCats(cats) {
  return cats.slice().sort((a, b) => {
    const ka = catKey(a), kb = catKey(b);
    if ((ka === null) !== (kb === null)) return ka === null ? 1 : -1;
    if (ka !== null && ka !== kb) return ka < kb ? -1 : 1;
    return cmpCodepoint(a, b);
  });
}

/**
 * One color-by column. col = { name, str?: string[] } | { name, num: Float64Array|typed, kind: 'f'|'i'|'u' }
 * (bools come as str 'True'/'False'). Returns the obs/ entry or null (column left out).
 */
async function writeObsColumn(sink, i, col, colors, n) {
  const fn = `${String(i).padStart(2, '0')}.bin`;
  let strs = col.str;
  if (!strs) {
    const vals = new Float32Array(col.num.length);
    for (let k = 0; k < vals.length; k++) vals[k] = Number(col.num[k]);
    const uniq = new Set();
    let integral = true;
    for (const v of vals) if (v === v) { uniq.add(v); if (uniq.size > 30) break; }
    if (uniq.size <= 30) for (const v of uniq) if (!Number.isFinite(v) || v % 1 !== 0) { integral = false; break; }
    if (uniq.size <= 30 && integral) {
      strs = Array.from(vals, (x) => (x === x ? intStr(x) : 'NA'));
    } else {
      await sink.write(`obs/${fn}`, new Uint8Array(vals.buffer));
      const fin = vals.filter((v) => Number.isFinite(v)).sort();
      return { name: col.name, type: 'numeric', file: fn,
        min: pyFloat(fin.length ? percentileF32(fin, 1) : 0.0), max: pyFloat(fin.length ? percentileF32(fin, 99) : 1.0) };
    }
  }
  // np.unique(..., return_inverse=True) on Python strings: code point order
  const ids = new Map();
  for (const s of strs) if (!ids.has(s)) { ids.set(s, 0); if (ids.size > MAX_CATEGORIES) return null; }
  const raw = [...ids.keys()].sort(cmpCodepoint);
  if (raw.length > MAX_CATEGORIES || raw.length < 2) return null;
  const cats = sortCats(raw);
  cats.forEach((c, k) => ids.set(c, k));
  const codes = new Uint16Array(n);
  const counts = new Array(cats.length).fill(0);
  for (let k = 0; k < n; k++) { const c = ids.get(strs[k]); codes[k] = c; counts[c]++; }
  await sink.write(`obs/${fn}`, new Uint8Array(codes.buffer));
  const meta = { name: col.name, type: 'category', file: fn, categories: cats, counts };
  const pal = colors && colors.get(col.name);
  if (pal) {
    const list = cats.map((c) => pal.get(c));
    if (list.every((p) => p)) meta.colors = list;
  }
  return meta;
}

async function writeObs(sink, columns, colors, n, log) {
  const out = [];
  for (let i = 0; i < columns.length; i++) {
    const m = await writeObsColumn(sink, i, columns[i], colors, n);
    if (m) out.push(m);
  }
  log(`[rnaseq] ${out.length} color-by column(s): [${out.map((o) => `'${o.name}'`).join(', ')}]`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// h5ad readers
const decodeStr = (v) => (typeof v === 'string' ? v : v instanceof Uint8Array ? new TextDecoder().decode(v) : v == null ? v : String(v));
function attr(h, path, name) { try { return h.attrs(path)[name]; } catch (_) { return undefined; } }

function readStrings(h, path) {
  const info = h.info(path);
  const v = h.read(path);
  if (info.kind === 'string') return Array.from(v, decodeStr);
  const floaty = info.kind === 'float';
  return Array.from(toNumbers(v), (x) => pyStr(x, floaty));
}

/** rnaseq._h5_column: { str } or { num, kind }; throws like h5py when the column type is unknown. */
function h5Column(h, grp, name) {
  const p = `${grp}/${name}`;
  if (h.kind(p) === 'group') {
    if (!h.has(`${p}/categories`) || !h.has(`${p}/codes`)) throw new Error(`"Unable to synchronously open object (object 'categories' doesn't exist)"`);
    const cats = readStrings(h, `${p}/categories`);
    const codes = toNumbers(h.read(`${p}/codes`));
    return { name, str: Array.from(codes, (c) => (c >= 0 ? cats[c] : 'NA')) };
  }
  const info = h.info(p);
  if (info.kind === 'string') return { name, str: Array.from(h.read(p), decodeStr) };
  if (info.kind === 'enum') return { name, str: Array.from(h.read(p), (x) => (x ? 'True' : 'False')) };   // h5py bool
  if (info.kind !== 'int' && info.kind !== 'float') throw new Error(`unsupported dtype ${info.dtype}`);
  const arr = toNumbers(h.read(p));
  const kind = info.kind === 'float' ? 'f' : info.dtype.includes('u') ? 'u' : 'i';
  if (kind !== 'f' && h.has(`uns/${name}_categories`)) {                // anndata < 0.7
    const cats = readStrings(h, `uns/${name}_categories`);
    return { name, str: Array.from(arr, (c) => cats[c < 0 ? cats.length + c : c]) };
  }
  return { name, num: arr, kind };
}

function h5Shape(h, path) {
  const a = h.attrs(path);
  const s = a.shape ?? a.h5sparse_shape;
  return Array.from(s, Number);
}

/** detect.pick_embedding */
export function pickEmbedding(keys, want = 'X_umap') {
  keys = keys.filter((k) => !k.toLowerCase().includes('spatial'));
  if (keys.includes(want)) return want;
  const tiers = [['umap'], ['tsne', 't-sne'], ['phate', 'draw_graph', 'fa2', 'forceatlas', 'mde', 'densmap', 'trimap', 'pacmap'], ['pca']];
  for (const words of tiers) {
    const hit = keys.filter((k) => words.some((w) => k.toLowerCase().includes(w))).sort(cmpCodepoint);
    if (hit.length) return hit[0];
  }
  return null;
}

function readEmbedding(h, key) {
  const info = h.info(`obsm/${key}`);
  const v = toNumbers(h.read(`obsm/${key}`));
  const n = info.shape[0], d = info.shape[1] ?? 1;
  const emb = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) { emb[2 * i] = v[i * d]; emb[2 * i + 1] = d > 1 ? v[i * d + 1] : NaN; }
  return emb;
}

/**
 * A matrix as rows (cells) in stored order: async *blocks() -> { r0, r1, ptr (Float64Array, r1-r0+1, relative),
 * idx (Int32Array), val (typed array as stored) }. CSR groups are read in ~4M-entry slices; CSC groups are
 * transposed through the CSR builder first (scipy's tocsr: each row's columns ascending); dense in row slices.
 */
async function h5Rows(h, path, { scratch, budgetBytes, log }) {
  if (h.kind(path) === 'group') {
    const enc = decodeStr(attr(h, path, 'encoding-type') ?? attr(h, path, 'h5sparse_format') ?? 'csr');
    const [nr, nc] = h5Shape(h, path);
    const indptr = Float64Array.from(toNumbers(h.read(`${path}/indptr`)), Number);
    const dInfo = h.info(`${path}/data`);
    const readRange = (ds, a, b) => toNumbers(h.read(`${path}/${ds}`, [[a, b]]));
    const markInt = (v) => { if (dInfo.kind === 'int' && v instanceof Float64Array) v._int = true; return v; };
    if (!enc.includes('csc')) {
      return { nRows: nr, nCols: nc, nnz: indptr[nr], dtype: dInfo.dtype, dataKind: dInfo.kind,
        async probe(n) { return markInt(readRange('data', 0, Math.min(n, indptr[nr]))); },
        async *blocks() {
          let r = 0;
          while (r < nr) {
            let r1 = r + 1;
            while (r1 < nr && indptr[r1 + 1] - indptr[r] <= BLOCK) r1++;
            const a = indptr[r], b = indptr[r1];
            const ptr = new Float64Array(r1 - r + 1);
            for (let k = r; k <= r1; k++) ptr[k - r] = indptr[k] - a;
            const idx = b > a ? Int32Array.from(readRange('indices', a, b)) : new Int32Array(0);
            const val = b > a ? markInt(readRange('data', a, b)) : new Float32Array(0);
            yield { r0: r, r1, ptr, idx, val };
            r = r1;
          }
        } };
    }
    // CSC (genes major): transpose to CSR with the builder; values as float64 (exact for every stored dtype)
    log(`[rnaseq] X is csc_matrix: transposing to rows`);
    const bld = createCsrBuilder({ nMajor: nr, nMinor: nc, scratch, budgetBytes, expectedNnz: indptr[nc], name: 'rnaseq-csc' });
    let lossy = false;
    for (let c = 0; c < nc;) {
      let c1 = c + 1;
      while (c1 < nc && indptr[c1 + 1] - indptr[c] <= BLOCK) c1++;
      const a = indptr[c], b = indptr[c1];
      const idx = b > a ? Int32Array.from(readRange('indices', a, b)) : new Int32Array(0);
      const val = b > a ? readRange('data', a, b) : new Float32Array(0);
      for (let k = c; k < c1; k++) {
        const s = indptr[k] - a, e = indptr[k + 1] - a;
        const v = val instanceof Float32Array ? val.subarray(s, e) : Float32Array.from(val.subarray(s, e), (x) => { const f = F(x); if (f !== x && x === x) lossy = true; return f; });
        await bld.add(k, idx.subarray(s, e), v, e - s);
      }
      c = c1;
    }
    if (lossy) log('[rnaseq] note: csc values were rounded to float32 before the counts test (the reference casts them to float32 too)');
    const m = await bld.finish();
    return { nRows: nr, nCols: nc, nnz: m.nnz, dtype: '<f4', dataKind: 'float', csr: m,
      async probe(n) { const out = new Grow(Float32Array); for await (const blk of m.iter()) { out.pushArray(blk.data, 0, Math.min(blk.data.length, n - out.n)); if (out.n >= n) break; } return out.view(); },
      async *blocks() {
        for await (const blk of m.iter()) {
          const ptr = new Float64Array(blk.m1 - blk.m0 + 1);
          for (let k = blk.m0; k <= blk.m1; k++) ptr[k - blk.m0] = m.indptr[k] - blk.base;
          yield { r0: blk.m0, r1: blk.m1, ptr, idx: blk.indices, val: blk.data };
        }
      }, async free() { await m.free(); } };
  }
  // dense: csr_matrix(X[()]) drops zeros, columns ascending
  const info = h.info(path);
  const [nr, nc] = info.shape;
  const step = Math.max(1, Math.floor(BLOCK / Math.max(1, nc)));
  return { nRows: nr, nCols: nc, nnz: null, dtype: info.dtype, dataKind: info.kind, dense: true,
    async probe(n) { const out = new Grow(Float64Array); for await (const b of this.blocks()) { out.pushArray(b.val, 0, Math.min(b.val.length, n - out.n)); if (out.n >= n) break; } return out.view(); },
    async *blocks() {
      for (let r = 0; r < nr; r += step) {
        const r1 = Math.min(nr, r + step);
        const v = toNumbers(h.read(path, [[r, r1], [0, nc]]));
        const ptr = new Float64Array(r1 - r + 1);
        const idx = new Grow(Int32Array), val = new Grow(Float64Array);
        for (let i = r; i < r1; i++) {
          for (let j = 0; j < nc; j++) { const x = v[(i - r) * nc + j]; if (x !== 0) { idx.push(j); val.push(x); } }
          ptr[i - r + 1] = idx.n;
        }
        yield { r0: r, r1, ptr, idx: idx.take(), val: val.take() };
      }
    } };
}

// ---------------------------------------------------------------------------------------------------------
// the gene-major matrix + packs + manifest (export_rnaseq's second half; also the streaming path's)
async function writeGenesAndManifest({ sink, scratch = null, matrix, genes, nCells, emb, obsMeta, valueLabel, id, label, minCells, log, t0 }) {
  // PackWriter writes `${dir}/genepack/...`: the rnaseq pack sits at the dataset's top, so drop the leading '/'
  const packSink = { write: (p, b) => sink.write(p.replace(/^\/+/, ''), b) };
  const pw = new PackWriter(packSink, '', { unit: null, scratch, log });
  const where = new Map();
  const listing = [];
  for await (const blk of matrix.iter()) {
    for (let g = blk.m0; g < blk.m1; g++) {
      const a = matrix.indptr[g] - blk.base, b = matrix.indptr[g + 1] - blk.base;
      const k = b - a;
      if (k === 0 || k < minCells) continue;
      const name = genes[g];
      if (!where.has(name)) {
        const buf = new ArrayBuffer(4 + 8 * k);
        new Uint32Array(buf, 0, 1)[0] = k;
        new Int32Array(buf, 4, k).set(blk.indices.subarray(a, b));   // uint32 bytes of non-negative ints
        new Float32Array(buf, 4 + 4 * k, k).set(blk.data.subarray(a, b));
        where.set(name, await pw.add(name, new Uint8Array(buf)));
      }
      listing.push({ n: name, p: pyFloat(pyRound(k / nCells, 4)), m: safeMax(blk.data, a, b) });
    }
  }
  const pack = await pw.finish();
  listing.sort((x, y) => y.p.v - x.p.v);
  await sink.write('genes.json', utf8(pyDumps(withIndex(listing, where), { compact: true })));
  log(`[rnaseq] ${listing.length} genes` + (pack ? ` -> ${pack.shards.length} pack shard(s)` : '') + `  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  let lo0 = NaN, lo1 = NaN, hi0 = NaN, hi1 = NaN;
  for (let i = 0; i < emb.length; i += 2) {
    const x = emb[i], y = emb[i + 1];
    if (x === x) { if (!(x >= lo0)) lo0 = x; if (!(x <= hi0)) hi0 = x; }
    if (y === y) { if (!(y >= lo1)) lo1 = y; if (!(y <= hi1)) hi1 = y; }
  }
  const manifest = { id, label, kind: 'rnaseq', static: true, nCells, nGenes: listing.length, valueLabel,
    bounds: [lo0, lo1, hi0, hi1].map(pyFloat), obs: obsMeta };
  if (pack) manifest.genePack = pack;
  await sink.write('manifest.json', utf8(pyDumps(manifest, { indent: 1 })));
  log(`[rnaseq] done  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  return manifest;
}

/**
 * export_rnaseq on a row source (cells in order, each row's stored entries): counts test, log1p CP10k,
 * gene-major transpose (CSR builder), packs. keep: Int32Array new row index per source row (-1 = dropped;
 * read_10x drops cells without a UMAP) or null; colMap: Int32Array new gene index per source column or null.
 */
async function exportFromRows({ rows, nCells, genes, colMap, keep, emb, obsCols, sink, id, label, scratch, budgetBytes, log, t0 }) {
  const G = genes.length;
  // ---- pass 1: counts test (first 200,000 stored values after the float32 cast) and per-row sums ----
  const probe = new Float32Array(200000);
  let np = 0, max = -Infinity, sawNaN = false, any = false;
  const totals = new Float32Array(nCells);
  for await (const blk of rows.blocks()) {
    for (let r = blk.r0; r < blk.r1; r++) {
      const nr = keep ? keep[r] : r;
      if (nr < 0) continue;
      const s = blk.ptr[r - blk.r0], e = blk.ptr[r - blk.r0 + 1];
      const buf = new Float32Array(e - s);
      let m = 0;
      for (let k = s; k < e; k++) {
        if (colMap && colMap[blk.idx[k]] < 0) continue;
        const v = F(blk.val[k]);
        buf[m++] = v;
        any = true;
        if (v !== v) sawNaN = true; else if (v > max) max = v;
        if (np < 200000) probe[np++] = v;
      }
      totals[nr] = m ? reduceatSegF32(buf, 0, m) : 0;
    }
  }
  let integral = np > 0;
  for (let k = 0; k < np && integral; k++) if (!(probe[k] % 1 === 0)) integral = false;
  const isCounts = any && integral && !sawNaN && max > 20;
  const valueLabel = isCounts ? 'log1p(counts per 10k)' : 'expression (as provided)';
  const scale = new Float32Array(nCells);
  if (isCounts) for (let i = 0; i < nCells; i++) scale[i] = totals[i] > 0 ? F(1e4 / totals[i]) : 0;
  log(`[rnaseq] values: ${valueLabel}  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // ---- umap + obs ----
  await sink.write('umap.bin', new Uint8Array(emb.buffer, emb.byteOffset, emb.byteLength));
  const obsMeta = await writeObs(sink, obsCols, null, nCells, log);

  // ---- pass 2: values -> gene-major ----
  const bld = createCsrBuilder({ nMajor: G, nMinor: nCells, scratch, budgetBytes, expectedNnz: rows.nnz || 0, name: 'rnaseq' });
  let gm = new Int32Array(1024), vv = new Float32Array(1024);
  for await (const blk of rows.blocks()) {
    for (let r = blk.r0; r < blk.r1; r++) {
      const nr = keep ? keep[r] : r;
      if (nr < 0) continue;
      const s = blk.ptr[r - blk.r0], e = blk.ptr[r - blk.r0 + 1];
      if (gm.length < e - s) { gm = new Int32Array(e - s); vv = new Float32Array(e - s); }
      let m = 0;
      const sc = scale[nr];
      for (let k = s; k < e; k++) {
        const g = colMap ? colMap[blk.idx[k]] : blk.idx[k];
        if (g < 0) continue;
        let v = F(blk.val[k]);
        if (isCounts) { v = F(sc * v); if (v === 0) continue; v = log1pF32(v); }
        gm[m] = g; vv[m] = v; m++;
      }
      // a row's entries go in stored order; the builder keeps each gene's cells ascending (rows come in order)
      await bld.add(nr, gm, vv, m);
    }
  }
  if (rows.free) await rows.free();
  const matrix = await bld.finish();
  try {
    return await writeGenesAndManifest({ sink, scratch, matrix, genes, nCells, emb, obsMeta, valueLabel, id, label, minCells: 1, log, t0 });
  } finally { await matrix.free(); }
}

// ---------------------------------------------------------------------------------------------------------
// .h5ad, read whole (rnaseq.read_h5ad + export_rnaseq)
async function exportH5ad({ h, sink, id, label, embedding, scratch, budgetBytes, hooks, log, t0 }) {
  if (!h.has('X')) throw new RnaseqError('no X in the .h5ad');
  // var names
  let genes = null;
  for (const col of ['gene_symbols', 'feature_name', 'gene_name', 'gene_names', 'features', 'name']) {
    const p = `var/${col}`;
    if (h.has(p) && h.kind(p) === 'dataset' && h.info(p).kind === 'string') { genes = Array.from(h.read(p), decodeStr); break; }
  }
  if (!genes) { const idx = decodeStr(attr(h, 'var', '_index') ?? '_index'); genes = Array.from(h.read(`var/${idx}`), decodeStr); }
  // embedding
  let emb = null, nCellsEmb = null;
  const obsmKeys = h.has('obsm') && h.kind('obsm') === 'group' ? h.keys('obsm') : null;
  if (obsmKeys) {
    for (const k of [embedding, embedding.toUpperCase(), 'X_UMAP', 'umap', 'UMAP']) if (obsmKeys.includes(k)) { emb = readEmbedding(h, k); break; }
    if (!emb && embedding === 'X_umap') {
      const alt = pickEmbedding(obsmKeys, embedding);
      if (alt) { log(`[rnaseq] no X_umap in obsm; showing obsm['${alt}'] as the map`); emb = readEmbedding(h, alt); }
    }
  }
  // obs
  const cols = [];
  const idx = decodeStr(attr(h, 'obs', '_index') ?? '_index');
  for (const name of h.keys('obs')) {
    if (name === idx) continue;
    try { cols.push(h5Column(h, 'obs', name)); } catch (e) { log(`[rnaseq] WARNING obs column '${name}' left out (${e.message})`); }
  }
  const rows = await h5Rows(h, 'X', { scratch, budgetBytes, log });
  if (!emb) {
    if (hooks && hooks.embedding) emb = await hooks.embedding({ nCells: rows.nRows, genes, rows });
    if (!emb) throw new RnaseqError(`no '${embedding}' in obsm - export the UMAP from Seurat/scanpy first (found: ${obsmKeys ? `[${obsmKeys.map((k) => `'${k}'`).join(', ')}]` : 'no obsm'})`);
  }
  void nCellsEmb;
  log(`[rnaseq] ${rows.nRows} cells x ${rows.nCols} genes`);
  return exportFromRows({ rows, nCells: rows.nRows, genes, colMap: null, keep: null, emb, obsCols: cols, sink, id, label, scratch, budgetBytes, log, t0 });
}

// ---------------------------------------------------------------------------------------------------------
// .h5ad over 2 GB (rnaseq.export_h5ad_streaming)
async function exportH5adStreaming({ h, sink, id, label, embedding, scratch, budgetBytes, log, t0, minCells = 3, chunkNnz = 20_000_000 }) {
  const raw = h.has('raw') && h.kind('raw') === 'group' && h.has('raw/X');
  const src = raw ? 'raw/X' : 'X';
  if (h.kind(src) !== 'group') throw new RnaseqError('streaming needs a sparse matrix (raw/X or X as csr_matrix)');
  const enc = decodeStr(attr(h, src, 'encoding-type') ?? 'csr_matrix');
  if (!enc.includes('csr')) throw new RnaseqError(`streaming expects csr_matrix, found ${enc}`);
  const varG = raw ? 'raw/var' : 'var';
  const genes = Array.from(h.read(`${varG}/${decodeStr(attr(h, varG, '_index') ?? '_index')}`), decodeStr);
  const G = genes.length;
  const indptr = Float64Array.from(toNumbers(h.read(`${src}/indptr`)), Number);
  const nCells = indptr.length - 1, nnz = indptr[nCells];
  let emb = null;
  for (const k of [embedding, 'X_umap', 'X_UMAP']) if (h.has(`obsm/${k}`)) { emb = readEmbedding(h, k); break; }
  if (!emb) throw new RnaseqError(`no ${embedding} in obsm`);
  log(`[rnaseq] ${nCells} cells x ${G} genes, ${nnz} non-zeros (source /${src})`);

  // obs + palettes
  const idx = decodeStr(attr(h, 'obs', '_index') ?? '_index');
  const cols = [];
  const colors = new Map();
  for (const name of h.keys('obs')) {
    if (name === idx) continue;
    const p = `obs/${name}`;
    const isGroup = h.kind(p) === 'group';
    if (!isGroup) { const k = h.info(p).kind; if ((k === 'int' || k === 'float') && !QC_COLUMNS.has(name)) continue; }
    let col;
    try { col = h5Column(h, 'obs', name); } catch (_) { continue; }
    cols.push(col);
    if (isGroup && h.has(`uns/${name}_colors`)) {
      const cats = readStrings(h, `${p}/categories`);
      const pal = readStrings(h, `uns/${name}_colors`);
      if (pal.length === cats.length) colors.set(name, new Map(cats.map((c, k) => [c, (pal[k].startsWith('#') ? pal[k] : '#' + pal[k]).slice(0, 7)])));
    }
  }
  await sink.write('umap.bin', new Uint8Array(emb.buffer, emb.byteOffset, emb.byteLength));
  const obsMeta = await writeObs(sink, cols, colors, nCells, log);

  // counts test on the first 2,000,000 stored values (stored dtype)
  const dInfo = h.info(`${src}/data`);
  const rd = (ds, a, b) => { const v = toNumbers(h.read(`${src}/${ds}`, [[a, b]])); if (dInfo.kind === 'int' && v instanceof Float64Array) v._int = true; return v; };
  const probe = nnz ? rd('data', 0, Math.min(nnz, 2_000_000)) : new Float32Array(0);
  let isCounts = probe.length > 0, pmax = -Infinity, pnan = false;
  for (const v of probe) { if (!(v % 1 === 0)) isCounts = false; if (v !== v) pnan = true; else if (v > pmax) pmax = v; }
  isCounts = isCounts && !pnan && pmax > 20;
  let scale = null;
  if (isCounts) {
    let totals;
    if (raw && h.has('obs/total_counts') && h.kind('obs/total_counts') === 'dataset') totals = Float64Array.from(toNumbers(h.read('obs/total_counts')), Number);
    else {
      totals = new Float64Array(nCells);
      for (const [r0, r1] of rowChunks(indptr, chunkNnz)) {
        const a = indptr[r0], b = indptr[r1];
        if (b <= a) continue;
        const d = rd('data', a, b);
        for (let r = r0; r < r1; r++) {   // np.add.reduceat: an empty row takes the next stored value
          const s = indptr[r] - a, e = indptr[r + 1] - a;
          if (s >= d.length) { log('[rnaseq] WARNING empty rows at the end of a chunk (numpy reduceat would raise here)'); totals[r] = 0; continue; }
          totals[r] = e > s ? reduceatSeg(d, s, r + 1 < r1 ? e : d.length) : d[s];
        }
      }
    }
    scale = new Float32Array(nCells);
    for (let i = 0; i < nCells; i++) scale[i] = totals[i] > 0 ? F(1e4 / Math.max(totals[i], 1e-9)) : 0;
  }
  const valueLabel = isCounts ? 'log1p(counts per 10k)' : 'expression (as provided)';
  log(`[rnaseq] values: ${valueLabel}`);

  // pass 1: non-zeros per gene (lets the builder scatter directly when it fits the budget)
  const perGene = new Float64Array(G);
  for (const [r0, r1] of rowChunks(indptr, chunkNnz)) {
    const a = indptr[r0], b = indptr[r1];
    for (let o = a; o < b; o += BLOCK) { const ix = rd('indices', o, Math.min(b, o + BLOCK)); for (let k = 0; k < ix.length; k++) perGene[ix[k]]++; }
  }
  log(`[rnaseq] pass 1 done (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  // pass 2: scatter (stored zeros kept; values log1p(x * scale) in float32)
  const bld = createCsrBuilder({ nMajor: G, nMinor: nCells, scratch, budgetBytes, majorCounts: perGene, expectedNnz: nnz, name: 'rnaseq-stream' });
  let done = 0;
  for (const [r0, r1] of rowChunks(indptr, Math.min(chunkNnz, BLOCK))) {
    const a = indptr[r0], b = indptr[r1];
    if (b === a) { for (let r = r0; r < r1; r++) await bld.add(r, [], [], 0); continue; }
    const ix = Int32Array.from(rd('indices', a, b));
    const d = rd('data', a, b);
    const val = new Float32Array(b - a);
    for (let r = r0; r < r1; r++) {
      const s = indptr[r] - a, e = indptr[r + 1] - a;
      const sc = scale ? scale[r] : 0;
      for (let k = s; k < e; k++) { const v = F(d[k]); val[k] = scale ? log1pF32(F(v * sc)) : v; }
      await bld.add(r, ix.subarray(s, e), val.subarray(s, e), e - s);
    }
    done += b - a;
  }
  const matrix = await bld.finish();
  log(`[rnaseq] pass 2 done (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  try {
    return await writeGenesAndManifest({ sink, scratch, matrix, genes, nCells, emb, obsMeta, valueLabel, id, label, minCells, log, t0 });
  } finally { await matrix.free(); }
}

/** rnaseq._row_chunks */
function* rowChunks(indptr, chunkNnz) {
  const n = indptr.length - 1;
  let r0 = 0;
  while (r0 < n) {
    const target = indptr[r0] + chunkNnz;
    let lo = 0, hi = indptr.length;   // searchsorted(side='right')
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (indptr[mid] <= target) lo = mid + 1; else hi = mid; }
    let r1 = lo - 1;
    r1 = Math.max(r1, r0 + 1);
    r1 = Math.min(r1, n);
    yield [r0, r1];
    r0 = r1;
  }
}

// ---------------------------------------------------------------------------------------------------------
// 10x MEX + UMAP CSV + obs CSVs (rnaseq.read_10x + export_rnaseq)
async function textLines(tree, path) {
  // Python's text mode (universal newlines): \r\n, \r and \n all end a line
  const lines = (await tree.text(path)).split(/\r\n|\r|\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
function pyFloatStr(s) {   // Python float()
  const t = s.trim().replace(/_/g, '');
  if (/^[+-]?(nan)$/i.test(t)) return NaN;
  if (/^[+-]?(inf|infinity)$/i.test(t)) return t.startsWith('-') ? -Infinity : Infinity;
  const v = Number(t);
  if (t === '' || v !== v || /^0[xob]/i.test(t.replace(/^[+-]/, ''))) throw new RnaseqError(`could not convert string to float: '${s}'`);
  return v;
}
/** Python csv.reader over a whole small text (quotes, "" escapes, CRLF). */
function csvRecords(text) {
  const out = [];
  let row = [], cur = '', q = false, i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 0;   // csv.reader keeps a BOM in the first field (encoding='utf-8')
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; continue; }
    if (c === '"' && cur === '') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); out.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); out.push(row); }
  return out.map((r) => (r.length === 1 && r[0] === '' ? [] : r));
}
const baseName = (p) => p.replace(/\/+$/, '').split('/').pop();
const dirName = (p) => { const s = p.replace(/\/+$/, '').split('/'); s.pop(); return s.join('/'); };

async function exportMex({ tree, mex, umap, obs = [], sink, id, label, scratch, budgetBytes, log, t0 }) {
  const dir = mex.replace(/\/+$/, '');
  const find = (stem) => [`${dir}/${stem}`, `${dir}/${stem}.gz`].find((p) => tree.has(p));
  const need = (stem) => { const p = find(stem); if (!p) throw new RnaseqError(`missing ${stem}(.gz) in ${dir}`); return p; };
  const barcodes = (await textLines(tree, need('barcodes.tsv'))).filter((ln) => ln.trim()).map((ln) => ln.trim().split('\t')[0]);
  const featPath = find('features.tsv') || need('genes.tsv');
  const feats = [];
  for (const ln of await textLines(tree, featPath)) {
    const parts = ln.split('\t');
    if (parts.length && parts[0]) feats.push([parts.length > 1 ? parts[1] : parts[0], parts.length > 2 ? parts[2] : 'Gene Expression']);
  }
  const colMap = new Int32Array(feats.length).fill(-1);
  const genes = [];
  feats.forEach(([n, t], j) => { if (t === 'Gene Expression') { colMap[j] = genes.length; genes.push(n); } });
  const pos = new Map(barcodes.map((b, i) => [b, i]));
  const B = barcodes.length;
  const embAll = new Float32Array(2 * B).fill(NaN);
  {
    const recs = csvRecords(await tree.text(umap));
    for (let r = 1; r < recs.length; r++) {
      const row = recs[r];
      if (!row.length) continue;
      const i = pos.get(row[0]);
      if (i !== undefined) { embAll[2 * i] = pyFloatStr(row[1]); embAll[2 * i + 1] = pyFloatStr(row[2]); }
    }
  }
  const obsAll = [];
  for (const oc of obs) {
    const recs = csvRecords(await tree.text(oc));
    const header = recs[0] || [];
    const cols = header.slice(1).map(() => new Array(B).fill('NA'));
    for (let r = 1; r < recs.length; r++) {
      const row = recs[r];
      if (!row.length) continue;
      const i = pos.get(row[0]);
      if (i === undefined) continue;
      for (let c = 1; c < Math.min(header.length, row.length); c++) cols[c - 1][i] = row[c];
    }
    // dict semantics: a repeated header name keeps its first position with the last column's values
    const order = [];
    const byName = new Map();
    header.slice(1).forEach((h, k) => { if (!byName.has(h)) order.push(h); byName.set(h, cols[k]); });
    for (const h of order) {
      const name = ['cluster', 'clusters'].includes(h.toLowerCase()) ? baseName(dirName(oc)).replace(/gene_expression_/g, '') : h;
      const at = obsAll.findIndex((o) => o.name === name);
      if (at >= 0) obsAll[at].vals = byName.get(h); else obsAll.push({ name, vals: byName.get(h) });
    }
  }
  // cells without a UMAP are dropped
  const keep = new Int32Array(B).fill(-1);
  let n = 0;
  for (let i = 0; i < B; i++) if (embAll[2 * i] === embAll[2 * i]) keep[i] = n++;
  const emb = new Float32Array(2 * n);
  for (let i = 0; i < B; i++) if (keep[i] >= 0) { emb[2 * keep[i]] = embAll[2 * i]; emb[2 * keep[i] + 1] = embAll[2 * i + 1]; }
  const obsCols = obsAll.map((o) => ({ name: o.name, str: o.vals.filter((_, i) => keep[i] >= 0) }));

  // the matrix: genes x cells coordinates; rows of X = cells. Entries must come grouped by cell (Space Ranger /
  // Cell Ranger write them so); else they are sorted in memory (up to 60 M entries).
  const M = await openMex(tree, dir);
  const rows = await mexRows(M, { nCells: B, log });
  log(`[rnaseq] ${n} cells x ${genes.length} genes`);
  const args = { rows, nCells: n, genes, colMap, keep, emb, obsCols, sink, id, label, scratch, budgetBytes, log, t0 };
  try { return await exportFromRows(args); } catch (e) { if (e instanceof MexUnsorted) return exportFromRows(args); throw e; }
}

class MexUnsorted extends Error {}

/** MEX entries as rows (cells): each cell's genes ascending, duplicates summed (scipy coo -> csr). */
async function mexRows(M, { nCells, log }) {
  const nnz = M.header.nnz;
  let sorted = null, unsorted = false;
  async function* streamed() {
    let cur = 0, r0 = 0, rowStart = 0;
    const gi = new Grow(Int32Array, 1 << 16), gv = new Grow(Float64Array, 1 << 16), ptr = new Grow(Float64Array);
    ptr.push(0);
    const closeRow = () => {
      const ix = gi.a, vv = gv.a, s = rowStart, k = gi.n - s;
      let sortedRow = true;
      for (let t = s + 1; t < gi.n; t++) if (ix[t] <= ix[t - 1]) { sortedRow = false; break; }
      if (!sortedRow) {
        const ord = Array.from({ length: k }, (_, t) => s + t).sort((a, b) => ix[a] - ix[b] || a - b);
        const ti = ord.map((t) => ix[t]), tv = ord.map((t) => vv[t]);
        let m = 0;
        for (let t = 0; t < k; t++) {
          if (m && ti[t] === ix[s + m - 1]) vv[s + m - 1] += tv[t];
          else { ix[s + m] = ti[t]; vv[s + m] = tv[t]; m++; }
        }
        gi.n = gv.n = s + m;
      }
      ptr.push(gi.n);
      rowStart = gi.n;
      cur++;
    };
    for await (const b of M.batches()) {
      for (let t = 0; t < b.n; t++) {
        const c = b.col[t];
        if (c < cur) return false;                                    // not grouped by cell
        while (cur < c) closeRow();
        gi.push(b.row[t]); gv.push(b.val[t]);
      }
      if (gi.n >= BLOCK && cur > r0) {                                // emit the closed rows r0..cur-1
        const end = rowStart;
        yield { r0, r1: cur, ptr: ptr.view().slice(), idx: gi.a.slice(0, end), val: gv.a.slice(0, end) };
        const restI = gi.a.slice(end, gi.n), restV = gv.a.slice(end, gv.n);
        gi.n = gv.n = 0; gi.pushArray(restI); gv.pushArray(restV);
        r0 = cur; rowStart = 0; ptr.n = 0; ptr.push(0);
      }
    }
    while (cur < nCells) closeRow();
    yield { r0, r1: nCells, ptr: ptr.view().slice(), idx: gi.view().slice(), val: gv.view().slice() };
    return true;
  }
  return {
    nRows: nCells, nnz,
    async *blocks() {
      if (sorted) { yield sorted; return; }
      if (!unsorted) {
        const it = streamed();
        let yielded = 0;
        for (;;) {
          const { value, done } = await it.next();
          if (done) { if (value) return; break; }
          yielded++;
          yield value;
        }
        unsorted = true;
        if (yielded) throw new MexUnsorted();   // the caller restarts its pass (pass 1 writes nothing)
      }
      // entries not grouped by cell: sort them in memory (bounded)
      if (nnz > 60e6) throw new RnaseqError(`matrix.mtx entries are not grouped by barcode and there are ${nnz} of them: too many to sort in the browser`);
      log('[rnaseq] matrix.mtx is not grouped by barcode: sorting it in memory');
      const all = await M.readAll({ maxNnz: 60e6 });
      const ord = Array.from({ length: all.n }, (_, t) => t).sort((a, b) => all.col[a] - all.col[b] || all.row[a] - all.row[b] || a - b);
      const ptr2 = new Float64Array(nCells + 1);
      const idx2 = new Grow(Int32Array), val2 = new Grow(Float64Array);
      let t = 0;
      for (let c = 0; c < nCells; c++) {
        while (t < ord.length && all.col[ord[t]] === c) {
          const r = all.row[ord[t]], v = all.val[ord[t]];
          if (idx2.n > ptr2[c] && idx2.a[idx2.n - 1] === r) val2.a[val2.n - 1] += v; else { idx2.push(r); val2.push(v); }
          t++;
        }
        ptr2[c + 1] = idx2.n;
      }
      sorted = { r0: 0, r1: nCells, ptr: ptr2, idx: idx2.view(), val: val2.view() };
      yield sorted;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
/** prepare.py rnaseq: one dataset into `sink` (paths relative to the dataset folder <dest>/<id>/). */
export async function exportRnaseq({ input, sink, id, label = null, embedding = 'X_umap', streaming = 'auto', scratch = null,
  budgetBytes, hooks = {}, log = () => {} }) {
  const t0 = Date.now();
  label = label || id;
  if (input.h5ad) {
    const src = input.h5ad;
    const big = streaming === true || (streaming === 'auto' && src.size > STREAM_BYTES);
    const h = await openH5(src);
    try {
      if (big) return { manifest: await exportH5adStreaming({ h, sink, id, label, embedding, scratch, budgetBytes, log, t0 }) };
      return { manifest: await exportH5ad({ h, sink, id, label, embedding, scratch, budgetBytes, hooks, log, t0 }) };
    } finally { h.close(); }
  }
  if (input.mex) {
    if (!input.umap) throw new RnaseqError('rnaseq needs --h5ad, or --mtx together with --umap');
    return { manifest: await exportMex({ tree: input.tree, mex: input.mex, umap: input.umap, obs: input.obs || [], sink, id, label, scratch, budgetBytes, log, t0 }) };
  }
  throw new RnaseqError('rnaseq needs --h5ad, or --mtx together with --umap');
}

