// openImage(): TIFF / BigTIFF / OME-TIFF / qptiff / ImageJ / Akoya folder -> ImageSource.
// Mirrors SODA's pyramid.TiffStackSource (one file) and pyramid.TiffFileSource + prepare.akoya_files
// (a folder, one channel per file): same channel names, order, dtype, pixel size and band values.
//
// openImage() and describe() only parse metadata (IFDs, a peek at a JPEG header); nothing is decoded
// or spilled until the first readBand().
import { TiffFile, compressionName } from './parse.js';
import { firstSeries, imagejMetadata, isOme, imagejDescription } from './series.js';
import { PageReader, checkWhole } from './pagereader.js';
import { TiffError, UnsupportedTiffError, ImageTooBigError } from './errors.js';

export { TiffError, UnsupportedTiffError, ImageTooBigError };

const readerOpts = (opts, src) => ({ scratch: opts.scratch, name: baseName(src.name),
  streamMinBytes: opts.streamMinBytes, memorySpillMax: opts.memorySpillMax });
const prod = (a) => a.reduce((x, y) => x * y, 1);
const baseName = (n) => String(n || '').split(/[\\/]/).pop();

/**
 * @param inputs  ByteSource[]  one TIFF, or the files of an Akoya-style folder
 * @param opts    { rgbSplit?, names?, kind?: 'tiff'|'akoya', folderName?, scratch? }
 */
export async function openImage(inputs, opts = {}) {
  if (!inputs || !inputs.length) throw new TiffError('No file was given.');
  const akoya = opts.kind === 'akoya' || (opts.kind !== 'tiff' && inputs.length > 1);
  return akoya ? openFolder(inputs, opts) : openStack(inputs[0], opts);
}

