// Fast zlib (RFC 1950/1951) compressor in pure JS, for PNG tiles. Level-1 style: one hash probe
// per position (3-byte hash, no chains, no lazy matching), dynamic Huffman blocks of up to 64K
// symbols. Deterministic, synchronous, no dependencies; Node == browser == worker.
//
//   zlibFast(bytes: Uint8Array) -> Uint8Array   (zlib-wrapped deflate stream)

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const WINDOW = 32768;
const MIN_MATCH = 3, MAX_MATCH = 258;
const BLOCK_SYMS = 1 << 16;
const MAX_INSERT = 16;                 // insert hashes inside matches up to this length

// length 3..258 -> code 257..285 (+ extra bits), distance 1..32768 -> code 0..29
const LEN_CODE = new Uint16Array(259), LEN_EXTRA = new Uint8Array(29), LEN_BASE = new Uint16Array(29);
const DIST_EXTRA = new Uint8Array(30), DIST_BASE = new Uint16Array(30);
(() => {
  const lb = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const le = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  for (let c = 0; c < 29; c++) {
    LEN_BASE[c] = lb[c]; LEN_EXTRA[c] = le[c];
    const hi = c === 28 ? 258 : lb[c] + (1 << le[c]) - 1;
    for (let l = lb[c]; l <= hi && l <= 258; l++) LEN_CODE[l] = c;
  }
  LEN_CODE[258] = 28;
  const db = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const de = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  for (let c = 0; c < 30; c++) { DIST_BASE[c] = db[c]; DIST_EXTRA[c] = de[c]; }
})();
// distance -> code: direct table for 1..256, (d-1)>>7 table above
const DIST_LO = new Uint8Array(257), DIST_HI = new Uint8Array(256);
(() => {
  for (let c = 0; c < 30; c++) {
    const lo = DIST_BASE[c], hi = lo + (1 << DIST_EXTRA[c]) - 1;
    for (let d = lo; d <= hi; d++) {
      if (d <= 256) DIST_LO[d] = c;
      else DIST_HI[(d - 1) >> 7] = c;
    }
  }
})();
const distCode = (d) => (d <= 256 ? DIST_LO[d] : DIST_HI[(d - 1) >> 7]);

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Huffman code lengths (limit `maxLen`), always a complete code over >= 2 symbols. */
function codeLengths(freq, n, maxLen) {
  const lens = new Uint8Array(n);
  // at least two used symbols, so every tree is complete (zlib rejects incomplete code sets)
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i]) used++;
  if (used < 2) {
    for (let i = 0; i < n && used < 2; i++) if (!freq[i]) { freq[i] = 1; used++; }
  }
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i]) syms.push(i);
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const m = syms.length;
  // two-queue Huffman: leaves 0..m-1 (sorted), internal nodes m.. in creation order
  const w = new Float64Array(2 * m), parent = new Int32Array(2 * m);
  for (let i = 0; i < m; i++) w[i] = freq[syms[i]];
  let li = 0, ni = m, nEnd = m;
  const pick = () => (li < m && (ni >= nEnd || w[li] <= w[ni]) ? li++ : ni++);
  while (nEnd < 2 * m - 1) {
    const a = pick(), b = pick();
    w[nEnd] = w[a] + w[b];
    parent[a] = nEnd; parent[b] = nEnd;
    nEnd++;
  }
  const depth = new Int32Array(2 * m);
  depth[2 * m - 2] = 0;
  for (let i = 2 * m - 3; i >= 0; i--) depth[i] = depth[parent[i]] + 1;
  for (let i = 0; i < m; i++) lens[syms[i]] = depth[i];
  // length limit: clamp, then restore Kraft <= 1 by lengthening the longest codes below the limit
  let over = false;
  for (let i = 0; i < m; i++) if (lens[syms[i]] > maxLen) { lens[syms[i]] = maxLen; over = true; }
  if (over) {
    const full = 1 << maxLen;
    let k = 0;
    for (let i = 0; i < m; i++) k += 1 << (maxLen - lens[syms[i]]);
    // syms sorted by ascending freq: lengthen the rarest codes first
    while (k > full) {
      let best = -1;
      for (let i = 0; i < m; i++) {
        const l = lens[syms[i]];
        if (l < maxLen && (best < 0 || l > lens[syms[best]])) best = i;
      }
      k -= 1 << (maxLen - lens[syms[best]] - 1);
      lens[syms[best]]++;
    }
    // fill the slack (complete code): shorten the longest codes, most frequent first
    while (k < full) {
      let best = -1;
      for (let i = m - 1; i >= 0; i--) {
        const l = lens[syms[i]];
        if ((1 << (maxLen - l)) <= full - k && (best < 0 || l > lens[syms[best]])) best = i;
      }
      k += 1 << (maxLen - lens[syms[best]]);
      lens[syms[best]]--;
    }
  }
  return lens;
}

