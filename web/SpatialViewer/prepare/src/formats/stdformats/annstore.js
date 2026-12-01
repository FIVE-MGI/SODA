// AnnData files (.h5ad through src/input's openH5, AnnData-Zarr v2 / v3 through openZarr): the browser twin
// of SODA's annstore.py (reference/soda-main, AGPL-3.0 like this project). No anndata: the on-disk encoding
// is read directly, one dataset at a time; the count matrix is streamed in row blocks (rowBlocks), never held
// whole.
//
//   const ad = await openAnnFile(tree, path, what)    path: an .h5ad file or an AnnData .zarr folder in the tree
//   ad.obsNames / ad.varNames / ad.nObs / ad.nVar
//   await ad.columns(df) / ad.column(df, name) -> Column        df: 'obs', 'var', 'raw/var'
//   await ad.obsm(key) -> { data: Float64Array(n * k), n, k } | null
//   await ad.dict(path) / ad.image(path) / ad.has(path) / ad.keys(path) / ad.isGroup(path) / ad.attrs(path)
//   ad.matrixInfo(where) -> { layout: 'csr' | 'csc' | 'dense', shape }
//   for await (const b of ad.rowBlocks(where)) { b.r0, b.r1, b.indptr (Float64Array, local), b.indices, b.data (float32) }
//   ad.close()
//
// Encodings: dataframe (_index, column-order), categorical (codes + categories), the anndata 0.7 categorical
// (codes whose "categories" attribute is an HDF5 object reference: read from <df>/__categories/<name>, where
// anndata 0.7 always puts it), string-array, array, nullable-integer / -boolean / -string-array, csr_matrix,
// csc_matrix (and h5sparse_format), dense arrays, dict, scalars. Refusals throw StdFormatError with SODA's text.

import { openH5 } from '../../input/h5.js';
import { openZarr } from '../../input/zarr.js';
import { floatRepr } from '../../expr/pyjson.js';
import { StdFormatError, zarrVersion, joinPath } from './ngff.js';

const fail = (m) => { throw new StdFormatError(m); };
const BLOCK_NNZ = 1 << 22;            // CSR row blocks of about this many stored values
const DENSE_BLOCK_VALUES = 1 << 24;   // dense X: row blocks of about this many cells (annstore.ROW_BLOCK = 20000 rows)

/** Python str() of one value as numpy's tolist() hands it over (floats as repr, bigints as decimal). */
export function pyStr(v, kind) {
  if (typeof v === 'string') return v;
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  if (typeof v === 'number') {
    if (kind === 'f') return floatRepr(v);
    if (kind === 'b') return v ? 'True' : 'False';
    return String(v);
  }
  return String(v);
}

/** dtype kind of a typed array / array: 'f' | 'i' | 'u' | 'b' | 'O' */
function kindOf(arr, dtype) {
  if (dtype === 'bool' || dtype === '|b1' || dtype === 'b1') return 'b';
  if (Array.isArray(arr)) return 'O';
  if (arr instanceof Float32Array || arr instanceof Float64Array) return 'f';
  if (arr instanceof BigUint64Array || arr instanceof Uint8Array || arr instanceof Uint16Array || arr instanceof Uint32Array) return 'u';
  return 'i';
}

