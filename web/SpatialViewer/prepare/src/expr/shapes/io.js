// Small file helpers for the outline readers, on top of src/input (docs/contracts/input.md).
// A "file" here is a ByteSource (src/input, src/io.js) or a treeEntries() source (src/expr/readers.js,
// which adds resolve() / stream()). Tables are read in batches; nothing loads a whole big file.

import { csvBatches, openParquet, sourceStream, gunzipFrom, readAll } from '../../input/index.js';

export const resolved = async (s) => (s && s.resolve ? s.resolve() : s);
export const baseName = (p) => String(p || '').split(/[\\/]/).pop();
const isGz = (s) => /\.gz$/i.test(s.name || '');

/** The file's bytes as a stream, gunzipped when its name ends in .gz. */
export async function rawStream(src) {
  if (src.stream) return src.stream({ gunzip: isGz(src) });
  const r = await resolved(src);
  return isGz(src) ? gunzipFrom(() => sourceStream(r)) : sourceStream(r);
}

export async function readBytes(src, maxBytes = 1 << 30) { return readAll(await resolved(src), { maxBytes }); }
export async function readText(src) {
  if (isGz(src)) {
    const rd = (await rawStream(src)).getReader();
    const parts = []; let n = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; }
    const u = new Uint8Array(n); let o = 0; for (const p of parts) { u.set(p, o); o += p.length; }
    return new TextDecoder('utf-8').decode(u);
  }
  return new TextDecoder('utf-8').decode(await readBytes(src));
}

/** First record of a CSV, split like Python's csv.reader with utf-8-sig. */
export async function csvHeaderRaw(src) {
  const rd = (await rawStream(src)).getReader();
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
function endOfRecord(t) {
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '"') q = !q;
    else if (c === '\n' && !q) return i > 0 && t[i - 1] === '\r' ? i - 1 : i;
  }
  return -1;
}
function splitRecord(line) {
  const out = []; let cur = '', q = false;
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

/** flatfiles.header: empty names -> _c<i>, a repeated name -> <name>_<i>. */
export function normHeader(raw) {
  const out = [], seen = new Set();
  raw.forEach((n0, i) => {
    let n = String(n0).trim();
    if (!n) n = `_c${i}`;
    if (seen.has(n)) n = `${n}_${i}`;
    seen.add(n); out.push(n);
  });
  return out;
}

/** cellshapes._pick / flatfiles.pick: case-insensitive, the last of equal lower-case names wins. */
export function pick(names, ...cands) {
  const low = new Map();
  for (const n of names) low.set(String(n).toLowerCase(), n);
  for (const c of cands) if (c && low.has(c.toLowerCase())) return low.get(c.toLowerCase());
  return null;
}

export const isParquet = (src) => /\.parquet$/i.test(src.name || '');

/** Column names: the parquet schema's, or the CSV's normalised header. */
export async function tableNames(src) {
  if (isParquet(src)) return (await openParquet(await resolved(src))).columns.slice();
  return normHeader(await csvHeaderRaw(src));
}

/**
 * Batches of selected CSV columns by position: cols = [{ name, index, type: 'f64'|'str'|... }];
 * yields { n, data: { name: array } } (strings: '' for empty / null).
 */
export async function* csvColumns(src, header, cols, { batchRows = 65536 } = {}) {
  const pos = header.map((_, i) => `c${i}`);
  const types = {};
  for (const c of cols) types[pos[c.index]] = c.type;
  const stream = await rawStream(src);
  for await (const b of csvBatches(stream, { names: pos, columns: cols.map((c) => pos[c.index]), types, batchRows, delimiter: ',' })) {
    if (!b.rows) continue;
    const data = {};
    for (const c of cols) {
      let a = b.data[pos[c.index]];
      if (c.type === 'str') a = Array.from(a, (v) => (v == null ? '' : String(v)));
      data[c.name] = a;
    }
    yield { n: b.rows, data };
  }
}

export async function parquetOf(src) { return openParquet(await resolved(src)); }

const td = new TextDecoder('utf-8');
/** A parquet / pyarrow value cast to str (pa.string()): bytes decoded, bigint / int64 strings as is. */
export function asStr(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Uint8Array) return td.decode(v);
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}
