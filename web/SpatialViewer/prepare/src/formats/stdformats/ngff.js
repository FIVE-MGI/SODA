// OME-Zarr (OME-NGFF) images and NGFF / SpatialData coordinate transformations: the browser twin of SODA's
// ngff.py (reference/soda-main, AGPL-3.0 like this project). Stores are read through src/input's zarr reader
// (zarr v2 and v3, sharding included); nothing here loads a whole image.
//
//   readAttrs(tree, folder)            .zattrs, or zarr.json "attributes" with NGFF 0.5's "ome" block lifted
//   zarrVersion(tree, folder)          2 | 3 | null
//   findImageGroup(tree, path, series) { folder, attrs, note }   (the image, or a bioformats2raw series)
//   openNgffImage(tree, folder, attrs) NgffImage (axes, levels, channel names / colours, pixel size)
//   img.source({ z, names, log })      ImageSource (SPEC.md) over level 0, one band of rows at a time
//   toAffine / elementTransforms / applyAffine / scaleOf / matmul3 / inv3     3x3 affines on (x, y, 1)
//
// Refusals throw StdFormatError with SODA's message.

import { openZarr } from '../../input/zarr.js';
import { percentileSorted } from '../../expr/num.js';

export class StdFormatError extends Error {}
const fail = (m) => { throw new StdFormatError(m); };

export const UNIT_UM = { micrometer: 1.0, micron: 1.0, um: 1.0, 'µm': 1.0, nanometer: 1e-3, nm: 1e-3,
  millimeter: 1e3, mm: 1e3, centimeter: 1e4, cm: 1e4, meter: 1e6, m: 1e6, angstrom: 1e-4, picometer: 1e-6 };
const RGB_NAMES = [['r', 'g', 'b'], ['red', 'green', 'blue'], ['0', '1', '2']];
const RGB_COLORS = ['ff0000', '00ff00', '0000ff'];
const setEq = (a, b) => a.size === b.length && b.every((x) => a.has(x));

export const joinPath = (a, b) => (a ? a.replace(/\/+$/, '') + (b ? '/' + b : '') : b);
const dec = new TextDecoder();

// ------------------------------------------------------------------ store helpers
export function zarrVersion(tree, folder) {
  if (tree.has(joinPath(folder, '.zgroup')) || tree.has(joinPath(folder, '.zarray'))) return 2;
  if (tree.has(joinPath(folder, 'zarr.json'))) return 3;
  return null;
}

async function jsonAt(tree, p) {
  try { return JSON.parse(dec.decode(await tree.bytes(p, { gunzip: false }))); } catch (_) { return null; }
}

/** ngff.read_attrs: {} when there are none; NGFF 0.5's "ome" block lifted to the top. */
export async function readAttrs(tree, folder) {
  const za = joinPath(folder, '.zattrs');
  if (!tree.has(za)) {
    const zj = joinPath(folder, 'zarr.json');
    if (tree.has(zj)) {
      const m = await jsonAt(tree, zj);
      let a = (m && m.attributes) || {};
      const ome = a.ome;
      if (ome && typeof ome === 'object' && !Array.isArray(ome)) {
        const rest = {};
        for (const [k, v] of Object.entries(a)) if (k !== 'ome') rest[k] = v;
        a = { ...rest, ...ome };
      }
      return a;
    }
    return {};
  }
  return (await jsonAt(tree, za)) || {};
}

