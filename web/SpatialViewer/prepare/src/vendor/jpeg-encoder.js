// Baseline JPEG encoder for 8-bit greyscale images, pure JS, deterministic (Node == browser).
// Written for browser-tiler (licence: see jpeg-encoder.LICENSE.txt, MIT). Quantisation and
// Huffman tables are the example tables of ITU-T T.81 Annex K, scaled with libjpeg's
// jpeg_quality_scaling rule, so `quality` means what it means for PIL / libjpeg
// (PIL: Image.save(..., format="JPEG", quality=88)).
//
//   encodeJpegGray(pixels: Uint8Array, width, height, quality = 88) -> Uint8Array (JFIF)

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);

// T.81 Table K.1, natural (row-major) order
const STD_LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
];

// T.81 Table K.3 / K.5 (luminance DC / AC)
const DC_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

/** canonical Huffman codes: [code, length] per symbol (T.81 Annex C) */
function buildHuffman(bits, vals) {
  const codes = new Uint16Array(256);
  const lens = new Uint8Array(256);
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) {
      codes[vals[k]] = code;
      lens[vals[k]] = len;
      code++; k++;
    }
    code <<= 1;
  }
  return { codes, lens };
}

const DC_H = buildHuffman(DC_BITS, DC_VALS);
const AC_H = buildHuffman(AC_BITS, AC_VALS);

/** libjpeg jpeg_quality_scaling + jpeg_add_quant_table(force_baseline = TRUE); natural order */
function quantTable(quality) {
  let q = Math.max(1, Math.min(100, Math.round(quality)));
  const scale = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
  const t = new Int32Array(64);
  for (let i = 0; i < 64; i++) {
    let v = Math.floor((STD_LUMA_Q[i] * scale + 50) / 100);
    if (v < 1) v = 1;
    if (v > 255) v = 255;
    t[i] = v;
  }
  return t;
}

