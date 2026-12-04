// Element Biosciences AVITI24 cell profiling (Teton) output -> the flowcell stains + a cells layer (protein
// counts per cell) + cell / nucleus outlines + the protein polonies as molecules, plus the wells as cell groups.
//
//   const P = await planElement({ tree, src, noCells, noTranscripts, log })
//     tree = a src/input Tree (a folder, or the .tar Element sends, read as it is); src = the output folder in it
//     P.pixelSizeUm, P.width, P.height, P.image = { source: ImageSource, colors }   the 6-stain OME-Zarr
//   const r = await finishElement(P, { width, height, noOutlines, scratch, budgetBytes })
//     r.layers = [ExprLayer 'cells'], r.molecules = MoleculeWriter (unfinished), r.moleculesMeta,
//     r.groups = { obs: [{ name, data }] } (Well, Well label, Guide gene: SODA's own-clusters CSV),
//     r.manifest = { pixelSizeUm, frame }, r.datasetKind = 'element'
//
// The output (Cells2Stats 1.x, cyto.viz file_version 1.1):
//   visualization/cyto.viz                     JSON: tiles [{name, location {x, y}}] in flowcell pixels,
//                                              img_config {prescaling, gutter}, pixel_micron_ratio (µm per raw pixel),
//                                              imaging_targets (stains), protein_targets [{target_name, step_name}]
//   visualization/multiscale_flowcell.zarr/flowcell   OME-Zarr 0.4 (c, y, x) uint8: the stains, raw pixels / prescaling
//   RawCellStats.parquet | .csv                one row per cell: Cell (unique in the run), Well, WellLabel, Tile, X, Y
//                                              (raw pixels inside the tile), AreaUm, <target>.<step> counts, ...
//   visualization/cells/{cell,nuclear}_boundary/0/<x>/<y>.parquet   outlines in flowcell pixels (Cell = the same id)
//   visualization/locations/<target>_<step>_locations.json.gz       [[x, y], ...] polonies in flowcell pixels
// Flowcell pixel of a cell: tile.location + gutter / 2 + (X, Y) / prescaling (checked against the outlines: the
// outline centres sit within half a pixel of it, median).

import { openParquet } from '../input/index.js';
import { inputReaders } from '../expr/readers.js';
import { createCsrBuilder } from '../expr/csr.js';
import { FileProblem } from '../input/errors.js';
import { buildCellLayer } from '../expr/layer.js';
import { MoleculeWriter } from '../expr/molecules.js';
import { cmpCodepoint, median } from '../expr/num.js';
import { pyFloat } from '../expr/pyjson.js';
import { openImage as openNgff } from './stdformats/ngff.js';

export const PLATFORM = 'element';
export const VIZ = 'visualization/cyto.viz';
export const ZARR = 'visualization/multiscale_flowcell.zarr';
export const CONTROLS = ['unassigned'];
const LOC_RX = /^(.+)_([^_]+)_locations\.json(\.gz)?$/i;
// the stains' colours by name (the file gives white for all six)
const STAIN_COLORS = [[/nucle|dapi|hoechst/i, '#3d7dff'], [/membrane/i, '#ff4d4d'], [/actin|phalloidin/i, '#3ddc5a'],
  [/reticulum|\ber\b/i, '#ffc21a'], [/golgi/i, '#e04dff'], [/mito/i, '#2de0e0']];
const SPARE = ['#ffffff', '#ff8c1a', '#a0a0ff', '#80ff80'];

const join = (a, b) => (a ? `${a.replace(/\/+$/, '')}/${b}` : b);
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
export const isControl = (name) => CONTROLS.includes(String(name).trim().toLowerCase());

/** The colour of each stain, by its name. */
export function stainColors(names) {
  let k = 0;
  return names.map((n) => (STAIN_COLORS.find(([rx]) => rx.test(n)) || [null, SPARE[k++ % SPARE.length]])[1]);
}

