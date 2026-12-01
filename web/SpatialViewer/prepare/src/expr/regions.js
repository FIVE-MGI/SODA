// Tier A region assignment (reference/soda-main/regions.py): each row of positions.bin gets the id of the
// smallest overlay polygon containing it (even-odd ray casting, holes subtracted, bbox prefilter), written
// as region.bin (uint16, 0 = none). Ids come from feature order; whole-slide outlines map to 0.
// Overlays should be parsed with pyjson.pyLoads (numbers may be PyFloat) so the rewritten GeoJSON keeps
// Python's 3.0-vs-3 distinction.
import { PyFloat, num, floatRepr } from './pyjson.js';

export const DEFAULT_OUTLINE_NAMES = ['hemi'];
export const OUTLINE_AREA_FRAC = 0.85;

function ringsOf(geom) {
  const t = geom && geom.type, c = geom && geom.coordinates;
  if (t === 'Polygon') return [c];
  if (t === 'MultiPolygon') return c;
  return [];
}

function shoelace(r) {   // 0.5 * |dot(x, roll(y,-1)) - dot(y, roll(x,-1))|, numpy dot = pairwise-ish sum in float64
  const n = r.length;
  let a = 0, b = 0;
  // np.dot of float64 vectors goes through BLAS ddot; plain sequential sums are used here. The area only
  // orders regions (smallest first) and flags outlines (>= 85 % of the extent), so last-bit differences
  // cannot change the result except for two regions of exactly equal area.
  for (let i = 0; i < n; i++) { a += r[i][0] * r[(i + 1) % n][1]; b += r[i][1] * r[(i + 1) % n][0]; }
  return 0.5 * Math.abs(a - b);
}

function featName(props) {
  if (!props) return '';
  const cl = props.classification;
  if (cl && typeof cl === 'object' && !Array.isArray(cl) && cl.name) return pyStr(cl.name);
  for (const k of ['name', 'label', 'region', 'id']) if (truthy(props[k])) return pyStr(props[k]);
  return '';
}
const truthy = (v) => (v instanceof PyFloat ? v.v !== 0 : !(v === undefined || v === null || v === false || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && v && !Object.keys(v).length)));
const pyStr = (v) => (typeof v === 'string' ? v : v instanceof PyFloat ? floatRepr(v.v) : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : floatRepr(v)) : v === true ? 'True' : v === false ? 'False' : String(v));

/** regions.load_features: [{feature, name, polys:[[ext, holes]], area, bbox} | null] aligned with features. */
export function loadFeatures(geojson) {
  const out = [];
  for (const f of geojson.features || []) {
    const polys = ringsOf(f.geometry || {});
    const parsed = [];
    let area = 0, minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const poly of polys) {
      if (!poly || !poly.length) continue;
      if (!Array.isArray(poly[0]) || poly[0].length < 3 || !Array.isArray(poly[0][0])) continue;
      const plain = (ring) => ring.map((p) => [+num(p[0]), +num(p[1])]);
      const ext = plain(poly[0]);
      const holes = poly.slice(1).filter((h) => h.length >= 3).map(plain);
      parsed.push([ext, holes]);
      area += shoelace(ext) - holes.reduce((s, h) => s + shoelace(h), 0);
      for (const ring of [ext, ...holes]) for (const p of ring) {
        if (p[0] < minx) minx = p[0]; if (p[1] < miny) miny = p[1];
        if (p[0] > maxx) maxx = p[0]; if (p[1] > maxy) maxy = p[1];
      }
    }
    if (!parsed.length) { out.push(null); continue; }
    out.push({ feature: f, name: featName(f.properties), polys: parsed, area, bbox: [minx, miny, maxx, maxy] });
  }
  return out;
}

