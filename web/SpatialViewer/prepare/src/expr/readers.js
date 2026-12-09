// Bridge from the input layer (src/input, docs/contracts/input.md) to the narrow reader interface the
// expression adapters (src/formats/visium.js, merscope.js) are written against (docs/contracts/layer.md
// "Readers"). The adapters never touch src/input directly, so the Node parity tests can swap in stand-ins.
//
//   const tree = await openInputs(items, { scratch })          src/input
//   const entries = treeEntries(tree)                           [{ path (relative to tree.root), size, source }]
//   const readers = inputReaders()                              { csv, parquet, h5 }
//   await prepareVisium({ tree: entries, readers, ... }) / planMerscope({ tree: entries, readers, ... })
//
// Reader shapes (what the adapters call):
//   readers.csv(source)     -> { header: raw names of the first record, batches(cols) }
//   readers.parquet(source) -> { columns(): names, batches(cols) }
//       cols = [{ name, index, type: 'float64' | 'float32' | 'string' }] (index into the header);
//       each batch = { n, data: { name: Float64Array | Float32Array | string[] } }, nulls -> NaN / ''
//   readers.h5(source)      -> { get(path) -> null | { shape, dtype, read(start = 0, count = all) } }
//       read() gives a TypedArray (int64 as Float64Array) or string[], over the first dimension, flattened

import { csvBatches, openParquet, openH5, sourceStream, gunzipFrom } from '../input/index.js';

const CSV_TYPE = { float64: 'f64', float32: 'f32', string: 'str' };

/** A src/input Tree as the adapters' file list; sources resolve lazily through tree.file(). */
export function treeEntries(tree) {
  const root = tree.root ? tree.root.replace(/\/$/, '') + '/' : '';
  const out = [];
  for (const info of tree.list()) {
    if (info.type && info.type !== 'file' && !/\.(zip|tar|tgz|gz)$/i.test(info.path)) continue;
    const path = root && info.path.startsWith(root) ? info.path.slice(root.length) : info.path;
    let p = null;
    const resolve = () => (p ??= tree.file(info.path));
    const source = {
      name: info.name, size: info.size, treePath: info.path, resolve,
      async read(o, n) { return (await resolve()).read(o, n); },
      stream: (opts) => tree.stream(info.path, opts),
    };
    out.push({ path, size: info.size, source });
  }
  return out;
}

const resolved = async (s) => (s && s.resolve ? s.resolve() : s);
const isGz = (s) => /\.gz$/i.test(s.name || '');

async function rawStream(source) {
  if (source.stream) return source.stream({ gunzip: isGz(source) });
  const src = await resolved(source);
  return isGz(source) ? gunzipFrom(() => sourceStream(src)) : sourceStream(src);
}

/** First record of a CSV, split like Python's csv.reader (utf-8-sig): the raw names flatfiles.header sees. */
async function csvHeader(source) {
  const rd = (await rawStream(source)).getReader();
  const dec = new TextDecoder('utf-8');
  let text = '';
  try {
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (endOfRecord(text) >= 0) break;
    }
  } finally { try { await rd.cancel(); } catch (_) { /* closed */ } }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const e = endOfRecord(text);
  return splitRecord(e >= 0 ? text.slice(0, e) : text);
}
function endOfRecord(t) {          // index of the first newline outside quotes
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '"') q = !q;
    else if (c === '\n' && !q) return i > 0 && t[i - 1] === '\r' ? i - 1 : i;
  }
  return -1;
}
function splitRecord(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

export function inputReaders({ batchRows = 65536 } = {}) {
  return {
    async csv(source) {
      const header = await csvHeader(source);
      // the columns are renamed to unique positional names, so pandas-style "x.1" de-duplication in
      // src/input never collides with the names the adapter normalised (flatfiles.header: _c<i>, x_<i>)
      const pos = header.map((_, i) => `c${i}`);
      return {
        header,
        async *batches(cols) {
          const types = {};
          for (const c of cols) types[pos[c.index]] = CSV_TYPE[c.type] || 'str';
          const stream = await rawStream(source);
          for await (const b of csvBatches(stream, { names: pos, columns: cols.map((c) => pos[c.index]), types, batchRows, delimiter: ',', name: source.name })) {
            if (!b.rows) continue;
            const data = {};
            for (const c of cols) {
              let a = b.data[pos[c.index]];
              if (c.type === 'string') a = Array.from(a, (v) => (v == null ? '' : String(v)));
              data[c.name] = a;
            }
            yield { n: b.rows, data };
          }
        },
      };
    },
    async parquet(source) {
      const pq = await openParquet(await resolved(source));
      return {
        columns: async () => pq.columns.slice(),
        async *batches(cols) {
          for await (const b of pq.batches({ columns: cols.map((c) => c.name), int64: 'number' })) {
            if (!b.rows) continue;
            const data = {};
            for (const c of cols) {
              let a = b.data[c.name];
              if (c.type === 'string') a = Array.from(a, (v) => (v == null ? '' : String(v)));
              else if (c.type === 'float64' && !(a instanceof Float64Array)) a = Float64Array.from(a, Number);
              else if (c.type === 'float32' && !(a instanceof Float32Array)) a = Float32Array.from(a, Number);
              data[c.name] = a;
            }
            yield { n: b.rows, data };
          }
        },
      };
    },
    async h5(source) {
      const h = await openH5(await resolved(source));
      return {
        async get(path) {
          const p = path.replace(/^\//, '');
          if (!h.has(p) || h.kind(p) !== 'dataset') return null;
          const info = h.info(p);
          const shape = info.shape;
          return {
            shape, dtype: info.dtype,
            async read(start = 0, count = null) {
              const n0 = shape.length ? shape[0] : 1;
              const stop = count == null ? n0 : Math.min(n0, start + count);
              const ranges = shape.length ? [[start, stop], ...shape.slice(1).map((d) => [0, d])] : undefined;
              let a = h.read(p, ranges);
              if (a instanceof BigInt64Array || a instanceof BigUint64Array) a = int64ToFloat64(a);
              return a;
            },
          };
        },
        async close() { h.close(); },
      };
    },
  };
}

/**
 * BigInt64Array / BigUint64Array -> Float64Array, bit for bit what Float64Array.from(a, Number) gives (each value
 * rounded to the nearest double: exact below 2^53), ~5x faster: hi * 2^32 and lo are both exact doubles, so their
 * one floating-point sum is the correctly rounded value, as Number(bigint) is. Little-endian (every platform
 * that runs this).
 */
export function int64ToFloat64(a) {
  const n = a.length, out = new Float64Array(n);
  const w = new Int32Array(a.buffer, a.byteOffset, 2 * n);   // BigInt64Array is 8-byte aligned
  if (a instanceof BigUint64Array) for (let i = 0, j = 0; i < n; i++, j += 2) out[i] = (w[j + 1] >>> 0) * 4294967296 + (w[j] >>> 0);
  else for (let i = 0, j = 0; i < n; i++, j += 2) out[i] = w[j + 1] * 4294967296 + (w[j] >>> 0);
  return out;
}
