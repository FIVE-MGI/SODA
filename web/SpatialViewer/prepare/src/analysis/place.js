// Placing rows that were not in a UMAP's fit sample: SODA's viewer code (reference/soda-main-viewer/
// lasso_worker.js @ 6390b77, AGPL-3.0 like this project; rpTree, nearestInSample, placeWeights), unchanged
// except for the exports. The section pipeline uses it for protein layers above 200,000 rows (see
// sectionumap.js), as the closest feasible stand-in for umap-learn's transform.

// A small random-projection forest over the sample (the same kind of split as umap-js's trees), then for
// each other bin a best-first walk of the sample's own neighbour graph from the leaves it lands in
// (pynndescent's query, epsilon 0.1): its k nearest sample bins in PCA space. Seeded on its own stream.
function rpTree(Y, n, D, leafSize, rand) {
  const hyper = [], offs = [], kids = [], leaves = [];
  const build = (idx) => {
    if (idx.length <= leafSize) { leaves.push(idx); return -leaves.length; }      // leaf l -> -(l + 1)
    const m = idx.length;
    let li = Math.floor(rand() * m), ri = Math.floor(rand() * m);
    if (li === ri) ri = (ri + 1) % m;
    const lo = idx[li] * D, ro = idx[ri] * D, hv = new Float64Array(D);
    let off = 0;
    for (let i = 0; i < D; i++) { hv[i] = Y[lo + i] - Y[ro + i]; off -= (hv[i] * (Y[lo + i] + Y[ro + i])) / 2; }
    const L = [], R = [];
    for (let i = 0; i < m; i++) {
      let mg = off; const o = idx[i] * D;
      for (let d = 0; d < D; d++) mg += hv[d] * Y[o + d];
      if (mg > 0 || (mg === 0 && rand() < 0.5)) L.push(idx[i]); else R.push(idx[i]);
    }
    if (!L.length || !R.length) { leaves.push(idx); return -leaves.length; }      // no split: one leaf
    const me = hyper.length;
    hyper.push(hv); offs.push(off); kids.push([0, 0]);
    kids[me][0] = build(Uint32Array.from(L)); kids[me][1] = build(Uint32Array.from(R));
    return me;
  };
  const all = new Uint32Array(n); for (let i = 0; i < n; i++) all[i] = i;
  const root = build(all);
  return (Q, qo) => {
    let node = root;
    while (node >= 0) {
      let mg = offs[node]; const hv = hyper[node];
      for (let d = 0; d < D; d++) mg += hv[d] * Q[qo + d];
      node = kids[node][mg >= 0 ? 0 : 1];
    }
    return leaves[-node - 1];
  };
}

// k nearest of each query row of Q (nQ x D) among the rows of Y (nS x D); graph: Y's own neighbour
// lists (gk per row). Returns squared distances, ascending per row.
export function nearestInSample(Y, nS, Q, nQ, D, graph, gk, k, rand) {
  const trees = []; for (let t = 0; t < 4; t++) trees.push(rpTree(Y, nS, D, 30, rand));
  const outI = new Float64Array(nQ * k), outD = new Float64Array(nQ * k);   // -1: fewer than k found (never in practice)
  const stamp = new Uint32Array(nS);
  const bi = new Float64Array(k), bd = new Float64Array(k);     // the best k: a max-heap
  let ci = new Uint32Array(1024), cd = new Float64Array(1024), nc = 0;  // candidates to expand: a min-heap
  const d2 = (qo, p) => { const o = p * D; let r = 0; for (let i = 0; i < D; i++) { const x = Q[qo + i] - Y[o + i]; r += x * x; } return r; };
  const bestPush = (d, p) => {                                  // replace the root, sift down
    if (d >= bd[0]) return false;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let s = i, sd = d;
      if (l < k && bd[l] > sd) { s = l; sd = bd[l]; }
      if (r < k && bd[r] > sd) { s = r; }
      if (s === i) break;
      bd[i] = bd[s]; bi[i] = bi[s]; i = s;
    }
    bd[i] = d; bi[i] = p;
    return true;
  };
  const candPush = (d, p) => {
    if (nc === ci.length) { const a = new Uint32Array(2 * nc), b = new Float64Array(2 * nc); a.set(ci); b.set(cd); ci = a; cd = b; }
    let i = nc++;
    while (i > 0) { const up = (i - 1) >> 1; if (cd[up] <= d) break; cd[i] = cd[up]; ci[i] = ci[up]; i = up; }
    cd[i] = d; ci[i] = p;
  };
  const candPop = () => {
    const top = ci[0], last = --nc, ld = cd[last], lp = ci[last];
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      if (l >= nc) break;
      const c = r < nc && cd[r] < cd[l] ? r : l;
      if (cd[c] >= ld) break;
      cd[i] = cd[c]; ci[i] = ci[c]; i = c;
    }
    cd[i] = ld; ci[i] = lp;
    return top;
  };
  const eps2 = 1.1 * 1.1;
  for (let q = 0, s = 1; q < nQ; q++, s++) {
    const qo = q * D;
    bd.fill(Infinity); bi.fill(-1); nc = 0;
    for (const tree of trees) {
      for (const p of tree(Q, qo)) {
        if (stamp[p] === s) continue;
        stamp[p] = s;
        const d = d2(qo, p);
        bestPush(d, p); candPush(d, p);
      }
    }
    while (nc) {
      const dTop = cd[0];
      if (dTop > bd[0] * eps2) break;
      const p = candPop(), o = p * gk;
      for (let j = 0; j < gk; j++) {
        const u = graph[o + j];
        if (u < 0 || stamp[u] === s) continue;
        stamp[u] = s;
        const d = d2(qo, u);
        if (bestPush(d, u)) candPush(d, u);
      }
    }
    // ascending
    const ord = Array.from({ length: k }, (_, j) => j).sort((a, b) => bd[a] - bd[b] || bi[a] - bi[b]);
    for (let j = 0; j < k; j++) { outI[q * k + j] = bi[ord[j]]; outD[q * k + j] = bd[ord[j]]; }
  }
  return { idx: outI, d2: outD };
}

// weights of a placed bin's k sample neighbours, as umap-js's transform starts them: exp(-d / sigma)
// with sigma found as for the fuzzy graph (rho 0: transform's local connectivity), normalised to sum 1
export function placeWeights(nb, nQ, k) {
  const w = new Float64Array(nQ * k), target = Math.log(k) / Math.log(2);
  for (let q = 0; q < nQ; q++) {
    const o = q * k, dist = (j) => Math.sqrt(nb.d2[o + j]);
    let lo = 0, hi = Infinity, mid = 1;
    for (let it = 0; it < 64; it++) {
      let ps = 0; for (let j = 1; j < k; j++) { const d = dist(j); ps += d > 0 ? Math.exp(-(d / mid)) : 1; }
      if (Math.abs(ps - target) < 1e-5) break;
      if (ps > target) { hi = mid; mid = (lo + hi) / 2; } else { lo = mid; if (hi === Infinity) mid *= 2; else mid = (lo + hi) / 2; }
    }
    let tot = 0;
    for (let j = 0; j < k; j++) { const d = dist(j), v = d <= 0 ? 1 : Math.exp(-(d / mid)); w[o + j] = v; tot += v; }
    for (let j = 0; j < k; j++) w[o + j] = tot > 0 ? w[o + j] / tot : 1 / k;
  }
  return w;
}

