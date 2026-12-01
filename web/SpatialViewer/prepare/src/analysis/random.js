// Seeded random numbers for the analysis step.
//
// mulberry32 / gauss: the generators SODA's viewer uses (reference/soda-main-viewer/lasso_worker.js,
// leiden.js; SODA is AGPL-3.0 like this project). They drive the umap-js fit and Leiden.
//
// numpyChoiceSorted: numpy's `np.sort(np.random.default_rng(seed).choice(n, size, replace=False))`
// bit for bit (SeedSequence -> PCG64 -> Generator.choice without replacement), so the protein
// layers' fit sample (sectionumap.sample_rows) is the same set of rows as SODA's.

export function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(rand) { // Box-Muller, as lasso_worker.js
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

// ---- numpy SeedSequence (numpy/random/bit_generator.pyx) ----------------------------------------
const INIT_A = 0x43b0d7e5, MULT_A = 0x931e8875, INIT_B = 0x8b51f9dd, MULT_B = 0x58f38ded;
const MIX_MULT_L = 0xca01f9dd, MIX_MULT_R = 0x4973f715, XSHIFT = 16, POOL_SIZE = 4;

function entropyWords(seed) {
  // _coerce_to_uint32_array of a non-negative int: little-endian 32-bit words
  let v = BigInt(seed);
  if (v < 0n) throw new Error("seed must be non-negative");
  const out = [];
  if (v === 0n) return [0];
  while (v > 0n) { out.push(Number(v & 0xffffffffn)); v >>= 32n; }
  return out;
}

export function seedSequenceState(seed, nWords32) {
  const entropy = entropyWords(seed);
  const pool = new Uint32Array(POOL_SIZE);
  let hc = INIT_A;
  const hashmix = (value) => {
    value = (value ^ hc) >>> 0;
    hc = Math.imul(hc, MULT_A) >>> 0;
    value = Math.imul(value, hc) >>> 0;
    value = (value ^ (value >>> XSHIFT)) >>> 0;
    return value;
  };
  const mix = (x, y) => {
    let r = (Math.imul(MIX_MULT_L, x) - Math.imul(MIX_MULT_R, y)) >>> 0;
    r = (r ^ (r >>> XSHIFT)) >>> 0;
    return r;
  };
  for (let i = 0; i < POOL_SIZE; i++) pool[i] = hashmix(i < entropy.length ? entropy[i] : 0);
  for (let s = 0; s < POOL_SIZE; s++)
    for (let d = 0; d < POOL_SIZE; d++) if (s !== d) pool[d] = mix(pool[d], hashmix(pool[s]));
  for (let s = POOL_SIZE; s < entropy.length; s++)
    for (let d = 0; d < POOL_SIZE; d++) pool[d] = mix(pool[d], hashmix(entropy[s]));
  // generate_state
  const out = new Uint32Array(nWords32);
  let hb = INIT_B;
  for (let i = 0; i < nWords32; i++) {
    let v = pool[i % POOL_SIZE];
    v = (v ^ hb) >>> 0;
    hb = Math.imul(hb, MULT_B) >>> 0;
    v = Math.imul(v, hb) >>> 0;
    v = (v ^ (v >>> XSHIFT)) >>> 0;
    out[i] = v;
  }
  return out;
}

// ---- PCG64 (XSL-RR 128/64, numpy/random/src/pcg64) ---------------------------------------------
const M128 = (1n << 128n) - 1n, M64 = (1n << 64n) - 1n;
const PCG_MULT = (0x2360ed051fc65da4n << 64n) | 0x4385df649fccf645n;

export class PCG64 {
  constructor(seed) {
    const w = seedSequenceState(seed, 8);
    const u64 = (i) => (BigInt(w[2 * i + 1]) << 32n) | BigInt(w[2 * i]);
    const initstate = (u64(0) << 64n) | u64(1), initseq = (u64(2) << 64n) | u64(3);
    this.inc = ((initseq << 1n) | 1n) & M128;
    this.state = 0n;
    this._step();
    this.state = (this.state + initstate) & M128;
    this._step();
    this.hasU32 = false; this.u32 = 0;
  }
  _step() { this.state = (this.state * PCG_MULT + this.inc) & M128; }
  nextU64() {
    this._step();
    const s = this.state, hi = s >> 64n, lo = s & M64, rot = Number(hi >> 58n);
    const x = (hi ^ lo) & M64;
    return rot === 0 ? x : ((x >> BigInt(rot)) | (x << BigInt(64 - rot))) & M64;
  }
  nextU32() {
    if (this.hasU32) { this.hasU32 = false; return this.u32; }
    const n = this.nextU64();
    this.hasU32 = true; this.u32 = Number(n >> 32n);
    return Number(n & 0xffffffffn);
  }
  // random_bounded_uint64(off 0, rng, mask 0, use_masked 0): Lemire's method, [0, rng]
  bounded(rng) {
    if (rng === 0) return 0;
    if (rng <= 0xffffffff) {
      if (rng === 0xffffffff) return this.nextU32();
      const excl = rng + 1;
      let m = BigInt(this.nextU32()) * BigInt(excl);
      let left = Number(m & 0xffffffffn);
      if (left < excl) {
        const threshold = (0xffffffff - rng) % excl;
        while (left < threshold) { m = BigInt(this.nextU32()) * BigInt(excl); left = Number(m & 0xffffffffn); }
      }
      return Number(m >> 32n);
    }
    const excl = BigInt(rng) + 1n;
    let m = this.nextU64() * excl, left = m & M64;
    if (left < excl) {
      const threshold = (M64 - BigInt(rng)) % excl;
      while (left < threshold) { m = this.nextU64() * excl; left = m & M64; }
    }
    return Number(m >> 64n);
  }
}

// np.sort(np.random.default_rng(seed).choice(n, size=size, replace=False)) as a Uint32Array.
// Generator.choice: above 10000 with size > n // 50 a tail shuffle of arange(n), else Floyd's
// algorithm; then a shuffle of the result (which the sort undoes, so it is skipped).
export function numpyChoiceSorted(seed, n, size) {
  if (size > n) throw new Error("size > population");
  const g = new PCG64(seed);
  let out;
  if (n > 10000 && size > Math.floor(n / 50)) {
    const idx = new Float64Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;
    const first = Math.max(n - size, 1);
    for (let i = n - 1; i >= first; i--) {
      const j = g.bounded(i);
      const t = idx[j]; idx[j] = idx[i]; idx[i] = t;
    }
    out = Uint32Array.from(idx.subarray(n - size));
  } else {
    // Floyd's algorithm with numpy's hash set (only the chosen set matters here)
    const chosen = new Set();
    out = new Uint32Array(size);
    let k = 0;
    for (let j = n - size; j < n; j++) {
      const v = g.bounded(j);
      if (chosen.has(v)) { chosen.add(j); out[k++] = j; } else { chosen.add(v); out[k++] = v; }
    }
  }
  return out.sort();
}