/** regions.assign_region_ids: Map feature index -> region id (1..K), outlines -> 0. */
export function assignRegionIds(feats, outlineNames = DEFAULT_OUTLINE_NAMES, outlineAreaFrac = OUTLINE_AREA_FRAC) {
  const polys = [];
  feats.forEach((fe, i) => { if (fe) polys.push([i, fe]); });
  const ids = new Map();
  if (!polys.length) return ids;
  const xs = [...polys.map(([, fe]) => fe.bbox[0]), ...polys.map(([, fe]) => fe.bbox[2])];
  const ys = [...polys.map(([, fe]) => fe.bbox[1]), ...polys.map(([, fe]) => fe.bbox[3])];
  const extent = Math.max((Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys)), 1.0);
  const onames = new Set(outlineNames.map((n) => n.toLowerCase()));
  let nxt = 1;
  for (const [i, fe] of polys) {
    const outline = onames.has(fe.name.toLowerCase()) || fe.area >= outlineAreaFrac * extent;
    ids.set(i, outline ? 0 : nxt++);
  }
  return ids;
}

function ray(x, y, ring) {
  let inside = false;
  const n = ring.length;
  for (let k = 0; k < n; k++) {
    const a = ring[k][0], b = ring[k][1], c = ring[(k + 1) % n][0], d = ring[(k + 1) % n][1];
    if (b === d) continue;
    const cond = (b > y) !== (d > y);
    const xint = a + (c - a) * (y - b) / (d - b);
    if (cond && x < xint) inside = !inside;
  }
  return inside;
}

function insideFeature(x, y, polys) {
  for (const [ext, holes] of polys) {
    let m = ray(x, y, ext);
    for (const h of holes) if (m && ray(x, y, h)) m = false;
    if (m) return true;
  }
  return false;
}

/** regions.index_bins: { ids: Uint16Array(rows), table: [{id, name, nBins}] } for positions (Float32Array x,y). */
export function indexBins(pos, feats, featId) {
  const n = pos.length / 2;
  const ids = new Uint16Array(n);
  if (!n || !featId.size) return { ids, table: [] };
  const order = [...featId.entries()].filter(([, rid]) => rid).map(([i]) => i);
  // Python sorted(..., key=area): stable on the dict order of feat_id (insertion = feature order)
  order.sort((p, q) => (feats[p].area < feats[q].area ? -1 : feats[p].area > feats[q].area ? 1 : 0));
  const free = new Uint8Array(n).fill(1);
  for (const i of order) {
    const fe = feats[i];
    const [minx, miny, maxx, maxy] = fe.bbox;
    const rid = featId.get(i);
    for (let r = 0; r < n; r++) {
      if (!free[r]) continue;
      // float32 positions compared with float64 bbox / edges, as numpy does (float32 -> float64 exactly)
      const x = pos[2 * r], y = pos[2 * r + 1];
      if (!(x >= minx && x <= maxx && y >= miny && y <= maxy)) continue;
      if (insideFeature(x, y, fe.polys)) { ids[r] = rid; free[r] = 0; }
    }
  }
  const counts = new Map();
  for (let r = 0; r < n; r++) if (ids[r]) counts.set(ids[r], (counts.get(ids[r]) || 0) + 1);
  const table = order.map((i) => {
    const rid = featId.get(i);
    return { id: rid, name: feats[i].name || `region ${rid}`, nBins: counts.get(rid) || 0 };
  });
  table.sort((a, b) => a.id - b.id);
  return { ids, table: table.filter((r) => r.nBins > 0) };
}

/** regions.annotate_geojson: write __region_id / __region_outline onto the features, in place. */
export function annotateGeojson(geojson, feats, featId) {
  feats.forEach((fe, i) => {
    if (!fe) return;
    const f = fe.feature;
    const props = f.properties || {};
    f.properties = props;
    const rid = featId.get(i) || 0;
    if (rid) props.__region_id = rid; else props.__region_outline = true;
  });
  return geojson;
}

/** export.load_region_overlay: the first overlay with polygons -> { file, geojson, feats, featId } or null. */
export function loadRegionOverlay(overlays, outlineNames = DEFAULT_OUTLINE_NAMES, log = () => {}) {
  for (const ov of overlays || []) {
    if (!ov.geojson) continue;
    const feats = loadFeatures(ov.geojson);
    const featId = assignRegionIds(feats, outlineNames);
    const vals = [...featId.values()];
    if (vals.some((v) => v)) {
      const nOut = vals.filter((v) => v === 0).length;
      log(`[export] region overlay '${ov.file}': ${Math.max(...vals)} regions` + (nOut ? `, ${nOut} outline feature(s) excluded` : ''));
      return { file: ov.file, geojson: ov.geojson, feats, featId };
    }
  }
  return null;
}
