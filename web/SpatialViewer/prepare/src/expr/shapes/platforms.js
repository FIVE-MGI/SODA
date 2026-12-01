// Platform glue of reference/soda-main/cellshapes.py: each platform's outline files -> ShapeSet[] in
// full-resolution image pixels, through the same transform as the cell centroids.
//
//   xeniumSets({ tree, folder, um, log })                         cell / nucleus_boundaries, else cells.zarr(.zip)
//   merscopeFind(paths, inp) / merscopeSets({ tree, paths, inp, frame, z, log })
//   stereoseqSets({ source, fileOffset, offset, imageScale, log })
//   cosmxSets({ plan, cells, tree, readLabels, log })            polygons file, else traced CellLabels
//   readBoundaries(src, idCol) / userSets({ cellFile, nucleusFile, units, manifest, idCol, log })
//
// `tree` is a src/input Tree (openInputs) or anything with has(path), file(path), stream(path, opts).

import { ShapeSet, TRACE_TOL_PX } from './write.js';
import { simplify, traceLabels } from './geom.js';
import { readVertexTable, readWkbTable, readGeojson, readXeniumZarr, readMerscopeHdf5, readCellBorder } from './readers.js';
import { parquetOf, tableNames, csvColumns, csvHeaderRaw, normHeader, isParquet, pick, baseName } from './io.js';
import { pyFloat } from '../pyjson.js';
import { cmpCodepoint } from '../num.js';

const join = (a, b) => (a ? `${a.replace(/\/+$/, '')}/${b}` : b);
const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/**
 * A lazy file handle for a tree path: name, size, read(), stream({ gunzip }), resolve(). A path relative to
 * the tree's root folder (treeEntries() paths) is accepted too, and so is a Map path -> treeEntries() entry
 * (merscope.js / cosmx.js `P.entries`).
 */
export function fileOf(tree, path) {
  if (tree instanceof Map) {
    const e = tree.get(path);
    if (!e) throw new Error(`${path}: not in the file list`);
    return e.source;
  }
  if (tree.root && tree.has && !tree.has(path) && tree.has(join(tree.root, path))) path = join(tree.root, path);
  let p = null;
  const resolve = () => (p ??= tree.file(path));
  const info = tree.info ? tree.info(path) : null;
  return {
    name: baseName(path), size: info ? info.size : undefined, path, resolve,
    async read(o, n) { return (await resolve()).read(o, n); },
    stream: (opts) => tree.stream(path, opts),
  };
}

function scaled(xy, f) { const o = new Float64Array(xy.length); for (let i = 0; i < xy.length; i++) o[i] = xy[i] / f; return o; }

/** cellshapes.xenium_sets: Xenium's µm frame starts at the image's top-left corner, pixel = µm / pixel size. */
export async function xeniumSets({ tree, folder = '', um, log = () => {} }) {
  const out = [];
  let zarrSets = null;
  for (const key of ['cell', 'nucleus']) {
    const f = [`${key}_boundaries.parquet`, `${key}_boundaries.csv.gz`, `${key}_boundaries.csv`].map((n) => join(folder, n)).find((p) => tree.has(p));
    if (f) {
      const r = await readVertexTable(fileOf(tree, f), { idCol: 'cell_id', xCol: 'vertex_x', yCol: 'vertex_y' });
      out.push(new ShapeSet(key, r.start, scaled(r.xy, um), { ids: r.ids, source: baseName(f) }));
      continue;
    }
    if (zarrSets === null) {
      const z = ['cells.zarr.zip', 'cells.zarr'].map((n) => join(folder, n)).find((p) => tree.has(p) || hasDir(tree, p));
      try {
        zarrSets = z ? await readXeniumZarr(tree, z) : {};
      } catch (e) {
        log(`[outlines] WARNING ${baseName(z)}: outlines not read (${e.name}: ${e.message})`);
        zarrSets = {};
      }
    }
    if (zarrSets[key]) {
      const r = zarrSets[key];
      out.push(new ShapeSet(key, r.start, scaled(r.xy, um), { ids: r.ids, source: 'cells.zarr.zip' }));
    }
  }
  if (!out.length) log('[outlines] no cell outlines: cell_boundaries.parquet / .csv.gz or cells.zarr.zip not found; cells are drawn as dots');
  return out;
}
function hasDir(tree, p) {
  try { const c = tree.children(p); return !!(c && (c.dirs.length || c.files.length)); } catch (_) { return false; }
}

