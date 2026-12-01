// Outline readers of reference/soda-main/cellshapes.py. Each returns rings in the source's own
// coordinates as { ids (string per polygon), start (Float64Array n + 1), xy (Float64Array 2 * nv), info }
// (read_cell_border: per-cell x, y + offsets). Platform glue (platforms.js) maps them to image pixels.
//
//   readVertexTable(src, { idCol, xCol, yCol, partCol })   Xenium cell/nucleus_boundaries .csv(.gz) | .parquet, own tables
//   readWkbTable(src, { idCol, geomCol, zCol, z })         MERSCOPE cell_boundaries.parquet, *_micron_space.parquet, GeoParquet
//   readGeojson(src | text, { idProp, skipTypes, numberMissing, geometry })
//   readXeniumZarr(tree, root)                             cells.zarr(.zip) polygon_sets / polygon_vertices
//   readMerscopeHdf5(files, { z })                         cell_boundaries/feature_data_<fov>.hdf5 (h5 needs readSync)
//   readCellBorder(src)                                    Stereo-seq cell bin GEF cellBin/cellBorder
//   xeniumCellIds(arr, shape)
//
// `src` is a ByteSource (name ending .csv / .csv.gz / .parquet decides the reader).

import { openZarr, openH5 } from '../../input/index.js';
import { Grow, cmpCodepoint } from '../num.js';
import { pyLoads, PyFloat, floatRepr } from '../pyjson.js';
import { tableNames, csvHeaderRaw, normHeader, csvColumns, parquetOf, isParquet, pick, asStr, readText, resolved, baseName } from './io.js';

export const ID_COLUMNS = ['cell_id', 'cell', 'EntityID', 'cellID', 'cell_ID', 'id', 'label', 'name'];
export const X_COLUMNS = ['vertex_x', 'x', 'x_px', 'x_location'];
export const Y_COLUMNS = ['vertex_y', 'y', 'y_px', 'y_location'];
export const PART_COLUMNS = ['label_id', 'part', 'polygon', 'ring'];

/** str() of a JSON value as Python would print it (ints, floats, bools, strings). */
export function pyStr(v) {
  if (v instanceof PyFloat) return floatRepr(v.v);
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (v === null || v === undefined) return 'None';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : floatRepr(v);
  return String(v);
}

// equality of two part values as pyarrow's dictionary codes see them (cast to string)
const partKey = (v) => (v == null || v === '' || (typeof v === 'number' && v !== v) ? null : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v));

/** cellshapes.read_vertex_table: one row per vertex; a polygon = consecutive rows of one id (and part). */
export async function readVertexTable(src, { idCol = null, xCol = null, yCol = null, partCol = null } = {}) {
  const names = await tableNames(src);
  const idc = idCol || pick(names, ...ID_COLUMNS);
  const xc = xCol || pick(names, ...X_COLUMNS), yc = yCol || pick(names, ...Y_COLUMNS);
  const pc = partCol || pick(names, ...PART_COLUMNS);
  if (!(idc && xc && yc) || [idc, xc, yc].some((c) => !names.includes(c)))
    throw new Error(`${baseName(src.name)}: needs an id column (${ID_COLUMNS.slice(0, 4).join(', ')} ...), vertex_x and vertex_y (found ${names.slice(0, 8)})`);
  const xs = new Grow(Float64Array, 1 << 16), firsts = new Grow(Float64Array, 1 << 12);
  const ids = [];
  let row = 0, prevId = undefined, prevPart = undefined;
  const take = (n, idA, xA, yA, pA) => {
    for (let i = 0; i < n; i++) {
      const id = idA[i];
      const part = pA ? partKey(pA[i]) : undefined;
      // np.diff(code) != 0 | np.diff(part) != 0 (a null part code is NaN: always a break)
      const brk = row === 0 || id !== prevId || (pA && (part === null || prevPart === null || part !== prevPart));
      if (brk) { firsts.push(row); ids.push(id); }
      prevId = id; prevPart = part;
      xs.push(xA[i]); xs.push(yA[i]);
      row++;
    }
  };
  if (isParquet(src)) {
    const pq = await parquetOf(src);
    const cols = [idc, xc, yc, ...(pc ? [pc] : [])];
    for await (const b of pq.batches({ columns: cols, int64: 'string' })) {
      if (!b.rows) continue;
      const idA = Array.from(b.data[idc], asStr);
      const pA = pc ? Array.from(b.data[pc], (v) => (typeof v === 'string' ? v : v instanceof Uint8Array ? asStr(v) : v)) : null;
      take(b.rows, idA, toF64(b.data[xc]), toF64(b.data[yc]), pA);
    }
  } else {
    const header = normHeader(await csvHeaderRaw(src));
    const cols = [{ name: 'id', index: header.indexOf(idc), type: 'str' }, { name: 'x', index: header.indexOf(xc), type: 'f64' },
      { name: 'y', index: header.indexOf(yc), type: 'f64' }, ...(pc ? [{ name: 'p', index: header.indexOf(pc), type: 'str' }] : [])];
    for await (const b of csvColumns(src, header, cols)) take(b.n, b.data.id, b.data.x, b.data.y, pc ? b.data.p : null);
  }
  firsts.push(row);
  return { ids, start: Float64Array.from(firsts.view()), xy: xs.take().slice(0, 2 * row) };
}

