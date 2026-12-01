// Which pages make up the first image series, and its axes/shape: a port of the parts of
// tifffile.TiffFile.series (tifffile 2024.x, the version SODA pins) that decide series[0].
// Order of detection mirrors tifffile: shaped, ome, imagej, svs, qpi, uniform, else generic.
import { TiffError, UnsupportedTiffError } from './errors.js';
import { virtualPage } from './parse.js';

const prod = (a) => a.reduce((x, y) => x * y, 1);

function squeeze(shape, axes, skip = 'XY') {
  const s = [], a = [];
  for (let i = 0; i < shape.length; i++) {
    if (shape[i] !== 1 || skip.includes(axes[i])) { s.push(shape[i]); a.push(axes[i]); }
  }
  return { shape: s, axes: a.join('') };
}

/** tifffile.reshape_axes */
export function reshapeAxes(axes, shape, newshape, unknown = null) {
  shape = [...shape]; newshape = [...newshape];
  if (axes.length !== shape.length) throw new Error('axes do not match shape');
  if (prod(shape) !== prod(newshape)) throw new Error(`cannot reshape ${shape} to ${newshape}`);
  if (!axes.length || !newshape.length) return '';
  const lendiff = Math.max(0, shape.length - newshape.length);
  if (lendiff) for (let i = 0; i < lendiff; i++) newshape.push(1);
  let i = shape.length - 1, prodns = 1, prods = 1;
  const result = [];
  for (let j = newshape.length - 1; j >= 0; j--) {
    const ns = newshape[j];
    prodns *= ns;
    while (i > 0 && shape[i] === 1 && ns !== 1) i--;
    if (ns === shape[i] && prodns === prods * shape[i]) {
      prods *= shape[i];
      result.push(axes[i]);
      i--;
    } else if (unknown) result.push(unknown);
    else { unknown = 'Q'; result.push(unknown); }
  }
  return result.slice(lendiff).reverse().join('');
}

// ---------------------------------------------------------------- tiny XML reader (OME)
function parseXml(xml) {
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[1]) {
      if (stack.length > 1) stack.pop();
    } else if (m[2]) {
      const attrs = {};
      let a;
      attrRe.lastIndex = 0;
      while ((a = attrRe.exec(m[3] || ''))) attrs[a[1]] = unescapeXml(a[3] !== undefined ? a[3] : a[4]);
      const node = { tag: m[2], attrs, children: [], text: '' };
      stack[stack.length - 1].children.push(node);
      if (!m[4]) stack.push(node);
    } else if (m[5]) {
      stack[stack.length - 1].text += m[5];
    }
  }
  return root.children.find((c) => c.tag) || null;
}
function unescapeXml(s) {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e) => {
    if (e === 'lt') return '<'; if (e === 'gt') return '>'; if (e === 'amp') return '&';
    if (e === 'quot') return '"'; if (e === 'apos') return "'";
    return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
}
const endsTag = (node, name) => node.tag === name || node.tag.endsWith(':' + name) || node.tag.endsWith(name);

// ---------------------------------------------------------------- detection helpers
export function shapedDescription(page) {
  for (const d of [page.description, page.description1]) {
    if (!d || d.includes('"mibi.')) return null;
    if (d[0] === '{' && d.includes('"shape":')) return d;
    if (d.startsWith('shape=')) return d;
  }
  return null;
}
export function imagejDescription(page) {
  for (const d of [page.description, page.description1]) {
    if (!d) return null;
    if (d.startsWith('ImageJ=') || d.startsWith('SCIFIO=')) return d;
  }
  return null;
}
export const isOme = (page) => !!page.description && page.description.slice(-10).trim().endsWith('OME>');
export const isQpi = (page) => (page.software || '').slice(0, 15) === 'PerkinElmer-QPI';
export const isSvs = (page) => (page.description || '').slice(0, 7) === 'Aperio ';

