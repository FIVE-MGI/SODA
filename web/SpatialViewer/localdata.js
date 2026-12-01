// Open a folder on this computer: SODA shows an export (prepare.py export, or the Prepare tab) straight from the
// reader's own disk. Nothing is uploaded, nothing is sent anywhere: the files are read in this browser tab only.
//
// How it is picked
//   a folder   Chrome and Edge: showDirectoryPicker (read only). Every other desktop browser, and the fallback:
//              <input type=file webkitdirectory>, a list of the folder's files with their paths.
//   a .zip     one file (what Firefox and Safari users of the Prepare tab save). Its central directory is read once;
//              each member is cut out of the zip file when it is asked for (File.slice), never unzipped as a whole.
//              Stored members are sliced as they are; deflated ones are inflated per request (DecompressionStream).
// What it can be: one dataset's export folder (manifest.json in it), a folder of several (each with its own
// manifest.json), or a folder with datasets.json (catalog.py): the same three a ?data= link can name. A folder
// that holds one of these one or two levels down (a zip with a top folder) is found too.
//
// How the viewer reads it: each dataset gets a base address local://<key>/<path>/ in place of a web address.
// viewer.js dataFetch hands every such address here (SodaLocal.fetch), and the answer is a real Response:
// 200 with Content-Length, 206 with Content-Range for a Range request (one gene out of a gene pack: only those
// bytes are read, never the whole pack), 404 for a file that is not there, 416 for a range past its end. The rest
// of the viewer works as it does with a web folder. Workers get arrays, never addresses, so nothing else changes.
//
// What local data cannot do, and says so: Copy link to this view (nobody else can open a folder on this computer:
// upload it and share a ?data= link). A reload forgets the folder: where the browser allows it (Chrome, Edge) the
// folder is remembered in this browser (IndexedDB, on this computer only) and "Open it again" asks for permission
// with one click; elsewhere one click opens the picker again. Compare side by side works: the new window asks the
// windows of this page for the folder (a BroadcastChannel, this site only) and gets the same files.
//
// For the Prepare tab (or any page of this site, e.g. a same-origin iframe):
//   window.SodaLocal.open(x, { want })     x: a FileSystemDirectoryHandle, a FileList / File[] (with
//                                           webkitRelativePath), a .zip File, or { name, files: [[path, File], ...] }
//   postMessage({ type: "soda-local-open", data: x }, location.origin)    the same, from another window of this site
//
// Only unsigned typed arrays here (the de-identification check reads the signed names as sample IDs).
/* exported SodaLocal */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const PREFIX = "local://";
  const ASK_MS = 700;                         // how long a new window waits for another window to hand it the folder
  const SMALL_INFLATE = 32 * 1048576;         // deflated zip members up to this size are inflated once and kept
  const KEEP_INFLATED = 128 * 1048576;        // ... at most this much of them
  const FIND_DEPTH = 3, FIND_DIRS = 2000;     // how far down a picked folder is searched for an export
  const IDB = "soda-local", STORE = "folders", IDB_KEEP = 8;
  const CAN_PICK_DIR = typeof window.showDirectoryPicker === "function";
  const NOTHING_SENT = "Nothing is uploaded or sent anywhere: the files are read in this browser tab only.";
  const WHAT_TO_PICK = "Pick the folder SODA's Prepare tab or export made: it has manifest.json in it (or datasets.json, for several datasets). A .zip of that folder works too.";
  const LINK_MSG = "This dataset is a folder on this computer, so a link to it cannot open anywhere else. " +
    "To share it, upload the folder (blob storage, GitHub Pages, any web host) and share a ?data= link: see docs/SHARE_YOUR_DATA.md. " +
    "Save JSON still keeps this view in a file.";

  const hexRand = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return [...a].map((b) => b.toString(16).padStart(2, "0")).join(""); };
  const sources = new Map();                  // key -> source (only the open one, and those other windows asked for)
  let cur = null;                             // { key, src, name }
  let V = null;                               // what viewer.js hands over (init), once its dataset list exists
  let readyNow = null;
  const ready = new Promise((r) => { readyNow = r; });
  const whenReady = (ms) => Promise.race([ready, new Promise((r) => setTimeout(() => r(null), ms))]);
  const stats = { requests: 0, bytes: 0, ranged: 0, whole: 0, reads: [] };

  // ---- the three kinds of source: get(path) -> { size, read(start, endExclusive) -> Promise<Blob> } | null ----------
  // dirs(path) -> names of the folders in it; has(path) -> boolean
  const norm = (p) => String(p).replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+/g, "/").replace(/\/$/, "");
  const parent = (p) => { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); };
  const join = (a, b) => (a ? `${a}/${b}` : b);

  function handleSource(root) {
    const dirs = new Map([["", Promise.resolve(root)]]);
    const dirOf = (path) => {
      if (dirs.has(path)) return dirs.get(path);
      const pr = dirOf(parent(path)).then((d) => (d ? d.getDirectoryHandle(path.slice(path.lastIndexOf("/") + 1)).catch(() => null) : null));
      dirs.set(path, pr);
      return pr;
    };
    return {
      kind: "handle", name: root.name, handle: root,
      async get(path) {
        path = norm(path);
        const d = await dirOf(parent(path));
        if (!d) return null;
        let f;
        try { f = await (await d.getFileHandle(path.slice(path.lastIndexOf("/") + 1))).getFile(); }
        catch (e) {
          if (e && (e.name === "NotFoundError" || e.name === "TypeMismatchError" || e.name === "TypeError")) return null;
          throw readError(path, e);
        }
        return { size: f.size, read: async (a, b) => f.slice(a, b) };
      },
      async dirs(path) {
        const d = await dirOf(norm(path)), out = [];
        if (!d) return out;
        for await (const h of d.values()) if (h.kind === "directory") out.push(h.name);
        return out;
      },
      async files(path) {
        const d = await dirOf(norm(path)), out = [];
        if (!d) return out;
        for await (const h of d.values()) if (h.kind === "file") out.push(h.name);
        return out;
      },
    };
  }

  // a path -> File map (webkitdirectory, a Prepare tab's own list, a folder dropped as files)
  function mapSource(name, map) {
    const tree = treeOf(map.keys());
    return {
      kind: "files", name, map,
      async get(path) { const f = map.get(norm(path)); return f ? { size: f.size, read: async (a, b) => f.slice(a, b) } : null; },
      async dirs(path) { const t = tree.get(norm(path)); return t ? [...t.dirs] : []; },
      async files(path) { const t = tree.get(norm(path)); return t ? [...t.files] : []; },
    };
  }
  function treeOf(paths) {
    const tree = new Map([["", { dirs: new Set(), files: new Set() }]]);
    const node = (p) => { let t = tree.get(p); if (!t) { t = { dirs: new Set(), files: new Set() }; tree.set(p, t); } return t; };
    for (const p of paths) {
      const parts = p.split("/");
      let at = "";
      for (let i = 0; i < parts.length - 1; i++) { node(at).dirs.add(parts[i]); at = join(at, parts[i]); }
      node(at).files.add(parts[parts.length - 1]);
    }
    return tree;
  }
  function filesSource(list, name) {
    const files = [...list];
    if (!files.length) throw pickError(`The folder is empty (or the browser gave no files from it). ${WHAT_TO_PICK}`);
    const rel = files.map((f) => norm(f.webkitRelativePath || f.name));
    // webkitdirectory names every file "<picked folder>/...": the picked folder is the root
    const first = rel[0].split("/")[0];
    const strip = rel.every((p) => p.includes("/") && p.split("/")[0] === first);
    const map = new Map();
    rel.forEach((p, i) => map.set(strip ? p.slice(first.length + 1) : p, files[i]));
    return mapSource(name || (strip ? first : "files"), map);
  }

  // ---- .zip: central directory once, members cut out on request ------------------------------------------------
  async function bytesOf(file, a, b) { return new Uint8Array(await file.slice(a, b).arrayBuffer()); }
  const u64 = (dv, o) => { const lo = dv.getUint32(o, true), hi = dv.getUint32(o + 4, true); return hi * 4294967296 + lo; };
  async function zipSource(file) {
    const size = file.size;
    if (size < 22) throw new Error(`${file.name} is not a zip file`);
    const tailLen = Math.min(size, 65557), tail = await bytesOf(file, size - tailLen, size), tv = new DataView(tail.buffer);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error(`${file.name} is not a zip file (or it is incomplete: was it still downloading?)`);
    let total = tv.getUint16(e + 10, true), cdSize = tv.getUint32(e + 12, true), cdOff = tv.getUint32(e + 16, true);
    if (e >= 20 && tv.getUint32(e - 20, true) === 0x07064b50) {            // zip64: an export over 4 GB, or over 65,535 files
      const z = u64(tv, e - 20 + 8), zb = await bytesOf(file, z, z + 56), zv = new DataView(zb.buffer);
      if (zv.getUint32(0, true) !== 0x06064b50) throw new Error(`${file.name}: its zip64 directory is damaged`);
      total = u64(zv, 32); cdSize = u64(zv, 40); cdOff = u64(zv, 48);
    }
    if (cdOff + cdSize > size) throw new Error(`${file.name} is incomplete (its file list points past its end)`);
    const cd = await bytesOf(file, cdOff, cdOff + cdSize), cv = new DataView(cd.buffer), dec = new TextDecoder();
    const members = new Map();
    let p = 0;
    for (let n = 0; n < total && p + 46 <= cd.length; n++) {
      if (cv.getUint32(p, true) !== 0x02014b50) throw new Error(`${file.name}: its file list is damaged`);
      const flags = cv.getUint16(p + 8, true), method = cv.getUint16(p + 10, true);
      let csize = cv.getUint32(p + 20, true), usize = cv.getUint32(p + 24, true), off = cv.getUint32(p + 42, true);
      const nl = cv.getUint16(p + 28, true), xl = cv.getUint16(p + 30, true), kl = cv.getUint16(p + 32, true);
      const name = norm(dec.decode(cd.subarray(p + 46, p + 46 + nl)));
      for (let x = p + 46 + nl, end = x + xl; x + 4 <= end;) {            // zip64 sizes and offset
        const id = cv.getUint16(x, true), len = cv.getUint16(x + 2, true);
        if (id === 0x0001) {
          let q = x + 4;
          if (usize === 0xffffffff) { usize = u64(cv, q); q += 8; }
          if (csize === 0xffffffff) { csize = u64(cv, q); q += 8; }
          if (off === 0xffffffff) { off = u64(cv, q); }
        }
        x += 4 + len;
      }
      if (name && !name.endsWith("/") && !/(^|\/)__MACOSX\//.test(name)) members.set(name, { off, csize, usize, method, enc: !!(flags & 1), data: null });
      p += 46 + nl + xl + kl;
    }
    const kept = new Map();                                              // inflated small members: path -> Blob
    let keptBytes = 0, warnedBig = false;
    async function dataStart(m) {
      if (m.data == null) {
        const h = await bytesOf(file, m.off, m.off + 30), hv = new DataView(h.buffer);
        if (hv.getUint32(0, true) !== 0x04034b50) throw new Error(`${file.name}: a file inside it is damaged`);
        m.data = m.off + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
      }
      return m.data;
    }
    const inflated = (m, s) => file.slice(s, s + m.csize).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    async function inflateRange(m, s, a, b) {                            // bytes [a, b) of the inflated member
      const rd = inflated(m, s).getReader(), parts = [];
      let at = 0;
      try {
        while (at < b) {
          const { value, done } = await rd.read();
          if (done) break;
          const lo = Math.max(a, at), hi = Math.min(b, at + value.length);
          if (hi > lo) parts.push(value.subarray(lo - at, hi - at));
          at += value.length;
        }
      } finally { rd.cancel().catch(() => {}); }
      return new Blob(parts);
    }
    const tree = treeOf(members.keys());
    return {
      kind: "zip", name: file.name.replace(/\.zip$/i, ""), file, count: members.size,
      async get(path) {
        path = norm(path);
        const m = members.get(path);
        if (!m) return null;
        if (m.enc) throw new Error(`${path} is encrypted inside the zip: SODA cannot read a zip with a password`);
        if (m.method !== 0 && m.method !== 8) throw new Error(`${path} is compressed in a way the browser cannot read (zip method ${m.method}): save the zip as "stored" or "deflate"`);
        if (m.method === 8 && typeof DecompressionStream !== "function") throw new Error("this browser cannot inflate a compressed zip: update it, or save the zip without compression");
        return {
          size: m.usize,
          read: async (a, b) => {
            const s = await dataStart(m);
            if (m.method === 0) return file.slice(s + a, s + b);
            if (m.usize <= SMALL_INFLATE) {
              let whole = kept.get(path);
              if (!whole) {
                whole = await new Response(inflated(m, s)).blob();
                kept.set(path, whole); keptBytes += whole.size;
                for (const [k, v] of kept) { if (keptBytes <= KEEP_INFLATED || k === path) break; kept.delete(k); keptBytes -= v.size; }
              } else { kept.delete(path); kept.set(path, whole); }
              return whole.slice(a, b);
            }
            if (!warnedBig) { warnedBig = true; console.warn(`SODA: ${path} is compressed inside the zip, so each gene is read from the start of its pack (slow). A zip saved without compression ("stored") is read directly.`); }
            return inflateRange(m, s, a, b);
          },
        };
      },
      async dirs(path) { const t = tree.get(norm(path)); return t ? [...t.dirs] : []; },
      async files(path) { const t = tree.get(norm(path)); return t ? [...t.files] : []; },
    };
  }

  // something about what was picked (not a fault of the page): said on the page, a warning in the console
  const pickError = (msg) => { const e = new Error(msg); e.pick = true; return e; };
  function readError(path, e) {
    const err = new Error(`${path} could not be read from this computer (${(e && e.name) || "error"}): ` +
      "was the folder moved, renamed or changed while it was open? Open it again");
    err.name = "LocalReadError";
    return err;
  }

  // ---- what is in the folder: the same three a ?data= link can name ------------------------------------------
  const readJson = async (src, path) => {
    const f = await src.get(path);
    if (!f) return null;
    const t = await (await f.read(0, f.size)).text();
    try { return JSON.parse(t); } catch (e) { try { return JSON.parse(t.replace(/\bNaN\b/g, "null")); } catch (e2) { throw new Error(`${path} is not valid JSON`); } }
  };
  async function findExport(src) {
    let level = [""], seen = 0;
    for (let depth = 0; depth <= FIND_DEPTH && level.length; depth++) {
      const cats = [], mans = [];
      for (const dir of level) {
        const names = new Set(await src.files(dir));
        if (names.has("datasets.json")) cats.push(dir);
        else if (names.has("manifest.json")) mans.push(dir);
      }
      if (cats.length) return { kind: "catalog", dir: cats[0] };
      if (mans.length) return { kind: "manifests", dirs: mans };
      const next = [];
      for (const dir of level) {
        for (const d of await src.dirs(dir)) {
          if (/^(\.|__MACOSX$)/.test(d)) continue;
          if (++seen > FIND_DIRS) break;
          next.push(join(dir, d));
        }
      }
      level = next;
    }
    return null;
  }
  // a folder with no export in it: say what it looks like instead
  async function whyNot(src) {
    let names = [];
    try { names = [...(await src.files("")), ...(await src.dirs(""))]; } catch (e) { /* none */ }
    const raw = names.filter((n) => /\.(tiff?|qptiff|svs|ndpi|h5|h5ad|parquet|csv\.gz|gef|gem|dcc|pkc|zarr|mtx\.gz)$/i.test(n) || /^(outs|spatial|cell_feature_matrix|morphology)/i.test(n));
    const t = `No SODA export in "${src.name}": no manifest.json (one dataset) or datasets.json (several) in it or in the folders just inside it. `;
    if (raw.length) return t + `It looks like an instrument's own files (${raw.slice(0, 3).join(", ")}${raw.length > 3 ? ", ..." : ""}): make a SODA export from them first (the Prepare tab, or prepare.py), then open the folder that makes.`;
    return t + WHAT_TO_PICK;
  }
  const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  // -> { datasets: [{id, label, group, tags, ...settings, base}], title, default }
  async function listOf(src, key) {
    const at = (dir) => `${PREFIX}${key}/${dir.split("/").filter(Boolean).map(encodeURIComponent).join("/")}${dir ? "/" : ""}`;
    const found = await findExport(src);
    if (!found) throw pickError(await whyNot(src));
    if (found.kind === "catalog") {
      const cat = await readJson(src, join(found.dir, "datasets.json"));
      const list = (cat && Array.isArray(cat.datasets) ? cat.datasets : []).filter((d) => d && d.id);
      if (!list.length) throw pickError(`The datasets.json in "${src.name}" lists no datasets. Run catalog.py on the folder again, or open one dataset's own folder (the one with manifest.json).`);
      // what folderSettings / folderTags in viewer.js read; they check every value again
      return {
        datasets: list.map((d) => ({ ...d, id: String(d.id), label: String(d.label || d.id), base: at(join(found.dir, String(d.id))) })),
        title: text(cat.title, 120), byline: text(cat.byline, 300), default: text(cat.default, 200),
      };
    }
    const out = [], byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
    for (const dir of found.dirs.sort(byName).slice(0, 500)) {
      let m = null;
      try { m = await readJson(src, join(dir, "manifest.json")); } catch (e) { m = null; }
      if (!m) continue;
      const id = dir ? dir.slice(dir.lastIndexOf("/") + 1) : String(m.id || src.name || "dataset");
      out.push({ id, label: String(m.label || m.id || id), base: at(dir) });
    }
    if (!out.length) throw pickError(`The manifest.json in "${src.name}" could not be read. ${WHAT_TO_PICK}`);
    return { datasets: out };
  }

  // ---- the answers dataFetch gets ---------------------------------------------------------------------------
  const TYPES = { json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", html: "text/html", txt: "text/plain", geojson: "application/geo+json", gz: "application/gzip" };
  const typeOf = (p) => TYPES[(/\.([a-z0-9]+)$/i.exec(p) || [])[1]] || "application/octet-stream";
  const owns = (url) => typeof url === "string" && url.startsWith(PREFIX);
  const aborted = (signal) => { const e = signal && signal.reason instanceof Error ? signal.reason : new DOMException("The read was stopped", "AbortError"); return e; };
  async function localFetch(url, opts = {}) {
    const signal = opts.signal;
    if (signal && signal.aborted) throw aborted(signal);
    const rest = url.slice(PREFIX.length).split(/[?#]/)[0], slash = rest.indexOf("/");
    const key = slash < 0 ? rest : rest.slice(0, slash);
    const src = sources.get(key);
    if (!src) throw new Error("the folder on this computer is no longer open here: open it again");
    let path;
    try { path = norm(rest.slice(slash + 1).split("/").map(decodeURIComponent).join("/")); } catch (e) { path = null; }
    stats.requests++;
    const head = (h) => new Headers(h);
    const f = path && !path.split("/").some((s) => s === "..") ? await src.get(path) : null;
    if (signal && signal.aborted) throw aborted(signal);
    if (!f) return new Response(null, { status: 404, statusText: "Not Found", headers: head({ "Content-Type": "text/plain" }) });
    let range = null;
    const h = opts.headers ? new Headers(opts.headers).get("Range") : null;
    const m = h ? /^bytes=(\d*)-(\d*)$/.exec(h.trim()) : null;
    if (m && (m[1] || m[2])) {
      let a, b;
      if (m[1]) { a = +m[1]; b = Math.min(m[2] ? +m[2] : f.size - 1, f.size - 1); }
      else { a = Math.max(0, f.size - +m[2]); b = f.size - 1; }
      if (a >= f.size || a > b) return new Response(null, { status: 416, headers: head({ "Content-Range": `bytes */${f.size}` }) });
      range = [a, b];
    }
    const [a, b] = range || [0, f.size - 1];
    let blob;
    try { blob = await f.read(a, b + 1); }
    catch (e) { if (e && e.name === "LocalReadError") throw e; throw readError(path, e); }
    if (signal && signal.aborted) throw aborted(signal);
    stats.bytes += blob.size;
    if (range) stats.ranged++; else stats.whole++;
    stats.reads.push({ path, start: a, end: b, size: f.size, range: !!range });
    if (stats.reads.length > 2000) stats.reads.splice(0, 1000);
    const type = typeOf(path);
    if (range) return new Response(blob, { status: 206, statusText: "Partial Content", headers: head({ "Content-Type": type, "Content-Length": String(blob.size), "Content-Range": `bytes ${a}-${b}/${f.size}`, "Accept-Ranges": "bytes" }) });
    return new Response(blob, { status: 200, statusText: "OK", headers: head({ "Content-Type": type, "Content-Length": String(blob.size), "Accept-Ranges": "bytes" }) });
  }

  // ---- other windows of this page (Compare side by side, a reload while one is still open) -------------------
  const chan = typeof BroadcastChannel === "function" ? new BroadcastChannel("soda-local") : null;
  const me = hexRand(8);
  const asks = new Map();
  const describe = (src) => (src.kind === "handle" ? { kind: "handle", name: src.name, handle: src.handle }
    : src.kind === "zip" ? { kind: "zip", name: src.name, file: src.file }
    : { kind: "files", name: src.name, files: [...src.map.entries()] });
  function fromDescription(d) {
    if (!d || typeof d !== "object") return null;
    if (d.kind === "handle" && d.handle && d.handle.kind === "directory") return handleSource(d.handle);
    if (d.kind === "files" && Array.isArray(d.files)) return mapSource(String(d.name || "folder"), new Map(d.files.filter((x) => Array.isArray(x) && isBlob(x[1])).map(([p, f]) => [norm(p), f])));
    if (d.kind === "zip" && isBlob(d.file)) return zipSource(d.file);
    return null;
  }
  if (chan) chan.onmessage = (e) => {
    const m = e.data;
    if (!m || typeof m !== "object" || m.from === me || m.path !== location.pathname) return;
    if (m.t === "ask" && typeof m.key === "string" && sources.has(m.key)) {
      try { chan.postMessage({ t: "give", from: me, to: m.from, k: m.k, key: m.key, path: location.pathname, d: describe(sources.get(m.key)) }); }
      catch (err) { console.warn("SODA: this browser cannot hand the folder to another window", err); }
    } else if (m.t === "give" && m.to === me && asks.has(m.k)) asks.get(m.k)(m.d);
  };
  function askOthers(key) {
    if (!chan) return Promise.resolve(null);
    return new Promise((resolve) => {
      const k = hexRand(8);
      const end = (d) => { if (!asks.has(k)) return; asks.delete(k); resolve(d || null); };
      asks.set(k, end);
      chan.postMessage({ t: "ask", from: me, k, key, path: location.pathname });
      setTimeout(() => end(null), ASK_MS);
    });
  }

  // ---- remembered folders (a folder handle only, in this browser's own storage) ------------------------------
  function idb(mode, fn) {
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.open(IDB, 1); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(STORE, mode), st = tx.objectStore(STORE);
          const out = fn(st);
          tx.oncomplete = () => { db.close(); resolve(out && "result" in out ? out.result : true); };
          tx.onerror = tx.onabort = () => { db.close(); resolve(null); };
        } catch (e) { db.close(); resolve(null); }
      };
    });
  }
  async function remember(key, src) {
    if (src.kind !== "handle") return;
    await idb("readwrite", (st) => {
      st.put({ handle: src.handle, name: src.name, at: Date.now() }, key);
      const all = st.openCursor(); const rows = [];
      all.onsuccess = () => {
        const c = all.result;
        if (c) { rows.push([c.key, c.value.at || 0]); c.continue(); return; }
        rows.sort((x, y) => y[1] - x[1]).slice(IDB_KEEP).forEach(([k]) => st.delete(k));
      };
    });
  }
  const recall = (key) => idb("readonly", (st) => st.get(key));
  const memo = (key, v) => { try { if (v) sessionStorage.setItem(`soda.local.${key}`, JSON.stringify(v)); return JSON.parse(sessionStorage.getItem(`soda.local.${key}`) || "null"); } catch (e) { return null; } };

  // ---- opening --------------------------------------------------------------------------------------------------
  // a Blob or File, also one made in another window of this site (a same-origin iframe), where instanceof is false
  const isBlob = (v) => !!v && typeof v.slice === "function" && typeof v.size === "number" && typeof v.arrayBuffer === "function" && typeof v.length !== "number";
  async function toSource(x) {
    if (!x) throw new Error("nothing was picked");
    if (typeof x.then === "function") x = await x;
    if (typeof x.get === "function" && typeof x.dirs === "function" && typeof x.files === "function") return x;   // one of ours (another window's)
    if (x.kind === "directory" && typeof x.values === "function") return handleSource(x);
    if (x.kind === "file" && typeof x.getFile === "function") x = await x.getFile();
    if (isBlob(x)) {
      if (/\.zip$/i.test(x.name || "") || x.type === "application/zip" || x.type === "application/x-zip-compressed") return zipSource(x);
      throw pickError(`"${x.name || "that file"}" is one file, not a folder. ${WHAT_TO_PICK}`);
    }
    if (x.files && Array.isArray(x.files)) return mapSource(String(x.name || "folder"), new Map(x.files.map(([p, f]) => [norm(p), f])));
    if (typeof x.length === "number") {
      const list = [...x];
      if (list.length === 1 && /\.zip$/i.test(list[0].name) && !list[0].webkitRelativePath) return zipSource(list[0]);
      return filesSource(list);
    }
    throw new Error("SodaLocal.open needs a folder (a directory handle or a list of files) or a .zip file");
  }
  let opening = null;
  async function open(x, opts = {}) {
    if (opening) return opening;
    opening = (async () => {
      say("Reading the folder…");
      try {
        if (!V && !(await whenReady(30000))) throw new Error("the page has not finished starting: reload it and try again");
        const src = await toSource(x);
        const key = opts.key || hexRand(8);
        const L = await listOf(src, key);
        // the open folder is the only one kept: an older one's files are let go
        for (const k of [...sources.keys()]) if (k !== key) sources.delete(k);
        sources.set(key, src);
        cur = { key, src, name: src.name };
        memo(key, { name: src.name, kind: src.kind });
        remember(key, src).catch(() => {});
        try {
          const u = new URL(location.href);
          u.searchParams.set("local", key);
          if (!opts.keepDs) u.searchParams.delete("ds");
          history.replaceState(null, "", u);
        } catch (e) { /* the address keeps what it had: harmless */ }
        const noData = $("sodaNoData");
        if (noData) noData.remove();
        hideBanner();
        say("");
        syncFooter();
        if (!L.datasets.some((d) => d.group)) L.datasets.forEach((d) => (d.group = `On this computer: ${src.name}`));
        await V.openLocal({ ...L, want: opts.want || L.default });
        return true;
      } catch (e) {
        if (e && e.name === "AbortError") { say(""); return false; }
        if (e && e.pick) console.warn(`SODA: ${e.message}`); else console.error(e);   // a folder that is not an export: said on the page
        say((e && e.message) || String(e), true);
        return false;
      } finally { opening = null; }
    })();
    return opening;
  }

  // ---- picking --------------------------------------------------------------------------------------------------
  let dirInput = null, zipInput = null;
  function inputs() {
    if (dirInput) return;
    dirInput = document.createElement("input");
    dirInput.type = "file"; dirInput.id = "sodaLocalDir"; dirInput.hidden = true; dirInput.multiple = true;
    dirInput.webkitdirectory = true; dirInput.setAttribute("webkitdirectory", ""); dirInput.setAttribute("directory", "");
    dirInput.setAttribute("aria-hidden", "true");
    zipInput = document.createElement("input");
    zipInput.type = "file"; zipInput.id = "sodaLocalZip"; zipInput.hidden = true; zipInput.accept = ".zip,application/zip";
    zipInput.setAttribute("aria-hidden", "true");
    dirInput.addEventListener("change", () => { const f = dirInput.files; if (f && f.length) open(f).finally(() => { dirInput.value = ""; }); });
    zipInput.addEventListener("change", () => { const f = zipInput.files; if (f && f.length) open(f[0]).finally(() => { zipInput.value = ""; }); });
    document.body.append(dirInput, zipInput);
  }
  async function pickFolder() {
    inputs();
    if (CAN_PICK_DIR) {
      let h = null;
      try { h = await window.showDirectoryPicker({ id: "soda-local", mode: "read" }); }
      catch (e) {
        if (e && e.name === "AbortError") return false;                       // the person closed the picker
        h = null;                                                             // not allowed here (an iframe ...): the other way
      }
      if (h) return open(h);
    }
    dirInput.click();
    return false;
  }
  function pickZip() { inputs(); zipInput.click(); }

  // ---- the buttons: the start screen, the dataset list, a line after a reload -------------------------------------
  function css() {
    if ($("sodaLocalCss")) return;
    const s = document.createElement("style");
    s.id = "sodaLocalCss";
    s.textContent = `
      .soda-local { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--line, #2a3242); }
      .soda-local h3 { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
      .soda-local .row { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin: 10px 0 0; }
      .soda-local button, .soda-local-foot button, .soda-local-bar button { padding: 8px 14px; border-radius: 8px; border: 1px solid var(--line, #2a3242);
        background: var(--panel2, #1d2430); color: var(--text, #e6e9ef); font: inherit; font-size: 14px; cursor: pointer; }
      .soda-local button.main, .soda-local-bar button.main { border-color: var(--accent, #4da3ff); color: var(--accent, #4da3ff); }
      .soda-local button:hover, .soda-local button:focus-visible, .soda-local-foot button:hover, .soda-local-foot button:focus-visible,
      .soda-local-bar button:hover, .soda-local-bar button:focus-visible { border-color: var(--accent, #4da3ff); }
      .soda-local .hint, .soda-local-foot .hint { font-size: 12px; color: var(--muted, #8b93a3); margin: 10px 0 0; line-height: 1.45; }
      .soda-local-msg { font-size: 13px; margin: 10px 0 0; line-height: 1.45; color: var(--muted, #8b93a3); text-align: left; }
      .soda-local-msg.err { color: #ff8a8a; }
      .soda-local-msg:empty { display: none; }
      .soda-local-foot { border-top: 1px solid var(--line, #2a3242); padding: 8px; display: flex; flex-direction: column; gap: 6px; }
      .soda-local-foot .btns { display: flex; gap: 6px; flex-wrap: wrap; }
      .soda-local-foot button { padding: 5px 10px; font-size: 12px; }
      .soda-local-foot .hint { margin: 0; font-size: 11px; }
      .soda-local-bar { position: fixed; z-index: 900; left: 50%; top: 12px; transform: translateX(-50%); max-width: min(40em, calc(100vw - 32px));
        padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line, #2a3242); background: var(--panel, #161b24); color: var(--text, #e6e9ef);
        font-size: 13px; line-height: 1.45; box-shadow: 0 6px 24px rgba(0,0,0,.45); display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
      .soda-local-bar span { flex: 1 1 16em; }
      .soda-local-bar .x { padding: 2px 8px; }`;
    document.head.appendChild(s);
  }
  const el = (tag, props, txt) => { const e = document.createElement(tag); Object.assign(e, props || {}); if (txt) e.textContent = txt; return e; };
  function say(msg, err) {
    for (const m of document.querySelectorAll(".soda-local-msg")) { m.textContent = msg || ""; m.classList.toggle("err", !!err); }
    // no message line on show (the start screen is gone): the viewer's status line
    const shown = [...document.querySelectorAll(".soda-local-msg")].some((m) => m.offsetParent);
    if (!shown && msg && err && V) V.status(msg, true);
  }

  // the start screen ("No data connected yet", site.js): a section under its links
  function decorate(box, again) {
    css();
    const card = box && (box.querySelector(".card") || box);
    if (!card || card.querySelector(".soda-local")) return;
    const sec = el("div", { className: "soda-local" });
    sec.append(el("h3", {}, "Look at data on this computer"),
      el("p", { className: "hint" }, "Open the folder SODA's Prepare tab or export made (it has manifest.json in it), or a .zip of it."));
    const row = el("div", { className: "row" });
    if (again) row.append(again);
    const b = el("button", { type: "button", className: again ? "" : "main", id: "sodaOpenFolder" }, "Open a folder on this computer");
    b.onclick = () => { pickFolder(); };
    const z = el("button", { type: "button", id: "sodaOpenZip" }, "Open a .zip");
    z.onclick = () => pickZip();
    row.append(b, z);
    sec.append(row, el("p", { className: "hint" }, NOTHING_SENT), el("div", { className: "soda-local-msg", role: "status" }));
    card.append(sec);
  }

  // the dataset list (dspicker.js): under the list
  let foot = null;
  function footer(closePicker) {
    css();
    foot = el("div", { className: "soda-local-foot" });
    const btns = el("div", { className: "btns" });
    const b = el("button", { type: "button", className: "soda-local-pick" }, "Open a folder on this computer");
    b.onclick = () => { if (closePicker) closePicker(); pickFolder(); };
    const z = el("button", { type: "button" }, "Open a .zip");
    z.onclick = () => { if (closePicker) closePicker(); pickZip(); };
    const c = el("button", { type: "button", className: "soda-local-close", hidden: true }, "Close the folder");
    c.title = "Forget the folder and show this site's own data again";
    c.onclick = () => closeFolder();
    btns.append(b, z, c);
    foot.append(btns, el("p", { className: "hint" }, NOTHING_SENT));
    syncFooter();
    return foot;
  }
  function syncFooter() {
    if (!foot) return;
    foot.querySelector(".soda-local-pick").textContent = cur ? "Open another folder" : "Open a folder on this computer";
    foot.querySelector(".soda-local-close").hidden = !cur;
  }
  function closeFolder() {
    const u = new URL(location.href);
    for (const k of ["local", "ds"]) u.searchParams.delete(k);
    u.hash = "";
    location.href = u.href;
  }

  // a line at the top after a reload that could not bring the folder back by itself
  function banner(msg, action, label) {
    css();
    hideBanner();
    const bar = el("div", { className: "soda-local-bar", id: "sodaLocalBar", role: "status" });
    bar.append(el("span", {}, msg));
    if (action) { const b = el("button", { type: "button", className: "main" }, label); b.onclick = action; bar.append(b); }
    const x = el("button", { type: "button", className: "x", ariaLabel: "Close" }, "×");
    x.onclick = hideBanner;
    bar.append(x);
    document.body.appendChild(bar);
  }
  function hideBanner() { const b = $("sodaLocalBar"); if (b) b.remove(); }

  // ---- a page that was showing a folder (?local=<key>): a Compare window, or a reload ---------------------------
  let again = null;                  // the "Open <name> again" button for the start screen, when there is one
  async function resume() {
    const key = new URLSearchParams(location.search).get("local");
    if (!key || !/^[0-9a-f]{16}$/.test(key) || !V) return false;
    const want = new URLSearchParams(location.search).get("ds") || undefined;
    // 1. another window of this page holds it (the window this one was opened beside, or a twin)
    const d = await askOthers(key);
    if (d) {
      try { const src = await fromDescription(d); if (src) return open(src, { key, want, keepDs: true }); }
      catch (e) { /* fall through to the other ways */ }
    }
    // 2. a folder this browser remembers (Chrome, Edge): straight in if the permission is still there, else one click
    const rec = await recall(key);
    if (rec && rec.handle) {
      let st = "prompt";
      // a browser without permission prompts for handles (the private folder, OPFS, in Firefox and Safari): no prompt to wait for
      try { st = typeof rec.handle.queryPermission === "function" ? await rec.handle.queryPermission({ mode: "read" }) : "granted"; } catch (e) { st = "prompt"; }
      if (st === "granted") return open(rec.handle, { key, want, keepDs: true });
      const go = async () => {
        let ok = "denied";
        try { ok = await rec.handle.requestPermission({ mode: "read" }); } catch (e) { ok = "denied"; }
        if (ok === "granted") open(rec.handle, { key, want, keepDs: true });
        else say(`The browser did not allow reading "${rec.name}" again: open the folder with the button below.`, true);
      };
      again = el("button", { type: "button", className: "main", id: "sodaOpenAgain" }, `Open "${rec.name}" again`);
      again.onclick = go;
      later(`This page was showing "${rec.name}" from this computer. The browser asks once more before reading it again.`, go, `Open "${rec.name}" again`);
      return false;
    }
    // 3. a folder picked as a list of files, or a zip: the browser keeps no way back to it
    const m = memo(key);
    const name = m && m.name ? `"${m.name}"` : "a folder";
    later(m ? `This page was showing ${name} from this computer. A reload forgets ${m.kind === "zip" ? "a zip" : "a folder"} picked this way: pick it again.`
            : "This address was showing a folder from a computer. Only that computer can show it: open the folder here, or ask for a ?data= link.",
          m && m.kind === "zip" ? pickZip : pickFolder, m && m.kind === "zip" ? "Pick the zip again" : "Pick the folder again");
    return false;
  }
  // the start screen shows it in its own section (decorate); a page with its own data shows the line at the top
  let laterMsg = null;
  function later(msg, action, label) {
    laterMsg = msg;
    requestAnimationFrame(() => {
      const box = $("sodaNoData");
      if (box) { decorate(box, again); say(msg); }
      else banner(msg, action, label);
    });
  }

  // ---- for the Prepare tab: another window of this site may hand over a folder ------------------------------------
  window.addEventListener("message", (e) => {
    if (e.origin !== location.origin || !e.data || e.data.type !== "soda-local-open") return;
    open(e.data.data, e.data.want ? { want: String(e.data.want) } : {});
  });

  window.SodaLocal = {
    // viewer.js
    init(hooks) { V = hooks; inputs(); readyNow(hooks); },
    owns, fetch: localFetch, resume,
    decorate: (box) => { decorate(box, again); if (laterMsg) say(laterMsg); },
    footer,
    active: () => !!cur,
    LINK_MSG,
    // the Prepare tab, and anyone else on this site
    open, pickFolder, pickZip,
    // tests and the console
    stats: () => JSON.parse(JSON.stringify(stats)),
    resetStats: () => { stats.requests = 0; stats.bytes = 0; stats.ranged = 0; stats.whole = 0; stats.reads = []; },
    state: () => ({ open: !!cur, key: cur && cur.key, name: cur && cur.name, kind: cur && cur.src.kind, canPickFolder: CAN_PICK_DIR }),
  };
})();
