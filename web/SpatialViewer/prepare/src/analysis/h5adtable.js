// An AnnData .h5ad as the user-clusters Table (userclusters.js): SODA's userclusters.read_h5ad together with
// rnaseq._h5_column / _s (reference/soda-main, AGPL-3.0 like this project), on the input layer's HDF5 reader
// (docs/contracts/input.md: openH5 needs a source with readSync, i.e. a Web Worker or Node).
//
//   const h = await openH5(src); const table = readH5adTable(h, { name: "analysis.h5ad", embedding: null });
//   applyUserClusters(layer, sink, { h5ad: table }, ctx)
//
// What is read, as SODA does:
//   barcodes  obs/<attrs._index | "_index">, each stripped; duplicates refused
//   columns   every obs member except the index and "__categories", values as Python str() would give:
//             categorical groups (categories + codes, code < 0 -> "NA"), string datasets, numbers
//             (str of the Python float / int: "1.0", "nan", "3"), bools "True"/"False", legacy
//             uns/<name>_categories for integer codes; members that cannot be read are skipped
//   order     the categories of a categorical column; colors from uns/<name>_colors when the lengths agree
//   xy        obsm[embedding] or the first of X_umap, X_UMAP, umap, UMAP that is a dataset: first 2 columns, float32
// Column order: h5py lists a group's members by name (byte order) unless the file tracks creation order;
// here always by name.

const S = (x) => (typeof x === "string" ? x : x instanceof Uint8Array ? new TextDecoder().decode(x) : String(x));
const strip = (s) => s.replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");
const byName = (a, b) => { const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length; };

/** str() of a Python float (repr): "1.0", "0.1", "1e-05", "nan", "inf". */
export function pyFloatStr(x) {
  if (x !== x) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const neg = x < 0, [mant, expS] = Math.abs(x).toExponential().split("e");
  const digits = mant.replace(".", ""), decpt = parseInt(expS, 10) + 1;
  let s;
  if (decpt > -4 && decpt <= 16) {
    if (decpt <= 0) s = "0." + "0".repeat(-decpt) + digits;
    else if (decpt >= digits.length) s = digits + "0".repeat(decpt - digits.length) + ".0";
    else s = digits.slice(0, decpt) + "." + digits.slice(decpt);
  } else {
    const e = decpt - 1;
    s = digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + "e" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
  }
  return neg ? "-" + s : s;
}

/** str(np.float32(x)): the shortest decimal that reads back as the same float32, in Python's layout. */
export function npFloat32Str(x) {
  if (!Number.isFinite(x) || x === 0) return pyFloatStr(x);
  for (let p = 1; p <= 9; p++) { const y = Number(x.toPrecision(p)); if (Math.fround(y) === x) return pyFloatStr(y); }
  return pyFloatStr(x);
}

const isFloatArr = (a) => a instanceof Float32Array || a instanceof Float64Array;
const isIntArr = (a) => ArrayBuffer.isView(a) && !isFloatArr(a) && !(a instanceof DataView);

// rnaseq._h5_column: one obs member as string[] (null = cannot be read -> skipped, like SODA's except: continue)
function h5Column(h, obs, name, f32) {
  const p = `${obs}/${name}`, kind = h.kind(p);
  if (kind === "group") {
    if (!h.has(`${p}/categories`) || !h.has(`${p}/codes`)) return null;
    const catsRaw = h.read(`${p}/categories`), cats = catStrings(h, `${p}/categories`, catsRaw), codes = h.read(`${p}/codes`);
    const out = new Array(codes.length);
    for (let i = 0; i < codes.length; i++) { const c = Number(codes[i]); out[i] = c >= 0 ? cats[c] : "NA"; }
    return { values: out, order: cats };
  }
  if (kind !== "dataset") return null;
  const info = h.info(p), arr = h.read(p);
  if (info.kind === "string" || Array.isArray(arr)) return { values: Array.from(arr, S), order: null };
  const legacy = `uns/${name}_categories`;
  if (info.kind === "int" && h.has(legacy) && h.kind(legacy) === "dataset") {
    const cats = Array.from(h.read(legacy), S);
    return { values: Array.from(arr, (v) => { const i = Number(v); return cats[i < 0 ? cats.length + i : i]; }), order: null };
  }
  if (info.kind === "enum" && info.size === 1) return { values: Array.from(arr, (v) => (Number(v) ? "True" : "False")), order: null };
  if (isFloatArr(arr)) return { values: Array.from(arr, (v) => pyFloatStr(v)), order: null };
  if (isIntArr(arr)) return { values: Array.from(arr, (v) => String(v)), order: null };
  void f32;
  return null;
}