function parseImagejDescription(desc) {
  const out = {};
  for (const line of desc.split(/\r\n|\r|\n/)) {
    const parts = line.split('=');
    if (parts.length !== 2) continue;
    const key = parts[0].trim(), sval = parts[1].trim();
    let val = sval;
    if (/^[+-]?\d+$/.test(sval.replace(/_/g, ''))) val = parseInt(sval.replace(/_/g, ''), 10);
    else if (sval !== '' && !isNaN(Number(sval)) && !/^0[xX]/.test(sval)) val = Number(sval);
    else if (/^(true|false)$/i.test(sval)) val = sval.toLowerCase() === 'true';
    out[key] = val;
  }
  return out;
}

function decodeUtf16(bytes, le) {
  let s = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(le ? bytes[i] | (bytes[i + 1] << 8) : (bytes[i] << 8) | bytes[i + 1]);
  return s;
}

/** tifffile.TiffFile.imagej_metadata (description + IJMetadata tag 50839). */
export async function imagejMetadata(file, page0) {
  const desc = imagejDescription(page0);
  if (!desc) return null;
  const result = parseImagejDescription(desc);
  if (!('ImageJ' in result) && !('SCIFIO' in result)) return null;
  try {
    const data = await page0.ifd.load(50839);
    let counts = await page0.ifd.load(50838);
    if (data && counts !== undefined) {
      counts = Array.isArray(counts) ? counts : [counts];
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const magic = String.fromCharCode(...bytes.subarray(0, 4));
      if (magic === 'IJIJ' || magic === 'JIJI') {
        const le = file.le;
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const hsize = counts[0];
        if (hsize >= 12 && hsize <= 804) {
          const ntypes = Math.floor((hsize - 4) / 8);
          let pos = 4 + ntypes * 8, counter = 0;
          const names = { info: 'Info', labl: 'Labels', rang: 'Ranges', luts: 'LUTs', plot: 'Plot', 'roi ': 'ROI', over: 'Overlays', prop: 'Properties' };
          for (let t = 0; t < ntypes; t++) {
            let mtype = String.fromCharCode(...bytes.subarray(4 + t * 8, 8 + t * 8));
            const cnt = dv.getUint32(8 + t * 8, le);
            if (le) mtype = mtype.split('').reverse().join('');
            const name = names[mtype] || mtype;
            const values = [];
            for (let j = 0; j < cnt; j++) {
              counter++;
              const pos1 = pos + counts[counter];
              const seg = bytes.subarray(pos, pos1);
              if (name === 'Info' || name === 'Labels' || name === 'Properties') values.push(decodeUtf16(seg, le));
              else values.push(seg);
              pos = pos1;
            }
            result[name.trim()] = cnt === 1 ? values[0] : values;
          }
        }
      }
    }
  } catch { /* tifffile logs and ignores */ }
  return result;
}

// ---------------------------------------------------------------- series kinds
function makeSeries(kind, pages, shape, axes, page, doSqueeze = true) {
  const sq = doSqueeze ? squeeze(shape, axes) : { shape: [...shape], axes };
  return { kind, pages, shape: sq.shape, axes: sq.axes, keyframe: page, dtype: page.dtype };
}

async function seriesShaped(file, pages) {
  const page = pages[0];
  const desc = shapedDescription(page);
  let meta;
  try {
    if (desc.startsWith('shape=')) meta = { shape: desc.slice(7, -1).split(',').filter((s) => s.trim()).map((s) => parseInt(s, 10)) };
    else if (desc[0] === '{' && desc.endsWith('}')) meta = JSON.parse(desc);
    else return null;
  } catch { return null; }
  const reshape = meta.shape;
  if (!Array.isArray(reshape)) return null;
  let axes = null, shape = null;
  if (typeof meta.axes === 'string') {
    if (meta.axes.length === reshape.length) { axes = meta.axes; shape = reshape; } else axes = '';
  }
  const size = prod(reshape);
  let npages = 1, mod = 0;
  if (size > 0) { npages = Math.floor(size / page.size); mod = size % page.size; }
  if (mod) return null;
  let truncated = page.subifds === null ? null : false;
  if (meta.truncated !== undefined) truncated = meta.truncated;
  let spages = [page];
  if (npages > 1 && npages <= pages.length) {
    if (truncated) npages = 1;
    else {
      truncated = false;
      spages = pages.slice(0, npages);
    }
  }
  // append()
  const failed = !checkShape(page.shape, reshape);
  let rs = reshape;
  if (failed || axes === null || shape === null) {
    shape = [...page.shape]; axes = page.axes;
    if (spages.length > 1) { shape = [spages.length, ...shape]; axes = 'Q' + axes; }
    if (failed) rs = shape;
  }
  const sz = prod(shape), resize = prod(rs);
  if ((await page.isContiguous()) && resize > sz && resize % sz === 0) {
    axes = 'Q' + axes;
    shape = [resize / sz, ...shape];
  }
  try { axes = reshapeAxes(axes, shape, rs); shape = rs; } catch { /* keep */ }
  // data beyond the stored IFDs (truncated / contiguous): virtual pages
  const nPagesData = Math.round(prod(shape) / page.size);
  if (nPagesData > spages.length && spages.length === 1) {
    const { offsets } = await page.dataLayout();
    const vp = [page];
    for (let i = 1; i < nPagesData; i++) vp.push(virtualPage(page, offsets[0] + i * page.nbytes));
    spages = vp;
  }
  return makeSeries('shaped', spages, shape, axes, page, false);
}

