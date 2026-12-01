// The expression layer: what a format adapter hands the core. The browser twin of SODA's cache layer
// (expr._write_layer / ExprReader, reference/soda-main/expr.py). Contract: docs/contracts/layer.md.
//
//   layer = makeLayer({ meta, xy, barcodes, genes, matrix, totals? })
//     meta      the cache manifest entry, in SODA's key order (pyFloat() where Python has a float)
//     xy        Float32Array(2 * nBins), x,y per barcode in full-resolution image pixels, NaN = no position
//     barcodes  string[] (or null): the id of every barcode, in xy order
//     genes     string[]: gene names, CSR major order
//     matrix    CsrMatrix genes x barcodes (csr.js): float32 counts, each gene's barcodes ascending
//     totals    Float32Array(G) per-gene sum; computed from the matrix (numpy's float32 reduceat) when absent
//
// "Rows" (positions.bin, region.bin, binqc/, hvg/, umap/, ids) are the barcodes with a non-NaN x, in order.

import { F, reduceatSegF32, pyRound } from './num.js';
import { pyFloat } from './pyjson.js';

export class ExprLayer {
  constructor({ meta, xy, barcodes = null, genes, matrix, totals }) {
    this.meta = meta;
    this.xy = xy;
    this.barcodes = barcodes;
    this.genes = genes;
    this.matrix = matrix;
    this.totals = totals;
    this.nBins = xy.length / 2;
    if (matrix.nMajor !== genes.length) throw new Error(`layer ${meta.key}: ${genes.length} gene names for ${matrix.nMajor} matrix rows`);
    if (matrix.nMinor !== this.nBins) throw new Error(`layer ${meta.key}: matrix has ${matrix.nMinor} columns, xy ${this.nBins} rows`);
    if (barcodes && barcodes.length !== this.nBins) throw new Error(`${barcodes.length} barcodes for ${this.nBins} rows`);
    // rows of positions.bin
    let n = 0;
    this.rowOf = new Int32Array(this.nBins);            // barcode -> row (-1: no position)
    for (let i = 0; i < this.nBins; i++) this.rowOf[i] = this.xy[2 * i] === this.xy[2 * i] ? n++ : -1;
    this.nRows = n;
  }
  get key() { return this.meta.key; }
  /** positions.bin content: x,y of the barcodes with a position (ExprReader.positions). */
  positions() {
    const out = new Float32Array(this.nRows * 2);
    for (let i = 0, r = 0; i < this.nBins; i++) if (this.rowOf[i] >= 0) { out[2 * r] = this.xy[2 * i]; out[2 * r + 1] = this.xy[2 * i + 1]; r++; }
    return out;
  }
  /** ids of the rows (layerids.layer_ids), or null when the layer has no barcodes. */
  rowIds() {
    if (!this.barcodes) return null;
    const out = [];
    for (let i = 0; i < this.nBins; i++) if (this.rowOf[i] >= 0) out.push(String(this.barcodes[i]));
    return out;
  }
  async free() { await this.matrix.free(); }
}

export async function makeLayer({ meta, xy, barcodes = null, genes, matrix, totals = null }) {
  if (!totals) totals = await geneTotals(matrix);
  return new ExprLayer({ meta, xy, barcodes, genes, matrix, totals });
}

/** csr.sum(axis=1).astype(float32) of a float32 scipy CSR: np.add.reduceat per gene (first + pairwise rest). */
export async function geneTotals(matrix) {
  const t = new Float32Array(matrix.nMajor);
  for await (const blk of matrix.iter()) {
    for (let g = blk.m0; g < blk.m1; g++) {
      const a = matrix.indptr[g] - blk.base, b = matrix.indptr[g + 1] - blk.base;
      t[g] = b > a ? reduceatSegF32(blk.data, a, b) : 0;
    }
  }
  return t;
}

/** expr._move_xy on float32 xy (in place): crop first (outside -> NaN), then flip about the cropped image. */
export function moveXy(xy, cropBox, flip, imageSize, log = () => {}) {
  const n = xy.length / 2;
  let w = null, h = null;
  if (cropBox) {
    const [x0, y0, x1, y1] = cropBox;
    let kept = 0;
    for (let i = 0; i < n; i++) {
      const x = xy[2 * i], y = xy[2 * i + 1];
      const outside = x < x0 || x > x1 || y < y0 || y > y1;
      if (outside) { xy[2 * i] = NaN; xy[2 * i + 1] = NaN; } else { xy[2 * i] = F(x - x0); xy[2 * i + 1] = F(y - y0); kept++; }
    }
    w = x1 - x0; h = y1 - y0;
    log(`[expr]   crop: ${kept} of ${n} bins kept`);
  }
  if (flip) {
    if (w === null) {
      if (!imageSize) throw new Error('flip without a crop needs image_size');
      [w, h] = imageSize;
    }
    if (flip.includes('h')) for (let i = 0; i < n; i++) xy[2 * i] = F(w - xy[2 * i]);
    if (flip.includes('v')) for (let i = 0; i < n; i++) xy[2 * i + 1] = F(h - xy[2 * i + 1]);
    log(`[expr]   flip ${flip} applied to bin positions`);
  }
  return xy;
}

/**
 * expr.build_cell_layer: a cell-segmented platform's cells as an expression layer.
 * xyUm: Float64Array(2n) centroids in µm in the image frame (NaN = none); matrix: genes x cells CsrMatrix.
 */
export async function buildCellLayer({ xyUm, pixelSizeUm, matrix, genes, key = 'cells', label = 'Cells',
  cellDiameterUm = null, extra = {}, barcodes = null, log = () => {} }) {
  if (!pixelSizeUm || pixelSizeUm <= 0) throw new Error('a cells layer needs the pixel size (µm per pixel)');
  const n = matrix.nMinor, G = matrix.nMajor;
  if (genes.length !== G) throw new Error(`${genes.length} gene names for a matrix with ${G} columns`);
  const xy = new Float32Array(2 * n);
  for (let i = 0; i < 2 * n; i++) xy[i] = xyUm[i] / pixelSizeUm;
  const dUm = cellDiameterUm && cellDiameterUm > 0 ? +cellDiameterUm : 10.0;
  const meta = {
    key, label, kind: 'cells', nBins: n, nGenes: G, binSizeUm: null, cellDiameterUm: pyFloat(pyRound(dUm, 2)),
    spotDiameterPx: pyFloat(dUm / pixelSizeUm), micronsPerPixel: pyFloat(pixelSizeUm), imageScale: pyFloat(1.0), ...extra,
  };
  const layer = await makeLayer({ meta, xy, barcodes, genes, matrix });
  log(`[expr] ${key}: ${n} cells x ${G} genes, nnz ${matrix.nnz}, dot ${dUm.toFixed(1)} µm`);
  return layer;
}
