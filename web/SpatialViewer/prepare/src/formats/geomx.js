// GeoMx DSP (NanoString / Bruker) -> SODA's static tree, in the browser. A port of reference/soda-main/geomx.py
// (`prepare.py geomx` and the ROI-layer branch of `prepare.py export`, geomx.export_layer); AGPL-3.0 like SODA.
//
//   const m = await exportGeomx({ tree, dcc, pkc, annotation, image, id, label, sheet, layout, keepSlideNames,
//                                pixelSize, sink, fmt, tile, scratch, created, hooks, signal, onProgress, log })
//     tree        src/input tree (openInputs) holding every input file
//     dcc         tree path: a folder (searched recursively) or a .zip of *.dcc files
//     pkc         tree path or paths: .pkc files, or folders / .zips of them
//     annotation  tree path or paths: .xlsx / .xlsm, CSV / TSV, *_LabWorksheet.txt (the first with Sample_ID is
//                 the base, the others add columns, joined by Sample_ID or by scan + ROI + segment)
//     image       tree path(s) of scan OME-TIFFs (several go side by side), or { name, path } for
//                 'ScanName=path'; none (or layout 'grid') -> AOIs on a drawn, labelled grid
//   -> the manifest object (also written as manifest.json); tiles/, expr/rois/, overlays/rois.geojson via sink
//
//   prepareGeomx(opts)        the prepare half: { layer, overlay, rows, info, source, colors, ... }
//   geomxHook(rows)           hooks.geomx for src/expr/export.js: the layer's "q3" entry, binqc/ with the GeoMx
//                             metrics, hvg/ holding every target, umap/ with the annotation columns as groupings
//                             (no embedding: all-NaN coords)
//
// Exact to SODA except: the drawn grid picture is composed from glyph masks Pillow rendered
// (src/formats/geomx_font.js; characters outside it use .notdef), and the deid.* calls are not ported
// (docs/DECISIONS.md). No DOM: runs in Node and in a Web Worker.

import { exportExpr } from '../expr/export.js';
import { makeLayer } from '../expr/layer.js';
import { csrFromArrays } from '../expr/csr.js';
import { writeBinQc } from '../expr/binqc.js';
import { pyDumps, pyLoads, pyFloat, PyFloat, floatRepr, utf8 } from '../expr/pyjson.js';
import { F, rint, pyRound, percentileSorted, reduceatSegF32, log1pF32 } from '../expr/num.js';
import { categorical } from '../analysis/userclusters.js';
import { parseCsv } from '../analysis/userclusters.js';
import { zipEntries, memberStream } from '../input/zip.js';
import { inflateZlib } from '../input/inflate.js';
import { openImage } from '../tiff/index.js';
import { TiffFile } from '../tiff/parse.js';
import { isOme } from '../tiff/series.js';
import { planExport, channelStats, writeChannelTiles, assembleManifest } from '../pyramid/index.js';
import { bunzip2 } from './geomx_bzip2.js';

export const LAYER_KEY = 'rois';
export const OVERLAY_FILE = 'rois.geojson';
const NTC_NAME = 'notemplatecontrol';
const MIN_MAPPED = 0.8;
const MAX_MISSING_DCC = 0.2;
const MAX_UNPLACED = 0.5;
const LOQ_MIN = 2.0;
const ZERO_SHIFT = 0.5;
export const MOSAIC_GAP = 512;
const GRID_CELL = 256, GRID_HEAD = 96, GRID_COLS = 12;
const DISC = 0.6;
const COLLAPSE_RULE = 'probes -> targets as GeomxTools aggregateCounts: a target with one probe keeps its count; ' +
  'with several, the geometric mean of its probes, 0.5 added to all of them first when any is 0';
const LOQ_RULE = 'LOQ = max(2, NegGeoMean * NegGeoSD^2) of the module\'s negative probes, per AOI';
const Q3_QUANTILE = 75.0;
const Q3_MIN_DETECTION = 0.10;
const Q3_RULE = 'Q3 normalisation as GeomxTools normalize(norm_method = \'quant\', desiredQuantile = 0.75): per AOI, Q3 = the ' +
  '75th percentile (R quantile type 7) of its target counts; normFactor = Q3 / geometric mean of the Q3s of the ' +
  'AOIs (GeomxTools ngeoMean); value = count / normFactor, so values stay count-like. Targets: those above the ' +
  'LOQ in >= 10% of the AOIs plus the negative-probe targets, as the GeoMx workflow vignette filters before ' +
  'normalising (every target when the panel has no negative probes)';
const NO_EMBED_WHY = 'a few dozen hand-drawn regions: no UMAP or Leiden clusters are computed for an ROI layer; ' +
  'the groupings are the annotation columns';
const NORMALISATION = 'stored: target counts as collapsed, not normalised; plots and volcano: log1p of the Q3-normalised ' +
  'counts (GeomxTools Q3, factors in the layer\'s \'q3\' entry at export; the default), or log1p counts per ' +
  '10,000; the colours on the slide: Q3-normalised counts, or the raw counts';
const MIN_PCT = 0.25, N_MARKERS = 10, NO_CLUSTER = 0xffff;

export class GeomxError extends Error {}
const fail = (m) => { throw new GeomxError(m); };

// ===================================================================================== Python text helpers
const WS = '\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const RE_LSTRIP = new RegExp(`^[${WS}]+`), RE_RSTRIP = new RegExp(`[${WS}]+$`);
/** str.strip() */
export const pyStrip = (s) => String(s).replace(RE_LSTRIP, '').replace(RE_RSTRIP, '');
const stripChars = (s, chars) => {
  let a = 0, b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
};
/** str.splitlines() */
const splitlines = (t) => {
  const out = t.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (out.length && out[out.length - 1] === '') out.pop();
  return out;
};
const DIG = '\\d(?:_?\\d)*';
const RE_FLOAT = new RegExp(`^[+-]?(?:(?:${DIG})?\\.${DIG}|${DIG}\\.?)(?:[eE][+-]?${DIG})?$`);
/** float(str): the value, or undefined where Python raises ValueError */
export function pyFloatOf(s) {
  const t = pyStrip(s), l = t.toLowerCase();
  if (/^[+-]?(?:inf|infinity)$/.test(l)) return l[0] === '-' ? -Infinity : Infinity;
  if (/^[+-]?nan$/.test(l)) return NaN;
  if (!RE_FLOAT.test(t)) return undefined;
  return Number(t.replace(/_/g, ''));
}
/** geomx._float: float(v without commas), NaN when it is not a number */
const toFloat = (v) => { const x = pyFloatOf(String(v).replace(/,/g, '')); return x === undefined ? NaN : x; };
/** Python truthiness of a JSON value */
const truthy = (v) => !(v === null || v === undefined || v === false || v === '' || v === 0 ||
  (v instanceof PyFloat && v.v === 0) || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !(v instanceof PyFloat) && !Array.isArray(v) && !Object.keys(v).length));
/** str(v) of a JSON value as Python prints it */
function pyStr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (v instanceof PyFloat) return floatRepr(v.v);
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : floatRepr(v);
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}
const norm = (h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
const stemOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(0, i) : name; };
const fmtInt = (n) => Math.round(n).toLocaleString('en-US');
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ===================================================================================== numpy numerics
/** numpy's pairwise summation of a float64 run (loops_utils.h.src) */
function pw64(a, s, n) {
  if (n < 8) { let r = -0; for (let i = 0; i < n; i++) r += a[s + i]; return r; }
  if (n <= 128) {
    let r0 = a[s], r1 = a[s + 1], r2 = a[s + 2], r3 = a[s + 3], r4 = a[s + 4], r5 = a[s + 5], r6 = a[s + 6], r7 = a[s + 7];
    let i = 8;
    for (; i < n - (n % 8); i += 8) {
      r0 += a[s + i]; r1 += a[s + i + 1]; r2 += a[s + i + 2]; r3 += a[s + i + 3];
      r4 += a[s + i + 4]; r5 += a[s + i + 5]; r6 += a[s + i + 6]; r7 += a[s + i + 7];
    }
    let res = ((r0 + r1) + (r2 + r3)) + ((r4 + r5) + (r6 + r7));
    for (; i < n; i++) res += a[s + i];
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return pw64(a, s, n2) + pw64(a, s + n2, n - n2);
}
/** np.sum of a 1-D float64 array */
const sum64 = (a) => 0 + pw64(a, 0, a.length);
const mean64 = (a) => sum64(a) / a.length;
/** np.percentile(v, q) (linear) of a float64 array */
const percentile = (v, q) => percentileSorted(Float64Array.from(v).sort(), q);
/** np.median */
function median64(v) {
  const s = Float64Array.from(v).sort(), n = s.length;
  if (!n) return NaN;
  return n % 2 ? s[(n - 1) / 2] : (0 + (s[n / 2 - 1] + s[n / 2])) / 2;
}
/** np.nanmedian */
const nanmedian = (v) => median64(Array.from(v).filter((x) => x === x));
const isFin = (x) => Number.isFinite(x);
/** Python's float formatting f"{x:.7g}" read back as a float */
function g7(x) {
  if (!isFin(x) || x === 0) return x;
  const s = x.toPrecision(7);
  // toPrecision rounds exact ties away from zero; Python's format rounds them to even
  const wide = Math.abs(x).toPrecision(40).replace('.', '').replace(/^0+/, '');
  if (/^\d{7}50*$/.test(wide.replace(/e.*$/, ''))) {
    const lo = Number(x.toPrecision(7)), digits = lo.toPrecision(7).replace('.', '').replace('-', '').replace(/e.*$/, '');
    if (Number(digits[6]) % 2 === 1) return Number((Math.abs(x) - (Math.abs(lo) - Math.abs(x))).toPrecision(7)) * Math.sign(x);
  }
  return Number(s);
}

/**
 * geomx._geo along the probe axis: rows x n (row-major Float64Array) -> geometric mean and SD per column, after
 * GeomxTools' thresholdValues (+0.5 to every value of a column whose minimum is under 0.5). numpy reduces
 * axis 0 row by row (sequential sums); a single column is a 1-D reduction (pairwise).
 */
function geoAxis0(M, rows, n, wantSd = false) {
  const gm = new Float64Array(n), gsd = new Float64Array(n);
  if (n === 1) {
    const v = M.subarray(0, rows);
    const r = geo1d(v);
    gm[0] = r.gm; gsd[0] = wantSd ? r.gsd : 1;
    return { gm, gsd };
  }
  const shift = new Float64Array(n).fill(Infinity);
  for (let i = 0; i < rows; i++) for (let j = 0; j < n; j++) { const x = M[i * n + j]; if (x < shift[j] || x !== x) shift[j] = x !== x ? NaN : x; }
  for (let j = 0; j < n; j++) shift[j] = shift[j] < ZERO_SHIFT ? ZERO_SHIFT : 0;
  const lg = new Float64Array(rows * n);
  for (let i = 0; i < rows; i++) for (let j = 0; j < n; j++) lg[i * n + j] = Math.log(M[i * n + j] + shift[j]);
  const s = new Float64Array(n);
  for (let i = 0; i < rows; i++) for (let j = 0; j < n; j++) s[j] += lg[i * n + j];
  const mean = new Float64Array(n);
  for (let j = 0; j < n; j++) { mean[j] = s[j] / rows; gm[j] = Math.exp(mean[j]); }
  if (!wantSd || rows <= 1) { gsd.fill(1); return { gm, gsd }; }
  const q = new Float64Array(n);
  for (let i = 0; i < rows; i++) for (let j = 0; j < n; j++) { const d = lg[i * n + j] - mean[j]; q[j] += d * d; }
  for (let j = 0; j < n; j++) gsd[j] = Math.exp(Math.sqrt(q[j] / (rows - 1)));
  return { gm, gsd };
}
/** geomx._geo of a 1-D array */
function geo1d(v) {
  let mn = Infinity;
  for (const x of v) { if (x !== x) { mn = NaN; break; } if (x < mn) mn = x; }
  const sh = mn < ZERO_SHIFT ? ZERO_SHIFT : 0;
  const lg = Float64Array.from(v, (x) => Math.log(x + sh));
  const m = mean64(lg);
  let gsd = 1;
  if (v.length > 1) {
    const d = Float64Array.from(lg, (x) => (x - m) * (x - m));
    gsd = Math.exp(Math.sqrt(sum64(d) / (v.length - 1)));
  }
  return { gm: Math.exp(m), gsd };
}

// ===================================================================================== tree access
function under(tree, base) {
  return tree.list().filter((f) => f.path.startsWith(base + '/') && f.type !== 'zip' && f.type !== 'tar' && f.type !== 'tgz');
}
const isFolderish = (tree, p) => {
  const info = tree.info(p);
  return (!info && tree.list().some((f) => f.path.startsWith(p + '/'))) || (info && (info.type === 'zip' || info.type === 'tar'));
};
const bytesOf = (tree, p) => tree.bytes(p, { gunzip: false, maxBytes: 1 << 30 });
const decUtf8 = (b, keepBom = false) => new TextDecoder('utf-8', { ignoreBOM: keepBom }).decode(b);

// ===================================================================================== .xlsx (zip + XML, streamed)
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e) =>
  (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e]));