/** tifffile.check_shape */
function checkShape(pageShape, seriesShape) {
  let pi = prod(pageShape), pj = prod(seriesShape);
  if (pi === 0 && pj === 0) return true;
  if (pi === 0 || pj === 0) return false;
  if (pj % pi) return false;
  const ss = [...seriesShape].reverse();
  let a = 0;
  pi = 1; pj = 1;
  for (let ii = pageShape.length - 1; ii >= 0; ii--) {
    const i = pageShape[ii];
    pi *= i;
    while (a < ss.length) {
      const j = ss[a];
      a++;
      pj *= j;
      if (i === j || pi === pj) break;
      if (j === 1) continue;
      if (pj !== pi) return false;
    }
  }
  return true;
}

async function seriesOme(file, pages) {
  const page0 = pages[0];
  let root;
  try { root = parseXml(page0.description); } catch { return null; }
  if (!root) return null;
  const rootUuid = root.attrs.UUID || null;
  let myUuid = rootUuid;
  for (const element of root.children) {
    if (endsTag(element, 'BinaryOnly')) return null;
    if (!endsTag(element, 'Image')) continue;
    for (const pixels of element.children) {
      if (!endsTag(pixels, 'Pixels')) continue;
      const at = pixels.attrs;
      const axes0 = (at.DimensionOrder || 'XYZCT').split('').reverse().join('');
      let shape = axes0.split('').map((ax) => parseInt(at['Size' + ax] || '1', 10));
      let axes = axes0;
      let ifds = [];
      let spp = 1, first = true;
      for (const data of pixels.children) {
        if (endsTag(data, 'Channel')) {
          if (first) {
            first = false;
            spp = parseInt(data.attrs.SamplesPerPixel || spp, 10);
            if (spp > 1) shape = shape.map((s, i) => (axes[i] === 'C' ? Math.floor(s / spp) : s));
          } else if (parseInt(data.attrs.SamplesPerPixel || 1, 10) !== spp) {
            throw new UnsupportedTiffError('This OME-TIFF has channels with different samples per pixel.');
          }
          continue;
        }
        if (!endsTag(data, 'TiffData')) continue;
        const a = data.attrs;
        const ifdIndex = parseInt(a.IFD || 0, 10);
        let num = parseInt(a.NumPlanes !== undefined ? a.NumPlanes : ('IFD' in a ? 1 : 0), 10);
        if (a.PlaneCount !== undefined) num = parseInt(a.PlaneCount, 10);
        const idxs = axes.slice(0, -2).split('').map((ax) => parseInt(a['First' + ax] || 0, 10));
        const dims = shape.slice(0, -2);
        let idx = 0, bad = false;
        for (let i = 0; i < dims.length; i++) {
          if (idxs[i] >= dims[i] || idxs[i] < 0) bad = true;
          idx = idx * dims[i] + idxs[i];
        }
        if (bad) continue;
        const uuid = data.children.find((c) => endsTag(c, 'UUID'));
        if (uuid) {
          const text = uuid.text.trim();
          if (myUuid === null && text && (uuid.attrs.FileName || '').toLowerCase() === (file.name.split(/[\\/]/).pop() || '').toLowerCase()) {
            myUuid = text;
          } else if (text !== myUuid) {
            throw new UnsupportedTiffError(
              `This OME-TIFF keeps some of its planes in another file (${uuid.attrs.FileName || 'unknown'}). ` +
              'Browser mode reads one OME-TIFF file at a time; save the image as a single OME-TIFF first.');
          }
        }
        const size = num ? num : pages.length;
        while (ifds.length < size + idx) ifds.push(null);
        for (let i = 0; i < size; i++) {
          if (ifdIndex + i < pages.length) ifds[idx + i] = pages[ifdIndex + i];
        }
      }
      if (!ifds.length || ifds.every((x) => x === null)) continue;
      const keyframe = ifds.find((x) => x);
      if (spp > 1) {
        if (keyframe.planarconfig === 1) { shape = [...shape, spp]; axes += 'S'; }
        else { shape = [...shape.slice(0, -2), spp, ...shape.slice(-2)]; axes = axes.slice(0, -2) + 'S' + axes.slice(-2); }
      }
      if (!axes.includes('S')) { shape = [...shape, 1]; axes += 'S'; }
      const size = Math.max(Math.floor(prod(shape) / keyframe.size), 1);
      if (size < ifds.length) ifds = ifds.slice(0, size);
      else while (ifds.length < size) ifds.push(null);
      const sq = squeeze(shape, axes).shape;
      const ks = keyframe.shape;
      const tail = sq.slice(-ks.length);
      if (tail.length !== ks.length || tail.some((v, i) => v !== ks[i])) continue;   // discontiguous storage: skip
      return makeSeries('ome', ifds, shape, axes, keyframe);
    }
  }
  return [];
}

