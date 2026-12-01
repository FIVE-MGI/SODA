// TIFF / BigTIFF structure: header, IFD chain, SubIFDs, tag values (lazy for big arrays).
import { TiffError, UnsupportedTiffError } from './errors.js';

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };

export const COMPRESSION_NAMES = {
  1: 'uncompressed', 2: 'CCITT RLE', 3: 'CCITT fax 3', 4: 'CCITT fax 4', 5: 'LZW', 6: 'old-style JPEG',
  7: 'JPEG', 8: 'deflate (Adobe)', 32946: 'deflate', 32773: 'PackBits', 33003: 'JPEG 2000 (Aperio YCbCr)',
  33004: 'JPEG 2000', 33005: 'JPEG 2000 (Aperio RGB)', 33007: 'JPEG (Aperio)', 34661: 'JBIG', 34676: 'SGILOG',
  34712: 'JPEG 2000', 34887: 'LERC', 34892: 'lossy JPEG (DNG)', 34925: 'LZMA', 34926: 'Zstandard',
  34927: 'WebP', 34933: 'PNG', 34934: 'JPEG XR', 50000: 'Zstandard', 50001: 'WebP', 50002: 'JPEG XL',
  52546: 'JPEG XL', 22610: 'JPEG XR', 34888: 'LERC + deflate', 34889: 'LERC + Zstandard',
};

export function compressionName(c) { return COMPRESSION_NAMES[c] || `unknown (${c})`; }

/** Small block cache over a ByteSource for metadata reads. */
export class BlockReader {
  constructor(src, blockSize = 65536, maxBlocks = 64) {
    this.src = src; this.bs = blockSize; this.max = maxBlocks; this.blocks = new Map();
  }
  async _block(i) {
    let b = this.blocks.get(i);
    if (b) { this.blocks.delete(i); this.blocks.set(i, b); return b; }
    b = this.src.read(i * this.bs, this.bs);
    this.blocks.set(i, b);
    if (this.blocks.size > this.max) this.blocks.delete(this.blocks.keys().next().value);
    return b;
  }
  /** Read exactly [off, off+len) (shorter only at EOF). */
  async read(off, len) {
    if (len > this.bs * 4) return this.src.read(off, len);
    const first = Math.floor(off / this.bs), last = Math.floor((off + len - 1) / this.bs);
    if (first === last) {
      const b = await this._block(first);
      const s = off - first * this.bs;
      return b.subarray(s, Math.min(b.length, s + len));
    }
    const out = new Uint8Array(len);
    let got = 0;
    for (let i = first; i <= last; i++) {
      const b = await this._block(i);
      const s = i === first ? off - first * this.bs : 0;
      const n = Math.min(b.length - s, len - got);
      if (n <= 0) break;
      out.set(b.subarray(s, s + n), got);
      got += n;
    }
    return got === len ? out : out.subarray(0, got);
  }
}

function decodeString(bytes) {
  // tifffile: stripnull(first=False) then strip() then utf-8 (cp1252 fallback)
  let e = bytes.length;
  while (e > 0 && bytes[e - 1] === 0) e--;
  let s = 0;
  const ws = (c) => c === 32 || (c >= 9 && c <= 13);
  while (s < e && ws(bytes[s])) s++;
  while (e > s && ws(bytes[e - 1])) e--;
  const b = bytes.subarray(s, e);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
  catch { return new TextDecoder('windows-1252').decode(b); }
}

export class TiffFile {
  constructor(src) {
    this.src = src;
    this.name = src.name || '';
    this.size = src.size;
    this.reader = new BlockReader(src);
  }

  static async open(src) {
    const f = new TiffFile(src);
    await f._header();
    return f;
  }

  async _header() {
    const h = await this.reader.read(0, 16);
    if (h.length < 8) throw new TiffError(`${this.name || 'This file'} is too short to be a TIFF.`);
    const bo = String.fromCharCode(h[0], h[1]);
    if (bo === 'II') this.le = true;
    else if (bo === 'MM') this.le = false;
    else throw new TiffError(`${this.name || 'This file'} is not a TIFF (it does not start with II or MM).`);
    const dv = new DataView(h.buffer, h.byteOffset, h.length);
    const magic = dv.getUint16(2, this.le);
    if (magic === 42) {
      this.big = false;
      this.firstIfd = dv.getUint32(4, this.le);
    } else if (magic === 43) {
      this.big = true;
      if (dv.getUint16(4, this.le) !== 8) throw new TiffError('Unsupported BigTIFF offset size.');
      this.firstIfd = Number(dv.getBigUint64(8, this.le));
    } else {
      throw new TiffError(`${this.name || 'This file'} is not a TIFF (magic number ${magic}).`);
    }
    this.byteorder = this.le ? '<' : '>';
  }