/** cyto.viz -> { tiles: Map name -> [x, y], prescaling, gutter, rawUm, stains, proteins: [{ name, step }] }. */
export function readViz(j) {
  const cfg = j.img_config || {};
  const tiles = new Map();
  for (const t of j.tiles || []) if (t && t.name && t.location) tiles.set(String(t.name), [Number(t.location.x), Number(t.location.y)]);
  const prescaling = Number(cfg.prescaling) || 1.0;
  const gutter = Number(cfg.gutter) || 0;
  const rawUm = Number(j.pixel_micron_ratio);
  if (!(rawUm > 0)) throw new FileProblem('cyto.viz has no pixel_micron_ratio, so the scale is not known. Use the cyto.viz that came with the run.');
  if (!tiles.size) throw new FileProblem('cyto.viz lists no tiles, so the cells cannot be placed. Use the cyto.viz that came with the run.');
  const proteins = (j.protein_targets || []).map((p) => ({ name: String(p.target_name), step: String(p.step_name) }));
  return { tiles, prescaling, gutter, rawUm, stains: (j.imaging_targets || []).map(String), proteins, runName: j.run_name || null };
}

/** The flowcell pixel of a point at (X, Y) raw pixels in a tile (null: tile not in cyto.viz). */
export function tileToFlowcell(V, tile, X, Y) {
  const t = V.tiles.get(tile);
  if (!t) return null;
  const h = V.gutter / 2;
  return [t[0] + h + X / V.prescaling, t[1] + h + Y / V.prescaling];
}

/** The files of an Element output under `src` (paths in the tree). */
export function findInputs(tree, src = '') {
  const has = (p) => tree.has(join(src, p));
  const kids = (p) => { try { return tree.children(join(src, p)); } catch (_) { return { dirs: [], files: [] }; } };
  const inp = { src, viz: has(VIZ) ? join(src, VIZ) : null, cells: null, zarr: null, locations: [], boundaries: { cell: [], nucleus: [] } };
  inp.cells = ['RawCellStats.parquet', 'visualization/RawCellStats.parquet', 'RawCellStats.csv'].map((n) => join(src, n)).find((p) => tree.has(p)) || null;
  const zk = kids(ZARR);
  const img = zk.dirs.find((d) => tree.has(join(src, `${ZARR}/${d}/.zattrs`)) || tree.has(join(src, `${ZARR}/${d}/zarr.json`)));
  if (img) inp.zarr = join(src, `${ZARR}/${img}`);
  else if (tree.has(join(src, `${ZARR}/.zattrs`))) inp.zarr = join(src, ZARR);
  for (const f of kids('visualization/locations').files) {
    const m = LOC_RX.exec(baseOf(f.path));
    if (m && f.size > 0) inp.locations.push({ path: f.path, target: m[1], step: m[2], size: f.size });
  }
  inp.locations.sort((a, b) => cmpCodepoint(a.target, b.target));
  const pre = join(src, 'visualization/cells/');
  for (const it of tree.list()) {
    if (!it.path.startsWith(pre) || it.type !== 'file' || !(it.size > 0) || !/\.parquet$/i.test(it.path)) continue;
    const m = /^(cell|nuclear)_boundary\/0\//.exec(it.path.slice(pre.length));
    if (m) inp.boundaries[m[1] === 'cell' ? 'cell' : 'nucleus'].push(it.path);
  }
  for (const k of ['cell', 'nucleus']) inp.boundaries[k].sort(cmpCodepoint);
  return inp;
}

// ---------------------------------------------------------------- cells
const F32MAX = 3.4028234663852886e38;

async function cellTable(tree, path) {
  if (/\.parquet$/i.test(path)) {
    const pq = await openParquet(await tree.file(path));
    return { columns: pq.columns, async *batches(cols, types) { for await (const b of pq.batches({ columns: cols, int64: 'string' })) yield { n: b.data[cols[0]].length, data: b.data }; } };
  }
  const r = await inputReaders().csv(await tree.file(path));
  const header = r.header.map((h) => String(h).trim());
  return {
    columns: header,
    async *batches(cols, types) {
      const spec = cols.map((name) => ({ name, index: header.indexOf(name), type: types[name] || 'float32' }));
      for await (const b of r.batches(spec)) yield b;
    },
  };
}

