// Ring arithmetic of reference/soda-main/cellshapes.py, ported for byte-identical results.
//
// A set of rings is (start, xy): start = Float64Array|Int32Array of n + 1 offsets (ring r owns vertices
// start[r] .. start[r+1]-1), xy = Float64Array of 2 * nVertices interleaved x, y (float64, image pixels).
// Every function mirrors the numpy expression it replaces, including the order of float64 operations
// (numpy has no FMA here, and its float64 cumsum / bincount are sequential), so the numbers are the same:
//   cleanRings, signedArea, simplify (Douglas-Peucker, exact), orient, contains, distance,
//   selfIntersecting, keepRings, keepVertices, traceLabels.
// hypot: numpy's np.hypot on this platform (MSVC UCRT) equals sqrt(x*x + y*y) for every value tested
// (8 M pairs, pixel-sized and sub-micron values); V8's Math.hypot does not (it scales), so it is not used.

export const MAX_VERTICES = 64;

export const hypot = (x, y) => Math.sqrt(x * x + y * y);

/** Offsets from per-ring counts. */
export function offsets(cnt) {
  const s = new Float64Array(cnt.length + 1);
  for (let i = 0; i < cnt.length; i++) s[i + 1] = s[i] + cnt[i];
  return s;
}

export function counts(start) {
  const n = start.length - 1, c = new Int32Array(Math.max(0, n));
  for (let r = 0; r < n; r++) c[r] = start[r + 1] - start[r];
  return c;
}

/** _keep_vertices: keep = Uint8Array per vertex. */
export function keepVertices(start, xy, keep) {
  const n = start.length - 1;
  const s = new Float64Array(n + 1);
  let k = 0;
  for (let r = 0; r < n; r++) {
    for (let v = start[r]; v < start[r + 1]; v++) if (keep[v]) k++;
    s[r + 1] = k;
  }
  const out = new Float64Array(2 * k);
  let o = 0;
  const nv = xy.length / 2;
  for (let v = 0; v < nv; v++) if (keep[v]) { out[o++] = xy[2 * v]; out[o++] = xy[2 * v + 1]; }
  return [s, out];
}

/** _keep_rings: keep = Uint8Array per ring. */
export function keepRings(start, xy, keep) {
  const n = start.length - 1;
  let tot = 0, nk = 0;
  for (let r = 0; r < n; r++) if (keep[r]) { tot += start[r + 1] - start[r]; nk++; }
  const out = new Float64Array(2 * tot);
  const st = new Float64Array(nk + 1);
  let o = 0, k = 0;
  for (let r = 0; r < n; r++) {
    if (!keep[r]) continue;
    const a = start[r], b = start[r + 1];
    out.set(xy.subarray(2 * a, 2 * b), 2 * o);
    o += b - a;
    st[++k] = o;
  }
  return [st, out];
}

/** _next(start): numpy fancy assignment, last write wins (matters only with empty rings). */
export function nextIndex(start) {
  const n = start.length - 1, nv = start[n];
  const nxt = new Float64Array(nv);
  for (let i = 0; i < nv; i++) nxt[i] = i + 1;
  for (let r = 0; r < n; r++) {
    const j = start[r + 1] - 1;
    if (j >= 0 && j < nv) nxt[j] = start[r];
    else if (j === -1 && nv) nxt[nv - 1] = start[r];        // numpy index -1
  }
  return nxt;
}

/** clean_rings: drop non-finite vertices and repeats of the vertex before (cyclic, in rings of 2+). */
export function cleanRings(start, xy) {
  const n = start.length - 1, nv = xy.length / 2;
  if (!nv) return [start, xy];
  const keep = new Uint8Array(nv);
  for (let r = 0; r < n; r++) {
    const a = start[r], b = start[r + 1], c = b - a;
    for (let v = a; v < b; v++) {
      const x = xy[2 * v], y = xy[2 * v + 1];
      const p = v === a ? b - 1 : v - 1;
      const fin = Number.isFinite(x) && Number.isFinite(y);
      const same = x === xy[2 * p] && y === xy[2 * p + 1];
      keep[v] = fin && !(same && c > 1) ? 1 : 0;
    }
  }
  return keepVertices(start, xy, keep);
}

/** signed_area: shoelace with the vertices relative to each ring's first, summed through ONE global
 * float64 cumsum (as numpy's _sum does), positive = clockwise on screen. */