// ===================================================================== one file (TiffStackSource)
async function openStack(src, opts) {
  const file = await TiffFile.open(src);
  const s = await firstSeries(file, { isOme: true });
  const ax = s.axes, shp = s.shape;
  if (!ax.includes('Y') || !ax.includes('X')) throw new UnsupportedTiffError('This TIFF has no Y/X image plane browser mode can find.');
  const H = shp[ax.indexOf('Y')], W = shp[ax.indexOf('X')];
  const other = [...ax].map((a, i) => [a, i]).filter(([a]) => !'YXS'.includes(a)).map(([, i]) => i);
  const cax = other.length ? other[0] : null;
  const nC = cax !== null ? shp[cax] : 1;
  const nS = ax.includes('S') ? shp[ax.indexOf('S')] : 1;
  const rgbSplit = (opts.rgbSplit ?? true) && nS >= 3;
  const found = (opts.names && opts.names.length) ? opts.names : await channelNames(file, s, nC);
  let names;
  if (rgbSplit) {
    names = [];
    for (let i = 0; i < nC; i++) {
      const base = i < found.length ? found[i] : `ch${i}`;
      for (const suf of ['Red', 'Green', 'Blue']) names.push(nC > 1 ? `${base} ${suf}` : suf);
    }
  } else names = Array.from({ length: nC }, (_, i) => (i < found.length ? found[i] : `ch${i}`));

  // split the series axes into "which page" axes and "inside one page" axes
  const kf = s.keyframe;
  let t = ax.length, acc = 1;
  while (t > 0 && acc < kf.size) { t--; acc *= shp[t]; }
  if (acc !== kf.size) throw new UnsupportedTiffError('This TIFF\'s planes do not line up with its declared dimensions.');
  const pageAxes = ax.slice(0, t), pageDims = shp.slice(0, t);
  const inPage = [];
  for (let i = t; i < ax.length; i++) if (ax[i] !== 'Y' && ax[i] !== 'X' && shp[i] > 1) inPage.push([ax[i], shp[i]]);

  /** channel c -> { pageIndex, sel } like TiffStackSource.read_band's indexing */
  const plan = (c) => {
    let ci, k;
    if (rgbSplit) { ci = Math.floor(c / 3); k = c % 3; } else { ci = c; k = null; }
    let pi = 0;
    for (let i = 0; i < pageAxes.length; i++) {
      let v;
      if (pageAxes[i] === 'S') {
        if (k === null) throw new UnsupportedTiffError('This TIFF stores colour samples as separate pages in an order browser mode does not handle.');
        v = k;
      } else v = ci;
      if (v >= pageDims[i]) throw new TiffError(`Channel ${c} is out of range for this TIFF's layout (${ax} ${shp.join('x')}).`);
      pi = pi * pageDims[i] + v;
    }
    let sel = {};
    if (inPage.length) {
      const [a, n] = inPage[0];
      if (a === 'S') sel = k !== null ? { k } : (n > 1 ? { max: true } : {});
      else {
        if (ci >= n) throw new TiffError(`Channel ${c} is out of range for this TIFF's layout (${ax} ${shp.join('x')}).`);
        sel = { k: ci };
      }
    }
    return { pi, sel };
  };

  const plans = names.map((_, c) => plan(c));
  const readers = new Map();
  const getReader = async (pi) => {
    let r = readers.get(pi);
    if (!r) {
      const page = pi < s.pages.length ? s.pages[pi] : null;
      const pr = new PageReader(page, readerOpts(opts, src));
      r = pr.init(W, H).then(() => pr);
      readers.set(pi, r);
    }
    return r;
  };
  // metadata of the first plane now (cheap), so describe() can say how it will be read
  const first = await getReader(plans.length ? plans[0].pi : 0);
  // and of the last one: a copy that stopped early is missing its end, so it is refused now (pagereader checkWhole)
  if (plans.length > 1 && plans[plans.length - 1].pi !== plans[0].pi) await getReader(plans[plans.length - 1].pi);
  const pixelSizeUm = s.pages[0] ? s.pages[0].pixelSizeUm() : null;
  const dtype = s.dtype === 'float16' ? 'float16' : s.dtype;

  const source = {
    kind: 'tiff', width: W, height: H, nchannels: names.length, names, dtype, isRgb: rgbSplit, pixelSizeUm,
    async readBand(c, y0, y1) {
      checkBand(this, c, y0, y1);
      const { pi, sel } = plans[c];
      const r = await getReader(pi);
      return r.readRows(y0, y1, sel);
    },
    release(c) {
      const pi = plans[c].pi;
      if (plans.slice(c + 1).some((p) => p.pi === pi)) return;
      const r = readers.get(pi);
      if (r) { r.then((x) => x.release()).catch(() => {}); readers.delete(pi); }
    },
    async close() {
      for (const r of readers.values()) { try { (await r).release(); } catch { /* */ } }
      readers.clear();
    },
    describe() {
      const p = kf;
      const d = first.describe();
      return {
        kind: 'tiff', format: s.kind, file: src.name, size: src.size,
        byteOrder: file.le ? 'little-endian' : 'big-endian', bigTiff: file.big,
        width: W, height: H, dtype, nchannels: names.length, names, isRgb: rgbSplit, pixelSizeUm,
        axes: ax, shape: shp, pages: s.pages.length,
        compression: compressionName(p.compression), compressionCode: p.compression,
        layout: p.is_tiled ? `tiles ${p.tilewidth}x${p.tilelength}` : `strips of ${p.rowsperstrip} rows (${Math.ceil(p.imagelength / Math.max(1, p.rowsperstrip))} strips)`,
        planar: p.planarconfig === 2 ? 'separate' : 'contiguous', samplesPerPixel: p.samplesperpixel,
        photometric: p.photometric, predictor: p.predictor,
        channels: names.map((n, c) => ({ index: c, name: n, page: plans[c].pi, path: d.path, spillBytes: d.spillBytes })),
        path: d.path, spillBytes: d.spillBytes, needsScratch: d.path === 'spill' && d.spillBytes > (192 << 20),
        warnings: [...(s.warnings || [])],
      };
    },
  };
  return source;
}

function checkBand(src, c, y0, y1) {
  if (!(c >= 0 && c < src.nchannels)) throw new RangeError(`channel ${c} out of range 0..${src.nchannels - 1}`);
  if (!(y0 >= 0 && y1 <= src.height && y1 > y0)) throw new RangeError(`rows ${y0}..${y1} out of range 0..${src.height}`);
}