/**
 * RawCellStats -> { ids, xyPx (flowcell pixels), matrix (proteins x cells), genes, groups (obs CSV text),
 * diameterUm }. Proteins: the cyto.viz protein targets as `<target>.<step>` columns (whole-cell counts),
 * Unassigned left out.
 */
export async function readCells(tree, inp, V, { scratch = null, budgetBytes, log = () => {} } = {}) {
  const t = await cellTable(tree, inp.cells);
  const has = new Set(t.columns);
  for (const c of ['Cell', 'Tile', 'X', 'Y'])
    if (!has.has(c)) throw new FileProblem(`${baseOf(inp.cells)} has no ${c} column, so the cells cannot be placed. Use the RawCellStats file Element made.`);
  let targets = V.proteins.filter((p) => has.has(`${p.name}.${p.step}`));
  if (!targets.length) {      // no cyto.viz targets as columns: every '<name>.B<nn>' count column
    targets = t.columns.map((c) => /^(.+)\.(B\d+)$/.exec(c)).filter((m) => m && !/_Nuclear$/.test(m[1])).map((m) => ({ name: m[1], step: m[2] }));
  }
  const keep = targets.filter((p) => !isControl(p.name));
  if (!keep.length) throw new FileProblem(`${baseOf(inp.cells)} has no protein count columns (like AKT1.B05). Use the RawCellStats file Element made.`);
  const genes = keep.map((p) => p.name);
  const pcols = keep.map((p) => `${p.name}.${p.step}`);
  const gcols = [['Well', 'Well'], ['WellLabel', 'Well label']].filter(([c]) => has.has(c));
  const guide = t.columns.find((c) => /^Gene\.[^.]+\.B\d+$/.test(c));
  if (guide) gcols.push([guide, 'Guide gene']);
  const area = has.has('AreaUm') ? 'AreaUm' : null;
  const types = { Cell: 'string', Tile: 'string', X: 'float64', Y: 'float64' };
  for (const [c] of gcols) types[c] = 'string';
  if (area) types[area] = 'float64';
  const bld = createCsrBuilder({ nMajor: genes.length, nMinor: 0, scratch, budgetBytes, name: 'element-cells' });
  const ids = [], xy = [], areas = [], groupRows = [];
  const gm = new Int32Array(genes.length), val = new Float32Array(genes.length);
  let row = 0, offTile = 0;
  const cols = ['Cell', 'Tile', 'X', 'Y', ...(area ? [area] : []), ...gcols.map(([c]) => c), ...pcols];
  for await (const b of t.batches(cols, types)) {
    const d = b.data, pc = pcols.map((c) => d[c]);
    for (let i = 0; i < b.n; i++) {
      const id = String(d.Cell[i]).trim();
      ids.push(id);
      const p = tileToFlowcell(V, String(d.Tile[i]), Number(d.X[i]), Number(d.Y[i]));
      if (p) xy.push(p[0], p[1]); else { xy.push(NaN, NaN); offTile++; }
      if (area) areas.push(Number(d[area][i]));
      groupRows.push(gcols.map(([c]) => csvCell(d[c][i])));
      let n = 0;
      for (let j = 0; j < pc.length; j++) {
        let v = Number(pc[j][i]);
        if (v !== v) v = 0; else if (v === Infinity) v = F32MAX;
        if (v !== 0) { gm[n] = j; val[n] = v; n++; }
      }
      await bld.add(row++, gm, val, n);
    }
  }
  bld.nMinor = row;
  const matrix = await bld.finish();
  const dia = areas.filter((a) => a > 0 && Number.isFinite(a)).map((a) => 2 * Math.sqrt(a / Math.PI));
  const diameterUm = dia.length ? median(Float64Array.from(dia)) : null;
  const header = ['cell', ...gcols.map(([, n]) => n)].join(',');
  const groups = gcols.length ? { obs: [{ name: 'element_wells.csv', data: new TextEncoder().encode(header + '\n' + ids.map((id, i) => [id, ...groupRows[i]].join(',')).join('\n') + '\n') }] } : null;
  log(`[element] cells: ${row} in ${baseOf(inp.cells)}; ${genes.length} proteins${targets.length > keep.length ? ` (${targets.length - keep.length} Unassigned left out)` : ''}, nnz ${matrix.nnz}`
    + (diameterUm ? `, median cell ${diameterUm.toFixed(1)} µm across` : ''));
  if (offTile) log(`[element]   WARNING ${offTile} cells are on tiles cyto.viz does not list: no position`);
  return { ids, xyPx: Float64Array.from(xy), matrix, genes, groups, diameterUm };
}
const csvCell = (v) => { const s = v == null ? '' : String(v).trim(); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

// ---------------------------------------------------------------- outlines
/** The level-0 outline files -> ShapeSet[] (flowcell pixels, ids = Cell); a cell cut by a file edge is kept once. */
export async function readOutlines(tree, inp, { log = () => {} } = {}) {
  const { ShapeSet } = await import('../expr/shapes/write.js');
  const out = [];
  for (const key of ['cell', 'nucleus']) {
    const files = inp.boundaries[key];
    if (!files.length) continue;
    const seen = new Set(), ids = [], start = [0], xy = [];
    for (const f of files) {
      const pq = await openParquet(await tree.file(f));
      if (!pq.columns.includes('Cell') || !pq.columns.includes('geometry')) continue;
      for await (const b of pq.batches({ columns: ['Cell', 'geometry'], int64: 'string' })) {
        const cs = b.data.Cell, gs = b.data.geometry;
        for (let i = 0; i < cs.length; i++) {
          const id = String(cs[i]), g = gs[i];
          if (seen.has(id) || !g || g.length < 3) continue;
          seen.add(id); ids.push(id);
          for (const p of g) xy.push(Number(p.x), Number(p.y));
          start.push(xy.length / 2);
        }
      }
    }
    if (ids.length) out.push(new ShapeSet(key, start, Float64Array.from(xy), { ids, source: `${key === 'cell' ? 'cell' : 'nuclear'}_boundary (${files.length} files)` }));
  }
  if (!out.length) log('[outlines] no cell outlines: visualization/cells/cell_boundary not found; cells are drawn as dots');
  return out;
}

// ---------------------------------------------------------------- polonies
/** Every [x, y] pair of a locations JSON ([[x, y], ...]), parsed straight from the bytes (no big strings). */
export function* locationPairs(bytes) {
  let num = 0, frac = 0, scale = 1, neg = false, inNum = false, dot = false, exp = false, expV = 0, expNeg = false, x = NaN, k = 0;
  const end = () => {
    let v = num + frac / scale;
    if (exp) v *= 10 ** (expNeg ? -expV : expV);
    if (neg) v = -v;
    num = 0; frac = 0; scale = 1; neg = false; inNum = false; dot = false; exp = false; expV = 0; expNeg = false;
    return v;
  };
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c >= 48 && c <= 57) {
      inNum = true;
      if (exp) expV = expV * 10 + (c - 48); else if (dot) { frac = frac * 10 + (c - 48); scale *= 10; } else num = num * 10 + (c - 48);
    } else if (c === 46) { dot = true; inNum = true; } else if (c === 45) { if (exp) expNeg = true; else neg = true; inNum = true; } else if ((c === 101 || c === 69) && inNum) exp = true;
    else if (c === 43 && exp) { /* e+ */ } else if (inNum) {
      const v = end();
      if (k === 0) { x = v; k = 1; } else { k = 0; yield [x, v]; }
    }
  }
}