// categories of a categorical: _s(c) of numpy scalars -> str(np.int64) / str(np.float32) / str(np.float64)
function catStrings(h, p, raw) {
  if (Array.isArray(raw)) return raw.map(S);
  const info = h.info(p);
  if (info.kind === "enum" && info.size === 1) return Array.from(raw, (v) => (Number(v) ? "True" : "False"));
  if (raw instanceof Float32Array) return Array.from(raw, npFloat32Str);
  if (raw instanceof Float64Array) return Array.from(raw, pyFloatStr);
  return Array.from(raw, (v) => String(v));
}

export function readH5adTable(h, { name = "analysis.h5ad", embedding = null, log = () => {} } = {}) {
  if (h.kind("obs") !== "group") throw new Error(`[userclusters] ${name}: no obs group (not an AnnData file?)`);
  const at = h.attrs("obs"), idx = at._index != null ? S(at._index) : "_index";
  const barcodes = Array.from(h.read(`obs/${idx}`), (b) => strip(S(b)));
  const seen = new Set();
  for (const b of barcodes) {
    if (seen.has(b)) throw new Error(`[userclusters] ${name}: barcode ${b} appears twice - barcodes must be unique`);
    seen.add(b);
  }
  const columns = new Map(), colors = {};
  for (const col of h.keys("obs").slice().sort(byName)) {
    if (col === idx || col === "__categories") continue;
    let c;
    try { c = h5Column(h, "obs", col); } catch (_) { c = null; }
    if (!c) continue;
    if (c.order) {
      const pp = `uns/${col}_colors`;
      if (h.has(pp) && h.kind(pp) === "dataset") {
        const pal = Array.from(h.read(pp), S);
        if (pal.length === c.order.length) { colors[col] = {}; c.order.forEach((k, i) => (colors[col][k] = pal[i])); }
      }
    }
    columns.set(col, { values: c.values, order: c.order });
  }
  let xy = null, embName = null;
  const keys = embedding ? [embedding] : ["X_umap", "X_UMAP", "umap", "UMAP"];
  const hasObsm = h.kind("obsm") === "group";
  if (hasObsm) for (const k of keys) {
    if (h.kind(`obsm/${k}`) !== "dataset") continue;
    const info = h.info(`obsm/${k}`), a = h.read(`obsm/${k}`), m = info.shape.length > 1 ? info.shape[1] : 1, n = info.shape[0];
    xy = new Float32Array(2 * n);
    for (let i = 0; i < n; i++) { xy[2 * i] = Number(a[i * m]); xy[2 * i + 1] = m > 1 ? Number(a[i * m + 1]) : NaN; }
    embName = k;
    break;
  }
  if (!xy && embedding)
    throw new Error(`[userclusters] ${name}: no '${embedding}' in obsm (found: ${hasObsm ? JSON.stringify(h.keys("obsm")) : "no obsm"})`);
  if (!xy) log(`[userclusters] ${name}: no UMAP in obsm - only the clusterings are used, on SODA's UMAP`);
  return { barcodes, columns, colors, xy, embName, what: `h5ad ${name}` };
}
