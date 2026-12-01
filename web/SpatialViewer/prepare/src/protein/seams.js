// Tile seams in a stitched multiplex image: reference/soda-main/seams.py (find_grid), ported line by line.
// The profiles are the column / row means of every channel at full resolution (accumulate.js), exact in
// float64 (integer sums / counts), so the result is identical to SODA's.

import { rint, pyRound } from './num.js';
import { pyFloat } from '../expr/pyjson.js';

export const JUMP_PCT = 99.7, MIN_JUMPS = 30, MIN_PX = 128, MAX_PX = 4000, REPEATS = 8, COVERAGE = 0.5;
export const CHANNELS = 2, PHASE_TOL = 3, SEPARATION = 8;

/** Positions p of the largest jumps (the step lies between p - 1 and p), at most one per SEPARATION px. */
export function jumps(prof) {
  const L = prof.length - 1;
  if (L <= 0) return new Float64Array(0);
  const g = new Float64Array(L);
  for (let i = 0; i < L; i++) g[i] = Math.abs(prof[i + 1] - prof[i]);
  const n = Math.min(L, Math.max(Math.trunc(L * (100 - JUMP_PCT) / 100), MIN_JUMPS));
  // argsort(-g, kind="stable")
  const idx = new Int32Array(L);
  for (let i = 0; i < L; i++) idx[i] = i;
  const ord = Array.from(idx).sort((a, b) => (g[b] - g[a]) || (a - b));
  const nc = Math.min(L, 20 * n);
  const taken = new Uint8Array(L + 2 * SEPARATION);
  const out = [];
  for (let q = 0; q < nc; q++) {
    const i = ord[q];
    let any = false;
    const end = Math.min(i + 2 * SEPARATION + 1, taken.length);
    for (let t = i; t < end; t++) if (taken[t]) { any = true; break; }
    if (!any) {
      out.push(i);
      taken[i + SEPARATION] = 1;
      if (out.length === n) break;
    }
  }
  out.sort((a, b) => a - b);
  return Float64Array.from(out, (v) => v + 1);
}

const mod = (a, m) => ((a % m) + m) % m;

/** Offset of the lattice the positions fall on most (+-PHASE_TOL), and that share. */
export function phase(pos, sp) {
  const h = new Float64Array(sp);
  for (const p of pos) h[mod(p, sp)] += 1;
  const w = new Float64Array(sp);
  for (let i = 0; i < sp; i++) {
    let s = 0;
    for (let k = -PHASE_TOL; k <= PHASE_TOL; k++) s += h[mod(i - k, sp)];
    w[i] = s;
  }
  let ph0 = 0;
  for (let i = 1; i < sp; i++) if (w[i] > w[ph0]) ph0 = i;
  let ph = mod(ph0 - PHASE_TOL, sp), best = h[ph];
  for (let k = -PHASE_TOL + 1; k <= PHASE_TOL; k++) {
    const j = mod(ph0 + k, sp);
    if (h[j] > best) { best = h[j]; ph = j; }
  }
  return [ph, w[ph0] / Math.max(pos.length, 1)];
}

function coverage(pos, sp, ph, n) {
  let hit = 0, tot = 0;
  for (let l = ph; l < n; l += sp) {
    if (!(l > 0 && l < n)) continue;
    tot++;
    let d = Infinity;
    for (const p of pos) { const x = Math.abs(p - l); if (x < d) d = x; }
    if (d <= PHASE_TOL) hit++;
  }
  return tot ? hit / tot : 0.0;
}