/** Sub-folders of `folder` (implicit directories of the tree), sorted by code point. */
export function subdirs(tree, folder) {
  return [...tree.children(folder).dirs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ------------------------------------------------------------------ axes and transformations
function axis(a) {
  if (typeof a === 'string') {
    const n = a.toLowerCase();
    return { name: n, type: { t: 'time', c: 'channel', z: 'space', y: 'space', x: 'space' }[n] || '', unit: null };
  }
  return { name: String(a.name ?? '').toLowerCase(), type: String(a.type || '').toLowerCase(), unit: a.unit ?? null };
}
export const axisNames = (axes) => (axes || []).map((a) => axis(a).name);

const eye3 = () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const pyList = (a) => '[' + a.map((x) => `'${x}'`).join(', ') + ']';

/** A @ B for 3x3 (row-major nested arrays), each entry summed left to right. */
export function matmul3(A, B) {
  const C = eye3();
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j];
  return C;
}

/** ngff.to_affine: one NGFF / SpatialData transformation as a 3x3 affine on (x, y, 1). */
export function toAffine(t, axesIn = null, axesOut = null, what = 'transformation') {
  const names = (side, fallback) => {
    const v = t[side];
    if (v && typeof v === 'object' && !Array.isArray(v) && v.axes && v.axes.length) return axisNames(v.axes);
    return fallback && fallback.length ? [...fallback] : ['x', 'y'];
  };
  const ain = names('input', axesIn), aout = names('output', axesOut || axesIn);
  const typ = String(t.type ?? '').toLowerCase();
  const M = eye3();
  if (typ === 'identity') return M;
  if (typ === 'scale') {
    const s = (t.scale || []).map(Number);
    if (s.length !== ain.length || !ain.includes('x') || !ain.includes('y')) fail(`[ngff] ${what}: a scale of ${s.length} values for the axes ${pyList(ain)}: not understood`);
    M[0][0] = s[ain.indexOf('x')]; M[1][1] = s[ain.indexOf('y')];
    return M;
  }
  if (typ === 'translation') {
    const s = (t.translation || []).map(Number);
    if (s.length !== ain.length || !ain.includes('x') || !ain.includes('y')) fail(`[ngff] ${what}: a translation of ${s.length} values for the axes ${pyList(ain)}: not understood`);
    M[0][2] = s[ain.indexOf('x')]; M[1][2] = s[ain.indexOf('y')];
    return M;
  }
  if (typ === 'affine') {
    const A = t.affine;
    const ok = Array.isArray(A) && A.length && A.every((r) => Array.isArray(r) && r.length === A[0].length);
    if (!ok || A[0].length !== ain.length + 1 || !(A.length === aout.length || A.length === aout.length + 1)
      || !ain.includes('x') || !ain.includes('y') || !aout.includes('x') || !aout.includes('y'))
      fail(`[ngff] ${what}: an affine of shape [${ok ? A.length : '?'}, ${ok ? A[0].length : '?'}] for the axes ${pyList(ain)} -> ${pyList(aout)}: not understood`);
    const ix = ain.indexOf('x'), iy = ain.indexOf('y'), ox = aout.indexOf('x'), oy = aout.indexOf('y');
    const others = ain.map((_, i) => i).filter((i) => i !== ix && i !== iy);
    for (const r of [ox, oy]) for (const i of others) if (Math.abs(Number(A[r][i])) > 1e-12)
      fail(`[ngff] ${what}: the affine mixes x / y with the axes ${pyList(others.map((k) => ain[k]))}: not supported`);
    const last = A[0].length - 1;
    [[0, ox], [1, oy]].forEach(([r, rr]) => { M[r][0] = Number(A[rr][ix]); M[r][1] = Number(A[rr][iy]); M[r][2] = Number(A[rr][last]); });
    return M;
  }
  if (typ === 'sequence') {
    let out = eye3();
    for (const sub of t.transformations || []) out = matmul3(toAffine(sub, ain, aout, what), out);
    return out;
  }
  fail(`[ngff] ${what}: a transformation of type '${String(t.type || '(none)')}'. SODA reads identity, scale, translation, affine and sequence on the x / y axes; transform the element to one of those first`);
}

/** ngff.element_transforms: { coordinate system: 3x3 affine } of a SpatialData element (insertion order). */
export function elementTransforms(attrs, what) {
  const ts = [];
  const isOut = (t) => t && t.output && typeof t.output === 'object' && !Array.isArray(t.output);
  for (const ms of attrs.multiscales || []) for (const t of ms.coordinateTransformations || []) if (isOut(t)) ts.push(t);
  for (const t of attrs.coordinateTransformations || []) if (isOut(t)) ts.push(t);
  const out = new Map();
  for (const t of ts) {
    const name = String(t.output.name || '');
    if (name) out.set(name, toAffine(t, null, null, what));
  }
  return out;
}

export function applyAffine(M, x, y) { return [M[0][0] * x + M[0][1] * y + M[0][2], M[1][0] * x + M[1][1] * y + M[1][2]]; }

/** det of the 2x2 part as numpy.linalg.det computes it: LU (partial pivot), then sign * exp(sum log |u_ii|). */
function det2(M) {
  let a = M[0][0], b = M[0][1], c = M[1][0], d = M[1][1], sign = 1;
  if (Math.abs(c) > Math.abs(a)) { [a, b, c, d] = [c, d, a, b]; sign = -sign; }
  if (a === 0) return 0;
  const l = c * (1 / a);
  const u11 = d - l * b;
  if (u11 === 0) return 0;
  if (a < 0) sign = -sign;
  if (u11 < 0) sign = -sign;
  let logdet = 0;
  logdet += Math.log(Math.abs(a));
  logdet += Math.log(Math.abs(u11));
  return sign * Math.exp(logdet);
}
export const det2x2 = det2;

/** ngff.scale_of: sqrt(|det|) of the 2x2 part. */
export function scaleOf(M) { return Math.sqrt(Math.abs(det2(M))); }

/** np.linalg.inv of a 3x3 (LAPACK dgesv: LU with partial pivoting, triangular solves by the pivot's reciprocal). */
export function inv3(M) {
  const A = M.map((r) => r.slice());
  const piv = [0, 1, 2];
  for (let k = 0; k < 3; k++) {
    let p = k;
    for (let i = k + 1; i < 3; i++) if (Math.abs(A[i][k]) > Math.abs(A[p][k])) p = i;
    if (p !== k) { [A[p], A[k]] = [A[k], A[p]]; [piv[p], piv[k]] = [piv[k], piv[p]]; }
    if (A[k][k] === 0) fail('[ngff] singular matrix');
    const r = 1 / A[k][k];
    for (let i = k + 1; i < 3; i++) {
      A[i][k] = A[i][k] * r;
      for (let j = k + 1; j < 3; j++) A[i][j] = A[i][j] - A[i][k] * A[k][j];
    }
  }
  const X = eye3();
  for (let col = 0; col < 3; col++) {
    const b = [0, 0, 0];
    for (let i = 0; i < 3; i++) b[i] = piv[i] === col ? 1 : 0;
    for (let i = 0; i < 3; i++) for (let j = 0; j < i; j++) b[i] = b[i] - A[i][j] * b[j];
    for (let i = 2; i >= 0; i--) {
      let s = b[i];
      for (let j = i + 1; j < 3; j++) s = s - A[i][j] * b[j];
      b[i] = s * (1 / A[i][i]);
    }
    for (let i = 0; i < 3; i++) X[i][col] = b[i];
  }
  return X;
}

// ------------------------------------------------------------------ images
/** ngff.find_image_group: { folder, attrs, note } for a path given by the user. */
export async function findImageGroup(tree, path, series = null, what = 'omezarr') {
  if (zarrVersion(tree, path) === null) fail(`[${what}] not a zarr folder (no .zgroup / .zattrs / zarr.json): an OME-Zarr image is a folder`);
  const a = await readAttrs(tree, path);
  if ('plate' in a || 'well' in a)
    fail(`[${what}] this is an OME-Zarr high-content screening ${'plate' in a ? 'plate' : 'well'}: SODA reads one image; point at one field's image folder (<well>/<field>)`);
  if ('multiscales' in a) {
    if (series != null && !['0', ''].includes(String(series))) fail(`[${what}] --series ${series}: this store holds a single image`);
    return { folder: path, attrs: a, note: '' };
  }
  const omeDir = joinPath(path, 'OME');
  if ('bioformats2raw.layout' in a || tree.children(omeDir).dirs.length || tree.children(omeDir).files.length) {
    let names = (await readAttrs(tree, omeDir)).series;
    if (!names || !names.length) names = subdirs(tree, path).filter((d) => /^\d+$/.test(d)).sort((x, y) => Number(x) - Number(y));
    names = names.map(String);
    if (!names.length) fail(`[${what}] a bioformats2raw layout without a series folder`);
    const pick = series != null ? String(series) : names[0];
    if (!names.includes(pick)) fail(`[${what}] --series ${series}: the series here are ${names.join(', ')}`);
    const q = joinPath(path, pick);
    const a2 = await readAttrs(tree, q);
    if (!('multiscales' in a2)) fail(`[${what}] series ${pick} has no multiscales metadata`);
    const note = `series ${pick} of ${names.length}` + (names.length > 1 && series == null ? ' (--series picks another)' : '');
    return { folder: q, attrs: a2, note };
  }
  if ('image-label' in a) fail(`[${what}] this is a label image (a segmentation mask), not an image`);
  fail(`[${what}] no OME-NGFF image here: the .zattrs has no 'multiscales' (and it is not a bioformats2raw layout)`);
}

const DT_ARR = { uint8: Uint8Array, uint16: Uint16Array };

/** ngff.NgffImage */
export async function openNgffImage(tree, folder, attrs, what = 'omezarr') {
  const ms = (attrs.multiscales || [null])[0];
  if (!ms || !ms.datasets || !ms.datasets.length) fail(`[${what}] multiscales without datasets`);
  const img = { tree, folder, what };
  img.version = String(ms.version || attrs.version || '');
  const ds = ms.datasets;
  img.levelPaths = ds.map((d) => String(d.path));
  const z = await openZarr(tree, folder);
  img.zarr = z;
  try { img.z0 = await z.array(img.levelPaths[0]); }
  catch (e) { fail(`[${what}] level 0: ${String(e.message || e).replace('[zarr v3] ', 'zarr v3: ')}`); }
  try { img.zlow = await z.array(img.levelPaths[img.levelPaths.length - 1]); } catch (_) { img.zlow = img.z0; }
  img.zarrFormat = z.version;
  const nd = img.z0.shape.length;
  if (ms.axes && ms.axes.length) img.axes = ms.axes.map(axis);
  else if (nd === 5) img.axes = [...'tczyx'].map(axis);
  else fail(`[${what}] no axes in the multiscales metadata and a ${nd}-D array: not understood`);
  img.names = img.axes.map((a) => a.name);
  if (img.names.length !== nd) fail(`[${what}] ${img.names.length} axes for a ${nd}-D array`);
  if (!img.names.includes('x') || !img.names.includes('y')) fail(`[${what}] the axes ${pyList(img.names)} have no x and y`);
  const shape = {};
  img.names.forEach((n, i) => { shape[n] = img.z0.shape[i]; });
  img.shape = shape;
  img.width = shape.x; img.height = shape.y;
  img.names.forEach((n, i) => {
    const a = img.axes[i];
    if (['x', 'y', 'c', 'z', 't'].includes(n)) return;
    if (a.type === 'channel' && !img.names.includes('c')) return;
    if (shape[n] > 1) fail(`[${what}] the axis '${n}' (${a.type || 'no type'}) has ${shape[n]} entries: not understood`);
  });
  if ((shape.t ?? 1) > 1) fail(`[${what}] ${shape.t} time points: SODA shows one image; save the time point you want on its own`);
  img.cax = img.names.includes('c') ? 'c' : (img.names.find((n, i) => img.axes[i].type === 'channel') ?? null);
  img.nC = img.cax ? shape[img.cax] : 1;
  img.nZ = shape.z ?? 1;
  let sx = 1.0, sy = 1.0;
  const tr = [...(ds[0].coordinateTransformations || []),
    ...(ms.coordinateTransformations || []).filter((t) => !(t.output && typeof t.output === 'object' && !Array.isArray(t.output)))];
  for (const t of tr) {
    if (String(t.type) === 'scale') {
      const s = t.scale || [];
      if (s.length === img.names.length) { sx *= Number(s[img.names.indexOf('x')]); sy *= Number(s[img.names.indexOf('y')]); }
    }
  }
  const ux = img.axes[img.names.indexOf('x')].unit, uy = img.axes[img.names.indexOf('y')].unit;
  const f = ux ? UNIT_UM[String(ux).toLowerCase()] : undefined;
  img.pixelSizeUm = null;
  img.pixelNote = !ux ? 'no unit on the x / y axes' : '';
  if (f && ux === uy) {
    const px = sx * f, py = sy * f;
    if (px > 0 && Math.abs(px - py) / px < 0.01) img.pixelSizeUm = px;
    else if (px > 0) img.pixelNote = `pixels are not square (${px} x ${py} µm)`;
  } else if (ux && !f) img.pixelNote = `the x axis unit '${ux}' is not a length`;
  const om = ((attrs.omero || {}).channels) || [];
  img.labels = om.map((c) => String(c.label !== undefined && c.label !== null ? c.label : '')).slice(0, img.nC);
  img.colors = om.map((c) => (c.color ? '#' + String(c.color).replace(/^#+/, '').toLowerCase().slice(0, 6) : null)).slice(0, img.nC);
  while (img.labels.length < img.nC) img.labels.push('');
  while (img.colors.length < img.nC) img.colors.push(null);
  img.dtype = img.z0.dtype;
  const cols = new Set(img.colors.filter(Boolean).map((c) => c.replace(/^#+/, '')));
  const labs = new Set(img.labels.map((l) => l.trim().toLowerCase()));
  img.isRgb = img.nC === 3 && img.dtype === 'uint8' && (setEq(cols, RGB_COLORS) || RGB_NAMES.some((s) => setEq(labs, s)) || !img.labels.some(Boolean));
  img.channelNames = () => (img.isRgb ? ['Red', 'Green', 'Blue'] : img.labels.map((l, i) => (l.trim() ? l.trim() : `ch${i}`)));
  img.source = (opts = {}) => omeZarrSource(img, opts);
  return img;
}

export async function openImage(tree, path, series = null, what = 'omezarr') {
  const { folder, attrs, note } = await findImageGroup(tree, path, series, what);
  return { img: await openNgffImage(tree, folder, attrs, what), note };
}

function regionOf(img, arr, c, z, rows) {
  return img.names.map((n, i) => {
    if (n === 'y') return rows || [0, arr.shape[i]];
    if (n === 'x') return [0, arr.shape[i]];
    if (n === img.cax) return [c, c + 1];
    if (n === 'z') { const k = Math.min(z, arr.shape[img.names.indexOf('z')] - 1); return [k, k + 1]; }
    return [0, 1];
  });
}

/** ngff.OmeZarrSource as an ImageSource (SPEC.md). uint8 / uint16 as they are; bool -> 0 / 255; any other
 *  type -> uint16 per channel by 65535 / p99.99 (linear) of the coarsest level's finite values > 0. */
async function omeZarrSource(img, { z = null, names = null, kind = 'omezarr', log = () => {} } = {}) {
  const outNames = names ? [...names] : img.channelNames();
  if (outNames.length !== img.nC) fail(`[${img.what}] ${outNames.length} channel names for ${img.nC} channels`);
  if (z === null || z === undefined) z = Math.floor(img.nZ / 2);
  if (!(z >= 0 && z < img.nZ)) fail(`[${img.what}] --z ${z}: the image has ${img.nZ} z-plane(s) (0 .. ${img.nZ - 1})`);
  const src = img.dtype;
  let scale = null, dtype;
  if (src === 'uint8' || src === 'uint16') dtype = src;
  else if (src === 'bool') { dtype = 'uint8'; scale = new Array(img.nC).fill(255.0); }
  else {
    dtype = 'uint16';
    scale = [];
    for (let c = 0; c < img.nC; c++) {
      const { data } = await img.zlow.read(regionOf(img, img.zlow, c, z, null));
      const v = [];
      for (let i = 0; i < data.length; i++) { const x = Number(data[i]); if (Number.isFinite(x) && x > 0) v.push(x); }
      const s = Float64Array.from(v).sort();
      const top = s.length ? percentileSorted(s, 99.99) : 1.0;
      scale.push(top > 0 ? 65535.0 / top : 1.0);
    }
    log(`[${img.what}] ${src} pixels mapped to 16 bits per channel (0 .. the 99.99th percentile)`);
  }
  const W = img.width;
  return {
    kind, width: img.width, height: img.height, nchannels: img.nC, names: outNames, dtype, isRgb: img.isRgb,
    pixelSizeUm: img.pixelSizeUm, z,
    async readBand(c, y0, y1) {
      const { data } = await img.z0.read(regionOf(img, img.z0, c, z, [y0, y1]));
      if (!scale) return data instanceof DT_ARR[dtype] ? data : DT_ARR[dtype].from(data);
      const out = new DT_ARR[dtype]((y1 - y0) * W);
      const top = dtype === 'uint8' ? 255 : 65535, k = scale[c];
      for (let i = 0; i < out.length; i++) {
        let b = Number(data[i]) * k;
        if (!Number.isFinite(b)) b = 0;
        out[i] = b < 0 ? 0 : b > top ? top : b;      // astype: truncation toward zero
      }
      return out;
    },
    release() {}, async close() {},
    describe() { return { layout: 'ome-zarr', zarr: img.zarrFormat, levels: img.levelPaths.length, dtype: src }; },
  };
}
