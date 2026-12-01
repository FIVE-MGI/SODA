// SpatialData stores (.zarr, zarr v2 or v3) as SODA input: stdformats.plan_spatialdata (reference/soda-main/
// stdformats.py, AGPL-3.0 like this project). Tables -> expression layers on their shapes region (circles or
// polygon centroids), the largest image in the coordinate system (OME-Zarr, through ngff.js), points ->
// molecules. Every element is placed with its NGFF transformation (ngff.js toAffine).
//
//   const P = await planSpatialdata({ tree, src, opts, log, scratch, budgetBytes })
//   const f = await P.finish({ pixelSizeUm, width, height })  -> { layers, userSpecs, molecules, moleculesMeta, outlines }
//
// opts: table, region, coordinateSystem, imageElement, points, matrix, z, noTranscripts, noUserClusters,
//       coordsUm, backgroundUm, pixelSize.
//
// Cell outlines (stdformats._outline_sets -> cellshapes.attach): a cells layer gets its region's polygons and
// every other polygon shapes element that shares most ids ("nucle..." = nucleus outlines) through src/expr/shapes
// (docs/contracts/shapes.md); f.shapesHook goes into exportExpr's hooks.shapes. opts.noOutlines skips them.

import { openParquet } from '../../input/parquet.js';
import { parquetCompressors } from '../../input/codecs.js';
import { parquetHeader } from '../../vendor/hyparquet/column.js';
import { decompressPage } from '../../vendor/hyparquet/datapage.js';
import { readPlain } from '../../vendor/hyparquet/plain.js';
import { MoleculeWriter } from '../../expr/molecules.js';
import { pyFloat } from '../../expr/pyjson.js';
import { pairwiseSum64 as pairwise } from '../../analysis/numeric.js';
import { ShapeSet, attachShapes, makeShapesHook } from '../../expr/shapes/index.js';
import { openAnnFile, pyStr } from './annstore.js';
import { readAttrs, zarrVersion, joinPath, elementTransforms, applyAffine, scaleOf, det2x2, inv3, matmul3,
  openNgffImage, StdFormatError } from './ngff.js';
import { fail, Plan, VISIUM_SPOT_UM, QV_MIN, MAX_TABLES, readCounts, obsClusterings, userTables, userSpec, writeLayer,
  medianSpacing, densityBackground, isControl, logName, pyStrip, mean64, std64, median64, fmtG } from './common.js';

export const ELEMENT_KINDS = ['images', 'labels', 'shapes', 'points', 'tables'];
const lowerCmp = (a, b) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; };
const dec = new TextDecoder();

/** stdformats.sd_elements: { kind: Map(name -> folder) } */
export async function sdElements(tree, root) {
  const out = Object.fromEntries(ELEMENT_KINDS.map((k) => [k, new Map()]));
  for (const k of ELEMENT_KINDS) {
    const d = joinPath(root, k);
    for (const e of [...tree.children(d).dirs].sort(lowerCmp)) if (!e.startsWith('.')) out[k].set(e, joinPath(d, e));
  }
  const t = joinPath(root, 'table');
  if (tree.children(t).dirs.length && !out.tables.size) {
    if ((await readAttrs(tree, t))['encoding-type'] === 'anndata' || tree.children(joinPath(t, 'obs')).dirs.length || tree.children(joinPath(t, 'obs')).files.length) out.tables.set('table', t);
    else for (const e of [...tree.children(t).dirs].sort()) {
      const o = joinPath(joinPath(t, e), 'obs');
      if (tree.children(o).dirs.length || tree.children(o).files.length) out.tables.set(e, joinPath(t, e));
    }
  }
  return out;
}

export async function isSpatialdata(tree, root) {
  if (zarrVersion(tree, root) === null) return false;
  const a = await readAttrs(tree, root);
  if ('spatialdata_attrs' in a) return true;
  if ('multiscales' in a || a['encoding-type'] === 'anndata') return false;
  return [...ELEMENT_KINDS, 'table'].some((k) => zarrVersion(tree, joinPath(root, k)) !== null);
}

/** stdformats.table_attrs */
async function tableAttrs(ad) {
  let a = (await ad.dict('uns/spatialdata_attrs')) || {};
  if (!a.region || (Array.isArray(a.region) && !a.region.length)) {
    const top = await ad.attrs('');
    a = { region: top.region, region_key: top.region_key, instance_key: top.instance_key };
  }
  let reg = a.region;
  if (typeof reg === 'string') reg = [reg];
  else if (reg && reg.array) reg = Array.from(reg.array, String);
  return { region: (reg || []).map(String), regionKey: a.region_key ?? null, instanceKey: a.instance_key ?? null };
}

/** stdformats._norm_id */
export function normId(v) {
  const s = pyStrip(String(v));
  if (/^[-+]?\d+(\.0*)?$/.test(s)) {
    const f = Number(s);
    if (Number.isFinite(f) && Number.isInteger(f)) return BigInt(f).toString();
  }
  return s;
}

