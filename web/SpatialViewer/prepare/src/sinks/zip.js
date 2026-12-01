// Streamed, store-only (no compression) ZIP writer with zip64, plus a TileSink wrapper.
// Tiles are already compressed (PNG/JPG), so "store" is right. Each file is written as soon as it
// is given: only the small central-directory records are kept in memory (~100 bytes per file).
// zip64 is used only where needed (a file or offset >= 4 GB, or >= 65535 entries), so small zips
// open everywhere and giant ones still work. No DOM use.
//
//   const zw = new ZipWriter(target);            // target: { write(Uint8Array): Promise, close(): Promise }
//   await zw.add('id/tiles/0/0/0/0.png', bytes);
//   await zw.finish();
//
//   const sink = new ZipSink(zw, 'myid/');       // TileSink: write(path, bytes) -> zw.add(prefix + path); has() is always false

let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return CRC_TABLE = t;
}

export function crc32(bytes, crc = 0) {
  const t = crcTable();
  let c = ~crc >>> 0;
  for (let i = 0, n = bytes.length; i < n; i++) c = t[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
}

const U32 = 0xFFFFFFFF, U16 = 0xFFFF;
const enc = new TextEncoder();

function dosDateTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate());
  return { time: time & 0xFFFF, date: date & 0xFFFF };
}

// Wrap a WritableStream-like { write(bytes), close() } so many small writes become few big ones.
export class BufferedTarget {
  constructor(inner, limit = 4 << 20) { this.inner = inner; this.limit = limit; this.chunks = []; this.size = 0; }
  async write(bytes) {
    if (bytes.length >= this.limit) { await this.flush(); await this.inner.write(bytes); return; }
    this.chunks.push(bytes); this.size += bytes.length;
    if (this.size >= this.limit) await this.flush();
  }
  async flush() {
    if (!this.size) return;
    const out = new Uint8Array(this.size); let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.length; }
    this.chunks = []; this.size = 0;
    await this.inner.write(out);
  }
  async close() { await this.flush(); await this.inner.close(); }
  async abort() { this.chunks = []; this.size = 0; if (this.inner.abort) await this.inner.abort(); }
}

export class ZipWriter {
  constructor(target) {
    this.target = target;
    this.offset = 0;          // bytes written so far
    this.count = 0;
    this.central = [];        // Uint8Array records
    this.centralSize = 0;
    this.names = new Set();
    this._chain = Promise.resolve();   // add() calls are serialised: offsets must be exact
    this.finished = false;
  }

  add(name, bytes) {
    const p = this._chain.then(() => this._add(name, bytes));
    this._chain = p.catch(() => {});
    return p;
  }

  async _add(name, bytes) {
    if (this.finished) throw new Error('zip already finished');
    if (this.names.has(name)) throw new Error('duplicate zip entry: ' + name);
    this.names.add(name);
    const nameBytes = enc.encode(name);
    const size = bytes.length;
    const crc = crc32(bytes);
    const { time, date } = dosDateTime();
    const big = size >= U32;
    const localOffset = this.offset;
    const needOffset64 = localOffset >= U32;

    // ---- local header
    const lx = big ? 20 : 0;   // zip64 extra: id(2) size(2) usize(8) csize(8)
    const lh = new Uint8Array(30 + nameBytes.length + lx);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, big ? 45 : 20, true);
    lv.setUint16(6, 0x0800, true);            // UTF-8 names
    lv.setUint16(8, 0, true);                 // stored
    lv.setUint16(10, time, true); lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, big ? U32 : size, true);
    lv.setUint32(22, big ? U32 : size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, lx, true);
    lh.set(nameBytes, 30);
    if (big) {
      const o = 30 + nameBytes.length;
      lv.setUint16(o, 1, true); lv.setUint16(o + 2, 16, true);
      lv.setBigUint64(o + 4, BigInt(size), true); lv.setBigUint64(o + 12, BigInt(size), true);
    }
    await this.target.write(lh);
    await this.target.write(bytes);
    this.offset += lh.length + size;

    // ---- central record (kept for finish())
    const cxLen = (big ? 16 : 0) + (needOffset64 ? 8 : 0);
    const cx = cxLen ? cxLen + 4 : 0;
    const ch = new Uint8Array(46 + nameBytes.length + cx);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 45, true);                // made by (zip 4.5, MS-DOS attrs)
    cv.setUint16(6, (big || needOffset64) ? 45 : 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true); cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, big ? U32 : size, true);
    cv.setUint32(24, big ? U32 : size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, cx, true);
    cv.setUint16(32, 0, true); cv.setUint16(34, 0, true); cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, needOffset64 ? U32 : localOffset, true);
    ch.set(nameBytes, 46);
    if (cx) {
      let o = 46 + nameBytes.length;
      cv.setUint16(o, 1, true); cv.setUint16(o + 2, cxLen, true); o += 4;
      if (big) { cv.setBigUint64(o, BigInt(size), true); cv.setBigUint64(o + 8, BigInt(size), true); o += 16; }
      if (needOffset64) cv.setBigUint64(o, BigInt(localOffset), true);
    }
    this.central.push(ch); this.centralSize += ch.length;
    this.count++;
  }

  // Write the central directory and close the target. Safe to call once.
  async finish() {
    await this._chain;
    if (this.finished) return;
    this.finished = true;
    const cdOffset = this.offset;
    for (const c of this.central) await this.target.write(c);
    this.offset += this.centralSize;
    const needZip64 = this.count >= U16 || this.centralSize >= U32 || cdOffset >= U32;
    if (needZip64) {
      const z = new Uint8Array(56 + 20);
      const v = new DataView(z.buffer);
      v.setUint32(0, 0x06064b50, true);
      v.setBigUint64(4, 44n, true);
      v.setUint16(12, 45, true); v.setUint16(14, 45, true);
      v.setUint32(16, 0, true); v.setUint32(20, 0, true);
      v.setBigUint64(24, BigInt(this.count), true); v.setBigUint64(32, BigInt(this.count), true);
      v.setBigUint64(40, BigInt(this.centralSize), true); v.setBigUint64(48, BigInt(cdOffset), true);
      v.setUint32(56, 0x07064b50, true); v.setUint32(60, 0, true);
      v.setBigUint64(64, BigInt(cdOffset + this.centralSize), true);
      v.setUint32(72, 1, true);
      await this.target.write(z);
    }
    const e = new Uint8Array(22);
    const ev = new DataView(e.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, needZip64 ? U16 : this.count, true);
    ev.setUint16(10, needZip64 ? U16 : this.count, true);
    ev.setUint32(12, needZip64 ? U32 : this.centralSize, true);
    ev.setUint32(16, needZip64 ? U32 : cdOffset, true);
    await this.target.write(e);
    await this.target.close();
    this.central = [];
  }

  async abort() {
    this.finished = true;
    if (this.target.abort) await this.target.abort();
  }
}

export class ZipSink {
  constructor(zipWriter, prefix = '') { this.zip = zipWriter; this.prefix = prefix; }
  async has() { return false; }          // a zip cannot be resumed
  write(path, bytes) { return this.zip.add(this.prefix + path, bytes); }
  async close() {}
}
