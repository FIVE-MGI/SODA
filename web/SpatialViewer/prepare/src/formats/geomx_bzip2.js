// bzip2 decompression (Python's bz2.decompress: one or more concatenated streams), pure JS, synchronous.
// Only GeoMx needs it: OME-XML ROI masks (<BinData Compression="bzip2">, geomx.decode_mask). Small inputs,
// so the whole result is built in memory. CRCs are not checked (bz2 would raise on a bad one).

export class Bzip2Error extends Error {}

class Bits {
  constructor(u8) { this.u8 = u8; this.pos = 0; this.n = u8.length * 8; }
  bit() {
    if (this.pos >= this.n) throw new Bzip2Error('bzip2: unexpected end of data');
    const b = (this.u8[this.pos >>> 3] >>> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return b;
  }
  bits(k) { let v = 0; for (let i = 0; i < k; i++) v = (v << 1) | this.bit(); return v >>> 0; }
  align() { this.pos = (this.pos + 7) & ~7; }
}

const MAX_GROUPS = 6, MAX_ALPHA = 258, MAX_CODE_LEN = 20;

function decodeBlock(br, blockMax, out) {
  br.bits(32);                                           // block CRC
  if (br.bit()) throw new Bzip2Error('bzip2: randomised blocks are not supported');
  const origPtr = br.bits(24);
  // symbols in use
  const used = br.bits(16);
  const seqToUnseq = [];
  for (let i = 0; i < 16; i++) {
    if (!(used & (0x8000 >>> i))) continue;
    const w = br.bits(16);
    for (let j = 0; j < 16; j++) if (w & (0x8000 >>> j)) seqToUnseq.push(i * 16 + j);
  }
  if (!seqToUnseq.length) throw new Bzip2Error('bzip2: no symbols in use');
  const alphaSize = seqToUnseq.length + 2;
  const nGroups = br.bits(3);
  if (nGroups < 2 || nGroups > MAX_GROUPS) throw new Bzip2Error('bzip2: bad number of Huffman groups');
  const nSelectors = br.bits(15);
  if (nSelectors < 1) throw new Bzip2Error('bzip2: no selectors');
  // selectors, MTF-coded
  const mtfGroups = Array.from({ length: nGroups }, (_, i) => i);
  const selectors = new Uint8Array(nSelectors);
  for (let i = 0; i < nSelectors; i++) {
    let j = 0;
    while (br.bit()) { j++; if (j >= nGroups) throw new Bzip2Error('bzip2: bad selector'); }
    const v = mtfGroups[j];
    for (let k = j; k > 0; k--) mtfGroups[k] = mtfGroups[k - 1];
    mtfGroups[0] = v;
    selectors[i] = v;
  }
  // code lengths per group, then canonical decoding tables (limit / base / perm as in bzip2's decompress.c)
  const tables = [];
  for (let t = 0; t < nGroups; t++) {
    const len = new Uint8Array(alphaSize);
    let curr = br.bits(5);
    for (let i = 0; i < alphaSize; i++) {
      for (;;) {
        if (curr < 1 || curr > MAX_CODE_LEN) throw new Bzip2Error('bzip2: bad code length');
        if (!br.bit()) break;
        curr += br.bit() ? -1 : 1;
      }
      len[i] = curr;
    }
    let minLen = 32, maxLen = 0;
    for (const l of len) { if (l > maxLen) maxLen = l; if (l < minLen) minLen = l; }
    const perm = new Int32Array(MAX_ALPHA), base = new Int32Array(MAX_CODE_LEN + 2), limit = new Int32Array(MAX_CODE_LEN + 1);
    let pp = 0;
    for (let i = minLen; i <= maxLen; i++) for (let j = 0; j < alphaSize; j++) if (len[j] === i) perm[pp++] = j;
    for (let i = 0; i < alphaSize; i++) base[len[i] + 1]++;
    for (let i = 1; i < base.length; i++) base[i] += base[i - 1];
    let vec = 0;
    for (let i = minLen; i <= maxLen; i++) {
      vec += base[i + 1] - base[i];
      limit[i] = vec - 1;
      vec <<= 1;
    }
    for (let i = minLen + 1; i <= maxLen; i++) base[i] = ((limit[i - 1] + 1) << 1) - base[i];
    tables.push({ minLen, maxLen, perm, base, limit });
  }
  // the MTF / RUNA-RUNB symbol stream -> the BWT block
  const EOB = alphaSize - 1;
  const tt = new Uint32Array(blockMax);
  const unzftab = new Int32Array(256);
  const mtf = seqToUnseq.slice();
  let nblock = 0, groupNo = -1, groupPos = 0, tab = null;
  let runPos = 0, runLen = 0;
  const flushRun = () => {
    if (!runLen) return;
    const b = mtf[0];
    if (nblock + runLen > blockMax) throw new Bzip2Error('bzip2: block too long');
    unzftab[b] += runLen;
    for (let i = 0; i < runLen; i++) tt[nblock++] = b;
    runLen = 0; runPos = 0;
  };
  for (;;) {
    if (groupPos === 0) {
      groupNo++;
      if (groupNo >= nSelectors) throw new Bzip2Error('bzip2: ran out of selectors');
      groupPos = 50;
      tab = tables[selectors[groupNo]];
    }
    groupPos--;
    let zn = tab.minLen, zvec = br.bits(zn);
    while (zn <= tab.maxLen && zvec > tab.limit[zn]) { zn++; zvec = (zvec << 1) | br.bit(); }
    if (zn > tab.maxLen) throw new Bzip2Error('bzip2: bad Huffman code');
    const idx = zvec - tab.base[zn];
    if (idx < 0 || idx >= MAX_ALPHA) throw new Bzip2Error('bzip2: bad Huffman code');
    const sym = tab.perm[idx];
    if (sym === 0 || sym === 1) {                        // RUNA / RUNB: bijective base-2 run length
      if (runPos === 0) runPos = 1;
      runLen += (sym + 1) * runPos;
      runPos <<= 1;
      if (runLen > blockMax) throw new Bzip2Error('bzip2: run too long');
      continue;
    }
    flushRun();
    if (sym === EOB) break;
    const j = sym - 1;
    const v = mtf[j];
    for (let k = j; k > 0; k--) mtf[k] = mtf[k - 1];
    mtf[0] = v;
    if (nblock >= blockMax) throw new Bzip2Error('bzip2: block too long');
    unzftab[v]++;
    tt[nblock++] = v;
  }
  if (origPtr >= nblock && nblock > 0) throw new Bzip2Error('bzip2: bad origPtr');
  // inverse BWT: tt[cftab[b]++] |= i << 8
  const cftab = new Int32Array(257);
  for (let i = 0; i < 256; i++) cftab[i + 1] = cftab[i] + unzftab[i];
  for (let i = 0; i < nblock; i++) {
    const b = tt[i] & 0xff;
    tt[cftab[b]++] |= i << 8;
  }
  // walk + undo the initial run-length coding (4 equal bytes then a count byte)
  let p = nblock ? tt[origPtr] >>> 8 : 0;
  let last = -1, same = 0;
  for (let i = 0; i < nblock; i++) {
    const e = tt[p];
    const b = e & 0xff;
    p = e >>> 8;
    if (same === 4) {
      for (let k = 0; k < b; k++) out.push(last);
      same = 0; last = -1;
      continue;
    }
    if (b === last) same++; else { last = b; same = 1; }
    out.push(b);
  }
}

class ByteList {
  constructor() { this.buf = new Uint8Array(1 << 16); this.n = 0; }
  push(b) {
    if (this.n === this.buf.length) { const nb = new Uint8Array(this.buf.length * 2); nb.set(this.buf); this.buf = nb; }
    this.buf[this.n++] = b;
  }
  bytes() { return this.buf.slice(0, this.n); }
}

/** bz2.decompress(data): every stream, end to end. Throws Bzip2Error on bad data. */
export function bunzip2(u8) {
  const out = new ByteList();
  const br = new Bits(u8);
  let streams = 0;
  while (br.pos + 32 <= br.n) {
    if (br.bits(8) !== 0x42 || br.bits(8) !== 0x5a || br.bits(8) !== 0x68) {
      if (streams) break;                                // trailing bytes after a stream: bz2 ignores them
      throw new Bzip2Error('bzip2: not a bzip2 stream');
    }
    const level = br.bits(8) - 0x30;
    if (level < 1 || level > 9) throw new Bzip2Error('bzip2: bad block size');
    for (;;) {
      const hi = br.bits(24), lo = br.bits(24);
      if (hi === 0x314159 && lo === 0x265359) { decodeBlock(br, level * 100000, out); continue; }
      if (hi === 0x177245 && lo === 0x385090) { br.bits(32); br.align(); break; }
      throw new Bzip2Error('bzip2: bad block header');
    }
    streams++;
  }
  if (!streams) throw new Bzip2Error('bzip2: no stream');
  return out.bytes();
}