/** XML character data: end-of-line normalisation, then entities */
const xmlText = (s) => unescapeXml(s.replace(/\r\n?/g, '\n'));
/** XML attribute value: whitespace normalisation, then entities */
const xmlAttrValue = (s) => unescapeXml(s.replace(/\r\n?/g, '\n').replace(/[\t\n\r]/g, ' '));
function attrsOf(s) {
  const out = {};
  for (const m of s.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = xmlAttrValue(m[2] ?? m[3]);
  return out;
}
const localAttr = (attrs, name) => {
  for (const k of Object.keys(attrs)) if (k === name || k.endsWith(':' + name)) return attrs[k];
  return null;
};

async function* textChunks(src, entry) {
  const rd = (await memberStream(src, entry)).getReader();
  const dec = new TextDecoder('utf-8');
  try {
    for (;;) {
      const { done, value } = await rd.read();
      if (done) { const t = dec.decode(); if (t) yield t; return; }
      yield dec.decode(value, { stream: true });
    }
  } finally { rd.cancel().catch(() => {}); }
}
async function memberText(src, entries, name) {
  const e = entries.find((x) => x.path === name);
  if (!e) return null;
  let s = '';
  for await (const t of textChunks(src, e)) s += t;
  return s;
}
const P = '(?:[\\w.-]+:)?';
const RE_SI = new RegExp(`<${P}si(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</${P}si>)`, 'g');
const RE_RPH = new RegExp(`<${P}(rPh|phoneticPr)(?=[\\s/>])[^>]*?(?:/>|>[\\s\\S]*?</${P}\\1>)`, 'g');
const RE_T = new RegExp(`<${P}t(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</${P}t>)`, 'g');
const RE_ROW = new RegExp(`<${P}row(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</${P}row>)`, 'g');
const RE_C = new RegExp(`<${P}c(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</${P}c>)`, 'g');
const RE_V = new RegExp(`<${P}v(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</${P}v>)`);
const allT = (frag) => { let o = ''; for (const m of frag.matchAll(RE_T)) o += m[1] ? xmlText(m[1]) : ''; return o; };
function colIndex(ref) {
  let n = 0;
  for (const ch of ref) {
    if (!/\p{L}/u.test(ch)) break;
    n = n * 26 + (ch.toUpperCase().charCodeAt(0) - 64);
  }
  return n - 1;
}

/** An .xlsx workbook: { sheets: [{ name, path }], rows(path, maxRows) } (geomx.xlsx_sheets / xlsx_rows). */
export async function openXlsx(src) {
  const entries = await zipEntries(src);
  const wb = await memberText(src, entries, 'xl/workbook.xml');
  if (wb == null) fail(`[geomx] ${src.name}: not an .xlsx workbook (no xl/workbook.xml)`);
  const relsXml = (await memberText(src, entries, 'xl/_rels/workbook.xml.rels')) ?? '';
  const rels = {};
  for (const m of relsXml.matchAll(new RegExp(`<${P}Relationship(?=[\\s/>])([^>]*?)/?>`, 'g'))) {
    const a = attrsOf(m[1]);
    rels[a.Id] = a.Target;
  }
  const sheets = [];
  for (const m of wb.matchAll(new RegExp(`<${P}sheet(?=[\\s/>])([^>]*?)/?>`, 'g'))) {
    const a = attrsOf(m[1]);
    const rid = Object.keys(a).find((k) => /:id$/.test(k));
    const t = (rid && rels[a[rid]]) || '';
    sheets.push({ name: a.name || '', path: t.startsWith('/') ? t.replace(/^\/+/, '') : 'xl/' + t });
  }
  let strings = null;
  const sharedStrings = async () => {
    if (strings) return strings;
    strings = [];
    const e = entries.find((x) => x.path === 'xl/sharedStrings.xml');
    if (!e) return strings;
    let buf = '';
    for await (const t of textChunks(src, e)) {
      buf += t;
      const cut = buf.lastIndexOf('</');
      let end = 0;
      RE_SI.lastIndex = 0;
      let m;
      while ((m = RE_SI.exec(buf)) && RE_SI.lastIndex <= cut + 1 + 200) {
        strings.push(allT((m[1] ?? '').replace(RE_RPH, '')));
        end = RE_SI.lastIndex;
      }
      buf = buf.slice(end);
    }
    return strings;
  };
  async function rows(path, maxRows = 0) {
    const e = entries.find((x) => x.path === path);
    if (!e) fail(`[geomx] ${src.name}: sheet file ${path} missing`);
    const strs = await sharedStrings();
    const out = [];
    let buf = '';
    outer: for await (const t of textChunks(src, e)) {
      buf += t;
      let end = 0, m;
      RE_ROW.lastIndex = 0;
      while ((m = RE_ROW.exec(buf))) {
        // a match that reaches the end of the buffer may be a row cut short: wait for more text
        if (RE_ROW.lastIndex >= buf.length && !/<\/(?:[\w.-]+:)?row>$|\/>$/.test(m[0])) break;
        end = RE_ROW.lastIndex;
        const cells = [];
        for (const c of (m[1] ?? '').matchAll(RE_C)) {
          const a = attrsOf(c[1]);
          const inner = c[2] ?? '';
          const i = a.r ? colIndex(a.r) : cells.length;
          const v = RE_V.exec(inner);
          let val;
          if (a.t === 's') {
            const k = v && v[1] ? parseInt(pyStrip(xmlText(v[1])), 10) : null;
            val = k === null ? '' : strs[k];
            if (val === undefined) fail(`[geomx] ${src.name}: shared string ${k} missing`);
          } else if (a.t === 'inlineStr') val = allT(inner);
          else val = v && v[1] !== undefined ? xmlText(v[1]) : '';
          while (cells.length < i) cells.push('');
          cells.push(val);
        }
        out.push(cells);
        if (maxRows && out.length >= maxRows) break outer;
      }
      buf = buf.slice(end);
    }
    return out;
  }
  return { sheets, rows, sharedStrings };
}

// ===================================================================================== annotation tables
const EXCEL_TEXT = /^="([^\n]*)"$/;
/** geomx._clean */
export function clean(v) {
  const s = v == null ? '' : pyStrip(String(v));
  const m = EXCEL_TEXT.exec(s);
  return m ? pyStrip(m[1]) : s;
}
export const ROLES = {
  sample_id: ['sampleid', 'dccfile', 'dccfilename'],
  slide: ['slidename', 'slide'],
  scan: ['scanname', 'scanlabel', 'scan'],
  roi: ['roi', 'roilabel', 'roiname'],
  segment: ['segment', 'segmentlabel', 'segmentname'],
  aoi: ['aoi', 'aoiname'],
  area: ['area', 'aoisurfacearea', 'aoiarea'],
  nuclei: ['nuclei', 'aoinucleicount', 'nucleicount', 'nucleus', 'aoinuclei'],
  panel: ['panel'],
};
function roles(header) {
  const n = header.map(norm);
  const out = {};
  for (const [role, names] of Object.entries(ROLES)) {
    for (const nm of names) { const i = n.indexOf(nm); if (i >= 0) { out[role] = i; break; } }
  }
  return out;
}
function headerRow(rows) {
  for (const want of [['sample_id'], ['roi', 'segment']]) {
    for (let i = 0; i < Math.min(rows.length, 400); i++) {
      const cl = rows[i].map(clean);
      const ro = roles(cl);
      if (want.every((w) => w in ro) && cl.filter((c) => c).length >= 2) return i;
    }
  }
  return null;
}
/** geomx.delimited_rows: utf-8-sig text (universal newlines), tab if it has more tabs than commas */
function delimitedRows(bytes) {
  const text = decUtf8(bytes).replace(/\r\n?/g, '\n');
  const head = text.slice(0, 20000);
  const delim = (head.split('\t').length - 1) > (head.split(',').length - 1) ? '\t' : ',';
  return parseCsv(text, delim);
}

/** geomx.read_table: { name, header, rows, roles } of one annotation file */
export async function readTable(tree, path, sheet = null, log = () => {}) {
  const name = basename(path);
  if (!tree.has(path)) fail(`[geomx] annotation file not found: ${path}`);
  const ext = (name.match(/\.[^.]*$/) || [''])[0].toLowerCase();
  let rows, what;
  if (ext === '.xlsx' || ext === '.xlsm') {
    const wb = await openXlsx(await tree.file(path));
    let pick;
    if (sheet) {
      pick = wb.sheets.filter((s) => s.name.toLowerCase() === String(sheet).toLowerCase());
      if (!pick.length) fail(`[geomx] ${name}: no sheet '${sheet}' (sheets: ${JSON.stringify(wb.sheets.map((s) => s.name))})`);
    } else {
      const scored = [];
      for (const s of wb.sheets) {
        const top = await wb.rows(s.path, 60);
        const h = headerRow(top);
        if (h !== null) scored.push([('sample_id' in roles(top[h].map(clean))) ? 0 : 1, s]);
      }
      if (!scored.length) fail(`[geomx] ${name}: no sheet has a header row with Sample_ID (or ROI and segment columns). Sheets: ${JSON.stringify(wb.sheets.map((s) => s.name))}`);
      pick = [scored.slice().sort((a, b) => a[0] - b[0])[0][1]];
    }
    rows = await wb.rows(pick[0].path);
    what = `${name} [${pick[0].name}]`;
  } else if (ext === '.xls') {
    fail(`[geomx] ${name}: the old .xls format is not read. Save it as .xlsx or .csv.`);
  } else {
    rows = delimitedRows(await bytesOf(tree, path));
    what = name;
  }
  const h = headerRow(rows);
  if (h === null) fail(`[geomx] ${what}: no header row with Sample_ID (or ROI and segment columns) found`);
  const header = rows[h].map(clean);
  while (header.length && !header[header.length - 1]) header.pop();
  const body = [];
  for (const r0 of rows.slice(h + 1)) {
    const r = r0.slice(0, header.length).map(clean);
    for (let k = r0.length; k < header.length; k++) r.push('');
    if (r.some((x) => x)) body.push(r);
  }
  const ro = roles(header);
  log(`[geomx] annotation ${what}: ${body.length} rows, ${header.length} columns` +
    ('sample_id' in ro ? '' : ' (no Sample_ID: joined by scan + ROI + segment)'));
  return { name: what, header, rows: body, roles: ro };
}

/** geomx._roi_key */
export const roiKey = (v) => { const s = pyStrip(String(v)); return /^\d+$/.test(s) ? String(BigInt(s)) : s.toLowerCase(); };
function joinKey(t, r) {
  const ro = t.roles;
  if (!['scan', 'roi', 'segment'].every((k) => k in ro)) return null;
  return JSON.stringify([pyStrip(r[ro.scan]).toLowerCase(), roiKey(r[ro.roi]), pyStrip(r[ro.segment]).toLowerCase()]);
}

/** geomx.read_annotation: the annotation as one table (the file with Sample_ID is the base) */
export async function readAnnotation(tree, paths, sheet = null, log = () => {}) {
  const tables = [];
  for (let i = 0; i < paths.length; i++) tables.push(await readTable(tree, paths[i], i === 0 ? sheet : null, log));
  const base = tables.find((t) => 'sample_id' in t.roles);
  if (!base) fail('[geomx] no annotation file has a Sample_ID column: it is what names each AOI\'s DCC file. ' +
    'Give the annotation workbook or the *_LabWorksheet.txt of the readout package.');
  const sid = base.roles.sample_id;
  const seen = new Set(), dup = [];
  for (const r of base.rows) { if (seen.has(r[sid])) dup.push(r[sid]); seen.add(r[sid]); }
  if (dup.length) fail(`[geomx] ${base.name}: Sample_ID appears more than once: ${JSON.stringify(dup.slice(0, 5))}`);
  for (const t of tables) {
    if (t === base) continue;
    const have = new Set(base.header.map(norm));
    const roleOf = new Map(Object.entries(t.roles).map(([k, v]) => [v, k]));
    const add = [];
    t.header.forEach((h, j) => { if (h && !have.has(norm(h)) && !(roleOf.get(j) in base.roles)) add.push(j); });
    let find, how;
    if ('sample_id' in t.roles) {
      const idx = new Map(t.rows.map((r) => [r[t.roles.sample_id], r]));
      find = (r) => idx.get(r[sid]);
      how = 'Sample_ID';
    } else {
      const idx = new Map(t.rows.map((r) => [joinKey(t, r), r]));
      if (idx.has(null) || !['scan', 'roi', 'segment'].every((k) => k in base.roles))
        fail(`[geomx] ${t.name}: needs Sample_ID, or scan, ROI and segment columns in both files, to be joined`);
      find = (r) => idx.get(joinKey(base, r));
      how = 'scan + ROI + segment';
    }
    let hit = 0;
    for (const r of base.rows) {
      const o = find(r);
      if (o !== undefined) hit++;
      for (const j of add) r.push(o !== undefined ? o[j] : '');
    }
    for (const j of add) base.header.push(t.header[j]);
    base.roles = { ...roles(base.header), ...base.roles };
    log(`[geomx] annotation ${t.name}: ${add.length} columns added to ${hit} of ${base.rows.length} rows (by ${how})`);
  }
  return base;
}

// ===================================================================================== DCC files
/** geomx.DccStore: the *.dcc files under a folder or in a .zip, by file stem (= Sample_ID) */
export function dccStore(tree, path) {
  const info = tree.info(path);
  const isZip = info && info.type === 'zip';
  if (!isZip && !isFolderish(tree, path)) fail(`[geomx] --dcc: ${path} is not a folder or a .zip`);
  const all = under(tree, path).filter((f) => f.name.toLowerCase().endsWith('.dcc'));
  // Python: sorted(rglob) (Windows paths compare case-insensitively) or sorted(namelist())
  const key = (f) => (isZip ? f.path : f.path.toLowerCase().split('/').join('\\'));
  all.sort((a, b) => cmpStr(key(a), key(b)));
  const files = new Map();
  for (const f of all) { const s = stemOf(f.name); if (!files.has(s)) files.set(s, f.path); }
  if (!files.size) fail(`[geomx] no .dcc files under ${path}`);
  return { files, text: async (stem) => decUtf8(await bytesOf(tree, files.get(stem)), true) };
}

/** geomx.parse_dcc */
export function parseDcc(text) {
  const out = { codes: new Map() };
  const NUM = { Raw: 'raw', Trimmed: 'trimmed', Stitched: 'stitched', Aligned: 'aligned', umiQ30: 'umiQ30', rtsQ30: 'rtsQ30' };
  let section = null;
  for (let ln of splitlines(text)) {
    ln = pyStrip(ln);
    if (!ln) continue;
    if (ln.startsWith('<')) { section = ln.startsWith('</') ? null : stripChars(ln, '<>'); continue; }
    const c = ln.indexOf(',');
    const k = c < 0 ? ln : ln.slice(0, c), v = c < 0 ? '' : ln.slice(c + 1);
    if (section === 'Code_Summary') {
      const x = pyFloatOf(v);
      if (x !== undefined) out.codes.set(k, (out.codes.get(k) ?? 0.0) + x);
    } else if (section === 'Scan_Attributes') {
      if (k === 'ID') out.id = stripChars(v, '"');
      else if (k === 'Plate_ID') out.plate = stripChars(v, '"');
      else if (k === 'Well') out.well = stripChars(v, '"');
    } else if (section === 'NGS_Processing_Attributes' && Object.hasOwn(NUM, k)) {
      const x = pyFloatOf(v);
      if (x !== undefined) out[NUM[k]] = x;
    }
  }
  return out;
}

// ===================================================================================== PKC files
async function pkcTexts(tree, paths) {
  const out = [];
  for (const p of paths) {
    const info = tree.info(p);
    if (info && info.type === 'zip') {
      const fs = under(tree, p).filter((f) => f.name.toLowerCase().endsWith('.pkc')).sort((a, b) => cmpStr(a.path, b.path));
      for (const f of fs) out.push([f.name, decUtf8(await bytesOf(tree, f.path))]);
    } else if (!info && isFolderish(tree, p)) {
      const fs = under(tree, p).filter((f) => f.name.toLowerCase().endsWith('.pkc')).sort((a, b) => cmpStr(a.path.toLowerCase(), b.path.toLowerCase()));
      for (const f of fs) out.push([f.name, decUtf8(await bytesOf(tree, f.path))]);
    } else if (info) out.push([info.name, decUtf8(await bytesOf(tree, p))]);
    else fail(`[geomx] --pkc: ${p} not found`);
  }
  if (!out.length) fail('[geomx] --pkc: no .pkc file found');
  return out;
}

// json.loads keeping Python's int / float split. JSON.parse with the reviver's source text (fast) where the
// engine has it; else pyjson.pyLoads (slow on big files); NaN / Infinity (Python accepts them) also go there.
let REVIVER_SOURCE = null;
function loadJson(text) {
  if (REVIVER_SOURCE === null) {
    try { REVIVER_SOURCE = JSON.parse('[1.0]', (k, v, ctx) => (Array.isArray(v) ? v[0] : ctx && ctx.source)) === '1.0'; } catch { REVIVER_SOURCE = false; }
  }
  if (REVIVER_SOURCE) {
    try {
      return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text,
        (k, v, ctx) => (typeof v === 'number' && ctx && /[.eE]/.test(ctx.source) ? new PyFloat(v) : v));
    } catch { /* NaN / Infinity, or not JSON: pyLoads decides */ }
  }
  return pyLoads(text);
}