async function seriesImagej(file, pages, meta) {
  const page = pages[0];
  const order = String(meta.order || 'czt').toLowerCase();
  const frames = meta.frames || 1, slices = meta.slices || 1;
  let channels = meta.channels || 1, images = meta.images || 1;
  if (images < 1 || frames < 1 || slices < 1 || channels < 1) return null;
  if (channels === 1) images = frames * slices;
  else if (page.shaped[0] > 1 && page.shaped[0] === channels) images = frames * slices;
  else if (images === frames * slices && page.shaped[4] === channels) channels = 1;
  else images = frames * slices * channels;
  const multipage = pages.length > 1;
  if (images === 1 && multipage) images = pages.length;
  const nbytes = images * page.nbytes;
  const isFinal = (await page.isContiguous()) && page.fillorder === 1 && page.predictor === 1;
  let isvirtual;
  const { offsets } = await page.dataLayout();
  if (!isFinal) isvirtual = false;
  else if (offsets[0] + nbytes > file.size) return null;
  else if (images <= 1) isvirtual = true;
  else if (multipage && offsets[0] + nbytes > pages[1].offset) isvirtual = false;
  else isvirtual = true;
  let pageList;
  if (isvirtual) {
    pageList = [page];
    for (let i = 1; i < images; i++) pageList.push(virtualPage(page, offsets[0] + i * page.nbytes));
  } else pageList = pages.slice();
  const orders = {
    czt: ['TZC', [frames, slices, channels]], default: ['TZC', [frames, slices, channels]],
    ctz: ['ZTC', [slices, frames, channels]], zct: ['TCZ', [frames, channels, slices]],
    ztc: ['CTZ', [channels, frames, slices]], tcz: ['ZCT', [slices, channels, frames]],
    tzc: ['CZT', [channels, slices, frames]],
  };
  let [axes, shape] = orders[order] || orders.czt;
  shape = [...shape];
  const remain = Math.floor(images / prod(shape));
  if (remain > 1) { shape = [remain, ...shape]; axes = 'I' + axes; }
  if (page.shaped[0] > 1) {
    shape = [...shape.slice(0, -1), ...page.shape];
    axes = axes + page.axes.slice(1);   // C stands for the page's separate samples
  } else { shape = [...shape, ...page.shape]; axes += page.axes; }
  if (!axes.includes('S')) { shape.push(1); axes += 'S'; }
  // the series may claim more planes than stored pages (then pages are virtual or missing)
  const need = Math.max(1, Math.round(prod(shape) / page.size));
  while (pageList.length < need) pageList.push(null);
  if (pageList.length > need) pageList = pageList.slice(0, need);
  return makeSeries('imagej', pageList, shape, axes, page);
}