async function streamPolonies(tree, inp, V, imageSize, um, { scratch = null, budgetBytes, log = () => {} } = {}) {
  const locs = inp.locations;
  const names = locs.map((l) => l.target);
  const keep = names.map((n) => !isControl(n));
  const w = new MoleculeWriter(names, imageSize, um, { keep, scratch, budgetBytes, log });
  let n = 0;
  for (let g = 0; g < locs.length; g++) {
    if (!keep[g]) continue;
    const bytes = await tree.bytes(locs[g].path, { gunzip: true, maxBytes: 1 << 30 });
    const B = 1 << 16;
    let gid = new Int32Array(B).fill(g), xs = new Float64Array(B), ys = new Float64Array(B), k = 0;
    for (const [x, y] of locationPairs(bytes)) {
      xs[k] = x * um; ys[k] = y * um; k++;
      if (k === B) { await w.add(gid, xs, ys, k); n += k; k = 0; xs = new Float64Array(B); ys = new Float64Array(B); }
    }
    if (k) { await w.add(gid, xs, ys, k); n += k; }
  }
  w.rowsRead = n;
  log(`[element] polonies: ${n} from ${keep.filter(Boolean).length} targets${keep.some((v) => !v) ? ' (Unassigned left out)' : ''}`);
  return w;
}

