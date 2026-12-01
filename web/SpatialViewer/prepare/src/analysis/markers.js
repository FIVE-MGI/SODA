// Cluster marker lists, as SODA's sectionumap._markers (RNA) and sectionumap.protein_markers (protein
// layers). SODA is AGPL-3.0 like this project.
//
// RNA works straight off the layer's gene-major CSR: per gene, its bins in order, so every sum is
// added in the order scipy adds it (per-cluster sums in float64; the all-bins total in float32, as
// Xn.sum(0) does for a float32 matrix).

import { fr, pyRound, argsortDesc } from "./numeric.js";
import { geneSource } from "./hvg.js";

export const N_MARKERS = 10;
export const MIN_PCT = 0.25;

// lab: Int32Array per embedded bin (cluster 0..k-1); bins: the layer's bin index of each (ascending);
// lib: float32 library size per layer bin. Returns [[{gene, lfc, pct}], ...] per cluster.
// sectionumap._markers(Xn, lab, k, genes) where Xn = log1p CP10k of those bins.
// mode "section": sectionumap's scaling, f32(f32(1e4 / lib) * count); mode "user": userclusters._log_cp10k's,
// f32(float64(1e4 / lib) * count).
export async function rnaMarkers(layer, lib, bins, lab, k, mode = "section") {
  const G = layer.genes.length, n = bins.length, src = geneSource(layer), indptr = src.indptr;
  const pos = new Int32Array(layer.nBins).fill(-1);
  const f = mode === "user" ? new Float64Array(n) : new Float32Array(n);
  for (let i = 0; i < n; i++) { pos[bins[i]] = i; f[i] = 1e4 / lib[bins[i]]; }
  const s = new Float64Array(k * G), c = new Float64Array(k * G), tot = new Float64Array(G);
  const nk = new Float64Array(k);
  for (let i = 0; i < n; i++) nk[lab[i]]++;
  for await (const { m0, m1, indices, data, base } of src.blocks()) for (let g = m0; g < m1; g++) {
    let t = 0;
    for (let q = Number(indptr[g]) - base, e = Number(indptr[g + 1]) - base; q < e; q++) {
      const r = pos[indices[q]];
      if (r < 0) continue;
      const x = fr(Math.log1p(fr(f[r] * data[q])));
      const o = lab[r] * G + g;
      s[o] += x; c[o] += 1;
      t = fr(t + x);
    }
    tot[g] = t;
  }
  return markersFromSums(s, c, tot, nk, n, k, G, layer.genes);
}

export function markersFromSums(s, c, tot, nk, n, k, G, genes) {
  const out = [];
  const lfc = new Float64Array(G), pct = new Float64Array(G);
  for (let i = 0; i < k; i++) {
    const rest = Math.max(n - nk[i], 1.0), o = i * G;
    for (let g = 0; g < G; g++) {
      const mi = s[o + g] / nk[i], mo = (tot[g] - s[o + g]) / rest;
      let v = Math.log2((Math.expm1(mi) + 1e-9) / (Math.expm1(mo) + 1e-9));
      const p = c[o + g] / nk[i];
      if (p < MIN_PCT) v = -Infinity;
      lfc[g] = v; pct[g] = p;
    }
    const top = argsortDesc(lfc).slice(0, N_MARKERS);
    out.push(top.filter((j) => Number.isFinite(lfc[j]) && lfc[j] > 0)
      .map((j) => ({ gene: genes[j], lfc: pyRound(lfc[j], 2), pct: pyRound(pct[j], 2) })));
  }
  return out;
}

// sectionumap.protein_markers(xp, lab, k, names, cols): xp rows x channels (row-major, the embedded
// rows), cols the channel columns ranked. Mean z difference (cluster - rest, population sd).
export function proteinMarkers(xp, nRows, nCh, lab, k, names, cols) {
  const C = cols.length, n = nRows;
  const mean = new Float64Array(C), sd = new Float64Array(C);
  for (let i = 0; i < n; i++) for (let j = 0; j < C; j++) mean[j] += xp[i * nCh + cols[j]];
  for (let j = 0; j < C; j++) mean[j] /= n;
  for (let i = 0; i < n; i++) for (let j = 0; j < C; j++) { const d = xp[i * nCh + cols[j]] - mean[j]; sd[j] += d * d; }
  for (let j = 0; j < C; j++) { sd[j] = Math.sqrt(sd[j] / n); if (sd[j] === 0) sd[j] = 1.0; }
  // the median per channel (np.median: mean of the two middle values for even n)
  const med = new Float64Array(C), col = new Float64Array(n);
  for (let j = 0; j < C; j++) {
    for (let i = 0; i < n; i++) col[i] = xp[i * nCh + cols[j]];
    col.sort();
    med[j] = n % 2 ? col[(n - 1) >> 1] : (col[n / 2 - 1] + col[n / 2]) / 2;
  }
  const nk = new Float64Array(k), zs = new Float64Array(k * C), ab = new Float64Array(k * C), tot = new Float64Array(C);
  for (let i = 0; i < n; i++) {
    const L = lab[i];
    nk[L]++;
    for (let j = 0; j < C; j++) {
      const x = xp[i * nCh + cols[j]], z = (x - mean[j]) / sd[j];
      zs[L * C + j] += z; tot[j] += z;
      if (x > med[j]) ab[L * C + j] += 1;
    }
  }
  const out = [], diff = new Float64Array(C);
  for (let i = 0; i < k; i++) {
    const rest = Math.max(n - nk[i], 1.0);
    for (let j = 0; j < C; j++) diff[j] = zs[i * C + j] / nk[i] - (tot[j] - zs[i * C + j]) / rest;
    const top = argsortDesc(diff).slice(0, N_MARKERS);
    out.push(top.filter((j) => diff[j] > 0).map((j) => ({
      gene: names[cols[j]], lfc: pyRound(diff[j], 2), pct: pyRound(ab[i * C + j] / nk[i], 2) })));
  }
  return out;
}