/** geomx.read_pkcs: { modules, rts: Map(RTS_ID -> probe), probeTarget: Int32Array, targets } */
export async function readPkcs(tree, paths, log = () => {}) {
  const modules = [], rts = new Map(), probeTarget = [], targets = [];
  const names = new Set();
  for (const [fname, text] of await pkcTexts(tree, paths)) {
    let j;
    try { j = loadJson(text); } catch (e) { fail(`[geomx] ${fname} is not a PKC file (JSON expected): ${e.message}`); }
    if (!j || typeof j !== 'object' || Array.isArray(j) || !('Targets' in j)) fail(`[geomx] ${fname}: no 'Targets' in the PKC`);
    const mod = pyStr(truthy(j.Name) ? j.Name : stemOf(fname));
    if (modules.some((m) => m.name === mod)) fail(`[geomx] two PKC files are the panel '${mod}': give one version of each panel`);
    const mi = modules.length;
    let nNeg = 0, nPr = 0;
    for (const t of j.Targets) {
      const cc = pyStr(truthy(t.CodeClass) ? t.CodeClass : '');
      const neg = cc.toLowerCase().startsWith('negative');
      let name = pyStrip(pyStr(truthy(t.DisplayName) ? t.DisplayName : '')) || `target${targets.length}`;
      if (names.has(name)) name = `${name} (${mod})`;
      names.add(name);
      const ti = targets.length;
      targets.push({ name, codeClass: cc.replace(/\d+$/u, ''), module: mi, negative: neg });
      for (const p of (truthy(t.Probes) ? t.Probes : [])) {
        const r = pyStr(truthy(p.RTS_ID) ? p.RTS_ID : '');
        if (!r) continue;
        if (rts.has(r)) fail(`[geomx] probe ${r} is in two PKC files: give one version of each panel`);
        rts.set(r, probeTarget.length);
        probeTarget.push(ti);
        nPr++;
        nNeg += neg ? 1 : 0;
      }
    }
    const nT = targets.filter((t) => t.module === mi).length;
    const ver = 'Version' in j ? pyStr(j.Version) : '';
    modules.push({ name: mod, version: ver, targets: nT, probes: nPr, negativeProbes: nNeg });
    log(`[geomx] PKC ${fname}: '${mod}' v${'Version' in j ? pyStr(j.Version) : '?'}, ${fmtInt(nT)} targets, ${fmtInt(nPr)} probes (${nNeg} negative)`);
  }
  return { modules, rts, probeTarget: Int32Array.from(probeTarget), targets };
}

/** geomx.collapse: probe counts (probes x n, row-major) -> target values (targets x n) */
export function collapse(Pm, probeTarget, nTargets, n) {
  const nP = probeTarget.length;
  const order = Array.from({ length: nP }, (_, i) => i).sort((a, b) => probeTarget[a] - probeTarget[b] || a - b);
  const counts = new Int32Array(nTargets);
  for (const t of probeTarget) counts[t]++;
  const start = new Int32Array(nTargets + 1);
  for (let t = 0; t < nTargets; t++) start[t + 1] = start[t] + counts[t];
  const T = new Float64Array(nTargets * n);
  for (let t = 0; t < nTargets; t++) {
    const k = counts[t];
    if (k === 1) T.set(Pm.subarray(order[start[t]] * n, order[start[t]] * n + n), t * n);
    else if (k > 1) {
      const M = new Float64Array(k * n);
      for (let q = 0; q < k; q++) M.set(Pm.subarray(order[start[t] + q] * n, order[start[t] + q] * n + n), q * n);
      T.set(geoAxis0(M, k, n).gm, t * n);
    }
  }
  return T;
}

/** np.percentile(M[rows], q, axis=0) of a row-major float64 matrix, for each of its n columns */
function percentileCols(M, rowIdx, n, q) {
  const out = new Float64Array(n), col = new Float64Array(rowIdx.length);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < rowIdx.length; i++) col[i] = M[rowIdx[i] * n + j];
    out[j] = percentileSorted(col.slice().sort(), q);
  }
  return out;
}

// ===================================================================================== XML (OME-XML)
/** A small XML parser: elements { tag (local name), attrs (raw names), children, text (before the first child) } */
export function parseXml(text) {
  const root = { tag: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf('<', i);
    const end = lt < 0 ? n : lt;
    if (end > i) { const cur = stack[stack.length - 1]; if (!cur.children.length) cur.text += xmlText(text.slice(i, end)); }
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (text.startsWith('<![CDATA[', lt)) {
      const e = text.indexOf(']]>', lt + 9);
      const cur = stack[stack.length - 1];
      if (!cur.children.length) cur.text += text.slice(lt + 9, e < 0 ? n : e);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) { const e = text.indexOf('?>', lt + 2); i = e < 0 ? n : e + 2; continue; }
    if (text.startsWith('<!', lt)) {
      let depth = 0, k = lt + 2;
      for (; k < n; k++) { const c = text[k]; if (c === '[') depth++; else if (c === ']') depth--; else if (c === '>' && depth <= 0) break; }
      i = k + 1;
      continue;
    }
    if (text[lt + 1] === '/') { const e = text.indexOf('>', lt); i = e < 0 ? n : e + 1; if (stack.length > 1) stack.pop(); continue; }
    // start tag: find its end outside quotes
    let k = lt + 1, q = null;
    for (; k < n; k++) {
      const c = text[k];
      if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break;
    }
    let body = text.slice(lt + 1, k);
    const selfClose = body.endsWith('/');
    if (selfClose) body = body.slice(0, -1);
    const sp = body.search(/[\s]/);
    const raw = sp < 0 ? body : body.slice(0, sp);
    const el = { tag: raw.slice(raw.lastIndexOf(':') + 1), attrs: sp < 0 ? {} : attrsOf(body.slice(sp)), children: [], text: '' };
    stack[stack.length - 1].children.push(el);
    if (!selfClose) stack.push(el);
    i = k + 1;
  }
  return root.children[0] || root;
}
/** element.iter(): the element itself, then every descendant in document order */
function* iterEl(el) {
  const st = [el];
  while (st.length) {
    const e = st.pop();
    yield e;
    for (let j = e.children.length - 1; j >= 0; j--) st.push(e.children[j]);
  }
}
const getA = (el, name) => (Object.hasOwn(el.attrs, name) ? el.attrs[name] : null);
const textOrNull = (el) => (el.text === '' && !el._hadText ? null : el.text);

// ===================================================================================== geometry
/** geomx.poly_area_centroid: [area, cx, cy] of a polygon given as xs, ys (Float64Array) */
export function polyAreaCentroid(xs, ys) {
  const n = xs.length;
  const cr = new Float64Array(n), ax = new Float64Array(n), ay = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    cr[i] = xs[i] * ys[j] - xs[j] * ys[i];
  }
  const a = sum64(cr) / 2.0;
  if (Math.abs(a) < 1e-9) return [0.0, mean64(xs), mean64(ys)];
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; ax[i] = (xs[i] + xs[j]) * cr[i]; ay[i] = (ys[i] + ys[j]) * cr[i]; }
  return [Math.abs(a), sum64(ax) / (6 * a), sum64(ay) / (6 * a)];
}
/** geomx.point_in_poly (even-odd) */
export function pointInPoly(x, y, xs, ys) {
  let c = 0;
  const n = xs.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const cond = (ys[i] > y) !== (ys[j] > y);
    const xint = xs[i] + (xs[j] - xs[i]) * (y - ys[i]) / (ys[j] - ys[i]);
    if (cond && x < xint) c++;
  }
  return c % 2 === 1;
}
/** geomx.chord */
export function chord(xs, ys, x, y) {
  const n = xs.length, hits = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if ((ys[i] > y) !== (ys[j] > y)) hits.push(xs[i] + (xs[j] - xs[i]) * (y - ys[i]) / (ys[j] - ys[i]));
  }
  if (!hits.length) return [x, x];
  const s = Float64Array.from(hits).sort();
  const runs = [];
  for (let k = 0; k < s.length - 1; k += 2) runs.push([s[k], s[k + 1]]);
  for (const [a, b] of runs) if (a <= x && x <= b) return [a, b];
  let best = runs[0];
  for (const r of runs) if (r[1] - r[0] > best[1] - best[0]) best = r;
  return best;
}
/** geomx.interior_point */
export function interiorPoint(xs, ys, x, y) {
  if (pointInPoly(x, y, xs, ys)) return [x, y];
  let y0 = Infinity, y1 = -Infinity;
  for (const v of ys) { if (v < y0) y0 = v; if (v > y1) y1 = v; }
  const mx = mean64(xs);
  for (const yy of [y0 < y && y < y1 ? y : null, (y0 + y1) / 2, y0 + (y1 - y0) / 3, y0 + 2 * (y1 - y0) / 3]) {
    if (yy === null) continue;
    const [a, b] = chord(xs, ys, mx, yy);
    if (b > a && pointInPoly((a + b) / 2, yy, xs, ys)) return [(a + b) / 2, yy];
  }
  return [mx, mean64(ys)];
}
/** geomx._ellipse: n points */
export function ellipse(cx, cy, rx, ry, n = 64) {
  const xs = new Float64Array(n), ys = new Float64Array(n);
  const step = 2 * Math.PI / n;
  for (let i = 0; i < n; i++) { const a = i * step; xs[i] = cx + rx * Math.cos(a); ys[i] = cy + ry * Math.sin(a); }
  return { xs, ys };
}

