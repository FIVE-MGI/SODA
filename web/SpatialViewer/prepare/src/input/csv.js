// Streaming CSV / TSV parser over a ReadableStream<Uint8Array> (gunzip first for .csv.gz; see
// tree.stream(path, { gunzip: true })). Bounded memory: one input chunk + one batch of columns.
// Byte-level: numbers are parsed straight from the bytes (correctly rounded, same doubles as
// pyarrow / Python float()); strings are only built for string columns; 'cat' columns are
// dictionary-coded without building a string per row.
//
//   for await (const b of csvBatches(stream, { types: { gene: 'cat', global_x: 'f64' }, columns: [...] })) {
//     b.rows, b.rowStart, b.names, b.data[name] (Float64Array | Float32Array | Int32Array | ... | string[] | Int32Array codes)
//     b.categories[name]  (for 'cat' columns: string[] shared across batches, grows)
//   }
// Column types: 'f64' (default for numeric) 'f32' 'i32' 'u32' 'i16' 'u16' 'i8' 'u8' 'str' 'cat' 'skip'.
// Empty / NA-like numeric fields become NaN (integer types: 0, counted in b.nulls[name]).

import { FileProblem } from './errors.js';

const DELIMS = [44, 9, 59, 124];   // , \t ; |
const POW10 = [1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22];
// pyarrow's default null strings
const NULLS = new Set(['', '#N/A', '#N/A N/A', '#NA', '-1.#IND', '-1.#QNAN', '-NaN', '-nan', '1.#IND', '1.#QNAN', 'N/A', 'NA', 'NULL', 'NaN', 'n/a', 'nan', 'null']);
const TYPED = { f64: Float64Array, f32: Float32Array, i32: Int32Array, u32: Uint32Array, i16: Int16Array, u16: Uint16Array, i8: Int8Array, u8: Uint8Array };

const utf8 = new TextDecoder('utf-8');

function bytesToString(b, s, e) {
  const n = e - s;
  if (n <= 0) return '';
  if (n <= 48) {
    let ascii = true;
    for (let i = s; i < e; i++) if (b[i] > 127) { ascii = false; break; }
    if (ascii) {
      let out = '';
      for (let i = s; i < e; i++) out += String.fromCharCode(b[i]);
      return out;
    }
  }
  return utf8.decode(b.subarray(s, e));
}

/** Slow path: parse a field string. Returns NaN for nulls; undefined when not a number. */
function parseNumSlow(str) {
  const t = str.trim();
  if (NULLS.has(t)) return NaN;
  const low = t.toLowerCase();
  if (low === 'inf' || low === '+inf' || low === 'infinity' || low === '+infinity') return Infinity;
  if (low === '-inf' || low === '-infinity') return -Infinity;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
  return Number(t);
}

let BIGINT_FLAG = false;   // set by parseNum when an integer has more than 15 significant digits
/** Fast number parse from bytes [s, e). Returns undefined when the field is not numeric. */
function parseNum(b, s, e) {
  BIGINT_FLAG = false;
  if (s >= e) return NaN;
  let i = s;
  let c = b[i];
  let neg = false;
  if (c === 45) { neg = true; i++; } else if (c === 43) i++;
  let mant = 0, nd = 0, exp = 0, digits = 0, frac = false;
  for (; i < e; i++) {
    c = b[i];
    if (c >= 48 && c <= 57) {
      digits++;
      if (mant === 0 && c === 48) { if (frac) exp--; continue; }
      if (nd < 15) { mant = mant * 10 + (c - 48); nd++; if (frac) exp--; }
      else { nd++; if (!frac) exp++; }
    } else if (c === 46 && !frac) frac = true;
    else break;
  }
  if (i < e && (c === 101 || c === 69) && digits) {
    i++;
    let eneg = false, ev = 0, ed = 0;
    if (b[i] === 45) { eneg = true; i++; } else if (b[i] === 43) i++;
    for (; i < e; i++) { const d = b[i] - 48; if (d < 0 || d > 9) break; ev = ev * 10 + d; ed++; if (ev > 100000) ev = 100000; }
    if (!ed) return parseNumSlow(bytesToString(b, s, e));
    exp += eneg ? -ev : ev;
  }
  if (i !== e || !digits) return parseNumSlow(bytesToString(b, s, e));
  if (nd > 15) {
    if (!frac && exp >= 0) BIGINT_FLAG = true;
    return Number(bytesToString(b, s, e));
  }
  let v;
  if (exp === 0) v = mant;
  else if (exp > 0 && exp <= 22) v = mant * POW10[exp];
  else if (exp < 0 && exp >= -22) v = mant / POW10[-exp];
  else return Number(bytesToString(b, s, e));
  return neg ? -v : v;
}

