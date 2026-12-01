// .zip reader with random access through the central directory. zip64 (sizes/offsets > 4 GB,
// > 65535 entries), stored (method 0) and deflate (method 8) members. Encrypted members refused.
//
//   const entries = await zipEntries(src)   // [{ path, size, csize, method, crc, localOffset, dir }]
//   memberSource(src, e)  -> ByteSource (stored only; random access, keeps readSync)
//   memberStream(src, e)  -> ReadableStream<Uint8Array> (any method; inflated on the fly)
import { sliceSource, sourceStream, gatedStream } from './bytes.js';

const SIG_EOCD = 0x06054b50, SIG_Z64_LOC = 0x07064b50, SIG_Z64_EOCD = 0x06064b50, SIG_CEN = 0x02014b50, SIG_LOC = 0x04034b50;
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 4294967296;

const utf8 = new TextDecoder('utf-8');
const CP437_HI = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
function cp437(bytes) {
  let s = '';
  for (const b of bytes) s += b < 128 ? String.fromCharCode(b) : CP437_HI[b - 128];
  return s;
}

export class ZipError extends Error {}

/** True if the first bytes look like a zip (local header or empty-archive EOCD). */
export async function isZip(src) {
  if (src.size < 22) return false;
  const h = await src.read(0, 4);
  const s = u32(h, 0);
  return s === SIG_LOC || s === SIG_EOCD;
}

/** Parse the central directory. */
export async function zipEntries(src) {
  const size = src.size;
  const tailLen = Math.min(size, 65535 + 22 + 20);
  const tail = await src.read(size - tailLen, tailLen);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === SIG_EOCD) { e = i; break; }
  }
  if (e < 0) throw new ZipError(`${src.name}: not a zip file (no end-of-central-directory record)`);
  let count = u16(tail, e + 10);
  let cdSize = u32(tail, e + 12);
  let cdOff = u32(tail, e + 16);
  // zip64 locator sits right before the EOCD
  if (e >= 20 && u32(tail, e - 20) === SIG_Z64_LOC) {
    const z64Off = u64(tail, e - 20 + 8);
    const rec = await src.read(z64Off, 56);
    if (u32(rec, 0) !== SIG_Z64_EOCD) throw new ZipError(`${src.name}: bad zip64 end record`);
    count = u64(rec, 32);
    cdSize = u64(rec, 40);
    cdOff = u64(rec, 48);
  }
  // self-extracting / prefixed archives: shift offsets by the difference
  const eocdAbs = size - tailLen + e;
  let shift = 0;
  if (count > 0) {
    const probe = await src.read(cdOff, 4);
    if (u32(probe, 0) !== SIG_CEN) {
      const z64 = e >= 20 && u32(tail, e - 20) === SIG_Z64_LOC;
      shift = (eocdAbs - (z64 ? 76 : 0) - cdSize) - cdOff;
    }
  }
  const cd = await src.read(cdOff + shift, cdSize);
  const out = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (u32(cd, p) !== SIG_CEN) throw new ZipError(`${src.name}: corrupt central directory at entry ${i}`);
    const flags = u16(cd, p + 8);
    const method = u16(cd, p + 10);
    const crc = u32(cd, p + 16);
    let csize = u32(cd, p + 20);
    let usize = u32(cd, p + 24);
    const nlen = u16(cd, p + 28), xlen = u16(cd, p + 30), clen = u16(cd, p + 32);
    let localOffset = u32(cd, p + 42);
    const nameBytes = cd.subarray(p + 46, p + 46 + nlen);
    let name = (flags & 0x800) ? utf8.decode(nameBytes) : (nameBytes.every((b) => b < 128) ? utf8.decode(nameBytes) : cp437(nameBytes));
    // extra fields: zip64 (0x0001), Info-ZIP unicode path (0x7075)
    let x = p + 46 + nlen;
    const xend = x + xlen;
    while (x + 4 <= xend) {
      const id = u16(cd, x), len = u16(cd, x + 2);
      let q = x + 4;
      if (id === 0x0001) {
        if (usize === 0xffffffff) { usize = u64(cd, q); q += 8; }
        if (csize === 0xffffffff) { csize = u64(cd, q); q += 8; }
        if (localOffset === 0xffffffff) { localOffset = u64(cd, q); q += 8; }
      } else if (id === 0x7075 && len > 5) {
        name = utf8.decode(cd.subarray(x + 9, x + 4 + len));
      }
      x += 4 + len;
    }
    p = xend + clen;
    name = name.replace(/\\/g, '/');
    const dir = name.endsWith('/');
    out.push({
      path: name.replace(/^\/+/, '').replace(/\/+$/, ''),
      dir, size: usize, csize, method, crc, flags,
      encrypted: (flags & 1) !== 0,
      localOffset: localOffset + shift,
      dataOffset: null,
    });
  }
  return out;
}

/** Absolute offset of a member's data (reads its local header once). */
export async function memberDataOffset(src, e) {
  if (e.dataOffset != null) return e.dataOffset;
  const h = await src.read(e.localOffset, 30);
  if (u32(h, 0) !== SIG_LOC) throw new ZipError(`${src.name}: bad local header for ${e.path}`);
  e.dataOffset = e.localOffset + 30 + u16(h, 26) + u16(h, 28);
  return e.dataOffset;
}

/** Random-access ByteSource for a stored member. */
export async function memberSource(src, e) {
  if (e.encrypted) throw new ZipError(`${e.path}: encrypted zip members are not supported`);
  if (e.method !== 0) throw new ZipError(`${e.path}: compressed (method ${e.method}); use stream() or spill`);
  const off = await memberDataOffset(src, e);
  return sliceSource(src, off, e.size, e.path.split('/').pop());
}

/** Stream of a member's uncompressed bytes. */
export async function memberStream(src, e, opts = {}) {
  if (e.encrypted) throw new ZipError(`${e.path}: encrypted zip members are not supported`);
  const off = await memberDataOffset(src, e);
  const raw = sourceStream(src, { start: off, end: off + e.csize, ...opts });
  if (e.method === 0) return raw;
  if (e.method === 8) return gatedStream(raw, new DecompressionStream('deflate-raw'));
  throw new ZipError(`${e.path}: zip compression method ${e.method} is not supported (only stored and deflate)`);
}