export function signedArea(start, xy) {
  const n = start.length - 1, nv = xy.length / 2;
  const out = new Float64Array(n);
  if (!nv) return out;
  const nxt = nextIndex(start);
  // first vertex of each vertex's ring (np.repeat(start[:-1], cnt))
  const c = new Float64Array(nv + 1);
  let acc = 0;
  for (let r = 0; r < n; r++) {
    const a = start[r], b = start[r + 1];
    const fx = xy[2 * a], fy = xy[2 * a + 1];
    for (let v = a; v < b; v++) {
      const m = nxt[v];
      // x, y of v and of nxt[v], each relative to ITS OWN ring's first vertex
      const x = xy[2 * v] - fx, y = xy[2 * v + 1] - fy;
      const mr = ringOfCache(start, m, r);
      const mfx = xy[2 * start[mr]], mfy = xy[2 * start[mr] + 1];
      const xn = xy[2 * m] - mfx, yn = xy[2 * m + 1] - mfy;
      acc += x * yn - xn * y;
      c[v + 1] = acc;
    }
  }
  for (let r = 0; r < n; r++) out[r] = 0.5 * (c[start[r + 1]] - c[start[r]]);
  return out;
}
// ring of vertex m; m is in ring r unless empty rings made _next jump (rare): search then
function ringOfCache(start, m, r) {
  if (m >= start[r] && m < start[r + 1]) return r;
  let lo = 0, hi = start.length - 2;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (start[mid] <= m) lo = mid; else hi = mid - 1; }
  while (lo + 1 < start.length - 1 && start[lo + 1] <= m) lo++;
  return lo;
}

/** _seg_dist for one point. */
export function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L2 = dx * dx + dy * dy;
  let t = ((px - ax) * dx + (py - ay) * dy) / (L2 > 0 ? L2 : 1.0);
  t = t !== t ? t : t < 0 ? 0 : t > 1 ? 1 : t;
  return hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * _simplify_once for one ring (vertices a..b-1) at tolerance tol: marks keep[v - a] for the ring's
 * vertices (the closing copy is left out). Recursive Douglas-Peucker with the farthest point first
 * (the first of equal maxima): the same result as cellshapes._dp's all-at-once rounds.
 */
function simplifyRing(xy, a, b, tol, keep, stack) {
  const c = b - a;                 // chain = c + 1 points: the ring + its first vertex again
  const px = (i) => xy[2 * (a + (i === c ? 0 : i))], py = (i) => xy[2 * (a + (i === c ? 0 : i)) + 1];
  const x0 = px(0), y0 = py(0);
  // the vertex farthest from the first (the first of equal maxima); rings are finite here
  let far = 0, best = -Infinity;
  for (let i = 0; i <= c; i++) {
    const d = hypot(px(i) - x0, py(i) - y0);
    if (d > best) { best = d; far = i; }
  }
  keep.fill(0, 0, c + 1);
  keep[0] = 1; keep[c] = 1; keep[far] = 1;
  let sp = 0;
  stack[sp++] = 0; stack[sp++] = far;
  stack[sp++] = far; stack[sp++] = c;
  while (sp) {
    const j = stack[--sp], i = stack[--sp];
    if (j - i < 2) continue;
    const ax = px(i), ay = py(i), bx = px(j), by = py(j);
    let mx = 0, at = -1;          // d of the kept start point is 0 and is part of the max
    for (let k = i + 1; k < j; k++) {
      const d = segDist(px(k), py(k), ax, ay, bx, by);
      if (d > mx) { mx = d; at = k; }
    }
    if (at >= 0 && mx > tol) {
      keep[at] = 1;
      stack[sp++] = i; stack[sp++] = at;
      stack[sp++] = at; stack[sp++] = j;
    }
  }
}

/**
 * simplify(start, xy, tol, max_vertices): Douglas-Peucker on closed rings; a ring left with more than
 * maxVertices is redone from all its vertices at 1.5 x the tolerance until it fits; one that would keep
 * fewer than 3 vertices keeps them all (if it has <= maxVertices). tol 0 only enforces maxVertices.
 * Returns [start, xy, raised].
 */
