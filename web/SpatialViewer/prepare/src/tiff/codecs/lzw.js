// TIFF LZW (MSB-first codes, 9..12 bits, "early change"), resumable.
// One decoder object can be fed input piece by piece and asked for output a bit at a time,
// so a single 1 GB strip can be decoded band by band without holding it all.

const CLEAR = 256, EOI = 257;

export class LzwDecoder {
  constructor() {
    this.prefix = new Uint16Array(4096);
    this.suffix = new Uint8Array(4096);
    this.first = new Uint8Array(4096);
    this.len = new Uint16Array(4096);
    for (let i = 0; i < 256; i++) { this.suffix[i] = i; this.first[i] = i; this.len[i] = 1; }
    this.pend = new Uint8Array(4096);
    // where each entry's string already sits in the current output buffer (copy instead of chain walk)
    this.epos = new Int32Array(4096); this.egen = new Int32Array(4096); this.gen = 0;
    this.restart(0);
    this.onClear = null;      // (state) => void : called at every clear code (cheap checkpoints)
  }

  /** Forget everything; next input byte is at absolute offset `abs` (and starts a code). */
  restart(abs = 0, total = 0) {
    this.next = 258; this.width = 9; this.old = -1;
    this.bitbuf = 0; this.bitcnt = 0;
    this.in = null; this.inPos = 0; this.inEnd = 0; this.inBase = abs;
    this.pendPos = 0; this.pendEnd = 0;
    this.total = total;       // decoded bytes produced so far (incl. pending)
    this.done = false;
  }

  /** Give the next piece of compressed input (must directly follow the previous piece). */
  feed(bytes) {
    if (this.in) this.inBase += this.inEnd;
    this.in = bytes; this.inPos = 0; this.inEnd = bytes.length;
  }

  get needsInput() { return !this.done && this.pendPos >= this.pendEnd && (this.in === null || this.inPos >= this.inEnd); }

  /**
   * Decode into out[pos..limit). Returns the new pos. Stops when out is full, input runs out
   * (needsInput) or end of data (done).
   */
  decode(out, pos, limit) {
    // drain pending string first
    if (this.pendPos < this.pendEnd) {
      const n = Math.min(this.pendEnd - this.pendPos, limit - pos);
      out.set(this.pend.subarray(this.pendPos, this.pendPos + n), pos);
      pos += n; this.pendPos += n;
      if (this.pendPos < this.pendEnd) return pos;
    }
    if (this.done) return pos;
    const prefix = this.prefix, suffix = this.suffix, first = this.first, len = this.len;
    const inp = this.in;
    let inPos = this.inPos;
    const inEnd = this.inEnd;
    let bitbuf = this.bitbuf, bitcnt = this.bitcnt;
    let next = this.next, width = this.width, old = this.old;
    let total = this.total;
    const epos = this.epos, egen = this.egen, gen = ++this.gen;
    let oldPos = -1;
    while (pos < limit) {
      if (bitcnt < width) {
        if (inPos + 1 < inEnd) {
          bitbuf = (bitbuf << 16) | (inp[inPos] << 8) | inp[inPos + 1];
          inPos += 2; bitcnt += 16;
        } else {
          while (bitcnt < width) {
            if (inPos >= inEnd) { this.total = total; this._save(inPos, bitbuf, bitcnt, next, width, old); return pos; }
            bitbuf = (bitbuf << 8) | inp[inPos++];
            bitcnt += 8;
          }
        }
      }
      bitcnt -= width;
      const code = (bitbuf >>> bitcnt) & ((1 << width) - 1);
      if (code === EOI) { this.done = true; break; }
      if (code === CLEAR) {
        next = 258; width = 9; old = -1; oldPos = -1;
        if (this.onClear) {
          // a code boundary: the decoder state is just the bit position and the output count
          this.onClear({ byte: this.inBase + inPos, bitbuf: bitbuf & ((1 << bitcnt) - 1), bitcnt, total });
        }
        continue;
      }
      let c, L;
      if (old === -1) {
        if (code > 255) { this.done = true; break; }   // corrupt: stop (rest is zero-filled)
        c = code; L = 1;
      } else if (code < next) {
        c = code; L = len[code];
        if (next < 4096) {
          prefix[next] = old; suffix[next] = first[code]; first[next] = first[old]; len[next] = len[old] + 1;
          if (oldPos >= 0) { epos[next] = oldPos; egen[next] = gen; } else egen[next] = 0;
          next++;
        }
      } else if (code === next && next < 4096) {
        prefix[next] = old; suffix[next] = first[old]; first[next] = first[old]; len[next] = len[old] + 1;
        if (oldPos >= 0) { epos[next] = oldPos; egen[next] = gen; } else egen[next] = 0;
        c = next; L = len[next];
        next++;
      } else { this.done = true; break; }
      if (next >= 2047) width = 12; else if (next >= 1023) width = 11; else if (next >= 511) width = 10;
      old = code;
      total += L;
      if (pos + L <= limit) {
        if (c < 256) out[pos] = c;
        else if (egen[c] === gen) {
          // forward byte copy (may overlap by design for the KwKwK case)
          for (let i = 0, s = epos[c]; i < L; i++) out[pos + i] = out[s + i];
        } else {
          let p = pos + L - 1;
          while (c > 255) { out[p--] = suffix[c]; c = prefix[c]; }
          out[p] = c;
        }
        oldPos = pos;
        pos += L;
      } else {
        const pend = this.pend;
        let p = L - 1;
        while (c > 255) { pend[p--] = suffix[c]; c = prefix[c]; }
        pend[p] = c;
        const n = limit - pos;
        out.set(pend.subarray(0, n), pos);
        pos += n;
        this.pendPos = n; this.pendEnd = L;
        break;
      }
    }
    this.total = total;
    this._save(inPos, bitbuf, bitcnt, next, width, old);
    return pos;
  }

  _save(inPos, bitbuf, bitcnt, next, width, old) {
    this.inPos = inPos; this.bitbuf = bitbuf; this.bitcnt = bitcnt;
    this.next = next; this.width = width; this.old = old;
  }
}

/** Decode a whole chunk. Output is exactly `size` bytes (zero-filled if the data are short). */
export function lzwDecode(bytes, size) {
  const out = new Uint8Array(size);
  if (bytes.length >= 2 && bytes[0] === 0 && bytes[1] === 1) {
    throw new Error('This TIFF uses old-style (pre-1992) LZW compression, which browser mode cannot read.');
  }
  const d = new LzwDecoder();
  d.feed(bytes);
  let pos = 0;
  while (pos < size) {
    const p = d.decode(out, pos, size);
    if (p === pos && (d.done || d.needsInput)) break;
    pos = p;
    if (d.done || d.needsInput) { if (d.pendPos >= d.pendEnd) break; }
  }
  return out;
}