// ------------------------------------------------------------------ shapes (GeoParquet)
function wkbHeader(dv, off) {
  const le = dv.getUint8(off) === 1;
  const t = dv.getUint32(off + 1, le);
  off += 5;
  let hz = !!(t & 0x80000000), hm = !!(t & 0x40000000);
  if (t & 0x20000000) off += 4;
  let base = t & 0x0FFFFFFF;
  if (base >= 1000) { const q = Math.floor(base / 1000); hz = hz || q === 1 || q === 3; hm = hm || q === 2 || q === 3; base %= 1000; }
  return { le, base, dim: 2 + (hz ? 1 : 0) + (hm ? 1 : 0), off };
}

/** cellshapes._wkb_outer_rings: outer rings (Float64Array x,y interleaved) of a Polygon / MultiPolygon. */
export function wkbOuterRings(buf) {
  const rings = [];
  let holes = 0;
  if (!buf || buf.length < 9) return { rings, holes };
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const polygon = (le, dim, off) => {
    const nr = dv.getUint32(off, le); off += 4;
    for (let i = 0; i < nr; i++) {
      const k = dv.getUint32(off, le); off += 4;
      if (i === 0) {
        const r = new Float64Array(2 * k);
        for (let j = 0; j < k; j++) { r[2 * j] = dv.getFloat64(off + 8 * j * dim, le); r[2 * j + 1] = dv.getFloat64(off + 8 * (j * dim + 1), le); }
        rings.push(r);
      } else holes++;
      off += 8 * k * dim;
    }
    return off;
  };
  let h = wkbHeader(dv, 0);
  if (h.base === 3) polygon(h.le, h.dim, h.off);
  else if (h.base === 6) {
    const n = dv.getUint32(h.off, h.le);
    let off = h.off + 4;
    for (let i = 0; i < n; i++) {
      const h2 = wkbHeader(dv, off);
      if (h2.base !== 3) break;
      off = polygon(h2.le, h2.dim, h2.off);
    }
  }
  return { rings, holes };
}

function pandasIndex(pq) {
  const raw = pq.keyValue.pandas;
  if (!raw) return null;
  try { return JSON.parse(raw).index_columns ?? null; } catch (_) { return null; }
}
function pandasTypes(pq) {
  try { return Object.fromEntries(JSON.parse(pq.keyValue.pandas).columns.map((c) => [c.name, c.pandas_type])); } catch (_) { return {}; }
}

const closeTo = (a, b) => Math.abs(a - b) <= 1e-8 + 1e-5 * Math.abs(b);