// ---------------------------------------------------------------- plan / finish
export async function planElement({ tree, src = '', noCells = false, noTranscripts = false, log = () => {} }) {
  const inp = findInputs(tree, src);
  if (!inp.viz) throw new FileProblem("visualization/cyto.viz is not here, so the tiles cannot be placed. Click 'Choose a folder...' and pick the whole Element output folder.");
  const V = readViz(JSON.parse(await tree.text(inp.viz, { gunzip: false })));
  const um = V.rawUm * V.prescaling;
  const P = { tree, inp, V, pixelSizeUm: um, noCells, noTranscripts, log, image: null };
  log(`[element] run ${V.runName || '?'}: ${V.tiles.size} tiles, ${V.proteins.length} protein targets, stains ${V.stains.join(', ') || 'none'}; `
    + `${um.toFixed(3)} µm per image pixel (${V.rawUm} µm per raw pixel x prescaling ${V.prescaling})`);
  if (!inp.zarr) throw new FileProblem("visualization/multiscale_flowcell.zarr is not here, so there is no image. Click 'Choose a folder...' and pick the whole Element output folder.");
  const { img } = await openNgff(tree, inp.zarr, null, 'element');
  const names = img.channelNames();
  const source = await img.source({ kind: 'element', log });
  source.pixelSizeUm = um;
  P.image = { source, colors: stainColors(names) };
  P.width = img.width; P.height = img.height;
  log(`[element] image: ${img.width} x ${img.height} px, ${img.nC} stains (${names.join(', ')}), ${img.dtype}, ${img.levelPaths.length} levels`);
  return P;
}

export async function finishElement(P, { width = P.width, height = P.height, noOutlines = false, scratch = null, budgetBytes, tolUm = null } = {}) {
  const { tree, inp, V, log } = P;
  const um = P.pixelSizeUm;
  const manifest = { pixelSizeUm: pyFloat(um), frame: { from: 'Tile, X, Y (raw tile pixels)', prescaling: pyFloat(V.prescaling), gutterPx: V.gutter } };
  const layers = [];
  let groups = null;
  if (!P.noCells && inp.cells) {
    const c = await readCells(tree, inp, V, { scratch, budgetBytes, log });
    const xyUm = new Float64Array(c.xyPx.length);
    for (let i = 0; i < xyUm.length; i++) xyUm[i] = c.xyPx[i] * um;
    const layer = await buildCellLayer({ xyUm, pixelSizeUm: um, matrix: c.matrix, genes: c.genes, key: 'cells', label: 'Cells',
      cellDiameterUm: c.diameterUm, extra: { platform: PLATFORM }, barcodes: c.ids, log });
    if (!noOutlines) {
      const { attachShapes } = await import('../expr/shapes/index.js');
      const sets = await readOutlines(tree, inp, { log });
      if (sets.length) attachShapes(layer, sets, um, { tolUm, log });
    }
    layers.push(layer);
    groups = c.groups;
  } else if (!P.noCells) log('[element] no cells layer: RawCellStats.parquet not found');
  let molecules = null, moleculesMeta = null;
  if (!P.noTranscripts && inp.locations.length) {
    molecules = await streamPolonies(tree, inp, V, [width, height], um, { scratch, budgetBytes, log });
    moleculesMeta = { platform: PLATFORM, source: 'visualization/locations', read: molecules.rowsRead };
  } else if (!P.noTranscripts) log('[element] no molecules layer: visualization/locations not found');
  return { layers, molecules, moleculesMeta, groups, manifest, datasetKind: 'element' };
}