/** base64 as Python's b64decode (non-alphabet characters dropped); null on bad padding */
function b64decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const map = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) map[A.charCodeAt(i)] = i;
  const vals = [];
  let pad = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61) { pad++; if (vals.length % 4 >= 2 && vals.length % 4 + pad >= 4) break; continue; }
    if (c < 128 && map[c] >= 0) { if (pad) return null; vals.push(map[c]); }
  }
  const r = vals.length % 4;
  if (r === 1) return null;
  if (r && r + pad < 4) return null;
  const out = new Uint8Array(Math.floor(vals.length * 3 / 4));
  let o = 0;
  for (let i = 0; i + 1 < vals.length; i += 4) {
    const a = vals[i], b = vals[i + 1], c = vals[i + 2] ?? 0, d = vals[i + 3] ?? 0;
    const v = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = (v >>> 16) & 255;
    if (i + 2 < vals.length) out[o++] = (v >>> 8) & 255;
    if (i + 3 < vals.length) out[o++] = v & 255;
  }
  return out.subarray(0, o);
}

/** geomx.decode_mask: { areaPx, cx, cy, bbox } of an OME Mask (MSB-first bit mask, no row padding), or null */
export function decodeMask(el, bin) {
  try {
    const Wf = pyFloatOf(getA(el, 'Width') ?? ''), Hf = pyFloatOf(getA(el, 'Height') ?? '');
    const x0 = pyFloatOf(getA(el, 'X') ?? ''), y0 = pyFloatOf(getA(el, 'Y') ?? '');
    if ([Wf, Hf, x0, y0].some((v) => v === undefined)) return null;
    const w = rint(Wf), h = rint(Hf);
    let raw = b64decode(bin.text || '');
    if (!raw) return null;
    const comp = (getA(bin, 'Compression') || 'none').toLowerCase();
    if (comp === 'zlib') raw = inflateZlib(raw);
    else if (comp === 'bzip2') raw = bunzip2(raw);
    else if (comp !== 'none') return null;
    if (!(w > 0) || !(h > 0) || raw.length * 8 < w * h) return null;
    let n = 0, sx = 0, sy = 0;
    for (let y = 0, bit = 0; y < h; y++) {
      for (let x = 0; x < w; x++, bit++) {
        if ((raw[bit >>> 3] >>> (7 - (bit & 7))) & 1) { n++; sx += x; sy += y; }
      }
    }
    if (!n) return null;
    return { areaPx: n, cx: x0 + sx / n + 0.5, cy: y0 + sy / n + 0.5, bbox: [x0, y0, x0 + w, y0 + h] };
  } catch { return null; }
}

/** geomx.ome_xml_of: the OME-XML in the TIFF (first page), else the .ome.xml / .xml next to it */
async function omeXmlOf(tree, path) {
  let xml = null;
  try {
    const file = await TiffFile.open(await tree.file(path));
    const pages = await file.readPages();
    xml = pages[0] && isOme(pages[0]) ? pages[0].description : null;
  } catch { xml = null; }
  if (!xml || !xml.includes('<ROI')) {
    const i = path.toLowerCase().lastIndexOf('.ome.');
    const sides = [];
    if (i >= 0) sides.push(path.slice(0, i) + '.ome.xml');
    const dot = path.lastIndexOf('.'), slash = path.lastIndexOf('/');
    sides.push((dot > slash ? path.slice(0, dot) : path) + '.xml');
    for (const side of sides) {
      if (tree.has(side) && side !== path) {
        const t = decUtf8(await bytesOf(tree, side));
        if (t.includes('<ROI') || !xml) xml = t;
        break;
      }
    }
  }
  return xml || '';
}

/** geomx.read_scan */
export async function readScan(tree, path, log = () => {}) {
  const xml = await omeXmlOf(tree, path);
  const out = { scan: null, px: null, channels: [], size: null, rois: new Map() };
  const name = basename(path);
  if (!pyStrip(xml)) { log(`[geomx] ${name}: no OME-XML in or next to the file`); return out; }
  const root = parseXml(xml);
  let img = null;
  for (const e of iterEl(root)) if (e.tag === 'Image') { img = e; break; }
  if (img) {
    out.scan = getA(img, 'Name');
    let px = null;
    for (const e of iterEl(img)) if (e.tag === 'Pixels') { px = e; break; }
    if (px) {
      const sxs = getA(px, 'PhysicalSizeX'), sys = getA(px, 'PhysicalSizeY') || getA(px, 'PhysicalSizeX');
      const sx = sxs == null ? undefined : pyFloatOf(sxs), sy = sys == null ? undefined : pyFloatOf(sys);
      if (sx !== undefined && sy !== undefined) {
        const unit = (getA(px, 'PhysicalSizeXUnit') || 'µm').toLowerCase();
        const k = unit === 'nm' ? 1e-3 : unit === 'mm' ? 1e3 : 1.0;
        out.px = [sx * k, sy * k];
      }
      const SX = getA(px, 'SizeX'), SY = getA(px, 'SizeY');
      if (SX != null && SY != null && /^\s*[+-]?\d+\s*$/.test(SX) && /^\s*[+-]?\d+\s*$/.test(SY)) out.size = [parseInt(SX, 10), parseInt(SY, 10)];
      for (const ch of px.children) {
        if (ch.tag !== 'Channel') continue;
        const fl = pyStrip(getA(ch, 'Fluor') || ''), nm = pyStrip(getA(ch, 'Name') || '');
        out.channels.push(fl && nm && fl !== nm ? `${fl} (${nm})` : (fl || nm || `ch${out.channels.length}`));
      }
    }
  }
  for (const e of iterEl(root)) {
    if (e.tag !== 'CommentAnnotation') continue;
    const d = e.children.find((c) => c.tag === 'Description');
    const v = e.children.find((c) => c.tag === 'Value');
    if (d && v && d.text && v.text && pyStrip(d.text).toLowerCase() === 'scanname') out.scan = pyStrip(v.text);
  }
  const nShapes = { Polygon: 0, Ellipse: 0, Rectangle: 0, 'mask only': 0 };
  for (const roi of iterEl(root)) {
    if (roi.tag !== 'ROI') continue;
    let label = null, poly = null;
    const masks = new Map();
    for (const sh of iterEl(roi)) {
      const t = sh.tag;
      if (t === 'Label' && label === null) label = pyStrip(getA(sh, 'Text') || '');
      else if (t === 'Polygon' && getA(sh, 'Points')) {
        const pts = getA(sh, 'Points').split(/[\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/).filter((q) => q);
        const xs = [], ys = [];
        let ok = true;
        for (const q of pts) {
          const v = q.split(',').slice(0, 2).map(pyFloatOf);
          if (v.some((x) => x === undefined) || v.length < 2) { ok = false; break; }
          xs.push(v[0]); ys.push(v[1]);
        }
        if (ok) { poly = { xs: Float64Array.from(xs), ys: Float64Array.from(ys) }; nShapes.Polygon++; } else poly = null;
      } else if (t === 'Ellipse') {
        const f = (k) => { const v = pyFloatOf(getA(sh, k) ?? ''); if (v === undefined) fail(`[geomx] ${name}: an Ellipse without ${k}`); return v; };
        poly = ellipse(f('X'), f('Y'), f('RadiusX'), f('RadiusY'));
        nShapes.Ellipse++;
      } else if (t === 'Rectangle') {
        const f = (k) => { const v = pyFloatOf(getA(sh, k) ?? ''); if (v === undefined) fail(`[geomx] ${name}: a Rectangle without ${k}`); return v; };
        const x = f('X'), y = f('Y'), w = f('Width'), h = f('Height');
        poly = { xs: Float64Array.of(x, x + w, x + w, x), ys: Float64Array.of(y, y, y + h, y + h) };
        nShapes.Rectangle++;
      } else if (t === 'Mask') {
        const b = sh.children.find((c) => c.tag === 'BinData');
        const m = b ? decodeMask(sh, b) : null;
        if (m) { const nm = pyStrip(getA(sh, 'Text') || ''); masks.set(nm.toLowerCase(), { name: nm, ...m }); }
      }
    }
    if (!label) continue;
    if (!poly || poly.xs.length < 3) {
      if (!masks.size) continue;
      const ms = [...masks.values()];
      const x0 = Math.min(...ms.map((m) => m.bbox[0])), y0 = Math.min(...ms.map((m) => m.bbox[1]));
      const x1 = Math.max(...ms.map((m) => m.bbox[2])), y1 = Math.max(...ms.map((m) => m.bbox[3]));
      poly = { xs: Float64Array.of(x0, x1, x1, x0), ys: Float64Array.of(y0, y0, y1, y1) };
      nShapes['mask only']++;
    }
    out.rois.set(roiKey(label), { label, poly, masks });
  }
  log(`[geomx] scan ${name}: ${out.rois.size} ROIs in the OME-XML (` +
    Object.entries(nShapes).filter(([, v]) => v).map(([k, v]) => `${v} ${k}`).join(', ') + ')' +
    (out.px ? `, ${out.px[0].toFixed(4)} µm/px` : ', no pixel size'));
  return out;
}

// ===================================================================================== images
const TYPED = { uint8: Uint8Array, uint16: Uint16Array, int8: Int8Array, int16: Int16Array, uint32: Uint32Array, int32: Int32Array, float32: Float32Array, float64: Float64Array };

/** geomx.MosaicSource: several sources left to right, `gap` px apart, tops aligned, the rest zero */
export class MosaicSource {
  constructor(sources, gap = MOSAIC_GAP) {
    const first = sources[0];
    this._src = sources;
    this.dtype = String(first.dtype);
    this.names = [...first.names];
    for (const s of sources.slice(1)) {
      if (String(s.dtype) !== this.dtype || s.names.length !== this.names.length)
        fail('[geomx] the scans differ in channel count or bit depth: they cannot share one canvas. Prepare one dataset per scan.');
    }
    this.offsets = [];
    let x = 0;
    for (const s of sources) { this.offsets.push(x); x += s.width + gap; }
    this.width = x - gap;
    this.height = Math.max(...sources.map((s) => s.height));
    this.isRgb = false;
    this.kind = 'tiff';
    this.pixelSizeUm = first.pixelSizeUm ?? null;
  }
  get nchannels() { return this.names.length; }
  async readBand(c, y0, y1) {
    const W = this.width;
    const out = new TYPED[this.dtype]((y1 - y0) * W);
    for (let k = 0; k < this._src.length; k++) {
      const s = this._src[k], x = this.offsets[k];
      if (y0 >= s.height) continue;
      const ye = Math.min(y1, s.height);
      const b = await s.readBand(c, y0, ye);
      for (let r = 0; r < ye - y0; r++) out.set(b.subarray(r * s.width, (r + 1) * s.width), r * W + x);
    }
    return out;
  }
  release(c) { for (const s of this._src) if (s.release) s.release(c); }
  describe() { return { mosaic: this._src.map((s, i) => ({ offset: this.offsets[i], width: s.width, height: s.height, ...(s.describe ? s.describe() : {}) })) }; }
  async close() { for (const s of this._src) if (s.close) await s.close(); }
}

/** geomx.ArraySource: an in-memory (H, W) uint8 picture as a one-channel source */
export class ArraySource {
  constructor(a, W, H, name) {
    this._a = a; this.width = W; this.height = H; this.names = [name];
    this.dtype = 'uint8'; this.isRgb = false; this.pixelSizeUm = null; this.kind = 'tiff';
  }
  get nchannels() { return 1; }
  async readBand(c, y0, y1) { return this._a.subarray(y0 * this.width, y1 * this.width); }
  release() {}
  describe() { return { array: true }; }
  async close() {}
}

// Pillow ImageDraw on an 'L' canvas: Paste.c's BLEND (ink through a coverage mask) and _imagingft.c's glyph
// composition (overlapping glyphs: a + b - ab/255), DIV255 rounding.
const div255 = (v) => { const t = v + 128; return ((t >> 8) + t) >> 8; };
let FONTS = null;
async function loadFonts() {
  if (FONTS) return FONTS;
  const { FONT } = await import('./geomx_font.js');
  FONTS = {};
  for (const [size, f] of Object.entries(FONT)) {
    const bin = atob(f.masks);
    const masks = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) masks[i] = bin.charCodeAt(i);
    const glyphs = new Map();
    let off = 0;
    f.cps.forEach((cp, i) => {
      const [adv, ox, oy, w, h] = f.meta.slice(5 * i, 5 * i + 5);
      glyphs.set(cp, { adv, ox, oy, w, h, mask: masks.subarray(off, off + w * h) });
      off += w * h;
    });
    FONTS[size] = { glyphs, notdef: glyphs.get(f.cps[f.cps.length - 1]) };
  }
  return FONTS;
}
function drawText(img, W, H, x, y, text, ink, font) {
  // the string's mask (glyphs at integer pen positions), then ink pasted through it
  const gl = [];
  let pen = x, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const ch of text) {
    const g = font.glyphs.get(ch.codePointAt(0)) || font.notdef;
    const gx = pen + g.ox, gy = y + g.oy;
    gl.push([g, gx, gy]);
    if (g.w && g.h) { x0 = Math.min(x0, gx); y0 = Math.min(y0, gy); x1 = Math.max(x1, gx + g.w); y1 = Math.max(y1, gy + g.h); }
    pen += g.adv;
  }
  if (x1 <= x0) return;
  const mw = x1 - x0, mh = y1 - y0, m = new Uint8Array(mw * mh);
  for (const [g, gx, gy] of gl) {
    for (let r = 0; r < g.h; r++) {
      const o = (gy - y0 + r) * mw + (gx - x0);
      for (let c = 0; c < g.w; c++) {
        const s = g.mask[r * g.w + c];
        if (!s) continue;
        const t = m[o + c];
        m[o + c] = t + s - div255(t * s);
      }
    }
  }
  for (let r = 0; r < mh; r++) {
    const yy = y0 + r;
    if (yy < 0 || yy >= H) continue;
    for (let c = 0; c < mw; c++) {
      const xx = x0 + c, a = m[r * mw + c];
      if (xx < 0 || xx >= W || !a) continue;
      const p = yy * W + xx;
      img[p] = div255(img[p] * (255 - a) + ink * a);
    }
  }
}
function fillRect(img, W, H, xa, ya, xb, yb, v) {
  for (let y = Math.max(0, ya); y <= Math.min(H - 1, yb); y++) img.fill(v, y * W + Math.max(0, xa), y * W + Math.min(W - 1, xb) + 1);
}
const pyStrSlice = (s, n) => Array.from(String(s)).slice(0, n).join('');