/** stdformats.read_shapes: { ids, kind: 'circles' | 'polygons', xy (Float64Array 2n), radius | area, nvert, rings?, attrs, n } */
export async function readShapes(tree, folder, tag, { keepRings = true } = {}) {
  const attrs = await readAttrs(tree, folder);
  const name = folder.split('/').pop();
  const f = joinPath(folder, 'shapes.parquet');
  if (!tree.has(f)) {
    const coords = joinPath(folder, 'coords');
    if (tree.children(coords).dirs.length || tree.children(coords).files.length || 'geos' in attrs)
      fail(`[${tag}] shapes ${logName(name)}: the older zarr-array shapes layout (spatialdata shapes format 0.1). SODA reads the GeoParquet layout (format 0.2): save the store again with a current spatialdata`);
    fail(`[${tag}] shapes ${logName(name)}: no shapes.parquet`);
  }
  const pq = await openParquet(await tree.file(f));
  const names = pq.columns;
  const gcol = names.includes('geometry') ? 'geometry' : (names.find((n) => ['geom', 'wkb'].includes(n.toLowerCase())) ?? null);
  if (!gcol) fail(`[${tag}] shapes ${logName(name)}: no geometry column`);
  const idx = pandasIndex(pq);
  const want = [gcol, ...(names.includes('radius') ? ['radius'] : [])];
  let icol = null;
  if (idx && typeof idx[0] === 'string' && names.includes(idx[0])) { icol = idx[0]; want.push(icol); }
  const t = await pq.readAll({ columns: want, int64: 'string' });
  const n = t.rows;
  let ids;
  if (icol) {
    const col = t.data[icol];
    const kind = col instanceof Float32Array || col instanceof Float64Array ? 'f' : 'O';
    ids = Array.from(col, (v) => pyStr(v, kind));
  } else if (idx && idx[0] && typeof idx[0] === 'object' && idx[0].kind === 'range') {
    const r = idx[0], st = Number(r.start ?? 0), sp = Number(r.stop ?? n), stp = Number(r.step ?? 1);
    ids = [];
    for (let v = st; stp > 0 ? v < sp : v > sp; v += stp) { ids.push(String(v)); if (ids.length >= n) break; }
  } else ids = Array.from({ length: n }, (_, i) => String(i));
  const blobs = t.data[gcol];
  const first = blobs.find((b) => b && b.length);
  if (!first) fail(`[${tag}] shapes ${logName(name)}: no geometry`);
  const dv0 = new DataView(first.buffer, first.byteOffset, first.byteLength);
  const gtype = (dv0.getUint32(1, dv0.getUint8(0) === 1) & 0x0FFFFFFF) % 1000;
  const out = { ids, attrs, n, name };
  if (gtype === 1) {
    out.kind = 'circles';
    const xy = new Float64Array(2 * n).fill(NaN);
    for (let i = 0; i < n; i++) {
      const b = blobs[i];
      if (!b || b.length < 21) continue;
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const le = dv.getUint8(0) === 1;
      const ty = dv.getUint32(1, le);
      const off = 5 + (ty & 0x20000000 ? 4 : 0);
      if ((ty & 0x0FFFFFFF) % 1000 !== 1) continue;
      xy[2 * i] = dv.getFloat64(off, le); xy[2 * i + 1] = dv.getFloat64(off + 8, le);
    }
    out.xy = xy;
    if (!names.includes('radius')) fail(`[${tag}] shapes ${logName(name)}: points without a radius column`);
    out.radius = Float64Array.from(t.data.radius, Number);
    return out;
  }
  if (gtype !== 3 && gtype !== 6) fail(`[${tag}] shapes ${logName(name)}: geometry type ${gtype} (SODA reads points with a radius, polygons and multipolygons)`);
  out.kind = 'polygons';
  const xy = new Float64Array(2 * n).fill(NaN), area = new Float64Array(n), nvert = new Int32Array(n);
  const ringIds = [], rings = [];
  for (let i = 0; i < n; i++) {
    const b = blobs[i];
    if (!b) continue;
    const { rings: rr } = wkbOuterRings(b);
    let A = 0.0, sx = 0.0, sy = 0.0;
    for (let r of rr) {
      let k = r.length / 2;
      if (k > 1 && closeTo(r[0], r[2 * k - 2]) && closeTo(r[1], r[2 * k - 1])) { k--; r = r.subarray(0, 2 * k); }
      if (k < 3) continue;
      const cr = new Float64Array(k), tx = new Float64Array(k), ty = new Float64Array(k);
      for (let j = 0; j < k; j++) {
        const jj = j + 1 === k ? 0 : j + 1;
        const x = r[2 * j], y = r[2 * j + 1], x1 = r[2 * jj], y1 = r[2 * jj + 1];
        const c = x * y1 - x1 * y;
        cr[j] = c; tx[j] = (x + x1) * c; ty[j] = (y + y1) * c;
      }
      A += pairwise(cr) / 2.0;
      sx += pairwise(tx) / 6.0;
      sy += pairwise(ty) / 6.0;
      if (keepRings) { ringIds.push(ids[i]); rings.push(r.slice()); }
      nvert[i] += k;
    }
    if (Math.abs(A) > 0) { xy[2 * i] = sx / A; xy[2 * i + 1] = sy / A; area[i] = Math.abs(A); }
  }
  Object.assign(out, { xy, area, nvert });
  if (keepRings) {
    const start = new Float64Array(rings.length + 1);
    rings.forEach((r, i) => { start[i + 1] = start[i] + r.length / 2; });
    const ringXy = new Float64Array(2 * start[rings.length]);
    rings.forEach((r, i) => ringXy.set(r, 2 * start[i]));
    Object.assign(out, { ringIds, start, ringXy });
  }
  return out;
}
/** stdformats._squares: the side in image pixels when every polygon is the same axis-aligned square, else null. */
function squares(sh, M) {
  if (sh.kind !== 'polygons' || !sh.n) return null;
  let four = 0;
  for (let i = 0; i < sh.n; i++) if (sh.nvert[i] === 4) four++;
  if (four / sh.n < 0.99 || Math.abs(M[0][1]) > 1e-9 || Math.abs(M[1][0]) > 1e-9) return null;
  const a = sh.area.filter((v) => v > 0);
  if (!a.length || std64(a) / mean64(a) > 0.01) return null;
  return Math.sqrt(median64(a)) * Math.sqrt(Math.abs(M[0][0] * M[1][1]));
}

/** stdformats._pick_cs */
function pickCs(want, systems, tag) {
  let common = systems.length ? new Set(systems[0].keys()) : new Set();
  for (const s of systems.slice(1)) common = new Set([...common].filter((c) => s.has(c)));
  const sorted = [...common].sort();
  if (want) {
    if (!common.has(want)) fail(`[${tag}] --coordinate-system ${logName(want)}: not shared by the elements read (they share: ${sorted.map(logName).join(', ') || 'none'})`);
    return want;
  }
  if (common.has('global')) return 'global';
  if (common.size === 1) return sorted[0];
  if (!common.size) fail(`[${tag}] the elements read share no coordinate system: SODA cannot place them on one image`);
  fail(`[${tag}] the elements share ${common.size} coordinate systems (${sorted.map(logName).join(', ')}): say which with --coordinate-system`);
}

