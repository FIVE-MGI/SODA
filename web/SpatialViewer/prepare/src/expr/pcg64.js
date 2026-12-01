// numpy's np.random.default_rng(seed): SeedSequence -> PCG64 (XSL-RR 128/64) -> Generator, as far as
// SODA uses it: Generator.permutation(n) (molecules.py shuffles every gene's molecules with one
// generator, gene after gene). Bit-exact with numpy 2.x (tests/expr/test_numerics.mjs).
//
//   const g = defaultRng(42); const p = g.permutation(n);   // Uint32Array (or Float64Array for n >= 2^32)
//
// 128-bit state kept as eight 16-bit limbs in plain numbers (no BigInt in the hot loop).

const INIT_A = 0x43b0d7e5, MULT_A = 0x931e8875, INIT_B = 0x8b51f9dd, MULT_B = 0x58f38ded;
const MIX_MULT_L = 0xca01f9dd, MIX_MULT_R = 0x4973f715, XSHIFT = 16, POOL = 4;

function hashmix(value, hc) {
  value = (value ^ hc.v) >>> 0;
  hc.v = Math.imul(hc.v, MULT_A) >>> 0;
  value = Math.imul(value, hc.v) >>> 0;
  return (value ^ (value >>> XSHIFT)) >>> 0;
}
function mix(x, y) {
  let r = (Math.imul(MIX_MULT_L, x) - Math.imul(MIX_MULT_R, y)) >>> 0;
  return (r ^ (r >>> XSHIFT)) >>> 0;
}

/** SeedSequence(entropy).generate_state(nWords32) as uint32 words. entropy: a non-negative integer. */
export function seedSequenceState(entropy, nWords32) {
  const words = [];
  let e = BigInt(entropy);
  if (e === 0n) words.push(0);
  while (e > 0n) { words.push(Number(e & 0xffffffffn)); e >>= 32n; }
  const pool = new Array(POOL).fill(0);
  const hc = { v: INIT_A };
  for (let i = 0; i < POOL; i++) pool[i] = hashmix(i < words.length ? words[i] : 0, hc);
  for (let s = 0; s < POOL; s++) for (let d = 0; d < POOL; d++) if (s !== d) pool[d] = mix(pool[d], hashmix(pool[s], hc));
  for (let s = POOL; s < words.length; s++) for (let d = 0; d < POOL; d++) pool[d] = mix(pool[d], hashmix(words[s], hc));
  const out = new Uint32Array(nWords32);
  let hb = INIT_B;
  for (let i = 0; i < nWords32; i++) {
    let v = pool[i % POOL];
    v = (v ^ hb) >>> 0;
    hb = Math.imul(hb, MULT_B) >>> 0;
    v = Math.imul(v, hb) >>> 0;
    out[i] = (v ^ (v >>> XSHIFT)) >>> 0;
  }
  return out;
}

const MULT = [0xF645, 0x9FCC, 0xDF64, 0x4385, 0x5DA4, 0x1FC6, 0xED05, 0x2360];   // 0x2360ED051FC65DA44385DF649FCCF645

function limbsFrom64(hi, lo, out, o) {   // hi/lo: uint32 halves of a uint64 -> 4 limbs
  out[o] = lo & 0xffff; out[o + 1] = lo >>> 16; out[o + 2] = hi & 0xffff; out[o + 3] = hi >>> 16;
}