function toF64(a) {
  if (a instanceof Float64Array) return a;
  return Float64Array.from(a, (v) => (v == null ? NaN : Number(v)));
}

/** cellshapes._wkb_outer_rings: outer rings of a WKB Polygon / MultiPolygon (+ Z / M dropped), holes counted. */
export function wkbOuterRings(buf) {
  const rings = [];
  let holes = 0;
  if (!buf || buf.length < 9) return { rings, holes };
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const header = (off) => {
    const le = buf[off] === 1;
    const t = dv.getUint32(off + 1, le);
    off += 5;
    let hz = !!(t & 0x80000000), hm = !!(t & 0x40000000);
    if (t & 0x20000000) off += 4;
    let base = t & 0x0FFFFFFF;
    if (base >= 1000) { const k = Math.floor(base / 1000); hz = hz || k === 1 || k === 3; hm = hm || k === 2 || k === 3; base %= 1000; }
    return { le, base, dim: 2 + (hz ? 1 : 0) + (hm ? 1 : 0), off };
  };
  const polygon = (le, dim, off) => {
    const nr = dv.getUint32(off, le); off += 4;
    for (let i = 0; i < nr; i++) {
      const k = dv.getUint32(off, le); off += 4;
      if (i === 0) {
        const r = new Float64Array(2 * k);
        for (let j = 0; j < k; j++) { r[2 * j] = dv.getFloat64(off + 8 * dim * j, le); r[2 * j + 1] = dv.getFloat64(off + 8 * dim * j + 8, le); }
        rings.push(r);
      } else holes++;
      off += 8 * k * dim;
    }
    return off;
  };
  let { le, base, dim, off } = header(0);
  if (base === 3) polygon(le, dim, off);
  else if (base === 6) {
    const n = dv.getUint32(off, le); off += 4;
    for (let i = 0; i < n; i++) {
      const h = header(off);
      off = h.off;
      if (h.base !== 3) break;
      off = polygon(h.le, h.dim, off);
    }
  }
  return { rings, holes };
}

function fromRingList(ids, rings) {
  const start = new Float64Array(rings.length + 1);
  let n = 0;
  rings.forEach((r, i) => { n += r.length / 2; start[i + 1] = n; });
  const xy = new Float64Array(2 * n);
  let o = 0;
  for (const r of rings) { xy.set(r, o); o += r.length; }
  return { ids, start, xy };
}

const intOrFloat = (v) => (Number.isInteger(v) ? v : new PyFloat(v));