export async function planSpatialdata({ tree, src, opts = {}, log = () => {}, scratch = null, budgetBytes } = {}) {
  const tag = 'spatialdata';
  const o = { ...opts };
  const root = src;
  if (!(await isSpatialdata(tree, root))) fail(`[${tag}] not a SpatialData store (a zarr folder with images/, shapes/, points/ or tables/)`);
  const el = await sdElements(tree, root);
  const P = new Plan(tag);
  log(`[${tag}] elements: ` + ELEMENT_KINDS.filter((k) => el[k].size).map((k) => `${el[k].size} ${k}`).join(', '));
  if (!el.tables.size) fail(`[${tag}] no table (tables/): SODA needs a table of counts. An image on its own can be prepared with --kind omezarr --src <the store>/images/<name>`);
  let tables = [...el.tables.keys()];
  if (o.table) {
    if (!el.tables.has(o.table)) fail(`[${tag}] --table ${logName(o.table)}: not one of the ${tables.length} tables`);
    tables = [o.table];
  }
  if (tables.length > MAX_TABLES) fail(`[${tag}] ${tables.length} tables: give the one to read with --table`);
  // ---- each table: its region (a shapes element), its rows
  const layers = [];
  for (const tn of tables) {
    const ad = await openAnnFile(tree, el.tables.get(tn), tag);
    try {
      const ta = await tableAttrs(ad);
      const regs = ta.region;
      if (!regs.length) fail(`[${tag}] table ${logName(tn)}: no region in uns['spatialdata_attrs']: it annotates no element, so its rows have no position`);
      let reg;
      if (o.region) {
        if (!regs.includes(o.region)) {
          if (o.table) fail(`[${tag}] --region ${logName(o.region)}: table ${logName(tn)} annotates ${regs.map(logName).join(', ')}`);
          continue;
        }
        reg = o.region;
      } else if (regs.length > 1) fail(`[${tag}] table ${logName(tn)} annotates ${regs.length} regions (${regs.map(logName).join(', ')}): give the one to read with --region`);
      else reg = regs[0];
      if (el.labels.has(reg)) fail(`[${tag}] table ${logName(tn)} annotates the labels element ${logName(reg)} (a segmentation mask). SODA reads positions from shapes (circles or polygons) only; a labels region is not read yet`);
      if (!el.shapes.has(reg)) {
        if (tables.length > 1 && !o.table) { log(`[${tag}] table ${logName(tn)}: its region is not a shapes element, skipped`); continue; }
        fail(`[${tag}] table ${logName(tn)}: its region ${logName(reg)} is not a shapes element of the store`);
      }
      const obsKeys = await ad.keys('obs');
      const ik = ta.instanceKey, rk = ta.regionKey;
      if (!ik || !obsKeys.includes(ik)) fail(`[${tag}] table ${logName(tn)}: no instance_key column in obs`);
      let inst = (await ad.column('obs', ik)).strings();
      let rows = null;
      if (rk && obsKeys.includes(rk)) {
        const rv = (await ad.column('obs', rk)).strings();
        const rl = [];
        rv.forEach((v, i) => { if (v === reg) rl.push(i); });
        rows = Int32Array.from(rl);
      }
      const nR = rows ? rows.length : ad.nObs;
      const rowAt = (i) => (rows ? rows[i] : i);
      inst = Array.from({ length: nR }, (_, i) => normId(inst[rowAt(i)]));
      const allRows = !rows || rows.length === ad.nObs;
      const X = await readCounts(ad, o.matrix, tag, log, { rows: allRows ? null : rows, scratch, budgetBytes });
      const skip = new Set([ik, rk].filter(Boolean));
      const { cols, colors } = o.noUserClusters ? { cols: new Map(), colors: new Map() } : await obsClusterings(ad, allRows ? null : rows, skip);
      let umap = null;
      if (!o.noUserClusters) {
        const u = await ad.obsm('X_umap');
        if (u && u.shape.length === 2 && u.k >= 2 && u.n === ad.nObs) {
          umap = new Float64Array(2 * nR);
          for (let i = 0; i < nR; i++) { const r = rowAt(i); umap[2 * i] = u.data[r * u.k]; umap[2 * i + 1] = u.data[r * u.k + 1]; }
        }
      }
      const head = Array.from({ length: Math.min(nR, 2000) }, (_, i) => ad.obsNames[rowAt(i)]);
      const visiumBc = head.length > 0 && head.filter((b) => /^[ACGT]{16}-\d{1,3}$/.test(b)).length >= 0.95 * head.length;
      layers.push({ table: tn, region: reg, ids: inst, X, cols, colors, umap, visiumBc });
    } finally { ad.close(); }
  }
  if (!layers.length) fail(`[${tag}] no table annotates a shapes element` + (o.region ? ' with that --region' : ''));
  // ---- regions, transforms, the coordinate system, the image
  const shapes = new Map();
  for (const L of layers) if (!shapes.has(L.region)) shapes.set(L.region, await readShapes(tree, el.shapes.get(L.region), tag));
  const tr = new Map();
  for (const [n, sh] of shapes) tr.set(n, elementTransforms(sh.attrs, `shapes ${logName(n)}`));
  for (const [n, t] of tr) if (!t.size) fail(`[${tag}] shapes ${logName(n)}: no coordinate transformation to any coordinate system`);
  const imgTr = new Map(), imgAttrs = new Map();
  for (const [n, f] of el.images) {
    const a = await readAttrs(tree, f);
    imgAttrs.set(n, a);
    try { imgTr.set(n, elementTransforms(a, `image ${logName(n)}`)); }
    catch (e) {
      if (!(e instanceof StdFormatError)) throw e;
      if (o.imageElement === n) throw e;
      log(`[${tag}] image ${logName(n)} left out: ${e.message}`);
    }
  }
  const cs = pickCs(o.coordinateSystem, [...tr.values()], tag);
  let image = null, img = null;
  if (o.imageElement) {
    if (!el.images.has(o.imageElement)) fail(`[${tag}] --image-element ${logName(o.imageElement)}: not one of the ${el.images.size} images`);
    if (!(imgTr.get(o.imageElement) || new Map()).has(cs)) fail(`[${tag}] --image-element ${logName(o.imageElement)}: not in the coordinate system ${logName(cs)}`);
    image = o.imageElement;
  } else {
    let best = null;
    for (const n of el.images.keys()) {
      if (!(imgTr.get(n) || new Map()).has(cs)) continue;
      let im;
      try { im = await openNgffImage(tree, el.images.get(n), imgAttrs.get(n), tag); }
      catch (e) { if (!(e instanceof StdFormatError)) throw e; log(`[${tag}] image ${logName(n)} left out: ${e.message}`); continue; }
      const px = im.width * im.height;
      if (!best || px > best[0]) best = [px, n, im];
    }
    if (best) {
      image = best[1]; img = best[2];
      const others = [...el.images.keys()].filter((n) => n !== image);
      if (others.length) log(`[${tag}] image: ${logName(image)}, the largest in ${logName(cs)}; not used: ${others.map(logName).join(', ')} (--image-element picks another)`);
    }
  }
  let toImg;
  if (image !== null) {
    if (!img) img = await openNgffImage(tree, el.images.get(image), imgAttrs.get(image), tag);
    const Mimg = imgTr.get(image).get(cs);
    if (Math.abs(det2x2(Mimg)) < 1e-15) fail(`[${tag}] the image's transformation cannot be inverted`);
    toImg = inv3(Mimg);
    P.source = await img.source({ z: o.z ?? null, kind: tag, log });
    P.colors = img.isRgb ? null : img.colors;
    P.imaging = !img.isRgb;
    P.pixelSizeUm = img.pixelSizeUm;
    const sx = Math.hypot(Mimg[0][0], Mimg[1][0]), sy = Math.hypot(Mimg[0][1], Mimg[1][1]);
    if (Math.abs(sx - sy) > 0.01 * Math.max(sx, sy)) log(`[${tag}] WARNING the image's pixels are not square in ${logName(cs)} (${sx.toPrecision(4)} x ${sy.toPrecision(4)} units): the positions are placed exactly, the scale bar uses the mean pixel size`);
    if (!P.pixelSizeUm && o.coordsUm && !o.pixelSize) {
      P.pixelSizeUm = Number(o.coordsUm) * scaleOf(Mimg);
      log(`[${tag}] pixel size ${P.pixelSizeUm.toFixed(4)} µm = --coords-um x the image's scale to ${logName(cs)}`);
    }
    log(`[${tag}] image ${logName(image)}: ${img.width} x ${img.height} px, ${img.nC} channel(s)`
      + (img.nZ > 1 ? `, z-plane ${P.source.z} of ${img.nZ}` : '')
      + (img.pixelSizeUm ? `; pixel size ${img.pixelSizeUm.toFixed(4)} µm from its axes`
        : '; no pixel size in it' + (o.pixelSize ? ', --pixel-size used' : o.coordsUm ? ', --coords-um used' : ' (give --pixel-size, or --coords-um, for the scale bar and the molecules)')));
  } else {
    toImg = null;
    log(`[${tag}] no image in ${logName(cs)}: a cell-density background is drawn`);
  }
  // every region's positions in the coordinate system
  const posCs = new Map();
  for (const [n, sh] of shapes) {
    const M = tr.get(n).get(cs);
    if (!M) fail(`[${tag}] shapes ${logName(n)}: not in the coordinate system ${logName(cs)}`);
    const p = new Float64Array(2 * sh.n);
    for (let i = 0; i < sh.n; i++) { const [x, y] = applyAffine(M, sh.xy[2 * i], sh.xy[2 * i + 1]); p[2 * i] = x; p[2 * i + 1] = y; }
    posCs.set(n, p);
  }
  if (!toImg) {
    const total = [...posCs.values()].reduce((s, v) => s + v.length, 0);
    const allxy = new Float64Array(total);
    let off = 0;
    for (const v of posCs.values()) { allxy.set(v, off); off += v.length; }
    const spacing = medianSpacing(allxy);
    const bg = densityBackground(allxy, o.coordsUm, spacing, o.backgroundUm, 'cell', log, tag);
    P.source = bg.source; P.background = bg.background; P.pixelSizeUm = bg.um;
    const [x0p, y0p] = bg.toPx(0.0, 0.0), [x1p] = bg.toPx(1.0, 0.0);
    const s = x1p - x0p;
    toImg = [[s, 0, x0p], [0, s, y0p], [0, 0, 1.0]];
    P.imaging = false;
  }
  let um = P.pixelSizeUm;
  if (o.pixelSize && image !== null) um = P.pixelSizeUm = Number(o.pixelSize);
  P.block = { coordinateSystem: cs === 'global' ? 'global' : 'chosen', tables: layers.length,
    imageFrom: image !== null ? 'images' : 'density background', transforms: 'element -> coordinate system -> image pixels (ngff.to_affine)' };
  // ---- layers
  const usedKeys = new Set();
  for (const L of layers) {
    const sh = shapes.get(L.region);
    const M = matmul3(toImg, tr.get(L.region).get(cs));
    const idx = new Map();
    sh.ids.forEach((v, i) => idx.set(v, i));
    const nR = L.ids.length;
    const hit = new Int32Array(nR);
    let miss = 0;
    for (let i = 0; i < nR; i++) { const h = idx.get(L.ids[i]); hit[i] = h === undefined ? -1 : h; if (hit[i] < 0) miss++; }
    if (miss) log(`[${tag}] WARNING ${miss} of ${nR} table rows have no shape in their region: no position`);
    if (miss === nR) fail(`[${tag}] table ${logName(L.table)}: none of its instance ids is in its region: not the same data`);
    const xyPx = new Float64Array(2 * nR);
    for (let i = 0; i < nR; i++) {
      const h = Math.max(hit[i], 0);
      const [x, y] = applyAffine(M, sh.xy[2 * h], sh.xy[2 * h + 1]);
      xyPx[2 * i] = hit[i] < 0 ? NaN : x; xyPx[2 * i + 1] = hit[i] < 0 ? NaN : y;
    }
    const sc = scaleOf(M);
    const side = squares(sh, M);
    let spotPx, kind;
    if (sh.kind === 'circles') {
      const r = [];
      for (let i = 0; i < nR; i++) if (hit[i] >= 0) r.push(sh.radius[hit[i]] * sc);
      const rr = Float64Array.from(r);
      spotPx = rr.length ? median64(rr.map((v) => 2 * v)) : medianSpacing(xyPx);
      const spots = rr.length && std64(rr) / Math.max(mean64(rr), 1e-12) < 0.01;
      kind = spots ? null : 'cells';
    } else if (side !== null) { spotPx = side; kind = null; }
    else {
      const a = [];
      for (let i = 0; i < nR; i++) if (hit[i] >= 0) a.push(sh.area[hit[i]] * sc * sc);
      spotPx = a.length ? median64(Float64Array.from(a, (v) => 2 * Math.sqrt(v / Math.PI))) : medianSpacing(xyPx);
      kind = 'cells';
    }
    let key, label, binUm;
    if (kind === 'cells') {
      [key, label, binUm] = L.region.toLowerCase().includes('nucle') ? ['nuclei', 'Nuclei', null] : ['cells', 'Cells', null];
    } else if (side !== null) {
      binUm = um ? side * um : null;
      [key, label] = binUm ? [`${String(Math.round(binUm)).padStart(3, '0')}um`, `${fmtG(Math.round(binUm))} µm bins`] : ['bins', 'Bins'];
    } else {
      key = 'spots'; label = 'Spots'; binUm = null;
      if (L.visiumBc && sh.kind === 'circles') {
        label = 'Visium spots (55 µm)';
        if (!um) {
          um = P.pixelSizeUm = VISIUM_SPOT_UM / spotPx;
          P.block.pixelSize = 'classic Visium assumed: 55 µm spots';
          log(`[${tag}] pixel size ${um.toFixed(4)} µm: classic Visium assumed (Visium barcodes, circles of one size ${spotPx.toFixed(2)} px across = 55 µm spots); --pixel-size overrides`);
        }
      }
    }
    const k0 = key;
    for (let i = 2; usedKeys.has(key); i++) { key = `${k0}${i}`; label = `${label.split(' (')[0]} (${i})`; }
    usedKeys.add(key);
    Object.assign(L, { key, label, kind, binUm, spotPx, xyPx });
    L.outlines = kind === 'cells' ? await outlineSets(L, sh, shapes, el, tr, cs, toImg, tree, tag, log) : [];
  }
  P.block.layers = layers.map((L) => ({ key: L.key, rows: L.ids.length, counts: L.X.where, countsAreIntegers: L.X.counts,
    region: shapes.get(L.region).kind === 'circles' ? 'circles' : 'polygons' }));
  if (P.pixelSizeUm === null || P.pixelSizeUm === undefined) { if (um) P.pixelSizeUm = um; }

  P.finish = async ({ pixelSizeUm: mpp, width, height }) => {
    const out = [], userSpecs = new Map();
    for (const L of layers) {
      out.push(await writeLayer({ key: L.key, label: L.label, xyPx: L.xyPx, matrix: L.X.matrix, genes: L.X.genes, barcodes: L.ids,
        spotPx: L.spotPx, mpp, kind: L.kind, binUm: L.binUm, extra: { platform: 'spatialdata' }, log, tag }));
      if (L.outlines.length && !o.noOutlines) attachShapes(out[out.length - 1], L.outlines, mpp, { tolUm: o.outlineToleranceUm ?? null, log });
      const t = userTables(L.ids, L.cols, L.colors, L.umap, log, tag, L.key);
      if (t) userSpecs.set(L.key, userSpec(t));
    }
    let molecules = null, moleculesMeta = null;
    if (!o.noTranscripts) {
      const r = await points({ tree, el, cs, toImg, size: [width, height], mpp, o, log, tag, scratch, budgetBytes });
      if (r) ({ writer: molecules, meta: moleculesMeta } = r);
    }
    return { layers: out, userSpecs, molecules, moleculesMeta, shapesHook: makeShapesHook(log) };
  };
  return P;
}