/** TiffStackSource._channel_names */
async function channelNames(file, s, nC) {
  const pages = await file.readPages();
  const p0 = pages[0];
  try {
    if (imagejDescription(p0)) {
      const ij = await imagejMetadata(file, p0);
      const labels = ij ? ij.Labels : undefined;
      if (labels) {
        const arr = typeof labels === 'string' ? Array.from(labels) : labels;
        if (arr.length && arr.length >= nC) return arr.slice(0, nC).map(String);
      }
    }
  } catch { /* */ }
  if (isOme(p0)) {
    const names = [...p0.description.matchAll(/<Channel[^>]*?\sName="([^"]*)"/g)].map((m) => m[1]);
    if (names.length >= nC) return names.slice(0, nC);
  }
  // qptiff / PerkinElmer: per-page XML. tifffile hands out "frames" without a description for
  // OME / ImageJ / shaped / uniform series, so there only a single page can contribute.
  let names = [];
  const framed = ['ome', 'imagej', 'shaped', 'uniform'].includes(s.kind);
  for (let i = 0; i < Math.min(nC, s.pages.length); i++) {
    const pg = s.pages[i];
    if (!pg || pg.virtual || (framed && i > 0)) { names = []; break; }
    const d = pg.description || '';
    const m = d.match(/<Biomarker>(.*?)<\/Biomarker>/) || d.match(/<Name>(.*?)<\/Name>/);
    names.push(m ? m[1].trim() : '');
  }
  if (names.length && names.some((n) => n)) return names.map((n, i) => n || `ch${i}`);
  return Array.from({ length: nC }, (_, i) => `ch${i}`);
}

// ===================================================================== folder (TiffFileSource)
/** prepare.py akoya_files: [(name, input)] ordered by leading index, grey preferred over RGB renders. */
export function akoyaFiles(inputs, folderName) {
  const tifs = inputs.filter((f) => /\.tiff?$/i.test(baseName(f.name)));
  const sample = folderName;
  const entries = new Map();
  for (const p of tifs) {
    const fn = baseName(p.name);
    const dot = fn.lastIndexOf('.');
    const stem = dot > 0 ? fn.slice(0, dot) : fn;
    const m = stem.match(/^(.*)_(gray|grey|blue|red|green|rgb)$/i);
    const variant = m ? m[2].toLowerCase() : 'gray';
    let base = m ? m[1] : stem;
    if (base.endsWith('_' + sample)) base = base.slice(0, base.length - sample.length - 1);
    const m2 = base.match(/^(\d+)[_ ]+(.*)$/);
    const order = m2 ? parseInt(m2[1], 10) : 1e6;
    const name = (m2 ? m2[2] : base).trim() || stem;
    const cur = entries.get(name);
    const pref = variant === 'gray' || variant === 'grey' ? 0 : 1;
    if (!cur || pref < cur.pref) entries.set(name, { pref, order, p });
  }
  return [...entries.entries()]
    .sort((a, b) => (a[1].order - b[1].order) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([n, e]) => [n, e.p]);
}

function guessFolderName(inputs) {
  for (const f of inputs) {
    const parts = String(f.name || '').split(/[\\/]/);
    if (parts.length >= 2) return { name: parts[parts.length - 2], guessed: false };
  }
  // no folder in the names: the sample is the common "_<sample>" suffix of the file stems, if any
  const bases = inputs.filter((f) => /\.tiff?$/i.test(baseName(f.name))).map((f) => {
    const fn = baseName(f.name), stem = fn.replace(/\.[^.]*$/, '');
    const m = stem.match(/^(.*)_(gray|grey|blue|red|green|rgb)$/i);
    return m ? m[1] : stem;
  });
  if (bases.length < 2) return { name: '\u0000', guessed: true };
  let suf = bases[0];
  for (const b of bases) { while (suf && !b.endsWith(suf)) suf = suf.slice(1); }
  const i = suf.indexOf('_');
  if (i < 0) return { name: '\u0000', guessed: true };
  const cand = suf.slice(i + 1);
  return cand ? { name: cand, guessed: true } : { name: '\u0000', guessed: true };
}

