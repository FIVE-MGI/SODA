// Python's json.dumps, byte for byte, for the JSON files and manifest blocks SODA writes.
//
// Python keeps ints and floats apart (55 vs 55.0) and prints floats with repr(); JavaScript has one
// number type. A value that was a Python float is wrapped: pyFloat(x) (alias F). Plain JS numbers print
// as ints when integral, else as floats. ensure_ascii (the default) escapes everything outside
// space..'~' as \uXXXX.
//
//   pyDumps(obj)                         json.dumps(obj)                      -> ', ' and ': '
//   pyDumps(obj, { compact: true })      json.dumps(obj, separators=(",", ":"))
//   pyDumps(obj, { indent: 1 })          json.dumps(obj, indent=1)            (manifest.json)

export class PyFloat {
  constructor(v) { this.v = +v; }
  valueOf() { return this.v; }
  toJSON() { return this.v; }
}
export const pyFloat = (v) => (v === null || v === undefined ? v : v instanceof PyFloat ? v : new PyFloat(v));
export const num = (v) => (v instanceof PyFloat ? v.v : v);

/** repr() of a Python float. */
export function floatRepr(x) {
  if (x !== x) return 'NaN';
  if (x === Infinity) return 'Infinity';
  if (x === -Infinity) return '-Infinity';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const neg = x < 0;
  const [mant, expS] = Math.abs(x).toExponential().split('e');
  const digits = mant.replace('.', '');
  const decpt = parseInt(expS, 10) + 1;
  let s;
  if (decpt > -4 && decpt <= 16) {
    if (decpt <= 0) s = '0.' + '0'.repeat(-decpt) + digits;
    else if (decpt >= digits.length) s = digits + '0'.repeat(decpt - digits.length) + '.0';
    else s = digits.slice(0, decpt) + '.' + digits.slice(decpt);
  } else {
    const e = decpt - 1;
    s = digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '') + 'e' + (e < 0 ? '-' : '+') + String(Math.abs(e)).padStart(2, '0');
  }
  return neg ? '-' + s : s;
}

const ESC = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };
export function strRepr(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const code = s.charCodeAt(i);
    if (ESC[c]) out += ESC[c];
    else if (code < 0x20 || code > 0x7e) out += '\\u' + code.toString(16).padStart(4, '0');
    else out += c;
  }
  return out + '"';
}

export function pyDumps(obj, { indent = null, compact = false } = {}) {
  const itemSep = compact ? ',' : (indent != null ? ',' : ', ');
  const keySep = compact ? ':' : ': ';
  const enc = (v, level) => {
    if (v === null || v === undefined) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (v instanceof PyFloat) return floatRepr(v.v);
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : floatRepr(v);
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'string') return strRepr(v);
    const arr = Array.isArray(v) || ArrayBuffer.isView(v);
    const items = arr ? Array.from(v, (x) => [null, x]) : Object.entries(v).filter(([, x]) => x !== undefined);
    if (!items.length) return arr ? '[]' : '{}';
    const parts = items.map(([k, x]) => (arr ? '' : strRepr(k) + keySep) + enc(x, level + 1));
    if (indent == null) return (arr ? '[' : '{') + parts.join(itemSep) + (arr ? ']' : '}');
    const pad = '\n' + ' '.repeat(indent * (level + 1));
    return (arr ? '[' : '{') + pad + parts.join(itemSep + pad) + '\n' + ' '.repeat(indent * level) + (arr ? ']' : '}');
  };
  return enc(obj, 0);
}

export const utf8 = (s) => new TextEncoder().encode(s);

/**
 * json.loads keeping Python's int / float split: a number with a fraction or an exponent becomes a
 * PyFloat (so pyDumps writes it back as Python would: 3.0 stays "3.0"), NaN / Infinity / -Infinity
 * are accepted as Python's json does. Gaps: ints beyond 2^53 lose precision, and integer-like object keys
 * ("1", "2") come first in a JS object where Python keeps insertion order.
 */
export function pyLoads(text) {
  let i = 0;
  let nextBs = -2;     // cached position of the next backslash at or after i (-1 = none left, -2 = unknown)
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const ws = () => { for (;;) { const c = s.charCodeAt(i); if (c === 32 || c === 9 || c === 10 || c === 13) i++; else break; } };
  const fail = (m) => { throw new SyntaxError(`pyLoads: ${m} at ${i}`); };
  const NUM = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?/y;
  function val() {
    ws();
    const c = s[i];
    if (c === '{') {
      i++; const o = {}; ws();
      if (s[i] === '}') { i++; return o; }
      for (;;) {
        ws(); if (s[i] !== '"') fail('expected key');
        const k = str(); ws(); if (s[i] !== ':') fail("expected ':'"); i++;
        o[k] = val(); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return o; }
        fail("expected ',' or '}'");
      }
    }
    if (c === '[') {
      i++; const a = []; ws();
      if (s[i] === ']') { i++; return a; }
      for (;;) {
        a.push(val()); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return a; }
        fail("expected ',' or ']'");
      }
    }
    if (c === '"') return str();
    if (s.startsWith('true', i)) { i += 4; return true; }
    if (s.startsWith('false', i)) { i += 5; return false; }
    if (s.startsWith('null', i)) { i += 4; return null; }
    if (s.startsWith('NaN', i)) { i += 3; return new PyFloat(NaN); }
    if (s.startsWith('Infinity', i)) { i += 8; return new PyFloat(Infinity); }
    if (s.startsWith('-Infinity', i)) { i += 9; return new PyFloat(-Infinity); }
    NUM.lastIndex = i;
    const m = NUM.exec(s);
    if (!m) fail('unexpected character');
    i = NUM.lastIndex;
    return m[1] || m[2] ? new PyFloat(Number(m[0])) : Number(m[0]);
  }
  function str() {
    i++; let out = '';
    for (;;) {
      const j = s.indexOf('"', i);
      if (nextBs !== -1 && nextBs < i) nextBs = s.indexOf('\\', i);   // was O(file) per string
      const b = nextBs;
      if (j < 0) fail('unterminated string');
      if (b < 0 || j < b) { out += s.slice(i, j); i = j + 1; return out; }
      out += s.slice(i, b); i = b + 1;
      const e = s[i++];
      if (e === 'u') { out += String.fromCharCode(parseInt(s.slice(i, i + 4), 16)); i += 4; }
      else out += { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[e] ?? fail('bad escape');
    }
  }
  const v = val(); ws();
  if (i !== s.length) fail('extra data');
  return v;
}
