// 10x MEX folders (matrix.mtx[.gz] + barcodes.tsv[.gz] + features.tsv[.gz] | genes.tsv[.gz]) and
// MatrixMarket coordinate files, streamed (a 10^8-nnz matrix never sits in RAM as text).
//
//   const mex = await openMex(tree, 'outs/filtered_feature_bc_matrix')
//   mex.barcodes (string[]), mex.features [{ id, name, type }], mex.header { rows, cols, nnz, field, symmetry }
//   for await (const b of mex.batches()) { b.row, b.col (Int32Array, 0-based), b.val (Float64Array), b.n }
//   await mex.readAll({ maxNnz })  -> { row, col, val, n }   (refuses above maxNnz, default 50 M)
import { csvBatches } from './csv.js';
import { decodeText } from './bytes.js';

async function firstLines(stream, maxLines = 64) {
  const reader = stream.getReader();
  let text = '';
  const dec = new TextDecoder();
  try {
    while (text.split('\n').length <= maxLines) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (text.length > 1 << 20) break;
    }
  } finally { try { await reader.cancel(); } catch (_) {} }
  return text.split('\n').slice(0, maxLines);
}

/** MatrixMarket header: { rows, cols, nnz, field, symmetry, format }. */
export async function mtxHeader(stream) {
  const lines = await firstLines(stream);
  const banner = lines[0] || '';
  const m = /^%%MatrixMarket\s+matrix\s+(\w+)\s+(\w+)\s+(\w+)/i.exec(banner);
  if (!m) throw new Error('not a MatrixMarket file (no %%MatrixMarket banner)');
  const [, format, field, symmetry] = m.map((s) => s.toLowerCase());
  if (format !== 'coordinate') throw new Error(`MatrixMarket ${format} format is not supported (only coordinate)`);
  const size = lines.slice(1).find((l) => l.trim() && !l.startsWith('%'));
  const [rows, cols, nnz] = size.trim().split(/\s+/).map(Number);
  return { rows, cols, nnz, field, symmetry, format };
}

/**
 * Stream the entries of a coordinate MatrixMarket file as 0-based COO batches.
 * Symmetric matrices are NOT expanded (entries come as stored); header.symmetry says so.
 */
export async function* mtxBatches(stream, { batchRows = 1 << 20, signal, onProgress } = {}) {
  let first = true;
  let header = null;
  for await (const b of csvBatches(stream, {
    delimiter: ' ', header: false, comment: '%', names: ['i', 'j', 'v'],
    types: { i: 'f64', j: 'f64', v: 'f64' }, batchRows, signal, onProgress,
  })) {
    let s = 0;
    const I = b.data.i, J = b.data.j, V = b.data.v;
    if (first) {
      header = { rows: I[0], cols: J[0], nnz: V[0] };
      s = 1; first = false;
    }
    const n = b.rows - s;
    const row = new Int32Array(n), col = new Int32Array(n), val = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      row[k] = I[k + s] - 1; col[k] = J[k + s] - 1;
      const v = V[k + s];
      val[k] = v === v ? v : 1;            // 'pattern' matrices have no value column
    }
    yield { row, col, val, n, header };
  }
}

function findFirst(tree, dir, names) {
  for (const nm of names) {
    const p = (dir ? dir.replace(/\/+$/, '') + '/' : '') + nm;
    if (tree.has(p)) return p;
  }
  return null;
}

/** Open a 10x MEX folder in the tree. */
export async function openMex(tree, dir) {
  const mtx = findFirst(tree, dir, ['matrix.mtx.gz', 'matrix.mtx']);
  if (!mtx) throw new Error(`${dir}: no matrix.mtx(.gz)`);
  const bc = findFirst(tree, dir, ['barcodes.tsv.gz', 'barcodes.tsv']);
  const ft = findFirst(tree, dir, ['features.tsv.gz', 'features.tsv', 'genes.tsv.gz', 'genes.tsv']);
  const header = await mtxHeader(await tree.stream(mtx, { gunzip: true }));
  const barcodes = bc ? decodeText(await tree.bytes(bc)).split('\n').map((s) => s.replace(/\r$/, '').split('\t')[0]).filter((s, i, a) => s !== '' || i < a.length - 1) : null;
  if (barcodes && barcodes.length && barcodes[barcodes.length - 1] === '') barcodes.pop();
  let features = null;
  if (ft) {
    const lines = decodeText(await tree.bytes(ft)).split('\n').map((s) => s.replace(/\r$/, ''));
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    features = lines.map((l) => { const f = l.split('\t'); return { id: f[0], name: f[1] ?? f[0], type: f[2] ?? 'Gene Expression' }; });
  }
  return {
    dir, matrixPath: mtx, header, barcodes, features,
    batches: async function* (opts) { yield* mtxBatches(await tree.stream(mtx, { gunzip: true }), opts); },
    async readAll({ maxNnz = 50e6 } = {}) {
      if (header.nnz > maxNnz) throw new Error(`${mtx}: ${header.nnz} entries is above maxNnz ${maxNnz}; stream it with batches()`);
      const row = new Int32Array(header.nnz), col = new Int32Array(header.nnz), val = new Float64Array(header.nnz);
      let o = 0;
      for await (const b of this.batches()) { row.set(b.row, o); col.set(b.col, o); val.set(b.val, o); o += b.n; }
      return { row: row.subarray(0, o), col: col.subarray(0, o), val: val.subarray(0, o), n: o };
    },
  };
}