async function openFolder(inputs, opts) {
  const warnings = [];
  let folder = opts.folderName;
  if (folder === undefined || folder === null) {
    const g = guessFolderName(inputs);
    folder = g.name;
    if (g.guessed && folder !== '\u0000') warnings.push(`Sample name taken as "${folder}" from the file names (pass folderName to be sure).`);
  }
  let files = akoyaFiles(inputs, folder);
  if (!files.length) throw new TiffError('None of the chosen files is a .tif / .tiff file.');
  // opts.names (as for one file): one name per file, in channel order, replacing the name taken from the file
  // name (an RGB file split in three still gets " Red" / " Green" / " Blue"); missing entries keep their own.
  if (opts.names && opts.names.length) {
    files = files.map(([n, src], i) => [i < opts.names.length && opts.names[i] != null && String(opts.names[i]) !== '' ? String(opts.names[i]) : n, src]);
  }
  const rgbSplit = !!opts.rgbSplit;
  const names = [], plan = [];
  let H = null, W = null, dtype = null;
  const infos = new Map();
  for (const [name, src] of files) {
    const file = await TiffFile.open(src);
    const s = await firstSeries(file, { isOme: false });
    const ax = s.axes, shp = s.shape;
    const h = shp[ax.indexOf('Y')], w = shp[ax.indexOf('X')];
    if (H === null) { H = h; W = w; dtype = s.dtype; }
    else if (h !== H || w !== W) throw new TiffError(`${baseName(src.name)}: ${h}x${w} does not match ${H}x${W}`);
    const page = s.pages.find((p) => p) || null;
    if (page) { const L = await page.dataLayout(); checkWhole(page.file, L.offsets, L.bytecounts); }
    infos.set(src, { file, page, kind: s.kind });
    const nS = ax.includes('S') ? shp[ax.indexOf('S')] : 1;
    if (ax.includes('S') && nS >= 3) {
      if (rgbSplit) {
        ['Red', 'Green', 'Blue'].forEach((suf, k) => { names.push(name ? `${name} ${suf}` : suf); plan.push({ src, sel: { k } }); });
      } else { names.push(name); plan.push({ src, sel: { max: true } }); }
    } else {
      names.push(name);
      plan.push({ src, sel: page && page.samplesperpixel > 1 ? { k: 0 } : {} });
    }
  }
  const readers = new Map();
  const getReader = (src) => {
    let r = readers.get(src);
    if (!r) {
      const info = infos.get(src);
      const pr = new PageReader(info.page, readerOpts(opts, src));
      r = pr.init(W, H).then(() => pr);
      readers.set(src, r);
    }
    return r;
  };
  const first = await getReader(plan[0].src);
  return {
    kind: 'akoya', width: W, height: H, nchannels: names.length, names, dtype, isRgb: false, pixelSizeUm: null,
    async readBand(c, y0, y1) {
      checkBand(this, c, y0, y1);
      const { src, sel } = plan[c];
      return (await getReader(src)).readRows(y0, y1, sel);
    },
    release(c) {
      const src = plan[c].src;
      if (plan.slice(c + 1).some((p) => p.src === src)) return;
      const r = readers.get(src);
      if (r) { r.then((x) => x.release()).catch(() => {}); readers.delete(src); }
    },
    async close() {
      for (const r of readers.values()) { try { (await r).release(); } catch { /* */ } }
      readers.clear();
    },
    describe() {
      const p = infos.get(plan[0].src).page;
      const d = first.describe();
      return {
        kind: 'akoya', format: 'folder', folderName: folder === '\u0000' ? null : folder,
        files: files.map(([n, s]) => ({ name: n, file: s.name, size: s.size })),
        width: W, height: H, dtype, nchannels: names.length, names, isRgb: false, pixelSizeUm: null,
        compression: p ? compressionName(p.compression) : null, compressionCode: p ? p.compression : null,
        layout: p ? (p.is_tiled ? `tiles ${p.tilewidth}x${p.tilelength}` : `strips of ${p.rowsperstrip} rows`) : null,
        channels: names.map((n, c) => ({ index: c, name: n, file: plan[c].src.name, path: d.path, spillBytes: d.spillBytes })),
        path: d.path, spillBytes: d.spillBytes,
        warnings,
      };
    },
  };
}
