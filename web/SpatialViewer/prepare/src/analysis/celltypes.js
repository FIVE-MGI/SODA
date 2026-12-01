// Suggested cluster names from marker lists: SODA's celltypes.py (AGPL-3.0, like this project).
//
//   umap/celltypes.json  {markerSet, [modality], types, rule, clusterings: {"<res>" | "<user id>": [...]}}
//   umap/celltype.bin    uint8 per positions.bin row: type index, 254 = embedded but no type, 255 = not embedded
//
// Marker lists: reference/soda-main-viewer/markers/*.json (the same files SODA's viewer serves).
// The marker list's "modality" decides which rule runs: RNA lists ("rna" or none) only on RNA layers,
// "protein" lists only on protein layers, as celltypes.write_celltypes / write_celltypes_protein.

import { pyRound, mean64, std64, argsortDesc } from "./numeric.js";
import { geneSource, geneRuns } from "./hvg.js";

export const MIN_GENES = 2;
export const MIN_DETECT = 0.005;
export const BIN_MIN = 0.25;
export const HIGH = 0.5, MEDIUM = 0.3, LOW = 0.15;
export const NO_TYPE = 254, NOT_EMBEDDED = 255, NO_CLUSTER = 0xffff;
export const PROTEIN_MIN_CHANNELS = 1, PROTEIN_BIN_MIN = 0.5, ARTEFACT_SHARE = 0.5;
export const ARTEFACT_NAME = "Artefact? (fold / edge)";
export const FLAG_BRIGHT = 1;
const MIN_UMI = 10;

export function ruleText() {
  return "Each embedded bin (>= 10 UMI): log1p CP10k of each marker gene, z-scored over the embedded bins " +
    "(population sd), averaged per type; the bin's type is the best-scoring one if its score >= 0.25, else none. " +
    "A marker gene counted in fewer than 0.5% of those bins is left out as rare. A type needs >= 2 genes left to " +
    "be scored. Per cluster, pct = share of its bins of each type (none counts in the denominator). high: top pct " +
    ">= 0.5 and >= 2x the second; medium: >= 0.3; low: >= 0.15 (shown as 'maybe'); otherwise Unclear.";
}

export function typeMin(ms, t) {
  return Math.trunc(Number(t.min != null ? t.min : ms.minChannels != null ? ms.minChannels : PROTEIN_MIN_CHANNELS));
}

export function ruleTextProtein(ms) {
  const types = (ms && ms.types) || [];
  let mins = [...new Set(types.map((t) => typeMin(ms || {}, t)))].sort((a, b) => a - b);
  if (!mins.length) mins = [PROTEIN_MIN_CHANNELS];
  const need = mins.length === 1
    ? `>= ${mins[0]} channel${mins[0] > 1 ? "s" : ""} present`
    : `>= ${ms.minChannels != null ? ms.minChannels : PROTEIN_MIN_CHANNELS} channels present (some types, marked with their own minimum, need fewer)`;
  return "Protein rule. Each square: x = its mean intensity per marker channel with the slide's background taken off, " +
    "divided by the channel's 99.5th percentile over the tissue and put through asinh (0 = background, 1 = the 99.5th " +
    "percentile); z-scored over the squares (population sd) and averaged over the type's channels (no log / CP10k, no " +
    "rare-channel drop). The square's type is the best-scoring one if its score >= 0.5, else none. Channel names are " +
    "matched ignoring case, number prefixes, fluorophore tags and listed aliases. A channel the panel lacks is 'absent'; " +
    `one that is flat over the tissue is left out as 'flat'. A type needs ${need} to be scored. Per cluster, pct = share ` +
    "of its squares of each type (none counts in the denominator). high: top pct >= 0.5 and >= 2x the second; medium: " +
    ">= 0.3; low: >= 0.15 (shown as 'maybe'); otherwise Unclear. A cluster with more than 50% of its squares flagged " +
    "'everything bright' (folds, bubbles, edges) is suggested as 'Artefact? (fold / edge)'.";
}

// Python's str.upper() for gene names (ASCII and common Unicode alike)
const up = (s) => String(s).toUpperCase();

export function matchGenes(types, genes) {
  const first = new Map();
  genes.forEach((g, i) => { const k = up(g); if (!first.has(k)) first.set(k, i); });
  return types.map((t) => {
    const cols = [], found = [], missing = [];
    for (const g of t.genes) {
      const j = first.get(up(g));
      if (j === undefined) missing.push({ gene: g, reason: "absent" });
      else { cols.push(j); found.push(genes[j]); }
    }
    return { name: t.name, cols, genes: found, missing };
  });
}