const MERSCOPE_FILES = /^(cell_boundaries|.*micron_space)\.parquet$/i;

/**
 * cellshapes.merscope_find: paths = every file path of the tree (relative, '/'); inp = { cells, matrix,
 * transcripts } paths. Looked for beside the cell tables, then the transcripts, and one folder up.
 * Returns { kind: 'parquet', path } | { kind: 'hdf5', dir, files } | null.
 */
export function merscopeFind(paths, inp) {
  const seen = new Set(), dirs = [];
  for (const k of ['cells', 'matrix', 'transcripts']) {
    const p = inp[k];
    if (!p) continue;
    for (const d of [parentOf(p), parentOf(parentOf(p))]) if (!seen.has(d)) { seen.add(d); dirs.push(d); }
  }
  const inDir = (d) => paths.filter((p) => parentOf(p) === d);
  for (const d of dirs) {
    const files = inDir(d).filter((p) => MERSCOPE_FILES.test(baseName(p)))
      .sort((a, b) => {
        const ka = !baseName(a).toLowerCase().startsWith('cell_boundaries'), kb = !baseName(b).toLowerCase().startsWith('cell_boundaries');
        return (ka - kb) || cmpCodepoint(baseName(a).toLowerCase(), baseName(b).toLowerCase());
      });
    if (files.length) return { kind: 'parquet', path: files[0] };
  }
  for (const d of dirs) {
    const h = join(d, 'cell_boundaries');
    const files = inDir(h).filter((p) => /^feature_data_.*\.hdf5$/.test(baseName(p)));
    if (files.length) return { kind: 'hdf5', dir: h, files };
  }
  return null;
}

/** cellshapes.merscope_sets: frame.toPx(x, y) -> [px, py] (merscope.js Frame). */
export async function merscopeSets({ tree, paths = null, inp, frame, z = null, log = () => {} }) {
  const all = paths || (tree instanceof Map ? [...tree.keys()] : tree.list().map((i) => i.path));
  const found = merscopeFind(all, inp);
  if (!found) {
    log('[outlines] no cell outlines: cell_boundaries.parquet, *_micron_space.parquet or cell_boundaries/*.hdf5 not found; cells are drawn as dots');
    return [];
  }
  let r, source;
  if (found.kind === 'parquet') {
    r = await readWkbTable(fileOf(tree, found.path), { z });
    source = baseName(found.path).toLowerCase().startsWith('cell_boundaries') ? 'cell_boundaries.parquet' : 'micron_space.parquet';
  } else {
    r = await readMerscopeHdf5(found.files.map((p) => fileOf(tree, p)), { z });
    source = 'cell_boundaries/*.hdf5';
  }
  const xy = new Float64Array(r.xy.length);
  for (let i = 0; i < xy.length; i += 2) { const [px, py] = frame.toPx(r.xy[i], r.xy[i + 1]); xy[i] = px; xy[i + 1] = py; }
  if (r.info.otherPlane) log(`[outlines] ${r.info.otherPlane} cells have no outline in z-plane ${r.info.zPlane}: their nearest plane is used`);
  return [new ShapeSet('cell', r.start, xy, { ids: r.ids, source, info: r.info })];
}

/** cellshapes.stereoseq_sets: border points are DNBs placed like the cell itself; rows = the file's cells in order. */
export async function stereoseqSets({ source, fileOffset, offset, imageScale, log = () => {} }) {
  const got = await readCellBorder(source);
  if (!got) { log('[outlines] no cell outlines: the cell bin GEF has no cellBin/cellBorder; cells are drawn as dots'); return []; }
  const { cx, cy, start, off } = got;
  const n = cx.length;
  const xy = new Float64Array(off.length);
  for (let r = 0; r < n; r++) for (let v = start[r]; v < start[r + 1]; v++) {
    xy[2 * v] = (cx[r] + off[2 * v] + fileOffset[0] + 0.5 - offset[0]) * imageScale;
    xy[2 * v + 1] = (cy[r] + off[2 * v + 1] + fileOffset[1] + 0.5 - offset[1]) * imageScale;
  }
  return [new ShapeSet('cell', start, xy, { rows: Float64Array.from({ length: n }, (_, i) => i), source: 'cellBin/cellBorder',
    info: { note: 'border points are DNB centres: the outline runs through the outermost DNBs of the cell' } })];
}