/** One dataframe column: plain values (`values`, `kind`), or categories with integer codes (-1 = NA). */
export class Column {
  constructor({ values = null, kind = 'O', codes = null, categories = null, catKind = 'O', ordered = false, encoding = '' }) {
    Object.assign(this, { values, kind, codes, categories, catKind, ordered, encoding });
  }
  get isCategorical() { return this.codes !== null; }
  get isText() { return this.values !== null && this.kind === 'O'; }
  get length() { return this.isCategorical ? this.codes.length : this.values.length; }
  /** Every row as text ("NA" for a missing value): annstore.Column.strings. */
  strings() {
    if (this.isCategorical) {
      const cats = Array.from(this.categories, (c) => pyStr(c, this.catKind));
      const out = new Array(this.codes.length);
      for (let i = 0; i < out.length; i++) { const c = this.codes[i]; out[i] = c >= 0 ? cats[c] : 'NA'; }
      return out;
    }
    const v = this.values, n = v.length, out = new Array(n);
    if (this.kind === 'f') {
      for (let i = 0; i < n; i++) {
        const x = Number(v[i]);
        out[i] = !Number.isFinite(x) ? 'NA' : Number.isInteger(x) ? BigInt(x).toString() : floatRepr(x);
      }
    } else if (this.kind === 'b') for (let i = 0; i < n; i++) out[i] = v[i] ? 'True' : 'False';
    else for (let i = 0; i < n; i++) out[i] = pyStr(v[i], this.kind);
    return out;
  }
  categoryStrings() { return Array.from(this.categories, (c) => pyStr(c, this.catKind)); }
}

// ------------------------------------------------------------------ backends (h5 / zarr) behind one async API
class H5Backend {
  constructor(h) { this.h = h; this.kind = 'h5ad'; }
  async nodeKind(p) { const k = this.h.kind(p); return k === 'group' ? 'group' : k === 'dataset' ? 'array' : null; }
  async keys(p) { return this.h.kind(p) === 'group' ? this.h.keys(p) : []; }
  async attrs(p) { return this.h.attrs(p) || {}; }
  async info(p) { const i = this.h.info(p); return { shape: i.shape, dtype: i.kind === 'bool' ? 'bool' : i.dtype }; }
  async read(p, ranges) {
    const v = this.h.read(p, ranges);
    if (v === null || v === undefined) return v;
    if (typeof v !== 'object') return [v];          // a scalar dataset
    return v;
  }
  close() { this.h.close(); }
}

class ZarrBackend {
  constructor(z) { this.z = z; this.kind = 'zarr'; this.arrays = new Map(); }
  async nodeKind(p) { try { return await this.z.kind(p); } catch (_) { return null; } }
  async keys(p) {
    if ((await this.nodeKind(p)) !== 'group') return [];
    const c = await this.z.children(p);
    return [...c.groups, ...c.arrays].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  async attrs(p) { return (await this.z.attrs(p)) || {}; }
  async arr(p) { if (!this.arrays.has(p)) this.arrays.set(p, await this.z.array(p)); return this.arrays.get(p); }
  async info(p) { const a = await this.arr(p); return { shape: a.shape, dtype: a.dtype }; }
  async read(p, ranges) { const a = await this.arr(p); return (await a.read(ranges)).data; }
  close() {}
}

function normAttrs(a) {
  const out = {};
  for (const [k, v] of Object.entries(a || {})) {
    if (ArrayBuffer.isView(v)) out[k] = Array.from(v, (x) => (typeof x === 'bigint' ? Number(x) : x));
    else out[k] = v;
  }
  return out;
}

// ------------------------------------------------------------------ the file
export async function openAnnFile(tree, path, what = 'anndata') {
  let be;
  const isDir = !tree.has(path) || tree.info(path)?.type !== 'file';
  if (isDir && (tree.children(path).dirs.length || tree.children(path).files.length)) {
    if (zarrVersion(tree, path) === null)
      fail(`[${what}] not a zarr folder (no .zgroup / zarr.json): the AnnData-Zarr store is a folder holding .zgroup (or zarr.json), obs/, var/ and X`);
    try { be = new ZarrBackend(await openZarr(tree, path)); }
    catch (e) { fail(`[${what}] ${String(e.message || e).replace('[zarr v3] ', 'zarr v3: ')}`); }
  } else {
    try { be = new H5Backend(await openH5(await tree.file(path))); }
    catch (e) {
      if (/readSync|worker/i.test(String(e.message))) throw e;
      fail(`[${what}] the file cannot be opened as HDF5: not an .h5ad file`);
    }
  }
  const ad = new AnnFile(be, what);
  await ad._init();
  return ad;
}

export class AnnFile {
  constructor(be, what) { this.be = be; this.what = what; this.kind = be.kind; }
  async _init() {
    const { what } = this;
    if (!(await this.has('obs')) || !(await this.has('var'))) { this.close(); fail(`[${what}] no obs / var: not an AnnData file`); }
    for (const k of ['obs', 'var']) {
      if (!(await this.isGroup(k))) {
        this.close();
        fail(`[${what}] ${k} is one table (a compound array): written by anndata older than 0.7. Open it with a current anndata / scanpy and save it again`);
      }
    }
    this.obsNames = await this.index('obs');
    this.varNames = await this.index('var');
    this.nObs = this.obsNames.length; this.nVar = this.varNames.length;
  }
  close() { if (this.be) { try { this.be.close(); } catch (_) { /* closed */ } } }