// DCT-II basis: C[u*8+x] = c(u)/2 * cos((2x+1) u pi / 16)
const DCT_C = (() => {
  const c = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    const cu = u === 0 ? Math.SQRT1_2 : 1;
    for (let x = 0; x < 8; x++) c[u * 8 + x] = 0.5 * cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
  return c;
})();

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.acc = 0;     // bit accumulator (up to 31 bits used)
    this.n = 0;       // bits in acc
  }
  ensure(extra) {
    if (this.pos + extra > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  bytes(arr) {
    this.ensure(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }
  bits(value, len) {
    // len <= 16
    this.acc = (this.acc << len) | (value & ((1 << len) - 1));
    this.n += len;
    while (this.n >= 8) {
      const b = (this.acc >>> (this.n - 8)) & 0xff;
      this.n -= 8;
      if (this.pos + 2 > this.buf.length) this.ensure(2);
      this.buf[this.pos++] = b;
      if (b === 0xff) this.buf[this.pos++] = 0;
    }
    this.acc &= (1 << this.n) - 1;
  }
  flush() {
    if (this.n > 0) this.bits(0x7f, 8 - this.n);  // pad with 1 bits
  }
}

function markerSegments(w, h, qt) {
  const out = [];
  out.push(0xff, 0xd8);                                          // SOI
  out.push(0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, // APP0 JFIF 1.01, aspect 1:1
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);
  out.push(0xff, 0xdb, 0x00, 0x43, 0x00);                        // DQT, 8-bit, table 0
  for (let k = 0; k < 64; k++) out.push(qt[ZIGZAG[k]]);
  out.push(0xff, 0xc0, 0x00, 0x0b, 0x08, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff,
    0x01, 0x01, 0x11, 0x00);                                     // SOF0, 1 component, 1x1, table 0
  const dhtLen = 2 + 1 + 16 + DC_VALS.length + 1 + 16 + AC_VALS.length;
  out.push(0xff, 0xc4, (dhtLen >> 8) & 0xff, dhtLen & 0xff);
  out.push(0x00, ...DC_BITS, ...DC_VALS);
  out.push(0x10, ...AC_BITS, ...AC_VALS);
  out.push(0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00); // SOS
  return new Uint8Array(out);
}

function category(v) {
  const a = v < 0 ? -v : v;
  return a === 0 ? 0 : 32 - Math.clz32(a);
}

/**
 * Encode `width` x `height` 8-bit grey pixels (row-major) as a baseline JFIF JPEG.
 * Edge blocks are completed by replicating the last row / column, as libjpeg does.
 */
export function encodeJpegGray(pixels, width, height, quality = 88) {
  if (width < 1 || height < 1 || width > 65535 || height > 65535) throw new Error(`bad JPEG size ${width}x${height}`);
  const qt = quantTable(quality);
  // reciprocal-free quantisation: divide by q in float64 and round half away from zero
  const bw = new BitWriter(Math.max(1024, (width * height) >> 2));
  bw.bytes(markerSegments(width, height, qt));

  const blk = new Float64Array(64);
  const tmp = new Float64Array(64);
  const coef = new Int32Array(64);
  const C = DCT_C;
  let prevDC = 0;
  const bxN = Math.ceil(width / 8), byN = Math.ceil(height / 8);
  const dcCodes = DC_H.codes, dcLens = DC_H.lens, acCodes = AC_H.codes, acLens = AC_H.lens;

  for (let by = 0; by < byN; by++) {
    for (let bx = 0; bx < bxN; bx++) {
      // load + level shift
      const x0 = bx * 8, y0 = by * 8;
      const full = x0 + 8 <= width && y0 + 8 <= height;
      for (let y = 0; y < 8; y++) {
        const yy = full ? y0 + y : Math.min(y0 + y, height - 1);
        const ro = yy * width;
        for (let x = 0; x < 8; x++) {
          const xx = full ? x0 + x : Math.min(x0 + x, width - 1);
          blk[y * 8 + x] = pixels[ro + xx] - 128;
        }
      }
      // rows: tmp[y*8+u] = sum_x C[u,x] blk[y,x]
      for (let y = 0; y < 8; y++) {
        const o = y * 8;
        const b0 = blk[o], b1 = blk[o + 1], b2 = blk[o + 2], b3 = blk[o + 3];
        const b4 = blk[o + 4], b5 = blk[o + 5], b6 = blk[o + 6], b7 = blk[o + 7];
        for (let u = 0; u < 8; u++) {
          const c = u * 8;
          tmp[o + u] = C[c] * b0 + C[c + 1] * b1 + C[c + 2] * b2 + C[c + 3] * b3
            + C[c + 4] * b4 + C[c + 5] * b5 + C[c + 6] * b6 + C[c + 7] * b7;
        }
      }
      // columns + quantise: F[v,u] = sum_y C[v,y] tmp[y,u]
      for (let u = 0; u < 8; u++) {
        const t0 = tmp[u], t1 = tmp[8 + u], t2 = tmp[16 + u], t3 = tmp[24 + u];
        const t4 = tmp[32 + u], t5 = tmp[40 + u], t6 = tmp[48 + u], t7 = tmp[56 + u];
        for (let v = 0; v < 8; v++) {
          const c = v * 8;
          const f = C[c] * t0 + C[c + 1] * t1 + C[c + 2] * t2 + C[c + 3] * t3
            + C[c + 4] * t4 + C[c + 5] * t5 + C[c + 6] * t6 + C[c + 7] * t7;
          const i = v * 8 + u;
          const q = f / qt[i];
          coef[i] = q < 0 ? -Math.floor(-q + 0.5) : Math.floor(q + 0.5);
        }
      }
      // DC
      const dc = coef[0];
      let diff = dc - prevDC;
      prevDC = dc;
      let cat = category(diff);
      bw.bits(dcCodes[cat], dcLens[cat]);
      if (cat) bw.bits(diff < 0 ? diff - 1 : diff, cat);
      // AC
      let run = 0;
      for (let k = 1; k < 64; k++) {
        const v = coef[ZIGZAG[k]];
        if (v === 0) { run++; continue; }
        while (run > 15) { bw.bits(acCodes[0xf0], acLens[0xf0]); run -= 16; }
        cat = category(v);
        const sym = (run << 4) | cat;
        bw.bits(acCodes[sym], acLens[sym]);
        bw.bits(v < 0 ? v - 1 : v, cat);
        run = 0;
      }
      if (run > 0) bw.bits(acCodes[0], acLens[0]);   // EOB
    }
  }
  bw.flush();
  bw.ensure(2);
  bw.buf[bw.pos++] = 0xff;
  bw.buf[bw.pos++] = 0xd9;                         // EOI
  return bw.buf.slice(0, bw.pos);
}