/** seams.steps: sharp steps in one profile, or null. */
export function steps(prof) {
  const n = prof.length;
  if (n < 4 * MIN_PX) return null;
  const pos = jumps(prof);
  const lim = Math.min(MAX_PX, Math.floor(n / 2));
  const dif = [];
  for (let i = 0; i < pos.length; i++) {
    for (let j = i + 1; j < pos.length; j++) {
      const d = Math.abs(pos[i] - pos[j]);
      if (d >= MIN_PX && d <= lim) dif.push(d);
    }
  }
  if (!dif.length) return null;
  const cnt = new Map();
  for (const d of dif) { const v = rint(d / 4) * 4; cnt.set(v, (cnt.get(v) || 0) + 1); }
  const vals = [...cnt.keys()].sort((a, b) => a - b);
  // argsort(-cnt, stable) over the ascending unique values
  const ord = vals.map((v, i) => i).sort((a, b) => (cnt.get(vals[b]) - cnt.get(vals[a])) || (a - b));
  let best = null;
  for (const oi of ord.slice(0, 6)) {
    const sp0 = vals[oi];
    for (let sp = Math.max(MIN_PX, sp0 - 4); sp < sp0 + 5; sp++) {
      const [ph, share] = phase(pos, sp);
      if (best === null || share > best[2] + 1e-9 || (Math.abs(share - best[2]) <= 1e-9 && sp < best[0])) best = [sp, ph, share];
    }
  }
  const [sp, ph] = best;
  let reps = 0;
  for (const d of dif) if (Math.abs(d - sp) <= 2) reps++;
  return { spacingPx: sp, phasePx: ph, repeats: reps, coverage: pyRound(coverage(pos, sp, ph, n), 3), jumps: pos.length };
}

function same(a, b) {
  if (Math.abs(a.spacingPx - b.spacingPx) > 0.01 * a.spacingPx + 1) return false;
  const d = Math.abs(a.phasePx - b.phasePx) % a.spacingPx;
  return Math.min(d, a.spacingPx - d) <= PHASE_TOL;
}

function median(v) {
  const s = [...v].sort((a, b) => a - b), n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/**
 * seams.find_grid(profiles, names, px_um). profiles[k] = [colMean, rowMean, colTop, colBottom, rowLeft, rowRight]
 * (Float64Array each). Returns the qc.json "seams" object (key order as SODA's).
 */
export function findGrid(profiles, names, pxUm) {
  const out = {
    rule: `per channel, the sharpest jumps between neighbouring pixel columns / rows and the most common distance ` +
      `between them; a channel shows steps when that distance repeats >= ${REPEATS} times and the lattice is hit at ` +
      `>= ${Math.round(COVERAGE * 100)}% of its positions; flagged when >= ${CHANNELS} channels agree on the spacing (1%) ` +
      `and offset (${PHASE_TOL} px)`,
  };
  for (const [axis, k, halves] of [['columns', 0, [2, 3]], ['rows', 1, [4, 5]]]) {
    const hits = [];
    names.forEach((nm, i) => {
      const st = steps(profiles[i][k]);
      if (st && st.repeats >= REPEATS && st.coverage >= COVERAGE) hits.push([nm, st, profiles[i]]);
    });
    let best = [];
    for (const [, st] of hits) {
      const grp = hits.filter((h) => same(st, h[1]));
      if (grp.length > best.length) best = grp;
    }
    const res = { channelsChecked: names.length, channelsWithSteps: hits.length };
    const ok = best.length >= CHANNELS;
    if (best.length) {
      const sp = Math.trunc(median(best.map((h) => h[1].spacingPx)));
      const ph = Math.trunc(median(best.map((h) => h[1].phasePx)));
      let agree = 0;
      for (const [, , pr] of best) {
        const hs = halves.map((i) => phase(jumps(pr[i]), sp)[0]);
        agree += hs.every((h) => Math.min(Math.abs(h - ph) % sp, sp - Math.abs(h - ph) % sp) <= PHASE_TOL) ? 1 : 0;
      }
      Object.assign(res, {
        spacingPx: sp, spacingUm: rint(sp * pxUm), phasePx: ph, channels: best.map((h) => h[0]),
        repeats: Math.trunc(median(best.map((h) => h[1].repeats))),
        coverage: pyFloat(pyRound(median(best.map((h) => h[1].coverage)), 2)),
        halvesAgree: agree,
      });
      res.consistent = agree >= Math.max(CHANNELS, Math.floor(best.length / 2) + 1);
    }
    res.flagged = ok;
    out[axis] = res;
  }
  out.flagged = !!(out.columns.flagged || out.rows.flagged);
  const both = out.columns.flagged && out.rows.flagged;
  const consistent = both && out.columns.consistent && out.rows.consistent;
  out.grid = consistent ? { x0: out.columns.phasePx, y0: out.rows.phasePx, w: out.columns.spacingPx, h: out.rows.spacingPx } : null;
  if (out.flagged && !consistent) {
    out.gridProblem = !both ? 'steps along one axis only'
      : 'the two halves of the slide put the tile edges in different places (several pieces or a rescan?)';
  }
  return out;
}
