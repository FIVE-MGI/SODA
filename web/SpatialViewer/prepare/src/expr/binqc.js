// Per-row QC values (reference/soda-main/binqc.py): binqc/total.bin (float32), binqc/genes.bin (uint16, uint32
// at >= 65,536 genes), binqc/pct_mt.bin (float32, only when MT- genes exist) + the manifest `binQc` block.

import { F, percentileSorted, pyRound } from './num.js';
import { pyFloat } from './pyjson.js';

export const MT_PATTERN = /^MT-/i;
export const DIR = 'binqc';

function stats(v) {
  if (!v.length) return { min: pyFloat(0), max: pyFloat(0), median: pyFloat(0), q1: pyFloat(0), q3: pyFloat(0) };
  const s = Float64Array.from(v).sort();
  const r = (x) => pyFloat(pyRound(x, 4));
  return { min: r(s[0]), max: r(s[s.length - 1]), median: r(percentileSorted(s, 50)), q1: r(percentileSorted(s, 25)), q3: r(percentileSorted(s, 75)) };
}

/** binqc.compute: per-row total (float64 bincount -> float32), genes detected, % MT. */
export async function compute(layer) {
  const B = layer.nBins, m = layer.matrix;
  const total = new Float64Array(B);
  const ngenes = new Float64Array(B);
  const mtIdx = [];
  layer.genes.forEach((g, i) => { if (MT_PATTERN.test(String(g))) mtIdx.push(i); });
  const isMt = new Uint8Array(layer.genes.length);
  for (const i of mtIdx) isMt[i] = 1;
  const mt = mtIdx.length ? new Float64Array(B) : null;
  for await (const blk of m.iter()) {
    const { indices, data } = blk;
    for (let k = 0; k < indices.length; k++) { total[indices[k]] += data[k]; if (data[k] > 0) ngenes[indices[k]]++; }
    if (mt) for (let g = blk.m0; g < blk.m1; g++) if (isMt[g]) {
      for (let k = m.indptr[g] - blk.base; k < m.indptr[g + 1] - blk.base; k++) mt[indices[k]] += data[k];
    }
  }
  const n = layer.nRows;
  const out = { total: new Float32Array(n), genes: new Float64Array(n), mtGenes: mtIdx.map((i) => layer.genes[i]) };
  if (mt) out.pctMt = new Float32Array(n);
  for (let i = 0; i < B; i++) {
    const r = layer.rowOf[i];
    if (r < 0) continue;
    out.total[r] = total[i];
    out.genes[r] = ngenes[i];
    if (mt) { const t = total[i]; out.pctMt[r] = t > 0 ? (100.0 * mt[i]) / Math.max(t, 1e-12) : 0.0; }
  }
  return out;
}

/** binqc.write_bin_qc: writes binqc/ under `dir` through the sink; returns the manifest block (or null). */
export async function writeBinQc(layer, sink, dir, log = () => {}) {
  const q = await compute(layer);
  const n = q.total.length;
  if (!n) return null;
  const wide = layer.genes.length >= 65536;
  const metrics = [];
  await sink.write(`${dir}/${DIR}/total.bin`, new Uint8Array(q.total.buffer));
  metrics.push({ key: 'total', label: 'Total counts', file: 'total.bin', dtype: 'float32', unit: 'UMI', scale: 'log', ...stats(q.total) });
  const g = wide ? Uint32Array.from(q.genes) : Uint16Array.from(q.genes);
  await sink.write(`${dir}/${DIR}/genes.bin`, new Uint8Array(g.buffer));
  metrics.push({ key: 'genes', label: 'Genes detected', file: 'genes.bin', dtype: wide ? 'uint32' : 'uint16', unit: 'genes', scale: 'log', ...stats(q.genes) });
  if (q.pctMt) {
    await sink.write(`${dir}/${DIR}/pct_mt.bin`, new Uint8Array(q.pctMt.buffer));
    metrics.push({ key: 'pctMt', label: '% mitochondrial', file: 'pct_mt.bin', dtype: 'float32', unit: '%', scale: 'linear', ...stats(q.pctMt) });
  }
  log(`[binqc] ${layer.key}: ${n} bins, median ${+metrics[0].median} UMI, ${+metrics[1].median} genes` +
    (q.pctMt ? `, ${q.mtGenes.length} MT- genes` : ', no MT- genes in this layer'));
  return { dir: DIR, nRows: n, metrics, mtPattern: '^MT- (ignoring case)', mtGenes: q.mtGenes };
}
