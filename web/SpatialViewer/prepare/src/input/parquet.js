// Parquet reader over a ByteSource (vendored hyparquet, MIT; codecs: snappy built in, zstd via fzstd,
// gzip via inflate.js, lz4 / lz4_raw via codecs.js). Reads one row group at a time and only the
// requested columns, so memory is bounded by one row group x the selected columns.
//
//   const pq = await openParquet(src);
//   pq.numRows, pq.rowGroups [{ index, rowStart, numRows }], pq.columns (top-level names), pq.schema, pq.keyValue
//   for await (const b of pq.batches({ columns: ['feature_name', 'x_location'], asCodes: ['feature_name'] })) {
//     b.rowStart, b.rows, b.data.x_location (Float32Array | Float64Array | Int32Array | BigInt64Array | ...),
//     b.data.feature_name (Int32Array codes), b.categories.feature_name (string[], grows across batches)
//   }
//   await pq.readRowGroup(i, opts) / await pq.readAll(opts) (small files) / pq.columnStats(name)
import { parquetMetadataAsync, parquetRead, parquetSchema } from '../vendor/hyparquet/index.js';
import { parquetCompressors } from './codecs.js';
import { FileProblem } from './errors.js';

/** hyparquet AsyncBuffer over a ByteSource. */
export function asyncBufferFrom(src) {
  return {
    byteLength: src.size,
    async slice(start, end) {
      const e = end ?? src.size;
      const u8 = await src.read(start, e - start);
      return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
    },
  };
}

const SEEN_MAX = 1 << 16;
/** A byte string as a JS string, one char per byte: equal bytes, equal keys (a column holds bytes or strings, not both). */
function bytesKey(b) {
  if (b.length <= 8192) return String.fromCharCode.apply(null, b);
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return s;
}