export function simplify(start, xy, tol, maxVertices = MAX_VERTICES) {
  const n = start.length - 1, nv = xy.length / 2;
  const keepAll = new Uint8Array(nv).fill(1);
  let maxC = 0;
  for (let r = 0; r < n; r++) maxC = Math.max(maxC, start[r + 1] - start[r]);
  const keep = new Uint8Array(maxC + 1);
  const stack = new Int32Array(4 * (maxC + 2) + 8);
  let raised = 0;
  const t0 = tol > 0 ? +tol : 0.05;
  for (let r = 0; r < n; r++) {
    const a = start[r], b = start[r + 1], c = b - a;
    if (!(tol > 0 ? c > 3 : c > maxVertices)) continue;
    let t = t0, first = true;
    for (;;) {
      simplifyRing(xy, a, b, t, keep, stack);
      let left = 0;
      for (let i = 0; i < c; i++) left += keep[i];
      if (left < 3 && c <= maxVertices) keep.fill(1, 0, c);
      for (let i = 0; i < c; i++) keepAll[a + i] = keep[i];
      const over = left > maxVertices;
      if (first) { if (tol > 0 ? over : true) raised++; first = false; }
      if (!over) break;
      t *= 1.5;
    }
  }
  const [s2, xy2] = keepVertices(start, xy, keepAll);
  return [s2, xy2, raised];
}

/** orient: reverse the rings whose area is negative (returns a new xy). */
export function orient(start, xy, area) {
  let any = false;
  for (let r = 0; r < area.length; r++) if (area[r] < 0) { any = true; break; }
  if (!any) return xy;
  const out = new Float64Array(xy.length);
  const n = start.length - 1;
  for (let r = 0; r < n; r++) {
    const a = start[r], b = start[r + 1];
    if (area[r] < 0) for (let i = a; i < b; i++) { const j = a + b - 1 - i; out[2 * i] = xy[2 * j]; out[2 * i + 1] = xy[2 * j + 1]; }
    else out.set(xy.subarray(2 * a, 2 * b), 2 * a);
  }
  return out;
}

/** contains: is point r inside ring r (even-odd)? rings non-empty. Returns Uint8Array. */
export function contains(start, xy, px, py) {
  const n = start.length - 1;
  const out = new Uint8Array(n);
  for (let r = 0; r < n; r++) {
    const a = start[r], b = start[r + 1];
    const qx = px[r], qy = py[r];
    let k = 0;
    for (let v = a; v < b; v++) {
      const m = v + 1 === b ? a : v + 1;
      const x1 = xy[2 * v], y1 = xy[2 * v + 1], x2 = xy[2 * m], y2 = xy[2 * m + 1];
      const cross = (y1 > qy) !== (y2 > qy);
      if (!cross) continue;
      const xi = x1 + (qy - y1) * (x2 - x1) / (y2 - y1);
      if (qx < xi) k++;
    }
    out[r] = k % 2 === 1 ? 1 : 0;
  }
  return out;
}

/** distance from point r to the outline of ring r (np.minimum.reduceat: NaN propagates). */
export function distance(start, xy, px, py) {
  const n = start.length - 1;
  const out = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    const a = start[r], b = start[r + 1];
    let m = Infinity, first = true;
    for (let v = a; v < b; v++) {
      const w = v + 1 === b ? a : v + 1;
      const d = segDist(px[r], py[r], xy[2 * v], xy[2 * v + 1], xy[2 * w], xy[2 * w + 1]);
      if (first) { m = d; first = false; } else if (m === m && (d !== d || d < m)) m = d;
    }
    out[r] = m;
  }
  return out;
}

/** self_intersecting: two non-neighbouring edges properly intersect (rings of 4+ vertices). */
export function selfIntersecting(start, xy) {
  const n = start.length - 1;
  const out = new Uint8Array(n);
  const side = (ox, oy, ax, ay, bx, by) => (ax - ox) * (by - oy) - (ay - oy) * (bx - ox);
  for (let r = 0; r < n; r++) {
    const s = start[r], k = start[r + 1] - s;
    if (k < 4) continue;
    let hit = false;
    for (let i = 0; i < k - 2 && !hit; i++) {
      const ax = xy[2 * (s + i)], ay = xy[2 * (s + i) + 1];
      const i1 = (i + 1) % k, bx = xy[2 * (s + i1)], by = xy[2 * (s + i1) + 1];
      const jEnd = i > 0 ? k : k - 1;
      for (let j = i + 2; j < jEnd; j++) {
        const cx = xy[2 * (s + j)], cy = xy[2 * (s + j) + 1];
        const j1 = (j + 1) % k, dx = xy[2 * (s + j1)], dy = xy[2 * (s + j1) + 1];
        if (side(ax, ay, bx, by, cx, cy) * side(ax, ay, bx, by, dx, dy) < 0 &&
            side(cx, cy, dx, dy, ax, ay) * side(cx, cy, dx, dy, bx, by) < 0) { hit = true; break; }
      }
    }
    out[r] = hit ? 1 : 0;
  }
  return out;
}