  // ---- nodes
  async has(p) { return (await this.be.nodeKind(p)) !== null; }
  async isGroup(p) { return (await this.be.nodeKind(p)) === 'group'; }
  async keys(p) { return this.be.keys(p); }
  async attrs(p) { return normAttrs(await this.be.attrs(p)); }
  async rawAttrs(p) { return this.be.attrs(p); }
  async enc(p) { return String((await this.attrs(p))['encoding-type'] || ''); }
  async info(p) { return this.be.info(p); }
  /** A whole dataset: typed array or string[] (C order), with its shape and dtype kind. */
  async array(p, ranges) {
    const inf = await this.be.info(p);
    const data = await this.be.read(p, ranges);
    return { data, shape: inf.shape, kind: kindOf(data, inf.dtype) };
  }

  // ---- dataframes
  async index(df) {
    const a = await this.attrs(df);
    let name = a._index ?? '_index';
    const ks = await this.keys(df);
    if (!ks.includes(name)) {
      name = ['_index', 'index', 'obs_names', 'var_names'].find((x) => ks.includes(x));
      if (!name) fail(`[${this.what}] a dataframe without its index (_index)`);
    }
    const { data, kind } = await this.array(joinPath(df, name));
    return Array.from(data, (x) => pyStr(x, kind));
  }

  async columns(df) {
    const a = await this.attrs(df);
    const idx = a._index ?? '_index';
    let order = a['column-order'];
    if (typeof order === 'string') order = [order];
    const ks = await this.keys(df);
    const names = Array.isArray(order) && order.length ? order.map(String) : ks.filter((k) => k !== idx && k !== '__categories');
    return names.filter((c) => ks.includes(c) && c !== idx);
  }

  async column(df, name) {
    const p = joinPath(df, name);
    const e = await this.enc(p);
    if (await this.isGroup(p)) {
      const ks = await this.keys(p);
      if (e === 'categorical' || (ks.includes('codes') && ks.includes('categories'))) {
        const codes = (await this.array(joinPath(p, 'codes'))).data;
        const c = await this.array(joinPath(p, 'categories'));
        return new Column({ codes: toIntCodes(codes), categories: c.data, catKind: c.kind,
          ordered: !!(await this.attrs(p)).ordered, encoding: 'categorical' });
      }
      if (e.startsWith('nullable') || (ks.includes('values') && ks.includes('mask'))) {
        const v = await this.array(joinPath(p, 'values'));
        const m = (await this.array(joinPath(p, 'mask'))).data;
        if (v.kind === 'O') {
          const vals = Array.from(v.data, (x) => pyStr(x, 'O'));
          for (let i = 0; i < vals.length; i++) if (m[i]) vals[i] = 'NA';
          return new Column({ values: vals, kind: 'O', encoding: e || 'nullable' });
        }
        const vals = new Float64Array(v.data.length);
        for (let i = 0; i < vals.length; i++) vals[i] = m[i] ? NaN : Number(v.data[i]);
        return new Column({ values: vals, kind: 'f', encoding: e || 'nullable' });
      }
      throw new ColumnError(`column of encoding '${e}'`);
    }
    const raw = await this.rawAttrs(p);
    const cref = raw.categories;
    if (this.kind === 'h5ad' && cref !== undefined && cref !== null && typeof cref === 'object' && !ArrayBuffer.isView(cref) && !Array.isArray(cref)) {
      // anndata 0.7: an object reference to <df>/__categories/<name>
      const cp = joinPath(joinPath(df, '__categories'), name);
      if (!(await this.has(cp))) throw new ColumnError('an anndata 0.7 categorical without its categories');
      const c = await this.array(cp);
      const codes = (await this.array(p)).data;
      return new Column({ codes: toIntCodes(codes), categories: c.data, catKind: c.kind, encoding: 'categorical-0.7' });
    }
    const v = await this.array(p);
    if (v.shape.length !== 1) throw new ColumnError(`a ${v.shape.length}-D column`);
    return new Column({ values: v.data, kind: v.kind, encoding: (await this.enc(p)) || 'array' });
  }