/** cellshapes.read_wkb_table: one WKB geometry per row; with a z column each cell keeps its row nearest to z. */
export async function readWkbTable(src, { idCol = null, geomCol = null, zCol = null, z = null } = {}) {
  const pq = await parquetOf(src);
  const names = pq.columns.slice();
  const idc = idCol || pick(names, 'EntityID', ...ID_COLUMNS);
  const gc = geomCol || pick(names, 'Geometry', 'geometry', 'geom', 'wkb');
  const zc = zCol || pick(names, 'ZIndex', 'z_index', 'z');
  if (!(idc && gc)) throw new Error(`${baseName(src.name)}: needs an id column and a WKB geometry column (found ${names.slice(0, 8)})`);
  const cols = [idc, gc, ...(zc ? [zc] : [])];
  const key = [], blobs = [], zz = [];
  for await (const b of pq.batches({ columns: cols, int64: { [idc]: 'string', ...(zc ? { [zc]: 'number' } : {}) } })) {
    for (let i = 0; i < b.rows; i++) {
      key.push(asStr(b.data[idc][i]));
      const g = b.data[gc][i];
      blobs.push(g == null ? null : g instanceof Uint8Array ? g : typeof g === 'string' ? new TextEncoder().encode(g) : g);
      if (zc) zz.push(Number(b.data[zc][i]));
    }
  }
  const N = key.length;
  let info = {};
  let order = Array.from({ length: N }, (_, i) => i);
  if (zc) {
    const planes = [...new Set(zz.filter(Number.isFinite))].sort((a, b) => a - b);
    const z0 = z != null && planes.length && planes.includes(Number(z)) ? Number(z) : planes.length ? planes[Math.floor(planes.length / 2)] : 0.0;
    info = { zPlane: intOrFloat(z0), zPlanes: planes.map(intOrFloat) };
    // dictionary codes of the ids (first appearance)
    const codeOf = new Map(), code = new Float64Array(N);
    for (let i = 0; i < N; i++) { const k = key[i]; let c = codeOf.get(k); if (c === undefined) { c = codeOf.size; codeOf.set(k, c); } code[i] = c; }
    const has = blobs.map((g) => (g ? g.length : 0) > 9);
    const dz = zz.map((v) => Math.abs(v - z0));
    const o = order.slice().sort((a, b) => (code[a] - code[b]) || ((has[a] ? 0 : 1) - (has[b] ? 0 : 1)) || cmpNan(dz[a], dz[b]) || (a - b));
    const firsts = [];
    for (let k = 0; k < o.length; k++) if (k === 0 || code[o[k]] !== code[o[k - 1]]) firsts.push(o[k]);
    order = firsts.filter((i) => has[i]).sort((a, b) => a - b);
    let other = 0; for (const i of order) if (zz[i] !== z0) other++;
    info.otherPlane = other;
  }
  const outIds = [], rings = [];
  let holes = 0;
  for (const i of order) {
    const b = blobs[i];
    if (b == null) continue;
    const r = wkbOuterRings(b);
    holes += r.holes;
    for (const ring of r.rings) { outIds.push(key[i]); rings.push(ring); }
  }
  info.holes = holes;
  return { ...fromRingList(outIds, rings), info };
}
const cmpNan = (a, b) => (a !== a ? (b !== b ? 0 : 1) : b !== b ? -1 : a - b);