// = celltypes.norm_name (= lasso_worker.js normName)
const NN_LEAD = /^\s*\d+\s*[_\-.:)]\s*/;
const NN_TAG = /(?:[\s_\-]+|\s*\()(?:opal\s*\d+|atto\s*\d+|af\s*\d+|alexa(?:\s*fluor)?\s*\d+|cy\s*\d(?:\.\d)?|fitc|tritc|pe|apc|ffpe|405|488|514|520|532|546|555|568|570|594|620|647|650|660|680|690|700|750|780|790)\)?\s*$/i;
export function normName(s) {
  s = String(s).replace(NN_LEAD, "");
  for (;;) { const t = s.replace(NN_TAG, ""); if (t === s || !t.trim()) break; s = t; }
  return s.replace(/[\s_\-.]/g, "").toLowerCase();
}

export function matchChannels(types, channels, aliases) {
  const first = new Map();
  channels.forEach((c, i) => { const k = normName(c); if (!first.has(k)) first.set(k, i); });
  aliases = aliases || {};
  return types.map((t) => {
    const cols = [], found = [], missing = [];
    for (const g of t.genes) {
      let j;
      for (const k of [normName(g), ...(aliases[g] || []).map(normName)]) if (first.has(k)) { j = first.get(k); break; }
      if (j === undefined || cols.includes(j)) missing.push({ gene: g, reason: "absent" });
      else { cols.push(j); found.push(channels[j]); }
    }
    return { name: t.name, cols, genes: found, missing };
  });
}

// score[bin * T + t] (NaN for types not scored) from per-column z vectors; np.mean over the list axis 0 =
// a running sum in list order, then / count
function scoreFromZ(matched, z, n, minOf) {
  const T = matched.length, score = new Float64Array(n * T).fill(NaN), scored = new Uint8Array(T);
  matched.forEach((t, ti) => {
    const cols = t.cols.filter((c) => z.has(c));
    t.used = t.genes.filter((g, i) => z.has(t.cols[i]));
    t.rest = t.genes.filter((g, i) => !z.has(t.cols[i]));
    if (cols.length >= minOf(ti)) {
      for (let b = 0; b < n; b++) {
        let s = z.get(cols[0])[b];
        for (let q = 1; q < cols.length; q++) s += z.get(cols[q])[b];
        score[b * T + ti] = s / cols.length;
      }
      scored[ti] = 1;
    }
  });
  return { score, scored };
}

export function bestType(score, scored, n, T, binMin = BIN_MIN) {
  const best = new Uint8Array(n).fill(NO_TYPE);
  if (!scored.some((x) => x)) return best;
  for (let b = 0; b < n; b++) {
    let arg = 0, mx = scored[0] ? score[b * T] : -Infinity;      // np.argmax: the first maximum
    for (let t = 1; t < T; t++) {
      const v = scored[t] ? score[b * T + t] : -Infinity;
      if (v > mx) { mx = v; arg = t; }
    }
    if (mx >= binMin) best[b] = arg;
  }
  return best;
}

// celltypes.summarise_clusters(lab, best, score, scored, names, k); sel = indices into the scored bins
export function summariseClusters(lab, best, score, scored, names, k, sel = null) {
  const T = names.length, out = [];
  const idx = sel || Array.from({ length: lab.length }, (_, i) => i);
  if (k == null) { k = 0; for (const i of idx) if (lab[i] + 1 > k) k = lab[i] + 1; }
  const members = Array.from({ length: k }, () => []);
  for (const i of idx) if (lab[i] < k) members[lab[i]].push(i);
  for (let ci = 0; ci < k; ci++) {
    const m = members[ci], nb = m.length;
    const pct = new Float64Array(T);
    for (const i of m) if (best[i] < T) pct[best[i]] += 1;
    for (let t = 0; t < T; t++) pct[t] /= Math.max(nb, 1);
    const order = argsortDesc(pct);
    const top = order[0], sec = T > 1 ? order[1] : null;
    const p1 = pct[top], p2 = sec != null ? pct[sec] : 0.0;
    const conf = p1 >= HIGH && p1 >= 2 * p2 ? "high" : p1 >= MEDIUM ? "medium" : p1 >= LOW ? "low" : "none";
    const suggest = conf === "high" || conf === "medium" ? names[top] : conf === "low" ? `maybe ${names[top]}` : "Unclear";
    const ms = [];
    for (let t = 0; t < T; t++) {
      if (scored[t] && nb) {
        const v = new Float64Array(nb);
        for (let q = 0; q < nb; q++) v[q] = score[m[q] * T + t];
        ms.push(pyRound(mean64(v), 3));
      } else ms.push(null);
    }
    out.push({ cluster: ci, suggest, top: names[top], pct: pyRound(p1, 3),
      second: sec != null ? names[sec] : null, pct2: pyRound(p2, 3), confidence: conf, meanScore: ms });
  }
  return out;
}