/** stdformats._outline_sets: ShapeSets (image pixels) of a cells layer: its region's polygons, then other polygon
 *  shapes with the same ids (most cells have one, most polygons are cells); cell first, then nucleus. */
async function outlineSets(L, sh, shapes, el, tr, cs, toImg, tree, tag, log) {
  const sets = [];
  const want = new Set(L.ids);
  const make = (name, s, key, t) => {
    const M = matmul3(toImg, t.get(cs));
    const xy = new Float64Array(s.ringXy.length);
    for (let i = 0; i < xy.length; i += 2) { const [x, y] = applyAffine(M, s.ringXy[i], s.ringXy[i + 1]); xy[i] = x; xy[i + 1] = y; }
    return new ShapeSet(key, s.start, xy, { ids: s.ringIds.map(normId), source: 'SpatialData shapes' });
  };
  if (sh.kind === 'polygons') sets.push(make(L.region, sh, 'cell', elementTransforms(sh.attrs, `shapes ${logName(L.region)}`)));
  for (const [name, f] of el.shapes) {
    if (name === L.region) continue;
    let s;
    try { s = shapes.get(name) || await readShapes(tree, f, tag); }
    catch (e) { if (!(e instanceof StdFormatError)) throw e; log(`[${tag}] shapes ${logName(name)} not read for outlines: ${e.message}`); continue; }
    if (s.kind !== 'polygons' || !s.ids.length) continue;
    const t = elementTransforms(s.attrs, `shapes ${logName(name)}`);
    if (!t.has(cs)) continue;
    const ids = new Set(s.ids.map(normId));
    let both = 0;
    for (const v of ids) if (want.has(v)) both++;
    if (both < 0.5 * want.size || both < 0.5 * ids.size) continue;
    const key = name.toLowerCase().includes('nucle') ? 'nucleus' : 'cell';
    if (sets.some((x) => x.key === key)) { log(`[${tag}] shapes ${logName(name)}: a second set of ${key} outlines, not used`); continue; }
    sets.push(make(name, s, key, t));
    log(`[${tag}] ${key} outlines from shapes ${logName(name)} (${s.ids.length} polygons)`);
  }
  return [...sets.filter((x) => x.key === 'cell'), ...sets.filter((x) => x.key !== 'cell')];
}