  // ---- arrays and matrices
  async obsmKeys() { return this.keys('obsm'); }
  async obsm(key) {
    if (!(await this.isGroup('obsm')) || !(await this.keys('obsm')).includes(key)) return null;
    const p = joinPath('obsm', key);
    if (await this.isGroup(p)) {                          // a dataframe in obsm (spatialdata-io sometimes)
      const cols = await this.columns(p);
      if (!cols.length) return null;
      const parts = [];
      for (const c of cols) parts.push(Float64Array.from((await this.column(p, c)).values, Number));
      const n = parts[0].length, k = parts.length, data = new Float64Array(n * k);
      for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) data[i * k + j] = parts[j][i];
      return { data, n, k, shape: [n, k] };
    }
    const a = await this.array(p);
    const data = Float64Array.from(a.data, Number);
    const n = a.shape[0] ?? 0, k = a.shape.length > 1 ? a.shape.slice(1).reduce((x, y) => x * y, 1) : 1;
    return { data, n, k, shape: a.shape };
  }

  /** What X / raw/X / layers/<name> is: { layout, shape } (refusals as annstore.matrix). */
  async matrixInfo(where) {
    if (!(await this.has(where))) fail(`[${this.what}] no ${where} in the AnnData file`);
    if (await this.isGroup(where)) {
      const a = await this.attrs(where);
      const e = String(a['encoding-type'] || a.h5sparse_format || '');
      const shape = a.shape || a.h5sparse_shape;
      const ks = await this.keys(where);
      if (!shape || !['data', 'indices', 'indptr'].every((k) => ks.includes(k)))
        fail(`[${this.what}] ${where}: a group that is not a sparse matrix (encoding '${e}')`);
      return { layout: e.includes('csc') ? 'csc' : 'csr', shape: Array.from(shape, Number) };
    }
    const inf = await this.info(where);
    if (inf.shape.length !== 2) fail(`[${this.what}] ${where}: a ${inf.shape.length}-D array, not a matrix`);
    return { layout: 'dense', shape: inf.shape.slice() };
  }

  /** CSR / dense X in row blocks, float32 values as stored (zeros of a sparse file kept, dense zeros dropped). */
  async *rowBlocks(where) {
    const { layout, shape } = await this.matrixInfo(where);
    const [nR, nC] = shape;
    if (layout === 'csr') {
      const ip = Float64Array.from((await this.array(joinPath(where, 'indptr'))).data, Number);
      let r0 = 0;
      while (r0 < nR) {
        let r1 = r0 + 1;
        while (r1 < nR && ip[r1 + 1] - ip[r0] <= BLOCK_NNZ) r1++;
        const a = ip[r0], b = ip[r1];
        let indices = new Int32Array(0), data = new Float32Array(0);
        if (b > a) {
          indices = toInt32((await this.array(joinPath(where, 'indices'), [[a, b]])).data);
          data = toF32((await this.array(joinPath(where, 'data'), [[a, b]])).data);
        }
        const lip = new Float64Array(r1 - r0 + 1);
        for (let r = r0; r <= r1; r++) lip[r - r0] = ip[r] - a;
        yield { r0, r1, indptr: lip, indices, data };
        r0 = r1;
      }
      return;
    }
    if (layout === 'dense') {
      const step = Math.max(1, Math.floor(DENSE_BLOCK_VALUES / Math.max(1, nC)));
      for (let r0 = 0; r0 < nR; r0 += step) {
        const r1 = Math.min(nR, r0 + step);
        const v = toF32((await this.array(where, [[r0, r1], [0, nC]])).data);
        const lip = new Float64Array(r1 - r0 + 1);
        let nz = 0;
        for (let i = 0; i < v.length; i++) if (v[i] !== 0) nz++;
        const indices = new Int32Array(nz), data = new Float32Array(nz);
        let k = 0;
        for (let r = r0; r < r1; r++) {
          const o = (r - r0) * nC;
          for (let c = 0; c < nC; c++) { const x = v[o + c]; if (x !== 0) { indices[k] = c; data[k++] = x; } }
          lip[r - r0 + 1] = k;
        }
        yield { r0, r1, indptr: lip, indices, data };
      }
      return;
    }
    throw new Error('rowBlocks: a CSC matrix is read with colBlocks');
  }