/**
 * trace_labels(lab): the outline of every label > 0 of a 2-D label image (H x W, row-major typed array),
 * exactly along its pixel edges; closed clockwise rings of corner points, one per 4-connected piece;
 * holes are left out and counted. Returns { labels: Float64Array, start, xy, holes }, rings in the
 * reference's order (by the smallest edge number of each cycle).
 */
export function traceLabels(lab, H, W) {
  // edges in the reference's numbering: direction 0 (top, east), 1 (right, south), 2 (bottom, west),
  // 3 (left, north); within a direction in np.nonzero order (row-major)
  const at = (r, c) => (r < 0 || c < 0 || r >= H || c >= W ? 0 : lab[r * W + c]);
  let E = 0;
  const cntD = [0, 0, 0, 0];
  const DR = [-1, 0, 1, 0], DC = [0, 1, 0, -1];
  for (let d = 0; d < 4; d++) {
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const v = lab[r * W + c];
      if (v > 0 && v !== at(r + DR[d], c + DC[d])) cntD[d]++;
    }
    E += cntD[d];
  }
  if (!E) return { labels: new Float64Array(0), start: new Float64Array(1), xy: new Float64Array(0), holes: 0 };
  const le = new Float64Array(E), x0 = new Int32Array(E), y0 = new Int32Array(E), dd = new Uint8Array(E);
  const DX0 = [0, 1, 1, 0], DY0 = [0, 0, 1, 1];
  let e = 0;
  for (let d = 0; d < 4; d++) {
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const v = lab[r * W + c];
      if (v > 0 && v !== at(r + DR[d], c + DC[d])) { le[e] = v; x0[e] = c + DX0[d]; y0[e] = r + DY0[d]; dd[e] = d; e++; }
    }
  }
  // successor: the edge of the same label leaving the end point, turning right, else straight, else left.
  // An edge leaving corner (x, y) in direction d of label L is unique; index them by corner.
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  const key = (L, x, y, d) => ((L * (H + 1) + y) * (W + 1) + x) * 4 + d;
  const map = new Map();
  for (let i = 0; i < E; i++) map.set(key(le[i], x0[i], y0[i], dd[i]), i);
  const nxt = new Int32Array(E).fill(-1);
  for (let i = 0; i < E; i++) {
    const x1 = x0[i] + DX[dd[i]], y1 = y0[i] + DY[dd[i]];
    for (const turn of [1, 0, 3]) {
      const j = map.get(key(le[i], x1, y1, (dd[i] + turn) % 4));
      if (j !== undefined) { nxt[i] = j; break; }
    }
    if (nxt[i] < 0) throw new Error('label image: an outline does not close');
  }
  map.clear();
  // cycles in order of their smallest edge number, each walked from it
  const seen = new Uint8Array(E);
  const ringStart = [0];
  const order = new Int32Array(E);
  let o = 0;
  for (let i = 0; i < E; i++) {
    if (seen[i]) continue;
    let j = i;
    do { seen[j] = 1; order[o++] = j; j = nxt[j]; } while (j !== i);
    ringStart.push(o);
  }
  const nR = ringStart.length - 1;
  // corners only: a vertex stays when its edge direction differs from the previous edge's (cyclic)
  const keepV = new Uint8Array(E);
  const labels0 = new Float64Array(nR);
  const xyAll = new Float64Array(2 * E);
  for (let r = 0; r < nR; r++) {
    const a = ringStart[r], b = ringStart[r + 1];
    labels0[r] = le[order[a]];
    for (let k = a; k < b; k++) {
      const ed = order[k], pe = order[k === a ? b - 1 : k - 1];
      xyAll[2 * k] = x0[ed]; xyAll[2 * k + 1] = y0[ed];
      keepV[k] = dd[ed] !== dd[pe] ? 1 : 0;
    }
  }
  const [start, xy2] = keepVertices(Float64Array.from(ringStart), xyAll, keepV);
  const area = signedArea(start, xy2);
  const outer = new Uint8Array(nR);
  let holes = 0;
  for (let r = 0; r < nR; r++) { outer[r] = area[r] > 0 ? 1 : 0; if (!outer[r]) holes++; }
  const [s3, xy3] = keepRings(start, xy2, outer);
  const labels = new Float64Array(nR - holes);
  for (let r = 0, k = 0; r < nR; r++) if (outer[r]) labels[k++] = labels0[r];
  return { labels, start: s3, xy: xy3, holes };
}
