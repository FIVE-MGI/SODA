// Minimal .xlsx / .xlsm reader (zip + regex XML; no DOM, so it runs in workers). Mirrors SODA's
// geomx.xlsx_rows: shared and inline strings resolved, other cells as the raw <v> text, column gaps
// filled with '', empty rows absent (as ElementTree iterparse yields only written rows).
//
//   const wb = await readXlsx(src)   // src: ByteSource of the .xlsx
//   wb.sheets -> [{ name, path }]; await wb.rows(sheetNameOrIndex, { maxRows }) -> string[][]
import { zipEntries, memberStream } from './zip.js';
import { streamToBytes, decodeText } from './bytes.js';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function xmlUnescape(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e]);
}
const attr = (tag, name) => { const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(tag); return m ? xmlUnescape(m[1]) : null; };

function colIndex(ref) {
  let n = 0;
  for (const ch of ref) {
    const c = ch.toUpperCase().charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

// all <t>...</t> texts inside a fragment (after removing phonetic runs)
function texts(frag) {
  frag = frag.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '');
  let out = '';
  const re = /<(?:\w+:)?t(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?t>)/g;
  let m;
  while ((m = re.exec(frag))) out += xmlUnescape(m[1] ?? '');
  return out;
}

export async function readXlsx(src) {
  const entries = await zipEntries(src);
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const member = async (p) => {
    const e = byPath.get(p);
    if (!e) return null;
    return decodeText(await streamToBytes(await memberStream(src, e), { maxBytes: 1 << 30 }));
  };
  const wbXml = await member('xl/workbook.xml');
  if (wbXml == null) throw new Error(`${src.name}: not an .xlsx workbook (no xl/workbook.xml)`);
  const relsXml = (await member('xl/_rels/workbook.xml.rels')) ?? '';
  const rels = {};
  for (const m of relsXml.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?>/g)) rels[attr(m[1], 'Id')] = attr(m[1], 'Target');
  const sheets = [];
  for (const m of wbXml.matchAll(/<(?:\w+:)?sheet\b([^>]*)\/?>/g)) {
    const t = rels[attr(m[1], 'r:id')] ?? '';
    sheets.push({ name: attr(m[1], 'name') ?? '', path: t.startsWith('/') ? t.slice(1) : 'xl/' + t });
  }
  let strings = null;
  const sharedStrings = async () => {
    if (strings) return strings;
    strings = [];
    const ss = await member('xl/sharedStrings.xml');
    if (ss) for (const m of ss.matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>|<(?:\w+:)?si\b[^>]*\/>/g)) strings.push(texts(m[1] ?? ''));
    return strings;
  };

  async function rows(which = 0, { maxRows } = {}) {
    const sh = typeof which === 'number' ? sheets[which] : sheets.find((s) => s.name === which);
    if (!sh) throw new Error(`${src.name}: no sheet ${which}`);
    const strs = await sharedStrings();
    const xml = await member(sh.path);
    if (xml == null) throw new Error(`${src.name}: sheet file ${sh.path} missing`);
    const out = [];
    const rowRe = /<(?:\w+:)?row\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g;
    const cellRe = /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
    let rm;
    while ((rm = rowRe.exec(xml))) {
      const cells = [];
      const body = rm[1] ?? '';
      let cm;
      cellRe.lastIndex = 0;
      while ((cm = cellRe.exec(body))) {
        const a = cm[1], inner = cm[2] ?? '';
        const r = attr(a, 'r');
        const i = r ? colIndex(r) : cells.length;
        const t = attr(a, 't');
        const vm = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
        let val;
        if (t === 's') val = vm && vm[1] ? (strs[parseInt(vm[1], 10)] ?? '') : '';
        else if (t === 'inlineStr') val = texts(inner);
        else val = vm ? xmlUnescape(vm[1]) : '';
        while (cells.length < i) cells.push('');
        cells.push(val);
      }
      out.push(cells);
      if (maxRows && out.length >= maxRows) break;
    }
    return out;
  }
  return { sheets, rows, sharedStrings };
}