  /** Read IFD at offset -> Ifd (tags parsed, small values inline, big ones lazy). */
  async readIfd(offset, index) {
    const r = this.reader, le = this.le, big = this.big;
    const cntBytes = await r.read(offset, big ? 8 : 2);
    if (cntBytes.length < (big ? 8 : 2)) throw new TiffError(`Corrupted TIFF: IFD at ${offset} is past the end of the file.`);
    const cdv = new DataView(cntBytes.buffer, cntBytes.byteOffset, cntBytes.length);
    const n = big ? Number(cdv.getBigUint64(0, le)) : cdv.getUint16(0, le);
    if (n > 100000) throw new TiffError(`Corrupted TIFF: IFD at ${offset} claims ${n} tags.`);
    const esz = big ? 20 : 12;
    const hdr = big ? 8 : 2;
    const body = await r.read(offset + hdr, n * esz + (big ? 8 : 4));
    const dv = new DataView(body.buffer, body.byteOffset, body.length);
    const tags = new Map();
    for (let i = 0; i < n; i++) {
      const p = i * esz;
      if (p + esz > body.length) break;
      const code = dv.getUint16(p, le), type = dv.getUint16(p + 2, le);
      const count = big ? Number(dv.getBigUint64(p + 4, le)) : dv.getUint32(p + 4, le);
      const tsz = TYPE_SIZE[type];
      if (!tsz) continue;
      const nbytes = tsz * count;
      const inlineMax = big ? 8 : 4;
      const vpos = p + (big ? 12 : 8);
      const tag = { code, type, count, nbytes, offset: 0, raw: null, value: undefined };
      if (nbytes <= inlineMax) {
        tag.raw = body.slice(vpos, vpos + nbytes);
      } else {
        tag.offset = big ? Number(dv.getBigUint64(vpos, le)) : dv.getUint32(vpos, le);
      }
      if (!tags.has(code)) tags.set(code, tag);
      else if (code === 270 && !tags.has(-270)) tags.set(-270, tag);   // second ImageDescription
    }
    const np = n * esz;
    let next = 0;
    if (np + (big ? 8 : 4) <= body.length) next = big ? Number(dv.getBigUint64(np, le)) : dv.getUint32(np, le);
    const ifd = new Ifd(this, offset, index, tags, next);
    // load small and important tag values now
    for (const [code, tag] of tags) {
      if (tag.raw || tag.nbytes <= 4096 || code === 270 || code === -270 || code === 305) await ifd._load(tag);
    }
    return ifd;
  }

  /** All top-level IFDs (chain). */
  async readPages() {
    if (this.pages) return this.pages;
    const pages = [];
    const seen = new Set();
    let off = this.firstIfd;
    while (off && off < this.size && !seen.has(off)) {
      seen.add(off);
      const ifd = await this.readIfd(off, [pages.length]);
      const page = new Page(ifd);
      pages.push(page);
      off = ifd.next;
      if (pages.length > 1e6) break;
    }
    if (!pages.length) throw new TiffError(`${this.name || 'This file'} has no images in it.`);
    this.pages = pages;
    return pages;
  }

  async readSubIfdPage(parent, i) {
    const offs = parent.subifds;
    if (!offs || i >= offs.length || offs[i] < 8) return null;
    const ifd = await this.readIfd(offs[i], [...parent.index, i]);
    return new Page(ifd);
  }
}

export class Ifd {
  constructor(file, offset, index, tags, next) {
    this.file = file; this.offset = offset; this.index = index; this.tags = tags; this.next = next;
  }
  has(code) { return this.tags.has(code); }
  count(code) { const t = this.tags.get(code); return t ? t.count : 0; }
  /** Value if already loaded (scalars/small arrays/strings). */
  get(code, dflt = undefined) {
    const t = this.tags.get(code);
    if (!t || t.value === undefined) return dflt;
    return t.value;
  }
  async load(code) {
    const t = this.tags.get(code);
    if (!t) return undefined;
    if (t.value === undefined) await this._load(t);
    return t.value;
  }
  async _load(t) {
    let bytes = t.raw;
    if (!bytes) bytes = await this.file.reader.read(t.offset, t.nbytes);
    t.value = decodeValue(t, bytes, this.file.le);
  }
}