  /** CSC X in blocks of whole columns (genes): { c0, c1, indptr (local), indices (rows), data }. */
  async *colBlocks(where) {
    const { shape } = await this.matrixInfo(where);
    const nC = shape[1];
    const ip = Float64Array.from((await this.array(joinPath(where, 'indptr'))).data, Number);
    let c0 = 0;
    while (c0 < nC) {
      let c1 = c0 + 1;
      while (c1 < nC && ip[c1 + 1] - ip[c0] <= BLOCK_NNZ) c1++;
      const a = ip[c0], b = ip[c1];
      let indices = new Int32Array(0), data = new Float32Array(0);
      if (b > a) {
        indices = toInt32((await this.array(joinPath(where, 'indices'), [[a, b]])).data);
        data = toF32((await this.array(joinPath(where, 'data'), [[a, b]])).data);
      }
      const lip = new Float64Array(c1 - c0 + 1);
      for (let c = c0; c <= c1; c++) lip[c - c0] = ip[c] - a;
      yield { c0, c1, indptr: lip, indices, data };
      c0 = c1;
    }
  }

  /** A uns entry as plain JS (annstore.dict / _plain). */
  async dict(path, depth = 6) {
    if (!(await this.has(path))) return null;
    return this._plain(path, depth);
  }
  async _plain(p, depth) {
    if (await this.isGroup(p)) {
      if (depth <= 0) return {};
      const out = {};
      for (const k of await this.keys(p)) out[k] = await this._plain(joinPath(p, k), depth - 1);
      return out;
    }
    const a = await this.array(p);
    const vals = Array.from(a.data, (x) => (typeof x === 'bigint' ? Number(x) : x));
    if (a.shape.length === 0) return vals[0];
    if (a.shape.length === 1 && vals.length <= 64) return vals;
    return { array: a.data, shape: a.shape, kind: a.kind };
  }

  /** A uns image array: { data, shape, kind } or null. */
  async image(path) {
    if (!(await this.has(path)) || (await this.isGroup(path))) return null;
    return this.array(path);
  }
}

export class ColumnError extends Error {}

function toIntCodes(a) {
  if (a instanceof Int32Array) return a;
  const out = new Int32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = Number(a[i]);
  return out;
}
function toInt32(a) { if (a instanceof Int32Array) return a; const o = new Int32Array(a.length); for (let i = 0; i < a.length; i++) o[i] = Number(a[i]); return o; }
function toF32(a) { if (a instanceof Float32Array) return a; const o = new Float32Array(a.length); for (let i = 0; i < a.length; i++) o[i] = Number(a[i]); return o; }

/** annstore.looks_like_counts over the first values given (non-negative whole numbers). */
export function looksLikeCounts(values, n = values.length) {
  for (let i = 0; i < n; i++) { const d = values[i]; if (!(d >= 0) || !(Math.abs(d - Math.round(d)) < 1e-6)) return false; }
  return true;
}