function seriesQpi(pages) {
  const page0 = pages[0];
  const ifds = [];
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (const p of pages) { if (!same(p.shape, page0.shape)) break; ifds.push(p); }
  return makeSeries('qpi', ifds, [ifds.length, ...page0.shape], 'C' + page0.axes, page0);
}

function seriesSvs(pages) {
  const first = pages[0];
  if (!first.is_tiled) return null;
  if (pages.length === 1) return makeSeries('svs', [first], first.shape, first.axes, first);
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const lev = [first];
  for (let i = 2; i < pages.length; i++) {
    const p = pages[i];
    if (!p.is_tiled || p.is_reduced) break;
    if (same(p.shape, first.shape)) lev.push(p);
  }
  return makeSeries('svs', lev, [lev.length, ...first.shape], 'Z' + first.axes, first);
}

function isUniform(pages) {
  const page = pages[0];
  if (page.subifds && page.subifds.length) return false;
  const h = page.hashKey;
  for (const i of [1, 7, -1]) {
    const p = i < 0 ? pages[pages.length + i] : pages[i];
    if (p === undefined) return i === 1;
    if (p.hashKey !== h) return false;
  }
  return true;
}

async function seriesGeneric(file, pages) {
  const groups = new Map();
  const keys = [];
  const add = (p) => {
    if (!p || !p.imagewidth || !p.imagelength) return;
    const k = p.hashKey;
    if (groups.has(k)) {
      const g = groups.get(k);
      if (!g.some((q) => q.offset === p.offset)) g.push(p);
    } else { keys.push(k); groups.set(k, [p]); }
  };
  for (const p of pages) {
    add(p);
    if (p.subifds) {
      for (let i = 0; i < p.subifds.length; i++) {
        if (p.subifds[i] < 8) continue;
        try { add(await file.readSubIfdPage(p, i)); } catch { /* tifffile warns */ }
      }
    }
  }
  if (!keys.length) throw new TiffError('This TIFF has no readable image.');
  const list = groups.get(keys[0]);
  const page = list[0];
  let shape = [list.length, ...page.shape], axes = 'I' + page.axes;
  if (!axes.includes('S')) { shape.push(1); axes += 'S'; }
  return makeSeries('generic', list, shape, axes, page);
}

/**
 * series[0] of the file, like tifffile.TiffFile(path, is_ome=...).series[0] at level 0.
 * Returns { kind, pages (Page|null)[], shape, axes (squeezed like tifffile), keyframe, dtype, warnings }.
 */
export async function firstSeries(file, { isOme: allowOme = true } = {}) {
  const pages = await file.readPages();
  const p0 = pages[0];
  const warnings = [];
  let s = null;
  const flags = [];
  if (shapedDescription(p0)) flags.push('shaped');
  if (allowOme && isOme(p0)) flags.push('ome');
  if (imagejDescription(p0)) flags.push('imagej');
  if (isSvs(p0)) flags.push('svs');
  if (isQpi(p0)) flags.push('qpi');
  for (const kind of flags) {
    if (kind === 'shaped') s = await seriesShaped(file, pages);
    else if (kind === 'ome') {
      s = await seriesOme(file, pages);
      if ((!s || (Array.isArray(s) && !s.length)) && flags.includes('imagej')) { s = null; continue; }
      if (Array.isArray(s)) s = null;
    } else if (kind === 'imagej') {
      const meta = await imagejMetadata(file, p0);
      s = meta ? await seriesImagej(file, pages, meta) : null;
    } else if (kind === 'svs') s = seriesSvs(pages);
    else if (kind === 'qpi') s = seriesQpi(pages);
    break;
  }
  if (!flags.length && isUniform(pages)) {
    const shape = pages.length === 1 ? p0.shape : [pages.length, ...p0.shape];
    const axes = pages.length === 1 ? p0.axes : 'I' + p0.axes;
    s = makeSeries('uniform', pages.slice(), shape, axes, p0);
  }
  if (!s) s = await seriesGeneric(file, pages);
  s.warnings = warnings;
  return s;
}
