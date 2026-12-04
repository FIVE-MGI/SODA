// Public API of the analysis step (docs/contracts/analysis.md).
//
//   analyseLayer(layer, sink, opts) -> manifest "umap" entry (with "celltypes") | null
//
// Runs, for one RNA expression layer, what SODA's export does after positions/binqc/hvg (export.py order):
// whole-section UMAP + Leiden + markers (sectionumap.py), the lab's own clusters (userclusters.py, when
// opts.user is given), suggested cell types (celltypes.py). Writes expr/<key>/umap/* through `sink`.
//
//   analyseProteinLayer(sink, grid, opts) -> entry | null      protein grid / protein cells layers

import { writeSectionUmap, writeFeatureUmap } from "./sectionumap.js";
import { rnaCelltypes, proteinCelltypes } from "./celltypes.js";
import { applyUserClusters } from "./userclusters.js";
import { now } from "./numeric.js";

export { writeSectionUmap, writeFeatureUmap } from "./sectionumap.js";
export { rnaCelltypes, proteinCelltypes } from "./celltypes.js";
export { applyUserClusters, readTable, parseCsv, matchBarcodes } from "./userclusters.js";
export { selectHvg, layerBasics } from "./hvg.js";
export { readH5adTable } from "./h5adtable.js";

const enc = (o) => new TextEncoder().encode(JSON.stringify(o));

async function writeCelltypes(sink, dir, ct) {
  await sink.write(`${dir}celltype.bin`, ct.bin);
  await sink.write(`${dir}celltypes.json`, enc(ct.json));
}

// layer: { key, genes, nBins, xy, indptr, indices, data, barcodes? } (gene-major CSR, see the contract),
//        or the core's ExprLayer (src/expr/layer.js; its CsrMatrix is streamed in gene blocks, never copied)
// opts: { markers: {set, file} | null, user: spec | null, log, onProgress, signal, timings, clusters? }
export async function analyseLayer(layer, sink, opts = {}) {
  const log = opts.log || (() => {}), T = opts.timings || (opts.timings = {});
  const dir = `expr/${layer.key}/umap/`;
  let t = now();
  const u = await writeSectionUmap(layer, sink, { ...opts, dir, timings: T });
  T.section = now() - t;
  if (!u) {
    // no SODA UMAP; a user embedding can still be attached (the platform's own groups have none: left out)
    if (opts.user && opts.user.platform && !opts.user.umap) { log(`[userclusters] ${layer.key}: no UMAP, so the platform's cell groups are left out`); return null; }
    if (opts.user) return (await applyUserClusters(layer, sink, opts.user, { log, dir, soda: null })).entry;
    return null;
  }
  let entry = u.entry, index = u.index, rowLabels = u.rowLabels;
  const sodaClusterings = u.index.clusterings.map((c, i) => ({ entry: c, labels: u.rowLabels[i] }));
  let clusterings = sodaClusterings;
  if (opts.user) {
    t = now();
    const r = await applyUserClusters(layer, sink, opts.user, { log, dir, soda: u });
    T.userclusters = now() - t;
    entry = r.entry; index = r.index;
    clusterings = r.clusterings;   // user's then SODA's (unless replaced), with labels per row
  }
  if (opts.markers) {
    t = now();
    const ct = await rnaCelltypes({ layer, libAll: u.state.lib, bins: u.state.bins, embRows: u.state.embRows,
      nRows: u.state.nRows, clusterings, markerSet: opts.markers.set, markerFile: opts.markers.file, log });
    T.celltypes = now() - t;
    if (ct) {
      await writeCelltypes(sink, dir, ct);
      entry = { ...entry, celltypes: ct.entry };
    }
  }
  void index; void rowLabels;
  return entry;
}

// grid: { key, xp, n, nCh, names, embedCols, markerCols, features?, keep?, usable, flags?, extraParams?, sample? }
export async function analyseProteinLayer(sink, grid, opts = {}) {
  const dir = `expr/${grid.key}/umap/`, log = opts.log || (() => {});
  const u = await writeFeatureUmap(sink, grid.xp, grid.n, grid.nCh, grid.names, grid.embedCols, grid.markerCols,
    { ...opts, key: grid.key, dir, features: grid.features, keep: grid.keep, sample: grid.sample, extraParams: grid.extraParams });
  if (!u) return null;
  let entry = u.entry;
  if (opts.markers) {
    const emb = new Uint8Array(grid.n);
    for (const i of u.state.keep) emb[i] = 1;
    const ct = proteinCelltypes({ key: grid.key, xp: grid.xp, n: grid.n, nCh: grid.nCh, channels: grid.names,
      usable: grid.usable, emb, clusterings: u.index.clusterings.map((c, i) => ({ entry: c, labels: u.rowLabels[i] })),
      markerSet: opts.markers.set, markerFile: opts.markers.file, flags: grid.flags || null, log });
    if (ct) {
      await writeCelltypes(sink, dir, ct);
      entry = { ...entry, celltypes: ct.entry };
    }
  }
  return entry;
}