/** canonical codes, bit-reversed for deflate's LSB-first bit order */
function canonical(lens, n) {
  const blCount = new Uint16Array(16), next = new Uint16Array(16), codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (!l) continue;
    let c = next[l]++, r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    codes[i] = r;
  }
  return codes;
}

class Bits {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.n = 0; }
  grow(extra) {
    if (this.pos + extra <= this.buf.length) return;
    const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra));
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  put(v, n) {             // n <= 16
    this.acc |= v << this.n;
    this.n += n;
    if (this.n >= 16) {
      const b = this.buf;
      b[this.pos] = this.acc & 0xff;
      b[this.pos + 1] = (this.acc >>> 8) & 0xff;
      this.pos += 2;
      this.acc >>>= 16;
      this.n -= 16;
    }
  }
  align() {
    while (this.n > 0) { this.buf[this.pos++] = this.acc & 0xff; this.acc >>>= 8; this.n = Math.max(0, this.n - 8); }
    this.acc = 0; this.n = 0;
  }
}

function writeBlock(bw, lit, dst, nsym, last) {
  const lf = new Float64Array(286), df = new Float64Array(30);
  for (let i = 0; i < nsym; i++) {
    const s = lit[i];
    if (s < 256) lf[s]++;
    else { lf[257 + LEN_CODE[s - 256]]++; df[distCode(dst[i])]++; }
  }
  lf[256] = 1;
  const ll = codeLengths(lf, 286, 15), dl = codeLengths(df, 30, 15);
  let hlit = 286; while (hlit > 257 && !ll[hlit - 1]) hlit--;
  let hdist = 30; while (hdist > 1 && !dl[hdist - 1]) hdist--;
  // run-length code the concatenated code lengths
  const all = new Uint8Array(hlit + hdist);
  all.set(ll.subarray(0, hlit)); all.set(dl.subarray(0, hdist), hlit);
  const clSym = [], clExt = [];
  const cf = new Float64Array(19);
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let r = 1;
    while (i + r < all.length && all[i + r] === v) r++;
    if (v === 0 && r >= 3) {
      const k = Math.min(r, 138);
      if (k >= 11) { clSym.push(18); clExt.push(k - 11); cf[18]++; } else { clSym.push(17); clExt.push(k - 3); cf[17]++; }
      i += k;
    } else if (v !== 0 && r >= 4) {
      clSym.push(v); clExt.push(0); cf[v]++;
      const k = Math.min(r - 1, 6);
      clSym.push(16); clExt.push(k - 3); cf[16]++;
      i += 1 + k;
    } else {
      clSym.push(v); clExt.push(0); cf[v]++;
      i++;
    }
  }
  const cl = codeLengths(cf, 19, 7);
  const cc = canonical(cl, 19);
  let hclen = 19; while (hclen > 4 && !cl[CL_ORDER[hclen - 1]]) hclen--;
  const lc = canonical(ll, 286), dc = canonical(dl, 30);

  bw.grow(1024 + nsym * 6);
  bw.put(last ? 1 : 0, 1);
  bw.put(2, 2);                               // dynamic Huffman
  bw.put(hlit - 257, 5); bw.put(hdist - 1, 5); bw.put(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.put(cl[CL_ORDER[i]], 3);
  for (let i = 0; i < clSym.length; i++) {
    const s = clSym[i];
    bw.put(cc[s], cl[s]);
    if (s === 16) bw.put(clExt[i], 2); else if (s === 17) bw.put(clExt[i], 3); else if (s === 18) bw.put(clExt[i], 7);
  }
  for (let i = 0; i < nsym; i++) {
    const s = lit[i];
    if (s < 256) { bw.put(lc[s], ll[s]); continue; }
    const len = s - 256, c = LEN_CODE[len];
    bw.put(lc[257 + c], ll[257 + c]);
    if (LEN_EXTRA[c]) bw.put(len - LEN_BASE[c], LEN_EXTRA[c]);
    const d = dst[i], dcode = distCode(d);
    bw.put(dc[dcode], dl[dcode]);
    if (DIST_EXTRA[dcode]) bw.put(d - DIST_BASE[dcode], DIST_EXTRA[dcode]);
  }
  bw.put(lc[256], ll[256]);                    // end of block
}