let SCAN_END = 0;
/**
 * Parse an unquoted numeric field starting at s, stopping at the delimiter / '\r' / '\n' / n.
 * Sets SCAN_END to the stop position. Same results as parseNum on the field bytes.
 */
function scanNum(b, s, n, delim) {
  let i = s;
  let c = i < n ? b[i] : 10;
  let neg = false;
  if (c === 45) { neg = true; c = b[++i]; } else if (c === 43) c = b[++i];
  let mant = 0, nd = 0, exp = 0, digits = 0, frac = false;
  for (; i < n; i++) {
    c = b[i];
    if (c >= 48 && c <= 57) {
      digits++;
      if (mant === 0 && c === 48) { if (frac) exp--; continue; }
      if (nd < 15) { mant = mant * 10 + (c - 48); nd++; if (frac) exp--; }
      else { nd++; if (!frac) exp++; }
    } else if (c === 46 && !frac) frac = true;
    else break;
  }
  if (i < n && (c === 101 || c === 69) && digits) {
    let j = i + 1, eneg = false, ev = 0, ed = 0;
    if (b[j] === 45) { eneg = true; j++; } else if (b[j] === 43) j++;
    for (; j < n; j++) { const d = b[j] - 48; if (d < 0 || d > 9) break; ev = ev * 10 + d; ed++; if (ev > 100000) ev = 100000; }
    if (ed) { exp += eneg ? -ev : ev; i = j; c = i < n ? b[i] : 10; }
  }
  if (i < n && c !== delim && c !== 10 && c !== 13) {
    // not a plain number: find the field end and use the slow path
    let fe = i;
    while (fe < n) { const x = b[fe]; if (x === delim || x === 10 || x === 13) break; fe++; }
    SCAN_END = fe;
    return parseNumSlow(bytesToString(b, s, fe));
  }
  SCAN_END = i;
  if (!digits) return i === s ? NaN : parseNumSlow(bytesToString(b, s, i));
  if (nd > 15 || exp > 22 || exp < -22) return parseNum(b, s, i);
  const v = exp === 0 ? mant : exp > 0 ? mant * POW10[exp] : mant / POW10[-exp];
  return neg ? -v : v;
}

// FNV-1a over bytes, for 'cat' dictionary coding without building strings.
function hashBytes(b, s, e) {
  let h = 0x811c9dc5;
  for (let i = s; i < e; i++) { h ^= b[i]; h = Math.imul(h, 16777619); }
  return h >>> 0;
}
class CatCoder {
  constructor() { this.map = new Map(); this.keys = []; this.categories = []; }
  code(b, s, e) {
    const h = hashBytes(b, s, e);
    let slot = this.map.get(h);
    if (slot !== undefined) {
      if (typeof slot === 'number') { if (this._eq(slot, b, s, e)) return slot; }
      else for (const k of slot) if (this._eq(k, b, s, e)) return k;
    }
    const k = this.keys.length;
    this.keys.push(b.slice(s, e));
    this.categories.push(bytesToString(b, s, e));
    if (slot === undefined) this.map.set(h, k);
    else if (typeof slot === 'number') this.map.set(h, [slot, k]);
    else slot.push(k);
    return k;
  }
  _eq(k, b, s, e) {
    const key = this.keys[k];
    if (key.length !== e - s) return false;
    for (let i = 0; i < key.length; i++) if (key[i] !== b[s + i]) return false;
    return true;
  }
}