/** geomx.grid_layout: { pic (uint8, row-major), W, H, centres (Float64Array 2n), circles [[cx, cy, r]] } */
export async function gridLayout(slideOf, labels, nSlides) {
  const fonts = await loadFonts();
  const n = slideOf.length;
  const cols = Math.min(GRID_COLS, Math.max(4, Math.ceil(Math.sqrt(Math.max(1, n)))));
  const blocks = [];
  let y = 0;
  for (let s = 0; s < nSlides; s++) {
    const rows = [];
    for (let i = 0; i < n; i++) if (slideOf[i] === s) rows.push(i);
    const nr = Math.max(1, Math.ceil(rows.length / cols));
    blocks.push([s, rows, y]);
    y += GRID_HEAD + nr * GRID_CELL;
  }
  const W = cols * GRID_CELL, H = Math.max(y, GRID_CELL);
  const pic = new Uint8Array(W * H);
  const centres = new Float64Array(2 * n);
  const circles = new Array(n).fill(null);
  const r = 0.36 * GRID_CELL;
  for (const [s, rows, y0] of blocks) {
    drawText(pic, W, H, 16, y0 + 22, `Slide ${s + 1}` + (rows.length ? `  (${rows.length} AOIs)` : ''), 235, fonts[44]);
    // ImageDraw.line width 2, horizontal: rows y and y + 1, x 0 .. W
    fillRect(pic, W, H, 0, y0 + GRID_HEAD - 2, W, y0 + GRID_HEAD - 1, 90);
    rows.forEach((i, k) => {
      const cx = (k % cols + 0.5) * GRID_CELL;
      const cy = y0 + GRID_HEAD + (Math.floor(k / cols) + 0.5) * GRID_CELL;
      centres[2 * i] = cx; centres[2 * i + 1] = cy;
      circles[i] = [cx, cy, r];
      // ImageDraw.rectangle outline width 1: the four sides of [x0, x1] x [y0, y1] (whole pixels)
      const xa = Math.trunc(cx - GRID_CELL / 2 + 3), ya = Math.trunc(cy - GRID_CELL / 2 + 3);
      const xb = Math.trunc(cx + GRID_CELL / 2 - 3), yb = Math.trunc(cy + GRID_CELL / 2 - 3);
      fillRect(pic, W, H, xa, ya, xb, ya, 45); fillRect(pic, W, H, xa, yb, xb, yb, 45);
      fillRect(pic, W, H, xa, ya, xa, yb, 45); fillRect(pic, W, H, xb, ya, xb, yb, 45);
      const [roi, seg] = labels[i];
      drawText(pic, W, H, Math.trunc(cx - GRID_CELL / 2 + 10), Math.trunc(cy - GRID_CELL / 2 + 8), pyStrSlice(roi, 14), 220, fonts[26]);
      if (seg) drawText(pic, W, H, Math.trunc(cx - GRID_CELL / 2 + 10), Math.trunc(cy + GRID_CELL / 2 - 38), pyStrSlice(seg, 16), 150, fonts[26]);
    });
  }
  return { pic, W, H, centres, circles };
}

// ===================================================================================== prepare
function isNtc(t, r) {
  const ro = t.roles;
  if ('slide' in ro && norm(r[ro.slide]) === NTC_NAME) return true;
  const ks = ['roi', 'segment', 'area'].filter((k) => k in ro);
  return ks.every((k) => !r[ro[k]]) && ['roi', 'segment'].some((k) => k in ro);
}
function ordinal(values) {
  const first = new Map();
  for (const v of values) if (!first.has(v)) first.set(v, first.size);
  return [values.map((v) => first.get(v)), first.size];
}
const toList = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const roleOfName = (h) => { const k = norm(h); for (const [role, names] of Object.entries(ROLES)) if (names.includes(k)) return role; return null; };

/**
 * prepare.py geomx without a cache: everything the export needs, in memory.
 * Returns { layer, overlay: { key, label, file, geojson }, rows (geomx/rows.json), info (manifest "geomx"),
 *           meta, pixelSizeUm, source (ImageSource), colors, useGrid }
 */