// ------------------------------------------------------------------ points -> molecules
/** The values of a column chunk's dictionary page, or null when the chunk has none. */
async function dictionaryValues(src, cm) {
  if (cm.dictionary_page_offset === undefined || cm.dictionary_page_offset === null) return null;
  const off = Number(cm.dictionary_page_offset);
  const end = Number(cm.data_page_offset) > off ? Number(cm.data_page_offset) : off + Number(cm.total_compressed_size);
  const buf = await src.read(off, end - off);
  const reader = { view: new DataView(buf.buffer, buf.byteOffset, buf.byteLength), offset: 0 };
  const header = parquetHeader(reader);
  if (header.type !== 'DICTIONARY_PAGE') return null;
  const body = buf.subarray(reader.offset, reader.offset + Number(header.compressed_page_size));
  const page = decompressPage(body, Number(header.uncompressed_page_size), cm.codec, parquetCompressors);
  const r2 = { view: new DataView(page.buffer, page.byteOffset, page.byteLength), offset: 0 };
  const vals = readPlain(r2, cm.type, header.dictionary_page_header.num_values);
  return Array.from(vals, (v) => (v instanceof Uint8Array ? dec.decode(v) : pyStr(v, typeof v === 'number' && !Number.isInteger(v) ? 'f' : 'O')));
}