/** Split one line [s, e) into fields honouring quotes. Returns array of strings. */
function splitQuoted(b, s, e, delim, quote) {
  const out = [];
  let i = s;
  while (i <= e) {
    if (i < e && b[i] === quote) {
      let parts = [];
      let j = i + 1, start = j;
      for (;;) {
        if (j >= e) { parts.push(bytesToString(b, start, j)); i = j; break; }
        if (b[j] === quote) {
          if (j + 1 < e && b[j + 1] === quote) { parts.push(bytesToString(b, start, j + 1)); j += 2; start = j; continue; }
          parts.push(bytesToString(b, start, j)); j++;
          // anything up to the delimiter is appended (lenient)
          let k = j; while (k < e && b[k] !== delim) k++;
          if (k > j) parts.push(bytesToString(b, j, k));
          i = k; break;
        }
        j++;
      }
      out.push(parts.join(''));
      i++;                 // skip delimiter
    } else {
      let k = i; while (k < e && b[k] !== delim) k++;
      out.push(bytesToString(b, i, k));
      i = k + 1;
    }
  }
  return out;
}

function sniffDelimiter(line) {
  let best = 44, bestN = 0;
  for (const d of DELIMS) {
    let n = 0;
    for (let i = 0; i < line.length; i++) if (line[i] === d) n++;
    if (n > bestN) { bestN = n; best = d; }
  }
  return best;
}

/**
 * Async iterator of column batches.
 * opts: { delimiter (',' | '\t' | auto), header = true | false, names (when header false or to rename),
 *         columns (names to keep; default all), types { name: type }, inferRows = 2000,
 *         batchRows = 65536, comment (e.g. '#': lines starting with it are skipped),
 *         skipLines = 0 (raw lines skipped before the header), quote = '"', signal, onProgress(bytesIn),
 *         name (the file's name, for the cut-short message) }
 * Also yields batch.header (the full header names) and batch.types (the resolved types).
 */