function decodeValue(t, bytes, le) {
  const { type, count } = t;
  if (type === 2) return decodeString(bytes);
  if (type === 1 || type === 7 || type === 6) {
    if (type === 6) return Array.from(new Int8Array(bytes.buffer, bytes.byteOffset, Math.min(count, bytes.length)));
    return bytes.slice(0, count);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const n = Math.min(count, Math.floor(bytes.length / TYPE_SIZE[type]));
  const out = new Array(n);
  switch (type) {
    case 3: for (let i = 0; i < n; i++) out[i] = dv.getUint16(i * 2, le); break;
    case 8: for (let i = 0; i < n; i++) out[i] = dv.getInt16(i * 2, le); break;
    case 4: case 13: for (let i = 0; i < n; i++) out[i] = dv.getUint32(i * 4, le); break;
    case 9: for (let i = 0; i < n; i++) out[i] = dv.getInt32(i * 4, le); break;
    case 5: for (let i = 0; i < n; i++) out[i] = [dv.getUint32(i * 8, le), dv.getUint32(i * 8 + 4, le)]; break;
    case 10: for (let i = 0; i < n; i++) out[i] = [dv.getInt32(i * 8, le), dv.getInt32(i * 8 + 4, le)]; break;
    case 11: for (let i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, le); break;
    case 12: for (let i = 0; i < n; i++) out[i] = dv.getFloat64(i * 8, le); break;
    case 16: case 18: for (let i = 0; i < n; i++) out[i] = Number(dv.getBigUint64(i * 8, le)); break;
    case 17: for (let i = 0; i < n; i++) out[i] = Number(dv.getBigInt64(i * 8, le)); break;
    default: return bytes;
  }
  return out;
}

const SAMPLE_DTYPES = {
  '1,8': 'uint8', '1,16': 'uint16', '1,32': 'uint32', '1,64': 'uint64',
  '2,8': 'int8', '2,16': 'int16', '2,32': 'int32', '2,64': 'int64',
  '3,16': 'float16', '3,32': 'float32', '3,64': 'float64',
};

/** One image (IFD) with the TIFF fields the reader needs, named like tifffile.TiffPage. */
export class Page {
  constructor(ifd) {
    this.ifd = ifd;
    this.file = ifd.file;
    this.index = ifd.index;
    this.offset = ifd.offset;
    const g = (c, d) => { const v = ifd.get(c); if (v === undefined) return d; return Array.isArray(v) ? v[0] : v; };
    this.subfiletype = g(254, 0);
    this.imagewidth = g(256, 0);
    this.imagelength = g(257, 0);
    this.imagedepth = g(32997, 1);
    this.samplesperpixel = g(277, 1);
    this.compression = g(259, 1);
    this.photometric = g(262, -1);
    this.planarconfig = g(284, 1);
    this.predictor = g(317, 1);
    this.fillorder = g(266, 1);
    this.description = typeof ifd.get(270) === 'string' ? ifd.get(270) : '';
    this.description1 = typeof ifd.get(-270) === 'string' ? ifd.get(-270) : '';
    this.software = typeof ifd.get(305) === 'string' ? ifd.get(305) : '';
    // BitsPerSample / SampleFormat (tifffile: first value if all equal, tuple otherwise)
    let bps = ifd.get(258);
    if (bps === undefined) this.bitspersample = 1;
    else if (!Array.isArray(bps)) this.bitspersample = bps;
    else {
      const v = bps.slice(0, this.samplesperpixel);
      this.bitspersample = v.every((x) => x === v[0]) ? v[0] : v;
    }
    let sf = ifd.get(339);
    if (sf === undefined) this.sampleformat = 1;
    else if (!Array.isArray(sf)) this.sampleformat = sf;
    else {
      const v = sf.slice(0, this.samplesperpixel);
      this.sampleformat = v.every((x) => x === v[0]) ? v[0] : v;
    }
    this.extrasamples = (() => { const v = ifd.get(338); return v === undefined ? [] : (Array.isArray(v) ? v : [v]); })();
    this.is_tiled = ifd.has(322);
    this.tilewidth = this.is_tiled ? g(322, 0) : 0;
    this.tilelength = this.is_tiled ? g(323, 0) : 0;
    if (this.is_tiled) this.rowsperstrip = 0;
    else {
      let rps = (!ifd.has(278) || ifd.count(278) > 1) ? this.imagelength : g(278, this.imagelength);
      this.rowsperstrip = Math.min(rps, this.imagelength);
    }
    const ycc = ifd.get(530);
    this.ycbcrsubsampling = Array.isArray(ycc) ? ycc : [2, 2];
    this.subifds = (() => { const v = ifd.get(330); return v === undefined ? null : (Array.isArray(v) ? v : [v]); })();
    this.resolutionunit = g(296, 2);
    const xr = ifd.get(282);
    this.xresolution = Array.isArray(xr) ? (Array.isArray(xr[0]) ? xr[0] : xr) : null;
    this.dtype = (typeof this.bitspersample === 'number' && typeof this.sampleformat === 'number')
      ? (SAMPLE_DTYPES[`${this.sampleformat},${this.bitspersample}`] || null) : null;
    this.bytesPerSample = this.dtype ? ({ uint8: 1, int8: 1, uint16: 2, int16: 2, float16: 2, uint32: 4, int32: 4, float32: 4, uint64: 8, int64: 8, float64: 8 })[this.dtype] : 0;
    // shape / axes like tifffile
    const H = this.imagelength, W = this.imagewidth, D = this.imagedepth, S = this.samplesperpixel;
    if (this.photometric === 2 || S > 1) {
      if (this.planarconfig === 1) {
        this.shaped = [1, D, H, W, S];
        if (D === 1) { this.shape = [H, W, S]; this.axes = 'YXS'; } else { this.shape = [D, H, W, S]; this.axes = 'ZYXS'; }
      } else {
        this.shaped = [S, D, H, W, 1];
        if (D === 1) { this.shape = [S, H, W]; this.axes = 'SYX'; } else { this.shape = [S, D, H, W]; this.axes = 'SZYX'; }
      }
    } else {
      this.shaped = [1, D, H, W, 1];
      if (D === 1) { this.shape = [H, W]; this.axes = 'YX'; } else { this.shape = [D, H, W]; this.axes = 'ZYX'; }
    }
    this.size = this.shape.reduce((a, b) => a * b, 1);
    this.nbytes = this.size * this.bytesPerSample;
  }

  /** Same idea as tifffile TiffPage.hash: pages with equal keys belong to one series. */
  get hashKey() {
    const f = this.file;
    return JSON.stringify([this.shaped, f.le, f.big, this.rowsperstrip, this.tilewidth, this.tilelength, 1,
      this.sampleformat, this.bitspersample, this.fillorder, this.predictor, this.compression,
      this.extrasamples, this.photometric]);
  }

  get is_reduced() { return !!(this.subfiletype & 1); }

  /** Data offsets / byte counts (loaded once). */
  async dataLayout() {
    if (this._layout) return this._layout;
    const ifd = this.ifd;
    let offs = await ifd.load(324), cnts = await ifd.load(325);
    if (offs === undefined) { offs = await ifd.load(273); cnts = await ifd.load(279); }
    if (offs === undefined) offs = [];
    if (!Array.isArray(offs)) offs = [offs];
    if (cnts !== undefined && !Array.isArray(cnts)) cnts = [cnts];
    if (cnts === undefined) {
      // tifffile: missing byte counts for an uncompressed single strip -> whole image
      cnts = offs.length === 1 && this.compression === 1 ? [this.nbytes] : offs.map(() => 0);
    }
    let tables = null;
    if (ifd.has(347)) {
      const t = await ifd.load(347);
      tables = t instanceof Uint8Array ? t : new Uint8Array(t);
    }
    this._layout = { offsets: offs, bytecounts: cnts, jpegtables: tables };
    return this._layout;
  }

  /** True when all data are stored contiguously right after each other (uncompressed). */
  async isContiguous() {
    if (this.compression !== 1 || this.bitspersample === 0 || typeof this.bitspersample !== 'number') return false;
    const { offsets, bytecounts } = await this.dataLayout();
    if (!offsets.length) return false;
    let pos = offsets[0];
    for (let i = 0; i < offsets.length; i++) {
      if (offsets[i] !== pos) return false;
      pos += bytecounts[i];
    }
    return pos - offsets[0] >= this.nbytes;
  }

  /** um/px exactly like TiffStackSource._pixel_size (null if unknown or implausible). */
  pixelSizeUm() {
    const r = this.xresolution;
    if (!r) return null;
    const xres = r[1] ? r[0] / r[1] : NaN;
    if (!xres || !(xres > 1)) return null;
    let um;
    if (this.resolutionunit === 3) um = 10000.0 / xres;
    else if (this.resolutionunit === 2) um = 25400.0 / xres;
    else return null;
    return um <= 10.0 ? um : null;
  }
}

/** A plane stored contiguously after a keyframe's data, without its own IFD (ImageJ/tifffile big files). */
export function virtualPage(keyframe, dataOffset) {
  const p = Object.create(keyframe);
  p.virtual = true;
  p._layout = { offsets: [dataOffset], bytecounts: [keyframe.nbytes], jpegtables: null };
  p.rowsperstrip = keyframe.imagelength;
  p.is_tiled = false; p.tilewidth = 0; p.tilelength = 0;
  return p;
}

export function unsupported(msg) { return new UnsupportedTiffError(msg); }