/** cellshapes.read_geojson: Polygons / MultiPolygons with a cell id property (or the feature id). */
export async function readGeojson(srcOrText, { idProp = null, skipTypes = null, numberMissing = false, geometry = 'geometry' } = {}) {
  const text = typeof srcOrText === 'string' ? srcOrText : await readText(srcOrText);
  const gj = pyLoads(text);
  const feats = gj && typeof gj === 'object' && !Array.isArray(gj) && gj.type === 'FeatureCollection' ? (gj.features || []) : [gj];
  const ids = [], rings = [];
  let holes = 0, noId = 0, skipped = 0, numbered = 0, k = 0;
  for (const f of feats) {
    const g = ((f || {})[geometry]) || {};
    const p = (f && f.properties) || {};
    if (skipTypes && skipTypes.includes(pyStr(p.objectType ?? '').toLowerCase())) { skipped++; continue; }
    k++;
    let cid;
    if (idProp) cid = p[idProp];
    else { const c = ID_COLUMNS.find((c) => c in p); cid = c !== undefined ? p[c] : f.id; }
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? (g.coordinates || []) : [];
    if (polys.length && cid == null) {
      if (!numberMissing) { noId++; continue; }
      cid = k; numbered++;
    }
    for (const poly of polys) {
      if (!poly || !poly.length) continue;
      holes += poly.length - 1;
      ids.push(pyStr(cid));
      const ring = poly[0];
      const r = new Float64Array(2 * ring.length);
      ring.forEach((pt, j) => { r[2 * j] = Number(pt[0]); r[2 * j + 1] = Number(pt[1]); });
      rings.push(r);
    }
  }
  const info = { holes, featuresWithoutId: noId };
  if (skipTypes) info.featuresSkipped = skipped;
  if (numberMissing) info.featuresNumbered = numbered;
  return { ...fromRingList(ids, rings), info };
}

/** cellshapes.xenium_cell_ids: (prefix, suffix) uint32 pairs -> "<8 letters a-p>-<suffix>"; else str(). */
export function xeniumCellIds(data, shape) {
  const out = [];
  if (shape.length === 2 && shape[1] === 2) {
    for (let i = 0; i < shape[0]; i++) {
      const p = Number(data[2 * i]), s = Number(data[2 * i + 1]);
      const hex = p.toString(16).padStart(8, '0');
      let t = '';
      for (const ch of hex) t += String.fromCharCode(97 + parseInt(ch, 16));
      out.push(`${t}-${s}`);
    }
    return out;
  }
  for (const v of data) out.push(asStr(v));
  return out;
}

/** cellshapes.read_xenium_zarr: { cell: { ids, start, xy }, nucleus: ... } in µm. `tree` is a src/input Tree. */
export async function readXeniumZarr(tree, root) {
  const z = await openZarr(tree, root);
  const has = async (p) => (await z.kind(p)) !== null;
  let ids = null;
  if (await has('cell_id')) { const a = await z.array('cell_id'); const r = await a.read(); ids = xeniumCellIds(r.data, r.shape); }
  const out = {};
  const rings = (v, vShape, nv, ci) => {
    const n = vShape[0], V = (vShape.slice(1).reduce((a, b) => a * b, 1)) / 2;
    const st = new Float64Array(n + 1);
    const cnt = new Int32Array(n);
    for (let i = 0; i < n; i++) { let c = Math.trunc(Number(nv[i])); c = c < 0 ? 0 : c > V ? V : c; cnt[i] = c; st[i + 1] = st[i] + c; }
    const xy = new Float64Array(2 * st[n]);
    let o = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < 2 * cnt[i]; j++) xy[o++] = Number(v[i * 2 * V + j]);
    const who = Array.from(ci, (c) => (ids && ids.length ? ids[Number(c)] : String(Number(c))));
    return { ids: who, start: st, xy };
  };
  if (await has('polygon_sets')) {
    const names = (await z.attrs('polygon_sets')).polygon_set_names || (await z.attrs('')).polygon_set_names || ['nucleus', 'cell'];
    for (let i = 0; i < names.length; i++) {
      const g = `polygon_sets/${i}`;
      if (!(await has(g))) continue;
      const nvA = await (await z.array(`${g}/num_vertices`)).read();
      const n = nvA.shape[0];
      const ci = (await has(`${g}/cell_index`)) ? (await (await z.array(`${g}/cell_index`)).read()).data : Array.from({ length: n }, (_, k) => k);
      const vA = await (await z.array(`${g}/vertices`)).read();
      out[String(names[i]).toLowerCase().includes('nucle') ? 'nucleus' : 'cell'] = rings(vA.data, vA.shape, nvA.data, ci);
    }
  } else if (await has('polygon_vertices')) {
    const pv = await (await z.array('polygon_vertices')).read(), pn = await (await z.array('polygon_num_vertices')).read();
    const [, nc, w] = pv.shape;
    ['nucleus', 'cell'].forEach((name, i) => {
      out[name] = rings(pv.data.subarray(i * nc * w, (i + 1) * nc * w), [nc, w], pn.data.subarray(i * nc, (i + 1) * nc), Array.from({ length: nc }, (_, k) => k));
    });
  }
  return out;
}