export async function* csvBatches(stream, opts = {}) {
  const {
    header = true, columns = null, types: userTypes = {}, inferRows = 2000,
    batchRows = 65536, comment = null, skipLines = 0, signal, onProgress,
  } = opts;
  const quote = (opts.quote ?? '"').charCodeAt(0);
  const commentByte = comment ? comment.charCodeAt(0) : -1;
  let delim = opts.delimiter != null ? (opts.delimiter === 'auto' ? null : opts.delimiter.charCodeAt(0)) : null;

  const reader = stream.getReader();
  let carry = new Uint8Array(0);
  let bytesIn = 0;
  let eof = false;
  let skipped = 0;

  // state set once the header is known
  let names = null, keepIdx = null, kinds = null, outTypes = null, coders = null;
  let ncols = 0;
  let batch = null, bRows = 0, rowStart = 0;
  const nulls = {};
  let extraFieldRows = 0, cutShort = false;

  const readMore = async () => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const { value, done } = await reader.read();
    if (done) { eof = true; return false; }
    bytesIn += value.length;
    onProgress?.(bytesIn);
    if (carry.length === 0) carry = value;
    else { const m = new Uint8Array(carry.length + value.length); m.set(carry); m.set(value, carry.length); carry = m; }
    return true;
  };

  // pull one raw line (for header / skipped lines); returns [buf, s, e] or null
  const takeLine = async () => {
    for (;;) {
      let inQ = false;
      for (let i = 0; i < carry.length; i++) {
        const c = carry[i];
        if (c === quote) inQ = !inQ;
        else if (c === 10 && !inQ) {
          const buf = carry; let e = i; if (e > 0 && buf[e - 1] === 13) e--;
          carry = carry.subarray(i + 1);
          return [buf, 0, e];
        }
      }
      if (!(await readMore())) {
        if (carry.length === 0) return null;
        const buf = carry; let e = buf.length; if (e > 0 && buf[e - 1] === 13) e--;
        carry = new Uint8Array(0);
        return [buf, 0, e];
      }
    }
  };

  try {
    // skip raw lines, then comments
    while (skipped < skipLines) { if (!(await takeLine())) return; skipped++; }
    let headLine = null;
    for (;;) {
      const l = await takeLine();
      if (!l) return;
      if (commentByte >= 0 && l[2] > l[1] && l[0][l[1]] === commentByte) continue;
      headLine = l; break;
    }
    if (delim == null) delim = sniffDelimiter(headLine[0].subarray(headLine[1], headLine[2]));
    const headFields = splitQuoted(headLine[0], headLine[1], headLine[2], delim, quote);
    let firstDataLine = null;
    if (header) {
      names = opts.names ? opts.names.slice() : headFields;
    } else {
      names = opts.names ? opts.names.slice() : headFields.map((_, i) => String(i));
      firstDataLine = headLine[0].slice(headLine[1], headLine[2]);
    }
    // de-duplicate names like pandas: x, x.1, x.2
    const seen = new Map();
    names = names.map((n) => { const k = seen.get(n) ?? 0; seen.set(n, k + 1); return k ? `${n}.${k}` : n; });
    ncols = names.length;
    if (firstDataLine) {
      const m = new Uint8Array(firstDataLine.length + 1 + carry.length);
      m.set(firstDataLine); m[firstDataLine.length] = 10; m.set(carry, firstDataLine.length + 1); carry = m;
    }
    const keepSet = columns ? new Set(columns) : null;
    if (columns) for (const c of columns) if (!names.includes(c)) throw new Error(`csv: column "${c}" not found (have: ${names.slice(0, 20).join(', ')})`);

    // ---- type inference on a sample of lines ----
    while (!eof && carry.length < 1 << 20) { if (!(await readMore())) break; }
    const sampleTypes = inferTypes(carry, delim, quote, commentByte, names, inferRows);
    kinds = new Array(ncols);
    for (let c = 0; c < ncols; c++) {
      const nm = names[c];
      let t = userTypes[nm];
      if (!t) t = (keepSet && !keepSet.has(nm)) ? 'skip' : sampleTypes[c];
      if (keepSet && !keepSet.has(nm)) t = 'skip';
      kinds[c] = t;
    }
    keepIdx = []; for (let c = 0; c < ncols; c++) if (kinds[c] !== 'skip') keepIdx.push(c);
    outTypes = {}; for (const c of keepIdx) outTypes[names[c]] = kinds[c];
    coders = new Array(ncols).fill(null);
    for (const c of keepIdx) if (kinds[c] === 'cat') coders[c] = new CatCoder();
    for (const c of keepIdx) if (TYPED[kinds[c]] && kinds[c][0] !== 'f') nulls[names[c]] = 0;

    const newBatch = () => {
      const arrs = new Array(ncols).fill(null);
      for (const c of keepIdx) {
        const k = kinds[c];
        arrs[c] = TYPED[k] ? new TYPED[k](batchRows) : k === 'cat' ? new Int32Array(batchRows) : new Array(batchRows);
      }
      return arrs;
    };
    const emit = () => {
      const data = {};
      for (const c of keepIdx) {
        const a = batch[c];
        data[names[c]] = bRows === batchRows ? a : (Array.isArray(a) ? a.slice(0, bRows) : a.slice(0, bRows));
      }
      const cats = {};
      for (const c of keepIdx) if (coders[c]) cats[names[c]] = coders[c].categories;
      const out = { rows: bRows, rowStart, names: keepIdx.map((c) => names[c]), data, categories: cats, header: names, types: outTypes, nulls: { ...nulls }, bytesIn, extraFieldRows };
      rowStart += bRows; bRows = 0;
      batch = newBatch();
      return out;
    };
    batch = newBatch();

    // ---- main loop: one pass per byte; a line cut by the chunk end is re-parsed after the next read ----
    const kindCode = Int8Array.from(kinds.map((k) => k === 'skip' ? 0 : k === 'str' ? 2 : k === 'cat' ? 3 : (k === 'f64' || k === 'f32') ? 1 : 4));
    const store = (arrs, row, c, buf, s0, s1, esc) => {
      const kc = kindCode[c];
      if (kc === 0) return;
      const arr = arrs[c];
      if (esc) {
        const s = bytesToString(buf, s0, s1).replaceAll('""', '"');
        storeString(arrs, c, kinds[c], kc, coders[c], s, row, nulls, names[c]);
        return;
      }
      if (kc === 1) { const v = parseNum(buf, s0, s1); arr[row] = v === undefined ? NaN : v; }
      else if (kc === 2) arr[row] = bytesToString(buf, s0, s1);
      else if (kc === 3) arr[row] = coders[c].code(buf, s0, s1);
      else {
        const v = parseNum(buf, s0, s1);
        if (v === undefined || v !== v) { arr[row] = 0; nulls[names[c]]++; } else arr[row] = v;
      }
    };
    const INCOMPLETE = -1;
    // parse lines from p; returns new p, or INCOMPLETE (line cut by the end of the buffer), stops when the batch is full
    const parseRows = (buf, p, n, atEof) => {
      const arrs = batch;
      let row = bRows;
      try {
      while (p < n && row < batchRows) {
        const c0 = buf[p];
        if (c0 === 10) { p++; continue; }
        if (c0 === 13 && (p + 1 < n ? buf[p + 1] === 10 : atEof)) { p += 2; continue; }
        if (c0 === commentByte) {
          const le = buf.indexOf(10, p);
          if (le < 0) { if (!atEof) return [p, INCOMPLETE]; p = n; continue; }
          p = le + 1; continue;
        }
        let fs = p, lineDone = false, shortRow = false;
        for (let c = 0; c < ncols; c++) {
          if (lineDone) { shortRow = true; store(arrs, row, c, buf, fs, fs, false); continue; }
          const kc = kindCode[c];
          if ((kc === 1 || kc === 4) && buf[fs] !== quote) {
            // fused scan + number parse (one visit per byte)
            const v = scanNum(buf, fs, n, delim);
            let fe = SCAN_END;
            if (fe >= n && !atEof) return [p, INCOMPLETE];
            if (fe < n && buf[fe] === 13) { if (fe + 1 >= n && !atEof) return [p, INCOMPLETE]; if (fe + 1 >= n || buf[fe + 1] === 10) fe++; }
            if (fe >= n || buf[fe] === 10) lineDone = true;
            const arr = arrs[c];
            if (kc === 1) arr[row] = v === undefined ? NaN : v;
            else if (v === undefined || v !== v) { arr[row] = 0; nulls[names[c]]++; } else arr[row] = v;
            fs = lineDone ? fe : fe + 1;
            continue;
          }
          let s0, s1, fe, esc = false;
          if (buf[fs] === quote && fs < n) {
            let j = fs + 1;
            for (;;) {
              while (j < n && buf[j] !== quote) j++;
              if (j >= n) break;
              if (j + 1 < n && buf[j + 1] === quote) { esc = true; j += 2; continue; }
              if (j + 1 >= n && !atEof) j = n;      // can't tell yet if it is "" -> wait for more
              break;
            }
            if (j >= n) { if (!atEof) return [p, INCOMPLETE]; s0 = fs + 1; s1 = n; fe = n; }
            else { s0 = fs + 1; s1 = j; fe = j + 1; while (fe < n && buf[fe] !== delim && buf[fe] !== 10) fe++; }
          } else {
            fe = fs;
            while (fe < n) { const b = buf[fe]; if (b === delim || b === 10) break; fe++; }
            s0 = fs; s1 = fe;
          }
          if (fe >= n && !atEof) return [p, INCOMPLETE];
          if (fe >= n || buf[fe] === 10) {
            lineDone = true;
            if (s1 === fe && s1 > s0 && buf[s1 - 1] === 13) s1--;
          }
          store(arrs, row, c, buf, s0, s1, esc);
          fs = lineDone ? fe : fe + 1;
        }
        if (!lineDone) {
          extraFieldRows++;
          const le = buf.indexOf(10, fs);
          if (le < 0) { if (!atEof) return [p, INCOMPLETE]; fs = n; } else fs = le;
        }
        // a last line with too few fields and no line end: the file stops mid-line (a download or copy cut short)
        if (shortRow && atEof && fs >= n) cutShort = true;
        p = fs + 1;
        row++;
      }
      return [p, 0];
      } finally { bRows = row; }
    };
    for (;;) {
      const buf = carry, n = buf.length;
      const [p, st] = parseRows(buf, 0, n, eof);
      if (bRows === batchRows) { carry = buf.subarray(Math.min(p, n)); yield emit(); continue; }
      carry = p >= n ? new Uint8Array(0) : buf.subarray(p);
      if (eof) break;
      void st;
      await readMore();
    }
    if (cutShort) {
      const nm = String(opts.name || 'A table').split('/').pop();
      throw new FileProblem(`${nm} is cut short: it stops in the middle of a line. Download or copy it again.`);
    }
    if (bRows > 0) yield emit();
  } finally {
    try { await reader.cancel(); } catch (_) {}
  }
}