export async function prepareGeomx({ tree, dcc, pkc, annotation, image = [], sheet = null, layout = 'auto', keepSlideNames = false,
  pixelSize = null, scratch = null, log = () => {} }) {
  const t0 = Date.now();
  const ann = await readAnnotation(tree, toList(annotation), sheet, log);
  const ro = ann.roles, H = ann.header, sid = ro.sample_id;
  const ntcRows = ann.rows.filter((r) => isNtc(ann, r));
  let rows = ann.rows.filter((r) => !isNtc(ann, r));
  const col = (role, r) => (role in ro ? r[ro[role]] : '');
  const scans = toList(image).map((it) => (typeof it === 'string' ? { name: null, path: it } : { name: it.name ? pyStrip(it.name) : null, path: it.path }));
  for (const s of scans) if (!tree.has(s.path)) fail(`[geomx] --image: ${s.path} not found`);
  const useGrid = layout === 'grid' || !scans.length;
  if (scans.length && !('roi' in ro)) fail(`[geomx] the annotation has no 'roi' column to find each AOI's outline in the scan by (columns: ${JSON.stringify(H)})`);
  const scanInfo = [];
  let names = null;
  if (scans.length) {
    for (const { name, path } of scans) {
      const info = await readScan(tree, path, log);
      info.path = path;
      info.name = name || info.scan || stemOf(basename(path)).replace(/\.ome$/i, '');
      scanInfo.push(info);
    }
    names = new Map();
    scanInfo.forEach((s, i) => names.set(pyStrip(s.name).toLowerCase(), i));
    if (names.size !== scanInfo.length) fail(`[geomx] two --image files are the same scan (${JSON.stringify(scanInfo.map((s) => s.name))})`);
    let keep;
    if (!('scan' in ro)) {
      if (scanInfo.length > 1) fail('[geomx] several --image scans need a \'scan name\' column in the annotation');
      keep = rows;
    } else {
      keep = rows.filter((r) => names.has(pyStrip(r[ro.scan]).toLowerCase()));
      if (!keep.length) {
        const have = [...new Set(rows.map((r) => r[ro.scan]))].sort(cmpStr);
        fail(`[geomx] no annotation row has the scan name of the image(s) ${JSON.stringify(scanInfo.map((s) => s.name))}. ` +
          `Scan names in the annotation: ${JSON.stringify(have.slice(0, 12))}. Use --image 'ScanName=path' to say which scan a file is.`);
      }
    }
    if (keep.length < rows.length) log(`[geomx] ${rows.length - keep.length} annotation rows belong to scans without an --image: left out`);
    rows = keep;
    if ('scan' in ro) {
      const k = (r) => names.get(pyStrip(r[ro.scan]).toLowerCase());
      rows = rows.map((r, i) => [r, i]).sort((a, b) => k(a[0]) - k(b[0]) || a[1] - b[1]).map((x) => x[0]);
    }
  }
  if (!rows.length) fail('[geomx] the annotation has no AOI rows');

  const store = dccStore(tree, dcc);
  const missing = rows.filter((r) => !store.files.has(r[sid])).map((r) => r[sid]);
  if (missing.length) {
    const share = missing.length / rows.length;
    if (share > MAX_MISSING_DCC || missing.length === rows.length)
      fail(`[geomx] ${missing.length} of ${rows.length} annotation rows have no <Sample_ID>.dcc under ${dcc} (e.g. ${JSON.stringify(missing.slice(0, 3))}; files there look like ${JSON.stringify([...store.files.keys()].sort(cmpStr).slice(0, 2))})`);
    log(`[geomx] WARNING ${missing.length} annotation rows have no DCC file and are left out: ${JSON.stringify(missing.slice(0, 5))}`);
    rows = rows.filter((r) => store.files.has(r[sid]));
  }
  const n = rows.length;
  log(`[geomx] ${n} AOIs to read; ${store.files.size} DCC files under --dcc, ${store.files.size - n} not used (other scans, controls)`);

  const pk = await readPkcs(tree, toList(pkc), log);
  const nProbes = pk.probeTarget.length, nTargets = pk.targets.length;
  const Pm = new Float64Array(nProbes * n);
  const SEQ = ['raw', 'trimmed', 'stitched', 'aligned', 'umiQ30', 'rtsQ30'];
  const seq = Object.fromEntries(SEQ.map((k) => [k, new Float64Array(n).fill(NaN)]));
  const dedup = new Float64Array(n), unmapped = new Float64Array(n);
  const plates = [];
  for (let j = 0; j < n; j++) {
    const d = parseDcc(await store.text(rows[j][sid]));
    for (const k of SEQ) seq[k][j] = k in d ? d[k] : NaN;
    plates.push(d.plate || '');
    let tot = 0;
    for (const [code, cnt] of d.codes) {
      const i = pk.rts.get(code);
      if (i === undefined) unmapped[j] += cnt; else Pm[i * n + j] += cnt;
      tot += cnt;
    }
    dedup[j] = tot;
  }
  const totAll = sum64(dedup);
  const mapped = totAll ? 1.0 - sum64(unmapped) / totAll : 0.0;
  log(`[geomx] DCC: ${n} files read, ${fmtInt(totAll)} deduplicated counts, ${(mapped * 100).toFixed(2)}% on probes of the PKC(s)  (${Math.round((Date.now() - t0) / 1000)}s)`);
  if (mapped < MIN_MAPPED) fail(`[geomx] only ${(mapped * 100).toFixed(1)}% of the DCC counts are on probes of the PKC file(s) given (at least 80% needed): wrong or missing --pkc?`);
  const ntc = [];
  const plateSet = new Set(plates);
  for (const r of ntcRows) {
    if (!store.files.has(r[sid])) continue;
    const d = parseDcc(await store.text(r[sid]));
    if (plateSet.has(d.plate || '')) { let s = 0; for (const v of d.codes.values()) s += v; ntc.push({ plate: d.plate || '', total: s }); }
  }

  const T = collapse(Pm, pk.probeTarget, nTargets, n);
  const negT = [], geneT = [];
  pk.targets.forEach((t, i) => (t.negative ? negT : geneT).push(i));
  const genes = geneT.map((i) => pk.targets[i].name);
  const nG = geneT.length;
  const G = new Float64Array(nG * n);
  geneT.forEach((t, g) => G.set(T.subarray(t * n, t * n + n), g * n));
  const neg = [];
  pk.modules.forEach((mod, mi) => {
    const pr = [];
    for (let p = 0; p < nProbes; p++) { const t = pk.targets[pk.probeTarget[p]]; if (t.negative && t.module === mi) pr.push(p); }
    if (!pr.length) return;
    const M = new Float64Array(pr.length * n);
    pr.forEach((p, q) => M.set(Pm.subarray(p * n, p * n + n), q * n));
    const { gm, gsd } = geoAxis0(M, pr.length, n, true);
    const loq = Float64Array.from(gm, (g, j) => { const v = g * (gsd[j] * gsd[j]); return v !== v ? NaN : Math.max(LOQ_MIN, v); });
    neg.push({ module: mi, geoMean: gm, geoSD: gsd, loq });
  });
  neg.sort((a, b) => -pk.modules[a.module].targets - -pk.modules[b.module].targets);
  const modOfGene = Int32Array.from(geneT, (i) => pk.targets[i].module);
  const above = new Float64Array(n), detected = new Float64Array(nG);
  if (neg.length) {
    const loqByMod = new Map(neg.map((b) => [b.module, b.loq]));
    const first = neg[0].loq;
    for (let g = 0; g < nG; g++) {
      const loq = loqByMod.get(modOfGene[g]) ?? first;
      let c = 0;
      for (let j = 0; j < n; j++) if (G[g * n + j] > loq[j]) { c++; above[j] += 1; }
      detected[g] = c;
    }
  }
  const allG = Int32Array.from({ length: nG }, (_, g) => g);
  const q3 = nG ? percentileCols(G, allG, n, 75) : new Float64Array(n);
  // q3_values
  let q3norm;
  {
    let keep, Q, qRows, nNeg;
    if (neg.length && n) {
      keep = Array.from(detected, (d) => d / n >= Q3_MIN_DETECTION);
      Q = new Float64Array((keep.filter(Boolean).length + negT.length) * n);
      let o = 0;
      for (let g = 0; g < nG; g++) if (keep[g]) { Q.set(G.subarray(g * n, g * n + n), o * n); o++; }
      for (const t of negT) { Q.set(T.subarray(t * n, t * n + n), o * n); o++; }
      qRows = o; nNeg = negT.length;
    } else { keep = new Array(nG).fill(true); Q = G; qRows = nG; nNeg = 0; }
    const q = qRows ? percentileCols(Q, Int32Array.from({ length: qRows }, (_, i) => i), n, Q3_QUANTILE) : new Float64Array(n);
    const nKept = keep.filter(Boolean).length;
    log(`[geomx] Q3 normalisation: Q3 over ${fmtInt(nKept)} of ${fmtInt(nG)} targets` +
      (neg.length ? ` (above LOQ in >= 10% of the AOIs) + ${nNeg} negative-probe target(s)` : ' (no negative probes, so no LOQ: every target)') +
      (q.length ? `; median Q3 ${median64(q).toFixed(2)}` : ''));
    q3norm = { q3: Array.from(q), genesKept: nKept, genes: nG, negativeTargets: nNeg, loqFilter: neg.length > 0 };
  }
  let area = Float64Array.from(rows, (r) => toFloat(col('area', r)));
  const nuclei = Float64Array.from(rows, (r) => toFloat(col('nuclei', r)));
  {
    const tot = Float64Array.from({ length: n }, (_, j) => { let s = 0; for (let g = 0; g < nG; g++) s += G[g * n + j]; return s; });
    log(`[geomx] ${fmtInt(nG)} targets (${negT.length} negative-probe target(s) kept out of the genes), median ${fmtInt(median64(tot))} counts per AOI` +
      (neg.length ? `, background ${median64(neg[0].geoMean).toFixed(2)}, LOQ ${median64(neg[0].loq).toFixed(2)} (medians)` : ''));
  }

  // ---- slides, scans, labels
  const [slideOf, nSlides] = ordinal(rows.map((r) => col('slide', r) || col('scan', r)));
  const roiLab = rows.map((r) => col('roi', r));
  const segLab = rows.map((r) => col('segment', r));

  // ---- positions, ROI polygons, image
  const xy = new Float64Array(2 * n).fill(NaN);
  const feats = [], scanMeta = [];
  let pxUm = null, source, colors = null, spotPx;
  const areaPx = new Float64Array(n).fill(NaN);
  const ring2 = (xs, ys) => {
    const ring = Array.from(xs, (x, i) => [pyFloat(pyRound(x, 2)), pyFloat(pyRound(ys[i], 2))]);
    return [...ring, ring[0]];
  };
  if (!useGrid) {
    const sources = [];
    for (const s of scanInfo) {
      let src = await openImage([await tree.file(s.path)], { names: s.channels.length ? s.channels : undefined, rgbSplit: true, kind: 'tiff', scratch });
      if (s.channels.length && s.channels.length !== src.names.length) {
        if (src.close) await src.close();
        src = await openImage([await tree.file(s.path)], { rgbSplit: true, kind: 'tiff', scratch });
      }
      sources.push(src);
      s.um = (s.px ? s.px[0] : null) || src.pixelSizeUm || null;
    }
    const ums = scanInfo.map((s) => s.um).filter((u) => u);
    if (ums.length && Math.max(...ums) / Math.min(...ums) > 1.01) fail(`[geomx] the scans have different pixel sizes (${JSON.stringify(ums)}): one dataset per scan`);
    pxUm = pixelSize || (ums.length ? ums[0] : null);
    source = sources.length > 1 ? new MosaicSource(sources) : sources[0];
    const offsets = sources.length > 1 ? source.offsets : [0];
    const idxOf = new Map(scanInfo.map((s, i) => [pyStrip(s.name).toLowerCase(), i]));
    const byRoi = new Map();
    const unplaced = new Set();
    rows.forEach((r, j) => {
      const si = 'scan' in ro ? idxOf.get(pyStrip(r[ro.scan]).toLowerCase()) : 0;
      const rk = roiKey(col('roi', r));
      if (!scanInfo[si].rois.has(rk)) { unplaced.add(j); return; }
      const key = JSON.stringify([si, rk]);
      if (!byRoi.has(key)) byRoi.set(key, { si, rk, members: [] });
      byRoi.get(key).members.push(j);
    });
    for (const { si, rk, members } of byRoi.values()) {
      const g = scanInfo[si].rois.get(rk);
      const xs = Float64Array.from(g.poly.xs, (x) => x + offsets[si]), ys = Float64Array.from(g.poly.ys, (y) => y + 0.0);
      const [aPx, cx, cy] = polyAreaCentroid(xs, ys);
      let pts = [];
      for (const j of members) {
        let m = g.masks.get(pyStrip(col('segment', rows[j])).toLowerCase());
        if (m === undefined && g.masks.size === 1 && members.length === 1) m = [...g.masks.values()][0];
        if (m) { areaPx[j] = m.areaPx; pts.push(interiorPoint(xs, ys, m.cx + offsets[si], m.cy)); }
        else { areaPx[j] = aPx / members.length; pts.push(interiorPoint(xs, ys, cx, cy)); }
      }
      if (members.length > 1) {
        let dmin = Infinity;
        for (let a = 0; a < pts.length; a++) for (let b = 0; b < a; b++) dmin = Math.min(dmin, Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]));
        if (dmin < 2.0) {
          const [ix, iy] = interiorPoint(xs, ys, cx, cy);
          const [a, b] = chord(xs, ys, ix, iy);
          pts = members.map((_, k) => [a + (k + 1) * (b - a) / (members.length + 1), iy]);
        }
      }
      members.forEach((j, k) => { xy[2 * j] = pts[k][0]; xy[2 * j + 1] = pts[k][1]; });
      const lab = g.label;
      const name = scanInfo.length === 1 ? `ROI ${lab}` : `Slide ${slideOf[members[0]] + 1} · ROI ${lab}`;
      feats.push({ type: 'Feature', properties: { name, roi: lab, slide: slideOf[members[0]] + 1, aois: members.length },
        geometry: { type: 'Polygon', coordinates: [ring2(xs, ys)] } });
    }
    scanInfo.forEach((s, si) => {
      const mine = [];
      rows.forEach((r, j) => { if (!('scan' in ro) || idxOf.get(pyStrip(r[ro.scan]).toLowerCase()) === si) mine.push(j); });
      const miss = mine.filter((j) => unplaced.has(j));
      if (mine.length && miss.length / mine.length > MAX_UNPLACED)
        fail(`[geomx] ${miss.length} of ${mine.length} AOIs of scan '${s.name}' have no ROI with their label in ${basename(s.path)} ` +
          `(labels there: ${JSON.stringify([...s.rois.values()].map((x) => x.label).sort(cmpStr).slice(0, 8))}): wrong scan file, or an export without ROIs? ` +
          'Use --layout grid to open it without positions.');
      const um2 = s.px ? s.px[0] * s.px[1] : (pxUm ? pxUm * pxUm : null);
      const rt = mine.filter((j) => um2 && isFin(areaPx[j]) && isFin(area[j]) && area[j] > 0).map((j) => areaPx[j] * um2 / area[j]);
      const ratio = rt.length ? median64(rt) : null;
      if (ratio !== null && !(ratio >= 0.9 && ratio <= 1.1))
        log(`[geomx] WARNING scan '${s.name}': the ROI areas in ${basename(s.path)} are ${ratio.toFixed(2)} x the areas in the annotation ` +
          `(median over ${rt.length} AOIs). Another scan's file, or a wrong pixel size? The ROIs may be drawn in the wrong place.`);
      scanMeta.push({ scan: si + 1, offsetPx: [Math.trunc(offsets[si]), 0], size: [sources[si].width, sources[si].height],
        rois: s.rois.size, aois: mine.length, unplaced: miss.length,
        maskAreaOverAnnotation: ratio !== null ? pyFloat(pyRound(ratio, 4)) : null });
    });
    if (unplaced.size) log(`[geomx] WARNING ${unplaced.size} AOIs have no ROI in the scan's OME-XML: no position, not drawn`);
    if (pxUm && !area.every(isFin)) {
      const um2 = pxUm * (scanInfo[0].px ? scanInfo[0].px[1] : pxUm);
      area = Float64Array.from(area, (a, j) => (isFin(a) ? a : areaPx[j] * um2));
    }
    const med = area.some(isFin) ? nanmedian(area) : null;
    spotPx = DISC * ((med && pxUm) ? (2.0 * Math.sqrt(med / Math.PI) / pxUm)
      : (areaPx.some(isFin) ? 2.0 * Math.sqrt(nanmedian(areaPx) / Math.PI) : 200.0));
  } else {
    const g = await gridLayout(slideOf, roiLab.map((r, i) => [r, segLab[i]]), nSlides);
    xy.set(g.centres);
    source = new ArraySource(g.pic, g.W, g.H, 'ROI grid (no scan image)');
    colors = ['#ffffff'];
    spotPx = 0.5 * GRID_CELL;
    g.circles.forEach(([cx, cy, rad], j) => {
      const e = ellipse(cx, cy, rad, rad, 48);
      const nm = `ROI ${roiLab[j]}` + (segLab[j] ? ` · ${segLab[j]}` : '') + (nSlides > 1 ? ` · Slide ${slideOf[j] + 1}` : '');
      feats.push({ type: 'Feature', properties: { name: nm, roi: roiLab[j], slide: slideOf[j] + 1, aois: 1 },
        geometry: { type: 'Polygon', coordinates: [ring2(e.xs, e.ys)] } });
    });
    log(`[geomx] no scan image: ${n} AOIs on a drawn grid (${g.W} x ${g.H} px, ${nSlides} slide block(s)); positions are a layout, not the tissue`);
  }
  {
    const keys = new Set();
    let placed = 0;
    for (let j = 0; j < n; j++) {
      if (xy[2 * j] !== xy[2 * j]) continue;
      placed++;
      keys.add(`${rint(xy[2 * j] * 100)},${rint(xy[2 * j + 1] * 100)}`);
    }
    if (keys.size !== placed) fail('[geomx] two AOIs ended up at the same position (internal error: please report the files)');
  }

  // ---- the layer: genes x AOIs, float32, zeros left out
  const indptr = new Float64Array(nG + 1);
  let nnz = 0;
  for (let g = 0; g < nG; g++) { for (let j = 0; j < n; j++) if (F(G[g * n + j]) !== 0) nnz++; indptr[g + 1] = nnz; }
  const indices = new Int32Array(nnz), data = new Float32Array(nnz);
  for (let g = 0, o = 0; g < nG; g++) for (let j = 0; j < n; j++) { const v = F(G[g * n + j]); if (v !== 0) { indices[o] = j; data[o++] = v; } }
  const matrix = csrFromArrays(nG, n, indptr, indices, data);
  const nRois = !useGrid ? feats.length : new Set(slideOf.map((s, i) => JSON.stringify([s, roiLab[i]]))).size;
  const meta = { key: LAYER_KEY, label: 'GeoMx ROIs', kind: 'rois', platform: 'geomx', nBins: n, nGenes: nG, binSizeUm: null,
    spotDiameterPx: pyFloat(pyRound(spotPx, 2)), micronsPerPixel: pxUm ? pyFloat(pxUm) : null, imageScale: pyFloat(1.0),
    unit: 'counts', nRois, layout: useGrid ? 'grid' : 'scan' };
  const layer = await makeLayer({ meta, xy: Float32Array.from(xy), barcodes: rows.map((r) => r[sid]), genes, matrix });
  log(`[expr] ${LAYER_KEY}: ${n} AOIs x ${fmtInt(nG)} targets, nnz ${fmtInt(nnz)}, dot ${Math.round(spotPx)} px`);

  // ---- overlay, per-row values for the export (geomx/rows.json), the manifest block
  const geojson = { type: 'FeatureCollection', features: feats };
  const columns = [];
  H.forEach((h, c) => {
    if (!h) return;
    const role = roleOfName(h);
    if (['sample_id', 'aoi', 'area', 'nuclei', 'roi'].includes(role)) return;
    columns.push({ name: h, role, values: rows.map((r) => r[c]) });
  });
  const qc = {
    rawReads: seq.raw,
    pctAligned: Float64Array.from(seq.aligned, (a, j) => 100.0 * a / Math.max(seq.raw[j], 1.0)),
    saturation: Float64Array.from(dedup, (d, j) => 100.0 * (1.0 - d / Math.max(seq.aligned[j], 1.0))),
    area, nuclei, q3,
  };
  if (neg.length) Object.assign(qc, { negGeoMean: neg[0].geoMean, loq: neg[0].loq, genesAboveLoq: above,
    q3OverNeg: Float64Array.from(q3, (q, j) => q / Math.max(neg[0].geoMean[j], 1e-9)) });
  const rowsCache = { n, keepSlideNames: !!keepSlideNames, slide: slideOf, columns,
    qc: Object.fromEntries(Object.entries(qc).map(([k, v]) => [k, Array.from(v, (x) => (isFin(x) ? x : null))])), q3norm };
  const [plateOrd] = ordinal(plates);
  const ntcPlate = new Map();
  plates.forEach((p, i) => ntcPlate.set(p, plateOrd[i]));
  const info = {
    nAoi: n, nRoi: nRois, nSlides, layout: meta.layout,
    panels: pk.modules.map((m) => ({ name: m.name, version: m.version, targets: m.targets, probes: m.probes, negativeProbes: m.negativeProbes })),
    collapse: COLLAPSE_RULE, loq: neg.length ? LOQ_RULE : null,
    normalisation: NORMALISATION,
    dcc: { used: n, inFolder: store.files.size, sharePkcMapped: pyFloat(pyRound(mapped, 5)) },
    scans: scanMeta,
    ntc: ntc.map((x) => ({ plate: ntcPlate.get(x.plate) + 1, total: pyFloat(x.total) })),
    background: neg.map((b) => ({ panel: b.module + 1, medianNegGeoMean: pyFloat(pyRound(median64(b.geoMean), 4)),
      medianLoq: pyFloat(pyRound(median64(b.loq), 4)) })),
    unplaced: n - Array.from({ length: n }, (_, j) => xy[2 * j] === xy[2 * j]).filter(Boolean).length,
  };
  return { layer, overlay: { key: 'rois', label: 'ROI outlines', file: OVERLAY_FILE, geojson }, rows: rowsCache, info, meta,
    pixelSizeUm: pxUm, source, colors, useGrid };
}