/** cellshapes.read_merscope_hdf5: files = sources of cell_boundaries/feature_data_*.hdf5 (sorted here). */
export async function readMerscopeHdf5(files, { z = null } = {}) {
  const sorted = files.slice().sort((a, b) => cmpCodepoint(a.name, b.name));
  const ids = [], rings = [], planes = new Set();
  let other = 0;
  for (const f of sorted) {
    const h = await openH5(await resolved(f));
    try {
      if (h.kind('featuredata') !== 'group') continue;
      for (const cid of h.keys('featuredata').slice().sort(cmpCodepoint)) {
        const gp = `featuredata/${cid}`;
        const zs = h.keys(gp).filter((k) => k.startsWith('zIndex_') && h.keys(`${gp}/${k}`).length).map((k) => parseInt(k.split('_')[1], 10)).sort((a, b) => a - b);
        if (!zs.length) continue;
        zs.forEach((v) => planes.add(v));
        const z0 = z != null ? z : zs[Math.floor(zs.length / 2)];
        let zk = zs[0];
        for (const v of zs) if (Math.abs(v - z0) < Math.abs(zk - z0) || (Math.abs(v - z0) === Math.abs(zk - z0) && v < zk)) zk = v;
        if (zk !== z0) other++;
        for (const pk of h.keys(`${gp}/zIndex_${zk}`).slice().sort(cmpCodepoint)) {
          const c = h.read(`${gp}/zIndex_${zk}/${pk}/coordinates`);
          ids.push(String(cid));
          rings.push(Float64Array.from(c, Number));
        }
      }
    } finally { h.close(); }
  }
  const pl = [...planes].sort((a, b) => a - b);
  const zp = z != null ? z : (pl.length ? pl[Math.floor(pl.length / 2)] : null);
  return { ...fromRingList(ids, rings), info: { files: sorted.length, zPlane: zp, zPlanes: pl, otherPlane: other } };
}

/** cellshapes.read_cell_border: Stereo-seq cell bin GEF -> { cx, cy, start, off } or null. */
export async function readCellBorder(src) {
  const h = await openH5(await resolved(src));
  try {
    if (h.kind('cellBin') !== 'group' || !h.has('cellBin/cellBorder')) return null;
    const info = h.info('cellBin/cellBorder');
    const [n, k] = info.shape;
    const cell = h.readCompound('cellBin/cell', undefined, ['x', 'y']);
    const cx = Float64Array.from(cell.x, Number), cy = Float64Array.from(cell.y, Number);
    const start = new Float64Array(n + 1);
    const off = new Grow(Float64Array, 1 << 16);
    const step = 1 << 16;
    for (let r0 = 0; r0 < n; r0 += step) {
      const r1 = Math.min(n, r0 + step);
      const b = h.read('cellBin/cellBorder', [[r0, r1], [0, k], [0, 2]]);
      for (let i = r0; i < r1; i++) {
        let c = 0;
        for (let j = 0; j < k; j++) {
          const p = ((i - r0) * k + j) * 2;
          const x = Number(b[p]), y = Number(b[p + 1]);
          if (x !== 32767 && y !== 32767) { off.push(x); off.push(y); c++; }
        }
        start[i + 1] = start[i] + c;
      }
    }
    return { cx, cy, start, off: off.take().slice(0, 2 * start[n]) };
  } finally { h.close(); }
}