function adler32(b) {
  let a = 1, s = 0;
  const n = b.length;
  for (let i = 0; i < n;) {
    const end = Math.min(i + 3800, n);
    for (; i < end; i++) { a += b[i]; s += a; }
    a %= 65521; s %= 65521;
  }
  return ((s << 16) | a) >>> 0;
}

let HEAD = null;

export function zlibFast(data) {
  const n = data.length;
  const bw = new Bits(Math.max(1024, (n >> 2) + 1024));
  bw.put(0x78, 8); bw.put(0x01, 8);           // zlib header: deflate, 32K window, fastest
  if (!HEAD) HEAD = new Int32Array(HASH_SIZE);
  const head = HEAD;
  head.fill(-1);
  const lit = new Uint16Array(BLOCK_SYMS), dst = new Uint16Array(BLOCK_SYMS);
  let nsym = 0;
  let i = 0;
  const lastStart = n - MIN_MATCH;
  while (i < n) {
    if (i <= lastStart) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1);
      const c = head[h];
      head[h] = i;
      if (c >= 0 && i - c <= WINDOW && data[c] === data[i] && data[c + 1] === data[i + 1] && data[c + 2] === data[i + 2]) {
        const max = Math.min(MAX_MATCH, n - i);
        let len = 3;
        while (len < max && data[c + len] === data[i + len]) len++;
        lit[nsym] = 256 + len; dst[nsym] = i - c; nsym++;
        if (len <= MAX_INSERT) {
          const stop = Math.min(i + len, lastStart + 1);
          for (let j = i + 1; j < stop; j++) head[((data[j] << 10) ^ (data[j + 1] << 5) ^ data[j + 2]) & (HASH_SIZE - 1)] = j;
        }
        i += len;
      } else {
        lit[nsym++] = data[i++];
      }
    } else {
      lit[nsym++] = data[i++];
    }
    if (nsym === BLOCK_SYMS) {
      writeBlock(bw, lit, dst, nsym, i >= n);
      if (i >= n) { nsym = -1; break; }
      nsym = 0;
    }
  }
  if (nsym >= 0) writeBlock(bw, lit, dst, nsym, true);
  bw.align();
  const ad = adler32(data);
  bw.grow(4);
  bw.buf[bw.pos++] = ad >>> 24; bw.buf[bw.pos++] = (ad >>> 16) & 0xff; bw.buf[bw.pos++] = (ad >>> 8) & 0xff; bw.buf[bw.pos++] = ad & 0xff;
  return bw.buf.slice(0, bw.pos);
}