// ===================================================================================== export (geomx.export_layer)
const QC_METRICS = [
  ['rawReads', 'Raw reads', 'raw_reads.bin', 'reads', 'log'],
  ['pctAligned', '% of raw reads aligned', 'pct_aligned.bin', '%', 'linear'],
  ['saturation', 'Sequencing saturation %', 'saturation.bin', '%', 'linear'],
  ['area', 'AOI area (µm²)', 'area.bin', 'µm²', 'log'],
  ['nuclei', 'Nuclei', 'nuclei.bin', 'nuclei', 'log'],
  ['negGeoMean', 'Background (negative probes, geometric mean)', 'neg_geomean.bin', 'counts', 'linear'],
  ['loq', 'Limit of quantification (LOQ)', 'loq.bin', 'counts', 'linear'],
  ['genesAboveLoq', 'Targets above LOQ', 'genes_above_loq.bin', 'targets', 'log'],
  ['q3', 'Q3 of the target counts', 'q3.bin', 'counts', 'log'],
  ['q3OverNeg', 'Signal to background (Q3 / negative probes)', 'q3_over_neg.bin', 'ratio', 'linear'],
];
const SLIDE_ROLES = { slide: 'Slide', scan: 'Scan' };
const TECHNICAL = new Set(['scanwidth', 'scanheight', 'scanoffsetx', 'scanoffsety', 'roicoordinatex', 'roicoordinatey', 'roiid',
  'segmentid', 'segmentdisplayname', 'umiq30', 'rtsq30', 'rawreads', 'alignedreads', 'deduplicatedreads',
  'trimmedreads', 'stitchedreads', 'sequencingsaturation', 'sequencingsetid', 'geomxngspipelineversion']);