/**
 * cellshapes.cosmx_sets. plan = the CosMx plan: { inp: { polygons: path|null, images: { labels: { fov: path } } },
 * frame: { ax, bx, ay, by }, fov: { signs: [sx, sy], flip: [fx, fy], origins: { fov: [x, y] } },
 * mosaic: { tiles: { fov: [?, x, y] }, fovSize: [W, H] } }; cells = { fov, cell_ID } per matrix row.
 * readLabels(path) -> { data (typed array H x W), width, height } (the CellLabels TIFF, e.g. via src/tiff).
 */
export async function cosmxSets({ plan: P, cells, tree, readLabels, log = () => {} }) {
  const n = cells.fov.length;
  const K = (f, c) => Number(f) * 4294967296 + Number(c);
  const rowMap = new Map();
  // np.argsort(key, stable) + searchsorted: the first matrix row of a (fov, cell) key
  for (let i = 0; i < n; i++) { const k = K(cells.fov[i], cells.cell_ID[i]); if (!rowMap.has(k)) rowMap.set(k, i); }
  const rowOf = (f, c) => { const v = rowMap.get(K(f, c)); return v === undefined ? -1 : v; };
  const toPx = (x, y) => [x * P.frame.ax + P.frame.bx, y * P.frame.ay + P.frame.by];
  const poly = P.inp.polygons;
  if (poly) {
    const src = fileOf(tree, poly);
    const names = await tableNames(src);
    const fc = pick(names, 'fov', 'FOV'), cc = pick(names, 'cellID', 'cell_ID', 'cell_id');
    const xc = pick(names, 'x_global_px', 'x_slide_px'), yc = pick(names, 'y_global_px', 'y_slide_px');
    if (fc && cc && xc && yc) {
      const F = [], C = [], X = [], Y = [];
      if (isParquet(src)) {
        const pq = await parquetOf(src);
        for await (const b of pq.batches({ columns: [fc, cc, xc, yc], int64: 'number' }))
          for (let i = 0; i < b.rows; i++) { F.push(Math.trunc(Number(b.data[fc][i]))); C.push(Math.trunc(Number(b.data[cc][i]))); X.push(Number(b.data[xc][i])); Y.push(Number(b.data[yc][i])); }
      } else {
        const header = normHeader(await csvHeaderRaw(src));
        const cols = [{ name: 'f', index: header.indexOf(fc), type: 'f64' }, { name: 'c', index: header.indexOf(cc), type: 'f64' },
          { name: 'x', index: header.indexOf(xc), type: 'f64' }, { name: 'y', index: header.indexOf(yc), type: 'f64' }];
        for await (const b of csvColumns(src, header, cols))
          for (let i = 0; i < b.n; i++) { F.push(Math.trunc(b.data.f[i])); C.push(Math.trunc(b.data.c[i])); X.push(b.data.x[i]); Y.push(b.data.y[i]); }
      }
      const starts = [0], rows = [];
      for (let i = 0; i < F.length; i++) {
        if (i > 0 && K(F[i], C[i]) !== K(F[i - 1], C[i - 1])) starts.push(i);
      }
      for (const s of starts) rows.push(rowOf(F[s], C[s]));
      starts.push(F.length);
      const xy = new Float64Array(2 * F.length);
      for (let i = 0; i < F.length; i++) { const [px, py] = toPx(X[i], Y[i]); xy[2 * i] = px; xy[2 * i + 1] = py; }
      return [new ShapeSet('cell', Float64Array.from(starts), xy, { rows: Float64Array.from(rows), source: 'polygons file' })];
    }
    log(`[outlines] ${baseName(poly)}: no fov / cellID / x_global_px / y_global_px columns (found ${names.slice(0, 8)}); trying the CellLabels images`);
  }
  const labels = (P.inp.images && P.inp.images.labels) || {};
  const fov = P.fov;
  if (!Object.keys(labels).length || !fov) { log('[outlines] no cell outlines: no polygons file and no CellLabels images; cells are drawn as dots'); return []; }
  const t0 = Date.now();
  const [sx, sy] = fov.signs, [fx, fy] = fov.flip, origins = fov.origins;
  const mos = P.mosaic || {};
  const tiles = mos.tiles || {};
  const rowsAll = [], starts = [], xys = [];
  let holes = 0, nv = 0;
  const tol = TRACE_TOL_PX * Math.abs(P.frame.ax);
  const fovs = Object.keys(labels).map(Number).sort((a, b) => a - b);
  for (const f of fovs) {
    if (!(f in origins)) continue;
    const { data, width: W, height: H } = await readLabels(labels[f]);
    const t = traceLabels(data, H, W);
    holes += t.holes;
    const xy = new Float64Array(t.xy.length);
    const fs = mos.fovSize || [];
    if (f in tiles && fs.length === 2 && fs[0] === W && fs[1] === H) {
      for (let i = 0; i < xy.length; i += 2) { xy[i] = tiles[f][1] + t.xy[i]; xy[i + 1] = tiles[f][2] + t.xy[i + 1]; }
    } else {
      for (let i = 0; i < xy.length; i += 2) {
        const lx = fx ? W - t.xy[i] : t.xy[i], ly = fy ? H - t.xy[i + 1] : t.xy[i + 1];
        const [px, py] = toPx(sx * lx + origins[f][0], sy * ly + origins[f][1]);
        xy[i] = px; xy[i + 1] = py;
      }
    }
    const [st, pts] = simplify(t.start, xy, tol);
    for (const l of t.labels) rowsAll.push(rowOf(f, l));
    for (let r = 1; r < st.length; r++) starts.push(st[r] + nv);
    xys.push(pts);
    nv += pts.length / 2;
  }
  if (!xys.length) { log('[outlines] no cell outlines: no CellLabels image belongs to a FOV with a position'); return []; }
  const xy = new Float64Array(2 * nv);
  let o = 0; for (const p of xys) { xy.set(p, o); o += p.length; }
  log(`[outlines] traced ${starts.length} outlines from the CellLabels images of ${xys.length} FOVs  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  return [new ShapeSet('cell', Float64Array.from([0, ...starts]), xy, { rows: Float64Array.from(rowsAll), source: 'CellLabels images (traced)',
    tolPxMin: tol, info: { holes, traced: true, traceTolerancePx: pyFloat(TRACE_TOL_PX) } })];
}

/** cellshapes.read_boundaries: a lab's own file by its type. Returns { ids, start, xy, info, what }. */
export async function readBoundaries(src, idCol = null) {
  const low = (src.name || '').toLowerCase();
  if (low.endsWith('.geojson') || low.endsWith('.json')) return { ...(await readGeojson(src, { idProp: idCol })), what: 'GeoJSON polygons' };
  if (low.endsWith('.parquet')) {
    const pq = await parquetOf(src);
    // pa.types.is_binary: a BYTE_ARRAY column without a string / json / enum annotation
    const binary = pq.schema.some((f) => f.type === 'BYTE_ARRAY' && !f.nested && !f.logicalType && !f.convertedType);
    if (binary) return { ...(await readWkbTable(src, { idCol })), what: 'parquet with WKB geometry' };
  }
  if (low.endsWith('.parquet') || low.endsWith('.csv') || low.endsWith('.csv.gz')) return { ...(await readVertexTable(src, { idCol })), info: {}, what: 'vertex table' };
  throw new Error(`${src.name}: expected .geojson, .parquet, .csv or .csv.gz`);
}

/** cellshapes.user_sets: units 'px' | 'um' | 'frame' (manifest.frame.affine). files: ByteSources or null. */
export async function userSets({ cellFile = null, nucleusFile = null, units = 'px', manifest, idCol = null, log = () => {} }) {
  const um = manifest.pixelSizeUm != null ? Number(manifest.pixelSizeUm) : null;
  const A = (manifest.frame || {}).affine;
  if (units === 'um' && !um) throw new Error('[outlines] --boundary-units um needs the dataset\'s pixel size');
  if (units === 'frame' && !A) throw new Error('[outlines] --boundary-units frame: this dataset\'s manifest has no `frame` (CosMx / MERSCOPE have one)');
  const out = [];
  for (const [key, f] of [['cell', cellFile], ['nucleus', nucleusFile]]) {
    if (!f) continue;
    const r = await readBoundaries(f, idCol);
    let xy = r.xy;
    if (units === 'um') xy = scaled(xy, um);
    else if (units === 'frame') {
      const a = A.map((row) => row.map(Number));
      xy = new Float64Array(r.xy.length);
      for (let i = 0; i < xy.length; i += 2) {
        const x = r.xy[i], y = r.xy[i + 1];
        xy[i] = a[0][0] * x + a[0][1] * y + a[0][2]; xy[i + 1] = a[1][0] * x + a[1][1] * y + a[1][2];
      }
    }
    out.push(new ShapeSet(key, r.start, xy, { ids: r.ids, source: `${r.what} (own file)`, info: r.info }));
  }
  return out;
}