async function points({ tree, el, cs, toImg, size, mpp, o, log, tag, scratch, budgetBytes }) {
  const pts = el.points;
  if (!pts.size) return null;
  let name;
  if (o.points) {
    if (!pts.has(o.points)) fail(`[${tag}] --points ${logName(o.points)}: not one of the ${pts.size} points elements`);
    name = o.points;
  } else if (pts.size === 1) name = [...pts.keys()][0];
  else {
    const hits = [...pts.keys()].filter((n) => n.toLowerCase().includes('transcript'));
    if (hits.length !== 1) { log(`[${tag}] ${pts.size} points elements and none (or several) named transcripts: no molecules layer (--points picks one)`); return null; }
    name = hits[0];
  }
  if (!mpp) { log(`[${tag}] no molecules layer: the molecules need the pixel size (give --pixel-size)`); return null; }
  const f = pts.get(name);
  const attrs = await readAttrs(tree, f);
  const t = elementTransforms(attrs, `points ${logName(name)}`);
  if (!t.has(cs)) { log(`[${tag}] points ${logName(name)} are not in the coordinate system ${logName(cs)}: no molecules layer`); return null; }
  const M = matmul3(toImg, t.get(cs));
  const fk = (attrs.spatialdata_attrs || {}).feature_key;
  const pqDir = joinPath(f, 'points.parquet');
  let parts;
  if (tree.has(pqDir)) parts = [pqDir];
  else parts = tree.children(pqDir).files.map((i) => i.path).filter((p) => p.toLowerCase().endsWith('.parquet'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!parts.length) { log(`[${tag}] points ${logName(name)}: no points.parquet, no molecules layer`); return null; }
  const pq0 = await openParquet(await tree.file(parts[0]));
  const cols = pq0.columns;
  if (!fk || !cols.includes(fk) || !cols.includes('x') || !cols.includes('y')) {
    log(`[${tag}] points ${logName(name)}: needs x, y and the feature_key column (spatialdata_attrs): no molecules layer`);
    return null;
  }
  const qv = cols.includes('qv') ? 'qv' : null;
  const t0 = Date.now();
  // pass 1: the feature names, in the order pyarrow's batches hand them over (a categorical column: each
  // row group's dictionary; plain text: first seen)
  const names = new Map();
  const addName = (v) => { if (v !== null && v !== undefined && !names.has(String(v))) names.set(String(v), names.size); };
  for (const p of parts) {
    const s = await tree.file(p);
    const pq = await openParquet(s);
    const isCat = pandasTypes(pq)[fk] === 'categorical';
    const ci = pq.metadata.row_groups[0]?.columns.findIndex((c) => c.meta_data?.path_in_schema?.[0] === fk) ?? -1;
    for (const g of pq.rowGroups) {
      const cm = ci >= 0 ? { ...pq.metadata.row_groups[g.index].columns[ci].meta_data } : null;
      if (cm) cm.type = cm.type ?? 'BYTE_ARRAY';
      const d = isCat && cm ? await dictionaryValues(s, cm) : null;
      if (d) { for (const v of d) addName(v); continue; }
      const b = await pq.readRowGroup(g.index, { columns: [fk], asCodes: [fk] });
      for (const v of b.categories[fk] || []) addName(v);
    }
  }
  const geneList = [...names.keys()];
  const keep = geneList.map((g) => !isControl(g));
  const w = new MoleculeWriter(geneList, size, mpp, { keep, scratch, budgetBytes, log });
  let lowQ = 0, read = 0;
  for (const p of parts) {
    const pq = await openParquet(await tree.file(p));
    for await (const b of pq.batches({ columns: ['x', 'y', fk, ...(qv ? [qv] : [])], asCodes: [fk] })) {
      const cats = b.categories[fk] || [];
      const map = Int32Array.from(cats, (c) => (names.has(String(c)) ? names.get(String(c)) : -1));
      const xs = b.data.x, ys = b.data.y, gs = b.data[fk], qs = qv ? b.data[qv] : null;
      const n = b.rows;
      const gid = new Int32Array(n), xu = new Float64Array(n), yu = new Float64Array(n);
      let k = 0;
      read += n;
      for (let i = 0; i < n; i++) {
        if (qs && !(Number(qs[i]) >= QV_MIN)) { lowQ++; continue; }
        const x = Number(xs[i]), y = Number(ys[i]);
        const [px, py] = applyAffine(M, x, y);
        gid[k] = gs[i] >= 0 ? map[gs[i]] : -1; xu[k] = px * mpp; yu[k] = py * mpp; k++;
      }
      await w.add(gid, xu, yu, k);
    }
  }
  w.rowsRead = read;
  log(`[${tag}] points ${logName(name)}: ${read} read` + (qv ? `, ${lowQ} with qv < ${fmtG(QV_MIN)} left out` : '')
    + `, ${keep.filter((k) => !k).length} control features left out (${Math.round((Date.now() - t0) / 1000)}s)`);
  const meta = { platform: 'spatialdata', source: 'points' };
  if (qv) meta.qvMin = pyFloat(QV_MIN);
  return { writer: w, meta };
}