function concatChunks(chunks, total) {
  if (chunks.length === 1 && chunks[0].length === total) return chunks[0];
  const first = chunks[0];
  if (Array.isArray(first)) { const out = new Array(total); let o = 0; for (const c of chunks) for (let i = 0; i < c.length; i++) out[o++] = c[i]; return out; }
  const out = new first.constructor(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// hyparquet returns plain Arrays for nullable columns: pack numbers into typed arrays
// (nulls -> NaN for floats; 0 for integers, counted in nulls[col]).
function typedFor(el) {
  const lt = el.logical_type;
  if (el.type === 'FLOAT') return Float32Array;
  if (el.type === 'DOUBLE') return Float64Array;
  if (el.type === 'BOOLEAN') return Uint8Array;
  if (el.type === 'INT32') {
    if (lt?.type === 'INTEGER') {
      const w = lt.bitWidth, sg = lt.isSigned;
      return w === 8 ? (sg ? Int8Array : Uint8Array) : w === 16 ? (sg ? Int16Array : Uint16Array) : (sg ? Int32Array : Uint32Array);
    }
    if (lt || el.converted_type) {
      const ct = el.converted_type;
      if (ct === 'UINT_8') return Uint8Array; if (ct === 'UINT_16') return Uint16Array; if (ct === 'UINT_32') return Uint32Array;
      if (ct === 'INT_8') return Int8Array; if (ct === 'INT_16') return Int16Array;
      if (ct && ct !== 'INT_32') return null;      // dates, decimals: leave as returned
      if (lt && lt.type !== 'INTEGER') return null;
    }
    return Int32Array;
  }
  if (el.type === 'INT64') {
    if (lt && lt.type !== 'INTEGER') return null;
    if (el.converted_type && !['INT_64', 'UINT_64'].includes(el.converted_type)) return null;
    return (lt?.isSigned === false || el.converted_type === 'UINT_64') ? BigUint64Array : BigInt64Array;
  }
  return null;
}
function packTyped(arr, T) {
  if (!T || arr instanceof T) return [arr, 0];
  const n = arr.length;
  const out = new T(n);
  let nulls = 0;
  const isBig = T === BigInt64Array || T === BigUint64Array;
  const isFloat = T === Float32Array || T === Float64Array;
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    if (v == null) { nulls++; out[i] = isFloat ? NaN : isBig ? 0n : 0; }
    else out[i] = isBig ? BigInt(v) : (typeof v === 'boolean' ? (v ? 1 : 0) : (typeof v === 'bigint' ? Number(v) : v));
  }
  return [out, nulls];
}

function int64Convert(arr, mode) {
  if (!(arr instanceof BigInt64Array || arr instanceof BigUint64Array) || mode === 'bigint') return arr;
  if (mode === 'number') { const o = new Float64Array(arr.length); for (let i = 0; i < arr.length; i++) o[i] = Number(arr[i]); return o; }
  if (mode === 'string') { const o = new Array(arr.length); for (let i = 0; i < arr.length; i++) o[i] = arr[i].toString(); return o; }
  return arr;
}

export async function openParquet(src, { geoparquet = false } = {}) {
  const file = asyncBufferFrom(src);
  let metadata;
  try { metadata = await parquetMetadataAsync(file, { geoparquet }); } catch (e) {
    if (e && (e.name === 'AbortError' || e.name === 'QuotaExceededError' || e.name === 'NotReadableError')) throw e;
    const name = String(src?.name || src?.path || 'A .parquet file').split('/').pop();
    throw new FileProblem(`${name} could not be read: it is damaged or cut short. Copy it again, then choose it again.`);
  }
  const tree = parquetSchema(metadata);
  const rowGroups = [];
  let r = 0;
  metadata.row_groups.forEach((g, i) => { const n = Number(g.num_rows); rowGroups.push({ index: i, rowStart: r, numRows: n }); r += n; });
  const keyValue = {};
  for (const kv of metadata.key_value_metadata ?? []) keyValue[kv.key] = kv.value;
  const columns = tree.children.map((c) => c.element.name);
  const schema = tree.children.map((c) => ({
    name: c.element.name,
    type: c.element.type ?? 'GROUP',
    logicalType: c.element.logical_type?.type ?? null,
    convertedType: c.element.converted_type ?? null,
    repetition: c.element.repetition_type ?? null,
    nested: c.children.length > 0,
  }));
  const leafElement = new Map();
  for (const c of tree.children) if (!c.children.length) leafElement.set(c.element.name, c.element);
  const codecs = new Set();
  for (const g of metadata.row_groups) for (const c of g.columns) if (c.meta_data) codecs.add(c.meta_data.codec);

  const coders = new Map();   // persistent per column for asCodes
  // One code per distinct value. Byte strings (read with utf8: false) come as Uint8Array objects: one shared object
  // per dictionary entry when the column is dictionary-encoded, but a new object per row when it is PLAIN (Xenium
  // Onboard Analysis 1.x transcripts.parquet feature_name), so they are keyed by their bytes; keyed by the object,
  // the Map got one entry per row and stopped at V8's 2^24 entries ("Map maximum size exceeded").
  const toCodes = (name, arr) => {
    let c = coders.get(name);
    if (!c) { c = { map: new Map(), categories: [] }; coders.set(name, c); }
    const seen = new Map();   // this row group's Uint8Array objects -> code (a dictionary's few objects; bounded)
    const out = new Int32Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v == null) { out[i] = -1; continue; }
      let k;
      if (v instanceof Uint8Array) {
        k = seen.get(v);
        if (k === undefined) {
          const key = bytesKey(v);
          k = c.map.get(key);
          if (k === undefined) { k = c.categories.length; c.map.set(key, k); c.categories.push(v); }
          if (seen.size < SEEN_MAX) seen.set(v, k);
        }
      } else {
        k = c.map.get(v);
        if (k === undefined) { k = c.categories.length; c.map.set(v, k); c.categories.push(v); }
      }
      out[i] = k;
    }
    return out;
  };

  async function readRowGroup(i, { columns: cols = columns, asCodes = [], int64 = 'bigint', signal } = {}) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    for (const c of cols) if (!columns.includes(c)) throw new Error(`parquet ${src.name}: no column "${c}" (have ${columns.join(', ')})`);
    const g = rowGroups[i];
    const parts = Object.fromEntries(cols.map((c) => [c, []]));
    await parquetRead({
      file, metadata, columns: cols, rowStart: g.rowStart, rowEnd: g.rowStart + g.numRows,
      compressors: parquetCompressors, geoparquet, utf8: false,
      onChunk: (ch) => { if (parts[ch.columnName]) parts[ch.columnName].push(ch); },
    });
    const data = {}, nulls = {};
    for (const c of cols) {
      const chunks = parts[c].sort((a, b) => a.rowStart - b.rowStart);
      // chunks may extend outside the row group window; clip to it
      const clipped = chunks.map((ch) => {
        const s = Math.max(0, g.rowStart - ch.rowStart);
        const e = Math.min(ch.columnData.length, g.rowStart + g.numRows - ch.rowStart);
        return s === 0 && e === ch.columnData.length ? ch.columnData : ch.columnData.slice(s, e);
      });
      let arr = clipped.length ? concatChunks(clipped, g.numRows) : [];
      const el = leafElement.get(c);
      if (el && !asCodes.includes(c)) { const [t, nn] = packTyped(arr, typedFor(el)); arr = t; if (nn) nulls[c] = nn; }
      arr = int64Convert(arr, typeof int64 === 'object' ? (int64[c] ?? 'bigint') : int64);
      data[c] = asCodes.includes(c) ? toCodes(c, arr) : arr;
    }
    const categories = {};
    for (const c of asCodes) if (coders.has(c)) categories[c] = coders.get(c).categories;
    return { index: i, rowStart: g.rowStart, rows: g.numRows, data, categories, nulls };
  }

  async function* batches(opts = {}) {
    const groups = opts.rowGroups ?? rowGroups.map((g) => g.index);
    for (const i of groups) yield await readRowGroup(i, opts);
  }

  async function readAll(opts = {}) {
    const cols = opts.columns ?? columns;
    const parts = Object.fromEntries(cols.map((c) => [c, []]));
    let categories = {};
    for await (const b of batches(opts)) { for (const c of cols) parts[c].push(b.data[c]); categories = b.categories; }
    const data = {};
    for (const c of cols) data[c] = parts[c].length ? concatChunks(parts[c], r) : [];
    return { rows: r, data, categories };
  }

  /** Per-row-group min/max/null_count from the footer (no data read). */
  function columnStats(name) {
    const idx = metadata.row_groups[0]?.columns.findIndex((c) => c.meta_data?.path_in_schema?.[0] === name);
    if (idx == null || idx < 0) return null;
    return metadata.row_groups.map((g) => {
      const s = g.columns[idx].meta_data?.statistics ?? {};
      return { min: s.min_value ?? s.min, max: s.max_value ?? s.max, nullCount: s.null_count != null ? Number(s.null_count) : null };
    });
  }

  return { name: src.name, metadata, numRows: r, rowGroups, columns, schema, keyValue, codecs: [...codecs], readRowGroup, batches, readAll, columnStats };
}