function storeString(batch, c, kind, kc, coder, s, row, nulls, name) {
  const arr = batch[c];
  if (kc === 2) arr[row] = s;
  else if (kc === 3) { const b = new TextEncoder().encode(s); arr[row] = coder.code(b, 0, b.length); }
  else {
    const v = parseNumSlow(s);
    if (kc === 1) arr[row] = v === undefined ? NaN : v;
    else if (v === undefined || v !== v) { arr[row] = 0; nulls[name]++; } else arr[row] = v;
  }
}

function inferTypes(buf, delim, quote, commentByte, names, maxRows) {
  const n = names.length;
  const numeric = new Array(n).fill(true);
  const seen = new Array(n).fill(false);
  let p = 0, rows = 0;
  while (p < buf.length && rows < maxRows) {
    let le = buf.indexOf(10, p);
    if (le < 0) break;                       // incomplete last line: ignore
    let e = le; if (e > p && buf[e - 1] === 13) e--;
    if (e > p && !(commentByte >= 0 && buf[p] === commentByte)) {
      const f = splitQuoted(buf, p, e, delim, quote);
      for (let c = 0; c < n; c++) {
        if (!numeric[c]) continue;
        const s = c < f.length ? f[c] : '';
        if (s === '' || NULLS.has(s)) continue;
        const b = new TextEncoder().encode(s);
        const v = parseNum(b, 0, b.length);
        if (v === undefined || BIGINT_FLAG) numeric[c] = false;
        else seen[c] = true;
      }
      rows++;
    }
    p = le + 1;
  }
  return numeric.map((isNum) => (isNum ? 'f64' : 'str'));
}

/** Convenience: read a whole (small) CSV into { names, data, rows, categories }. */
export async function readCsv(stream, opts = {}) {
  const parts = [];
  let last = null;
  for await (const b of csvBatches(stream, { batchRows: 1 << 18, ...opts })) { parts.push(b); last = b; }
  if (!last) return { names: [], data: {}, rows: 0, categories: {}, types: {} };
  const rows = parts.reduce((s, b) => s + b.rows, 0);
  const data = {};
  for (const nm of last.names) {
    const first = parts[0].data[nm];
    if (Array.isArray(first)) data[nm] = parts.flatMap((b) => b.data[nm]);
    else {
      const out = new first.constructor(rows);
      let o = 0;
      for (const b of parts) { out.set(b.data[nm], o); o += b.rows; }
      data[nm] = out;
    }
  }
  return { names: last.names, data, rows, categories: last.categories, types: last.types, header: last.header };
}

export { parseNum as _parseNumForTests };