const NA = new Set(['', 'na', 'nan', 'none', 'null', '<na>']);
const bytesOfTA = (a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

/** binqc._stats of a float32 array */
function stats32(v) {
  if (!v.length) return { min: pyFloat(0), max: pyFloat(0), median: pyFloat(0), q1: pyFloat(0), q3: pyFloat(0) };
  const s = Float64Array.from(v).sort();
  const r = (x) => pyFloat(pyRound(x, 4));
  return { min: r(s[0]), max: r(s[s.length - 1]), q1: undefined, median: r(percentileSorted(s, 50)), q3: undefined,
    ...{ q1: r(percentileSorted(s, 25)), q3: r(percentileSorted(s, 75)) } };
}

/** geomx.q3_entry: GeomxTools' normFactors per exported row */
function q3Entry(rows, on, log) {
  const qn = rows.q3norm;
  if (!qn || (qn.q3 || []).length !== rows.n) {
    log('[geomx] no Q3 values in this cache (prepared by an older version): the plots stay on counts per 10,000. Run prepare.py geomx again for Q3 normalisation.');
    return null;
  }
  const q = Float64Array.from(on, (j) => (qn.q3[j] === null ? NaN : qn.q3[j]));
  if (!q.length || !q.every(isFin) || !q.some((x) => x > 0)) { log('[geomx] Q3 normalisation left out: no AOI has a Q3 above 0'); return null; }
  const gm = geo1d(q).gm;
  const f = Float64Array.from(q, (x) => x / gm);
  const zero = q.filter((x) => x <= 0).length;
  log(`[geomx] Q3 normFactors for ${q.length} AOIs: geometric mean of the Q3s ${gm.toFixed(3)}, factors ${Math.min(...f).toFixed(3)} .. ${Math.max(...f).toFixed(3)}` +
    (zero ? `; ${zero} AOI(s) with Q3 = 0 get no factor (left out of the Q3 plots)` : ''));
  return { method: 'Q3', quantile: pyFloat(Q3_QUANTILE / 100), normFactors: Array.from(f, (x) => pyFloat(g7(x))),
    geoMeanQ3: pyFloat(pyRound(gm, 6)), genesKept: qn.genesKept ?? null, genes: qn.genes ?? null,
    negativeTargets: qn.negativeTargets ?? null, loqFilter: qn.loqFilter ?? null,
    minDetection: qn.loqFilter ? pyFloat(Q3_MIN_DETECTION) : null, zeroQ3: zero, default: true, rule: Q3_RULE };
}

/** geomx.write_qc: binqc/ as binqc.py writes it plus the GeoMx values per AOI */
async function writeQc(layer, sink, dir, rows, on, log) {
  const block = await writeBinQc(layer, sink, dir, log);
  if (!block) return null;
  for (const [key, label, fname, unit, scale] of QC_METRICS) {
    const v = rows.qc[key];
    if (v === undefined || v === null) continue;
    const a = Float64Array.from(on, (j) => (v[j] === null ? NaN : v[j]));
    if (!a.length || !a.every(isFin)) continue;
    const a32 = Float32Array.from(a);
    await sink.write(`${dir}/${block.dir}/${fname}`, bytesOfTA(a32));
    const st = stats32(a32);
    block.metrics.push({ key, label, file: fname, dtype: 'float32', unit, scale, min: st.min, max: st.max, median: st.median, q1: st.q1, q3: st.q3 });
  }
  for (const m of block.metrics) if (m.key === 'genes') m.label = 'Targets detected';
  log(`[geomx] binqc: ${block.metrics.length} metrics per AOI (${block.metrics.map((m) => m.key).join(', ')})`);
  return block;
}

/** The layer's rows as a row-major CSR (AOIs x genes, genes ascending): X = gm.T.tocsr() */
function rowMajor(layer) {
  const m = layer.matrix, B = layer.nBins;
  const cnt = new Int32Array(B + 1);
  for (let k = 0; k < m.nnz; k++) cnt[m.indices[k] + 1]++;
  for (let i = 0; i < B; i++) cnt[i + 1] += cnt[i];
  const ptr = Int32Array.from(cnt), idx = new Int32Array(m.nnz), val = new Float32Array(m.nnz);
  const pos = Int32Array.from(cnt);
  for (let g = 0; g < m.nMajor; g++) for (let k = m.indptr[g]; k < m.indptr[g + 1]; k++) { const i = m.indices[k], o = pos[i]++; idx[o] = g; val[o] = m.data[k]; }
  const lib = new Float32Array(B);
  for (let i = 0; i < B; i++) lib[i] = reduceatSegF32(val, ptr[i], ptr[i + 1]);
  return { ptr, idx, val, lib };
}

/** geomx.write_target_chunks: hvg/ in hvgchunks.py's format holding every target with a count */
async function writeTargetChunks(layer, sink, dir, mpp, X, log, chunkUm = 500.0) {
  const xy = layer.xy, B = layer.nBins, totals = layer.totals;
  let cols = [];
  for (let g = 0; g < totals.length; g++) if (totals[g] > 0) cols.push(g);
  if (cols.length > 65535) {
    const ord = cols.slice().sort((a, b) => -totals[a] - -totals[b] || cols.indexOf(a) - cols.indexOf(b));
    cols = ord.slice(0, 65535).sort((a, b) => a - b);
  }
  const keep = [];
  for (let i = 0; i < B; i++) if (xy[2 * i] === xy[2 * i]) keep.push(i);
  if (!cols.length || !keep.length) return null;
  const genes = cols.map((g) => layer.genes[g]);
  const colOf = new Int32Array(totals.length).fill(-1);
  cols.forEach((g, c) => { colOf[g] = c; });
  let nClip = 0, nFrac = 0;
  const TH = F(1e-6);
  // Xs = X[:, cols], counts rounded (rint) and clipped at 65,535, zeros dropped
  const sub = new Array(B);
  for (const i of keep) {
    const ix = [], v = [];
    for (let k = X.ptr[i]; k < X.ptr[i + 1]; k++) {
      const c = colOf[X.idx[k]];
      if (c < 0) continue;
      const d = X.val[k];
      if (d > 65535) nClip++;
      const r = rint(d);
      if (F(Math.abs(F(d - r))) > TH) nFrac++;
      const w = Math.min(r, 65535);
      if (w !== 0) { ix.push(c); v.push(w); }
    }
    sub[i] = [ix, v];
  }
  // rows outside `keep` are counted too (Xs covers every row)
  for (let i = 0; i < B; i++) {
    if (xy[2 * i] === xy[2 * i]) continue;
    for (let k = X.ptr[i]; k < X.ptr[i + 1]; k++) {
      if (colOf[X.idx[k]] < 0) continue;
      const d = X.val[k];
      if (d > 65535) nClip++;
      if (F(Math.abs(F(d - rint(d)))) > TH) nFrac++;
    }
  }
  const chunkPx = mpp ? rint(chunkUm / mpp) : 1024;
  const rowOf = layer.rowOf;
  const tx = new Map(), ty = new Map();
  for (const i of keep) { tx.set(i, Math.floor(xy[2 * i] / chunkPx)); ty.set(i, Math.floor(xy[2 * i + 1] / chunkPx)); }
  const order = keep.slice().sort((a, b) => tx.get(a) - tx.get(b) || ty.get(a) - ty.get(b) || a - b);
  const chunks = [];
  let total = 0;
  for (let s = 0; s < order.length;) {
    let e = s + 1;
    while (e < order.length && tx.get(order[e]) === tx.get(order[s]) && ty.get(order[e]) === ty.get(order[s])) e++;
    const bins = order.slice(s, e);
    const nb = bins.length;
    let nn = 0;
    for (const i of bins) nn += sub[i][0].length;
    const buf = new Uint8Array(4 + 4 * nb + 4 * nb + 4 * (nb + 1) + 2 * nn + 2 * nn);
    const dv = new DataView(buf.buffer);
    let o = 0;
    dv.setUint32(o, nb, true); o += 4;
    for (const i of bins) { dv.setUint32(o, rowOf[i], true); o += 4; }
    for (const i of bins) { dv.setFloat32(o, X.lib[i], true); o += 4; }
    let acc = 0;
    dv.setUint32(o, 0, true); o += 4;
    for (const i of bins) { acc += sub[i][0].length; dv.setUint32(o, acc, true); o += 4; }
    for (const i of bins) for (const c of sub[i][0]) { dv.setUint16(o, c, true); o += 2; }
    for (const i of bins) for (const w of sub[i][1]) { dv.setUint16(o, w, true); o += 2; }
    const cx = tx.get(bins[0]), cy = ty.get(bins[0]);
    await sink.write(`${dir}/hvg/${cx}_${cy}.bin`, buf);
    chunks.push({ tx: cx, ty: cy, n: nb, bytes: buf.length });
    total += buf.length;
    s = e;
  }
  const index = { chunkPx, chunkUm: mpp ? pyFloat(chunkUm) : null, nGenes: genes.length, minUmi: 10,
    selection: 'all targets with a count (ROI layer: no variable-gene selection)', rounded: nFrac, clipped: nClip, chunks };
  await sink.write(`${dir}/hvg/genes.json`, utf8(pyDumps(genes, { compact: true })));
  await sink.write(`${dir}/hvg/index.json`, utf8(pyDumps(index, { compact: true })));
  log(`[geomx] hvg/: all ${fmtInt(genes.length)} targets, ${chunks.length} chunks, ${(total / 1e6).toFixed(1)} MB` +
    (nFrac ? `; ${fmtInt(nFrac)} values rounded to whole counts (multi-probe geometric means)` : '') +
    (nClip ? `; WARNING ${fmtInt(nClip)} values above 65,535 clipped (volcano only; gene files are exact)` : ''));
  return { nGenes: genes.length, chunkPx, chunks: chunks.length, bytes: total, allTargets: true };
}

/** sectionumap._markers over log1p CP10k rows (userclusters._log_cp10k scaling) */
function markers(X, bins, lab, k, genes) {
  const G = genes.length, n = bins.length;
  const s = new Float64Array(k * G), c = new Float64Array(k * G), tot = new Float32Array(G), nk = new Float64Array(k);
  for (let r = 0; r < n; r++) {
    const b = bins[r], l = lab[r];
    nk[l]++;
    const scale = 1e4 / X.lib64[b];
    for (let q = X.ptr[b]; q < X.ptr[b + 1]; q++) {
      const g = X.idx[q];
      const x = log1pF32(F(scale * X.val[q]));
      s[l * G + g] += x; c[l * G + g] += 1;
      tot[g] = F(tot[g] + x);
    }
  }
  const out = [];
  for (let i = 0; i < k; i++) {
    const rest = Math.max(n - nk[i], 1.0), o = i * G;
    const lfc = new Float64Array(G), pct = new Float64Array(G);
    for (let g = 0; g < G; g++) {
      const mi = s[o + g] / nk[i], mo = (tot[g] - s[o + g]) / rest;
      let v = Math.log2((Math.expm1(mi) + 1e-9) / (Math.expm1(mo) + 1e-9));
      const p = c[o + g] / nk[i];
      if (p < MIN_PCT) v = -Infinity;
      lfc[g] = v; pct[g] = p;
    }
    // np.argsort(-lfc, kind="stable"): NaN last
    const idx = Array.from({ length: G }, (_, g) => g).sort((a, b) => {
      const x = -lfc[a], y = -lfc[b];
      if (x !== x) return y !== y ? a - b : 1;
      if (y !== y) return -1;
      return x - y || (x === y ? a - b : 0) || a - b;
    }).slice(0, N_MARKERS);
    out.push(idx.filter((j) => isFin(lfc[j]) && lfc[j] > 0).map((j) => ({ gene: genes[j], lfc: pyFloat(pyRound(lfc[j], 2)), pct: pyFloat(pyRound(pct[j], 2)) })));
  }
  return out;
}

/** geomx.write_groupings: umap/ with the annotation columns as named clusterings and no embedding */
async function writeGroupings(layer, sink, dir, rows, on, X, log) {
  const key = layer.key, nRows = on.length;
  const rank = (c) => (c.role in SLIDE_ROLES ? 2 : c.role ? 1 : 0);
  const cols = rows.columns.filter((c) => !TECHNICAL.has(norm(c.name))).map((c, i) => [c, i])
    .sort((a, b) => -rank(a[0]) - -rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
  const found = [], seen = new Set();
  for (const c of cols) {
    const role = c.role;
    let name = c.name, vals = c.values.map(String);
    if (role in SLIDE_ROLES && !rows.keepSlideNames) {
      const first = new Map();
      for (const v of vals) if (!NA.has(v.toLowerCase()) && !first.has(v)) first.set(v, first.size + 1);
      vals = vals.map((v) => (first.has(v) ? `${SLIDE_ROLES[role]} ${first.get(v)}` : ''));
      name = SLIDE_ROLES[role];
    }
    const { cats, codes, why } = categorical(vals, null);
    if (!cats) { log(`[geomx] annotation column '${name}': not a grouping (${why})`); continue; }
    if (cats.length > Math.max(2, Math.floor(nRows / 2))) { log(`[geomx] annotation column '${name}': not a grouping (${cats.length} values for ${nRows} AOIs: an id)`); continue; }
    const lab = Int32Array.from(on, (j) => (codes[j] >= 0 ? codes[j] : -1));
    if (new Set(Array.from(lab).filter((v) => v >= 0)).size < 2) continue;
    const firstIdx = new Map();
    const canon = Array.from(lab, (v) => { if (!firstIdx.has(v)) firstIdx.set(v, firstIdx.size); return firstIdx.get(v); }).join(',');
    if (seen.has(canon)) { log(`[geomx] annotation column '${name}': the same groups as an earlier column, left out`); continue; }
    seen.add(canon);
    found.push([rank(c), found.length, name, cats, lab]);
  }
  const out = [], labels = [];
  for (const [, , safe, cats, lab] of found.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const i = out.length + 1;
    out.push({ id: `user${i}`, name: safe, source: 'user', file: `clusters_user${i}.bin`, n: cats.length, categories: cats });
    labels.push(lab);
  }
  if (!out.length) { log(`[geomx] ${key}: no annotation column is a usable grouping: no legend, no group pickers`); return null; }
  // rows with a group in any clustering and counts: their log1p CP10k
  const assigned = [];
  for (let r = 0; r < nRows; r++) if (labels.some((l) => l[r] >= 0)) assigned.push(r);
  const rowsM = assigned.filter((r) => X.lib64[on[r]] > 0);
  out.forEach((c, ci) => {
    const lab = labels[ci];
    const sizes = new Array(c.n).fill(0);
    let nA = 0;
    for (const v of lab) if (v >= 0) { sizes[v]++; nA++; }
    c.sizes = sizes; c.nAssigned = nA;
    const bins = [], la = [];
    for (const r of rowsM) if (lab[r] >= 0) { bins.push(on[r]); la.push(lab[r]); }
    c.markers = markers(X, bins, la, c.n, layer.genes);
    log(`[geomx] grouping '${c.name}': ${c.n} groups, sizes [${c.sizes.slice(0, 12).join(', ')}]${c.n > 12 ? ' ...' : ''}`);
  });
  const index = { nBins: nRows, nEmbedded: 0, bounds: [0, 0, 1, 1], embedding: { source: 'none', why: NO_EMBED_WHY },
    params: { markers: `log2 fold change of mean CP10k vs the other AOIs, pct >= ${MIN_PCT}, lfc > 0` }, clusterings: out, default: 0 };
  await sink.write(`${dir}/umap/coords.bin`, bytesOfTA(new Float32Array(2 * nRows).fill(NaN)));
  for (let ci = 0; ci < out.length; ci++) {
    await sink.write(`${dir}/umap/${out[ci].file}`, bytesOfTA(Uint16Array.from(labels[ci], (v) => (v >= 0 ? v : NO_CLUSTER))));
  }
  await sink.write(`${dir}/umap/index.json`, utf8(pyDumps(index, { compact: true })));
  return { nEmbedded: 0, clusterings: out.map((c) => ({ id: c.id, name: c.name, source: c.source, n: c.n })), default: 0, embedding: 'none' };
}

/** hooks.geomx for src/expr/export.js (geomx.export_layer): sets layer.meta.q3, returns { binQc, hvg, umap } */
export function geomxHook(rows, log = () => {}) {
  return async ({ layer, sink, dir }) => {
    if (rows.n !== layer.nBins) fail(`[geomx] the per-row values hold ${rows.n} rows, the layer ${layer.nBins}`);
    const on = [];
    for (let i = 0; i < layer.nBins; i++) if (layer.rowOf[i] >= 0) on.push(i);
    log(`[geomx] ${layer.key}: ROI layer (${on.length} AOIs): no UMAP, Leiden clusters or cell-type suggestions are computed; groupings come from the annotation`);
    const q3 = q3Entry(rows, on, log);
    delete layer.meta.q3;
    if (q3) layer.meta.q3 = q3;
    const X = rowMajor(layer);
    X.lib64 = Float64Array.from(X.lib);
    const binQc = await writeQc(layer, sink, dir, rows, on, log);
    const hvg = await writeTargetChunks(layer, sink, dir, layer.meta.micronsPerPixel == null ? null : +layer.meta.micronsPerPixel, X, log);
    const umap = await writeGroupings(layer, sink, dir, rows, on, X, log);
    return { binQc, hvg, umap };
  };
}

function isoLocalSeconds(d = new Date()) {
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** prepare.py geomx + prepare.py export in one go (see the top of this file). */
export async function exportGeomx({ tree, dcc, pkc, annotation, image = [], id, label = null, sheet = null, layout = 'auto',
  keepSlideNames = false, pixelSize = null, sink, fmt = 'png', tile = 1024, scratch = null, created = null,
  hooks = {}, signal, onProgress, log = () => {} }) {
  // hooks: exportExpr's hooks object (umap, userClusters, celltypes, shapes); the ROI layer itself takes only the
  // geomx hook (export.py skips UMAP / user clusters for 'rois' layers), so passing the pipeline's hooks changes nothing
  const P = await prepareGeomx({ tree, dcc, pkc, annotation, image, sheet, layout, keepSlideNames, pixelSize, scratch, log });
  // ---- image (build_image + the export's tiles)
  const plan = planExport(P.source, { id, label: label ?? id, kind: 'geomx', pixelSizeUm: P.pixelSizeUm, colors: P.colors, fmt, tile });
  log(`[image] pyramid reduce: ${plan.reduce}`);
  log(`[image] ${plan.nchannels} channels, ${plan.width}x${plan.height} ${plan.dtype}, ${plan.nlevels} levels`);
  const results = [];
  for (let c = 0; c < plan.nchannels; c++) {
    const t0 = Date.now();
    const stats = plan.needsStatsPass ? await channelStats(P.source, c, plan, { signal, onProgress }) : null;
    results.push(await writeChannelTiles(P.source, c, plan, stats, sink, { signal, onProgress }));
    log(`[image]   ch ${String(c).padStart(2)} ${plan.names[c].padEnd(24)} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  if (P.source.close) await P.source.close();
  const imageBlock = assembleManifest(plan, results, { created: '' }).image;
  for (const ch of imageBlock.channels) {
    ch.window = ch.window.map((v) => pyFloat(v));
    if (imageBlock.dtype !== 'uint8') ch.bits = [ch.bits[0], pyFloat(ch.bits[1])];
  }
  // ---- expression (export_static: positions, region.bin from rois.geojson, the ROI branch, gene packs)
  const r = await exportExpr({ layers: [P.layer], sink, datasetKind: 'geomx', overlays: [{ file: OVERLAY_FILE, geojson: P.overlay.geojson }],
    hooks: { ...(hooks || {}), geomx: geomxHook(P.rows, log) }, scratch, signal, onProgress, log });
  for (const ov of r.overlays) await sink.write(`overlays/${ov.file}`, utf8(ov.text));
  if (!r.overlays.length) await sink.write(`overlays/${OVERLAY_FILE}`, utf8(pyDumps(P.overlay.geojson, { compact: true })));
  const m = { id: String(id), label: String(label ?? id), kind: 'geomx', pixelSizeUm: P.pixelSizeUm ? pyFloat(P.pixelSizeUm) : null,
    created: created ?? isoLocalSeconds(), expr: r.expr, overlays: [{ key: P.overlay.key, label: P.overlay.label, file: P.overlay.file }],
    image: imageBlock, geomx: P.info, static: true, tileFormat: plan.ext };
  await sink.write('manifest.json', utf8(pyDumps(m, { indent: 1 })));
  log(`[export] done`);
  return m;
}