function typesJson(matched, scored, extraReason, minOf, withMin) {
  return matched.map((t, ti) => {
    const e = { name: t.name, genes: t.used, missing: [...t.missing, ...t.rest.map((g) => ({ gene: g, reason: extraReason }))],
      scored: !!scored[ti] };
    if (withMin) e.min = minOf(ti);
    if (!scored[ti]) {
      const what = withMin ? "channels" : "genes";
      e.reason = `${t.used.length} of ${t.used.length + e.missing.length} ${what} measurable here, needs ${minOf(ti)}`;
    }
    return e;
  });
}

// RNA (celltypes.write_celltypes). Inputs, all in memory:
//   layer (gene-major CSR), libAll: float32 per layer bin (np.bincount over the CSR), bins: the layer
//   bins SODA's UMAP embedded (ascending), embRows: their positions.bin rows, nRows,
//   clusterings: [{entry (index.json clustering), labels: Uint16Array per positions.bin row}],
//   markerSet: parsed JSON, markerFile: "markers/<name>.json".
// Returns { json, bin: Uint8Array(nRows), entry } or null when the list is not an RNA list.
export async function rnaCelltypes({ layer, libAll, bins, embRows, nRows, clusterings, markerSet, markerFile, log = () => {} }) {
  const ms = markerSet;
  if ((ms.modality || "rna") !== "rna") {
    log(`[celltypes] ${layer.key}: marker list ${markerFile} is for '${ms.modality}', this layer is RNA - skipped`);
    return null;
  }
  const matched = matchGenes(ms.types, layer.genes);
  const names = matched.map((t) => t.name);
  if (names.length >= NO_TYPE) throw new Error(`[celltypes] ${names.length} types: celltype.bin holds at most ${NO_TYPE}`);
  const n = bins.length, pos = new Int32Array(layer.nBins).fill(-1);
  for (let i = 0; i < n; i++) pos[bins[i]] = i;
  const lib = new Float64Array(n);
  for (let i = 0; i < n; i++) lib[i] = libAll[bins[i]];
  const z = new Map();
  const colsAll = [...new Set(matched.flatMap((t) => t.cols))].sort((a, b) => a - b);
  const src = geneSource(layer);
  for await (const { m0, m1, indices, data, base } of geneRuns(src, colsAll)) for (let col = m0; col < m1; col++) {
    const c = new Float64Array(n);
    for (let q = Number(src.indptr[col]) - base, e = Number(src.indptr[col + 1]) - base; q < e; q++) {
      const r = pos[indices[q]];
      if (r >= 0) c[r] = data[q];
    }
    let nzc = 0;
    for (let i = 0; i < n; i++) if (c[i] !== 0) nzc++;
    if (nzc < MIN_DETECT * n) continue;
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.log1p(c[i] / lib[i] * 1e4);
    const mu = mean64(x), sd = std64(x, mu);
    if (sd > 0) { for (let i = 0; i < n; i++) x[i] = (x[i] - mu) / sd; z.set(col, x); }
  }
  const T = names.length;
  const { score, scored } = scoreFromZ(matched, z, n, () => MIN_GENES);
  const best = bestType(score, scored, n, T, BIN_MIN);
  const types = typesJson(matched, scored, "rare", () => MIN_GENES, false);
  const rowToEmb = new Int32Array(nRows).fill(-1);
  for (let i = 0; i < n; i++) rowToEmb[embRows[i]] = i;
  const out = {};
  for (const { entry: c, labels } of clusterings) {
    const lab = new Int32Array(n);
    for (let i = 0; i < n; i++) lab[i] = labels[embRows[i]];
    if (c.source === "user") {
      const sel = [];
      for (let i = 0; i < n; i++) if (lab[i] !== NO_CLUSTER) sel.push(i);
      out[c.id] = summariseClusters(lab, best, score, scored, names, c.n, sel);
      continue;
    }
    let mx = -1;
    for (let i = 0; i < n; i++) { if (lab[i] === NO_CLUSTER) throw new Error(`[celltypes] ${c.file} does not match coords.bin`); if (lab[i] > mx) mx = lab[i]; }
    if (mx + 1 !== c.n) throw new Error(`[celltypes] ${c.file} does not match index.json`);
    out[pyG(c.resolution)] = summariseClusters(lab, best, score, scored, names);
  }
  const json = { markerSet: { name: ms.name ?? null, version: ms.version ?? null, file: markerFile }, types,
    rule: ruleText(), clusterings: out };
  const bin = new Uint8Array(nRows).fill(NOT_EMBEDDED);
  for (let i = 0; i < n; i++) bin[embRows[i]] = best[i];
  let typed = 0;
  for (let i = 0; i < n; i++) if (best[i] < NO_TYPE) typed++;
  log(`[celltypes] ${layer.key}: ${scored.reduce((a, b) => a + b, 0)}/${T} types scored, ${typed}/${n} bins typed`);
  return { json, bin, entry: { nTypes: T, markerSet: ms.name ?? null } };
}