export class PCG64 {
  /** seed64: Uint32Array(8) = generate_state(4, uint64) viewed as uint32 little-endian words. */
  constructor(words) {
    // seed (128) = val[0] << 64 | val[1];  inc source = val[2] << 64 | val[3]  (PCG_128BIT_CONSTANT(high, low))
    const s = new Array(8), q = new Array(8);
    limbsFrom64(words[1], words[0], s, 4); limbsFrom64(words[3], words[2], s, 0);
    limbsFrom64(words[5], words[4], q, 4); limbsFrom64(words[7], words[6], q, 0);
    // inc = (initseq << 1) | 1
    this.inc = new Array(8);
    let carry = 0;
    for (let i = 0; i < 8; i++) { const v = q[i] * 2 + carry; this.inc[i] = v & 0xffff; carry = v >>> 16; }
    this.inc[0] |= 1;
    this.st = new Array(8).fill(0);
    this.tmp = new Float64Array(8);
    this._step();
    carry = 0;
    for (let i = 0; i < 8; i++) { const v = this.st[i] + s[i] + carry; this.st[i] = v & 0xffff; carry = v >>> 16; }
    this._step();
    this.hasU32 = false; this.u32 = 0;
  }
  _step() {   // state = state * MULT + inc  (mod 2^128)
    const a = this.st, r = this.tmp;
    for (let k = 0; k < 8; k++) {
      let acc = this.inc[k];
      for (let i = 0; i <= k; i++) acc += a[i] * MULT[k - i];
      r[k] = acc;
    }
    let carry = 0;
    for (let k = 0; k < 8; k++) {
      const v = r[k] + carry;
      a[k] = v % 65536;
      carry = Math.floor(v / 65536);
    }
  }
  /** next 64-bit output as [hi32, lo32] (XSL-RR of the new state). */
  next64(out) {
    this._step();
    const a = this.st;
    const xl = ((a[0] | (a[1] << 16)) ^ (a[4] | (a[5] << 16))) >>> 0;
    const xh = ((a[2] | (a[3] << 16)) ^ (a[6] | (a[7] << 16))) >>> 0;
    let rot = a[7] >>> 10;
    let h = xh, l = xl;
    if (rot >= 32) { const t = h; h = l; l = t; rot -= 32; }
    if (rot) { const nh = ((h >>> rot) | (l << (32 - rot))) >>> 0; const nl = ((l >>> rot) | (h << (32 - rot))) >>> 0; h = nh; l = nl; }
    out[0] = h; out[1] = l;
    return out;
  }
  nextUint32() {
    if (this.hasU32) { this.hasU32 = false; return this.u32; }
    const o = this.next64(this._o || (this._o = [0, 0]));
    this.hasU32 = true; this.u32 = o[0];
    return o[1];
  }
}

export class Generator {
  constructor(bitgen) { this.bg = bitgen; this._o = [0, 0]; }
  /** numpy random_interval(max): mask rejection, 32-bit draws while max fits in 32 bits. */
  interval(max) {
    if (max === 0) return 0;
    if (max <= 0xffffffff) {
      let mask = max;
      mask |= mask >>> 1; mask |= mask >>> 2; mask |= mask >>> 4; mask |= mask >>> 8; mask |= mask >>> 16;
      mask >>>= 0;
      let v;
      while ((v = (this.bg.nextUint32() & mask) >>> 0) > max);
      return v;
    }
    // 64-bit path (n > 2^32 molecules of one gene): mask on hi/lo halves
    const mh = Math.floor(max / 4294967296);
    let maskH = mh; maskH |= maskH >>> 1; maskH |= maskH >>> 2; maskH |= maskH >>> 4; maskH |= maskH >>> 8; maskH |= maskH >>> 16; maskH >>>= 0;
    for (;;) {
      const o = this.bg.next64(this._o);
      const v = ((o[0] & maskH) >>> 0) * 4294967296 + o[1];
      if (v <= max) return v;
    }
  }
  /** Generator.permutation(n) == shuffle(arange(n)): Fisher-Yates from the end, first = 1. */
  permutation(n) {
    const a = n < 4294967296 ? new Uint32Array(n) : new Float64Array(n);
    for (let i = 0; i < n; i++) a[i] = i;
    this.shuffleInPlace(a);
    return a;
  }
  shuffleInPlace(a) {
    for (let i = a.length - 1; i >= 1; i--) {
      const j = this.interval(i);
      const t = a[j]; a[j] = a[i]; a[i] = t;
    }
    return a;
  }
}

export function defaultRng(seed) { return new Generator(new PCG64(seedSequenceState(seed, 8))); }