// Protein (celltypes.write_celltypes_protein). xp: rows x channels (row-major, every positions.bin row),
// usable: per channel (false = flat over the tissue), emb: Uint8Array per row (embedded), clusterings as
// above, flags: protgrid qc_flags (Uint8Array per row) or null.
export function proteinCelltypes({ key = "", xp, n, nCh, channels, usable, emb, clusterings, markerSet, markerFile, flags = null, log = () => {} }) {
  const ms = markerSet;
  if (ms.modality !== "protein") {
    log(`[celltypes] ${key}: marker list ${markerFile} has no "modality": "protein" - skipped`);
    return null;
  }
  const matched = matchChannels(ms.types, channels, ms.aliases);
  const mins = ms.types.map((t) => typeMin(ms, t));
  const names = matched.map((t) => t.name), T = names.length;
  if (T >= NO_TYPE) throw new Error(`[celltypes] ${T} types: celltype.bin holds at most ${NO_TYPE}`);
  const z = new Map();
  for (const j of [...new Set(matched.flatMap((t) => t.cols))].sort((a, b) => a - b)) {
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = xp[i * nCh + j];
    const mu = mean64(x), sd = std64(x, mu);
    if (usable[j] && sd > 0) { for (let i = 0; i < n; i++) x[i] = (x[i] - mu) / sd; z.set(j, x); }
  }
  const { score, scored } = scoreFromZ(matched, z, n, (ti) => mins[ti]);
  const types = typesJson(matched, scored, "flat", (ti) => mins[ti], true);
  const best = bestType(score, scored, n, T, PROTEIN_BIN_MIN);
  const embIdx = [];
  for (let i = 0; i < n; i++) if (emb[i]) embIdx.push(i);
  const ne = embIdx.length;
  const sc = new Float64Array(ne * T), be = new Uint8Array(ne);
  embIdx.forEach((i, q) => { be[q] = best[i]; for (let t = 0; t < T; t++) sc[q * T + t] = score[i * T + t]; });
  const out = {};
  for (const { entry: c, labels } of clusterings) {
    const le = new Int32Array(ne);
    let mx = -1;
    embIdx.forEach((i, q) => {
      if ((labels[i] === NO_CLUSTER) !== !emb[i]) throw new Error(`[celltypes] ${key}: ${c.file} does not match index.json`);
      le[q] = labels[i]; if (le[q] > mx) mx = le[q];
    });
    if (mx + 1 !== c.n) throw new Error(`[celltypes] ${key}: ${c.file} does not match index.json`);
    const summ = summariseClusters(le, be, sc, scored, names);
    if (flags) {
      for (const s of summ) {
        let cnt = 0, br = 0;
        embIdx.forEach((i, q) => { if (le[q] === s.cluster) { cnt++; if (flags[i] & FLAG_BRIGHT) br++; } });
        const share = cnt ? br / cnt : 0.0;
        s.artefact = pyRound(share, 3);
        if (share > ARTEFACT_SHARE) Object.assign(s, { suggest: ARTEFACT_NAME, confidence: "low", artefactRule: true });
      }
    }
    out[pyG(c.resolution)] = summ;
  }
  const json = { markerSet: { name: ms.name ?? null, version: ms.version ?? null, file: markerFile }, modality: "protein",
    types, rule: ruleTextProtein(ms), clusterings: out };
  const bin = new Uint8Array(n);
  for (let i = 0; i < n; i++) bin[i] = emb[i] ? best[i] : NOT_EMBEDDED;
  log(`[celltypes] ${key}: protein, ${scored.reduce((a, b) => a + b, 0)}/${T} types scored`);
  return { json, bin, entry: { nTypes: T, markerSet: ms.name ?? null, modality: "protein" } };
}

// Python's f"{x:g}" for the resolutions (0.3, 0.6, 1.0 -> "0.3", "0.6", "1")
export function pyG(x) { return String(Number(Number(x).toPrecision(6))); }
