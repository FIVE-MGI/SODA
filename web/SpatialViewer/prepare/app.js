// The page: choose data -> what we found + dataset name -> Start (pick where to save) -> done.
// The work runs in web/pipeline-worker.js (src/pipeline: detection, every format, SODA's static tree). Every
// sorting message (Found / Not found / Do this / Not used) is built in src/pipeline/detect.js; this page shows it.
// ?stub=1 (development) runs the old image-only path (runner.js + dev-stub.js) behind the same page.
import { optionsFor, normalizeOptions, suggestId } from './src/pipeline/options.js';
import { estimateSpace } from './src/pipeline/space.js';
import { opfsReadFile } from './src/sinks/opfs.js';
import { scratchCleanup } from './src/sinks/scratch-opfs.js';

const params = new URLSearchParams(location.search);
// Inside SODA: its Prepare tab loads this page as prepare/index.html?embed=soda in a same-origin frame (theme.js has
// already put on SODA's look). The page then uses SODA's words, tells the SODA page around it when a run starts and
// ends (so switching tabs or leaving can warn), and has no development engine (dev-stub.js is not copied into SODA).
const EMBED = params.get('embed') === 'soda';
const STUB = params.has('stub') && !EMBED;
const TEST = params.has('test');
const $ = (id) => document.getElementById(id);
function tellSoda(state) {
  if (!EMBED || window.parent === window) return;
  try { window.parent.postMessage({ type: 'soda-prepare', ...state }, location.origin); } catch (_) { /* not ours */ }
}

// ---- browser support -----------------------------------------------------------------------
function supported() {
  return typeof Worker !== 'undefined' && typeof CompressionStream !== 'undefined'
    && typeof DecompressionStream !== 'undefined' && typeof Blob !== 'undefined' && !!Blob.prototype.stream
    && 'noModule' in HTMLScriptElement.prototype;
}
if (!supported()) {
  $('unsupported').hidden = false;
  $('app').hidden = true;
  throw new Error('unsupported browser');
}
if (STUB) $('engine-note').textContent = ' (Development mode: fake engine, no real image data is read.)';

const HAS_DIR_PICKER = typeof window.showDirectoryPicker === 'function';
const HAS_SAVE_PICKER = typeof window.showSaveFilePicker === 'function';
// where the result goes: a folder when this browser can write one, else one .zip file (tests may say which)
const outKind = () => (TEST && window.__tilerOutput) || (HAS_DIR_PICKER ? 'folder' : 'zip');

if (EMBED) {
  document.title = 'Prepare your data - SODA';
  $('title').textContent = 'Prepare your data';
  $('lead').textContent = 'Turn your files into a dataset SODA can open, in this browser tab: your files are not uploaded anywhere.';
  $('keep-open').textContent = 'Keep this browser tab open. You can switch to View, Analyze or Share meanwhile: the work carries on here.';
  $('foot-text').hidden = true;                 // the lead above already says nothing is uploaded
}
if (!HAS_DIR_PICKER) {
  $('browser-note').textContent = 'This browser saves the result as one .zip file, which you unzip afterwards. Google Chrome or Microsoft Edge can save it straight into a folder.';
  $('browser-note').hidden = false;
}

// ---- small helpers -------------------------------------------------------------------------
const fmtBytes = (n) => {
  if (n == null || !isFinite(n)) return '?';
  const u = ['bytes', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return (i === 0 ? n.toFixed(0) : n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
};
const fmtTime = (s) => {
  if (s == null || !isFinite(s)) return '...';
  s = Math.round(s);
  if (s < 60) return s + ' sec';
  if (s < 3600) return Math.floor(s / 60) + ' min ' + String(s % 60).padStart(2, '0') + ' sec';
  return Math.floor(s / 3600) + ' h ' + String(Math.floor(s / 60) % 60).padStart(2, '0') + ' min';
};
const fmtRoughTime = (s) => s < 90 ? 'about a minute or less' : s < 5400 ? 'about ' + Math.round(s / 60) + ' minutes'
  : 'about ' + (s / 3600).toFixed(1) + ' hours';
const fmtNum = (n) => Number(n).toLocaleString('en-US');
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const isTiffName = (n) => /\.(ome\.)?(tiff?|qptiff|btf)$/i.test(n);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const baseName = (p) => String(p || '').replace(/\/+$/, '').split('/').pop();
const OK = '\u2713', NO = '\u2717', BUSY = '\u2026';
const CHOOSE = 'Choose the folder your instrument or Space Ranger made, for example the Xenium output folder.';

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'text') e.textContent = v; else if (k === 'checked' || k === 'selected' || k === 'disabled') e[k] = !!v; else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids) if (k != null) e.append(k);
  return e;
}
function show(id, on = true) { $(id).hidden = !on; }
function setStatus(msg, bad = false) { const s = $('inspect-status'); s.textContent = msg; s.style.color = bad ? 'var(--bad)' : ''; }

// plain words for the steps the pipeline reports
const STEP_WORDS = {
  read: 'Reading your files', tiles: 'Making the picture tiles', cells: 'Cells and their counts', genes: 'Gene data',
  umap: 'UMAP map and clusters', outlines: 'Cell outlines', grid: 'Protein squares', write: 'Finishing (manifest.json)',
};

// ---- state ---------------------------------------------------------------------------------
let items = [];            // [{ path, file }] everything given, paths relative to what was chosen
let det = null;            // the worker's 'detected' message
let candIndex = -1, cand = null;
let addInto = '';          // the folder files added with "Add more files..." go to
let stub = null;           // stub mode: { engine, entries, info, plan }
let detectToken = 0;
let running = false, runCtl = null;

// ---- the worker ------------------------------------------------------------------------------
let W = null, pending = null;
const handlers = { log: () => {}, progress: () => {}, preview: () => {} };
function worker() {
  if (W) return W;
  W = new Worker(new URL('./pipeline-worker.js', import.meta.url), { type: 'module', name: 'pipeline' });
  W.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'detected' || m.type === 'done') { const p = pending; pending = null; p?.resolve(m); }
    else if (m.type === 'error') { const p = pending; pending = null; p?.reject(Object.assign(new Error(m.message), { name: m.name, kind: m.kind, stack2: m.stack })); }
    else handlers[m.type]?.(m);
  };
  // the worker itself failed (it could not start, or it stopped): whatever waits on it fails too
  W.onerror = (e) => {
    e.preventDefault?.();
    const p = pending; pending = null;
    p?.reject(Object.assign(new Error(e.message || 'The work stopped unexpectedly.'), { kind: 'bug' }));
    try { W.terminate(); } catch (_) {}
    W = null;
  };
  W.onmessageerror = W.onerror;
  return W;
}
function ask(msg) {
  return new Promise((resolve, reject) => { pending = { resolve, reject }; worker().postMessage(msg); });
}

// ---- choosing input ------------------------------------------------------------------------
function readAllEntries(reader) {
  return new Promise((res, rej) => {
    const all = [];
    const next = () => reader.readEntries((batch) => { if (!batch.length) res(all); else { all.push(...batch); next(); } }, rej);
    next();
  });
}
async function entryItems(entry, out) {
  if (entry.name.startsWith('.')) return out;
  if (entry.isFile) out.push({ path: entry.fullPath.replace(/^\/+/, ''), file: await new Promise((res, rej) => entry.file(res, rej)) });
  else for (const k of await readAllEntries(entry.createReader())) await entryItems(k, out);
  return out;
}
async function handleItems(dir, prefix, out) {
  for await (const [name, h] of dir.entries()) {
    if (name.startsWith('.')) continue;
    if (h.kind === 'file') out.push({ path: prefix + name, file: await h.getFile() });
    else await handleItems(h, prefix + name + '/', out);
  }
  return out;
}
const fromFileList = (list) => Array.from(list).filter((f) => !f.name.startsWith('.'))
  .map((f) => ({ path: f.webkitRelativePath || f.name, file: f }));

async function onDrop(ev) {
  ev.preventDefault(); $('drop').classList.remove('over');
  if (running) return;
  const dt = ev.dataTransfer;
  let list = [];
  try {
    if (dt.items && dt.items.length && dt.items[0].webkitGetAsEntry) {
      const entries = Array.from(dt.items).map((i) => i.webkitGetAsEntry()).filter(Boolean);
      for (const en of entries) await entryItems(en, list);
    } else list = fromFileList(dt.files);
  } catch (_) { list = fromFileList(dt.files); }
  setItems(list);
}

async function pickFolder() {
  if (running) return;
  if (!HAS_DIR_PICKER) return $('in-folder').click();
  try {
    const h = await window.showDirectoryPicker({ id: 'tiler-in' });
    setStatus('Listing the folder...');
    setItems(await handleItems(h, h.name + '/', []));
  } catch (e) {
    if (e.name === 'AbortError') return;
    console.warn(e);
    setStatus('This folder could not be opened. Choose it again.', true);
  }
}

/** Use these files (add: on top of the ones chosen before, inside `addInto`). Refused while a run is going. */
function setItems(list, { add = false } = {}) {
  if (running) return;
  list = list.filter((it) => !baseName(it.path).startsWith('.'));
  if (add) {
    const pre = addInto ? addInto + '/' : '';
    const have = new Set(items.map((i) => i.path));
    items = items.concat(list.map((i) => ({ ...i, path: pre + baseName(i.path) })).filter((i) => !have.has(i.path)));
  } else items = list;
  runDetect();
}

// ---- detection -------------------------------------------------------------------------------
async function runDetect() {
  const token = ++detectToken;
  det = null; cand = null; candIndex = -1; stub = null; addInto = '';
  for (const id of ['found', 'save', 'run', 'error', 'done']) show(id, false);
  if (!items.length) {          // an empty folder (or only hidden files)
    setStatus('');
    renderSay({ found: 'no files (the folder is empty).', notFound: '', todo: CHOOSE }, 'unknown');
    for (const id of ['cands', 'cand-detail', 'warnings']) $(id).replaceChildren();
    show('size-line', false); show('more-row', false); show('found');
    return;
  }
  const total = items.reduce((a, i) => a + i.file.size, 0);
  setStatus(`Looking at ${fmtNum(items.length)} file${items.length > 1 ? 's' : ''} (${fmtBytes(total)})...`);
  try {
    const m = STUB ? await stubDetect() : await ask({ type: 'detect', items });
    if (token !== detectToken) return;
    det = m;
    setStatus('');
    renderFound();
  } catch (e) {
    if (token !== detectToken) return;
    if (e?.kind === 'refused') { console.warn(e.message); setStatus(e.message, true); return; }
    console.error(e);
    setStatus('These files could not be read. Choose them again.', true);
  }
}

// stub mode: the old image-only inspection, dressed as a detection report
async function stubDetect() {
  const runner = await import('./runner.js');
  const { loadEngine, inspectInputs } = runner;
  let arr = items.filter((i) => isTiffName(i.path));
  const depth = (i) => i.path.split('/').length;
  const minD = Math.min(...arr.map(depth));
  arr = arr.filter((i) => depth(i) === minD).sort((a, b) => natural.compare(baseName(a.path), baseName(b.path)));
  if (!arr.length) throw Object.assign(new Error('Development mode reads images only: choose .tif files.'), { kind: 'refused' });
  const engine = await loadEngine({ stub: true });
  const entries = arr.map((i) => ({ file: i.file, name: baseName(i.path) }));
  const { info, plan } = await inspectInputs(engine, entries);
  stub = { engine, entries, info, plan, runner };
  const one = entries.length === 1;
  const label = one ? 'an image' : `marker images (one TIFF per marker): ${entries.length} files`;
  const say = { found: label + '.', notFound: '', todo: 'Check the dataset name, then click Start.' };
  const c = { kind: one ? 'tiff' : 'akoya', variant: '', label, root: '', status: 'complete', say,
    evidence: [{ what: one ? 'image' : 'images', where: one ? entries[0].name : `${entries.length} files`, detail: '' }], missing: [], lacks: [], choices: [], notes: [],
    args: { src: one ? entries[0].name : '' }, info: {} };
  return { rep: { verdict: 'certain', say, message: say.found, candidates: [c] }, factsIndex: 0,
    facts: { width: info.width, height: info.height, nchannels: info.nchannels, names: info.names, dtype: info.dtype, pixelSizeUm: info.pixelSizeUm,
      spill: info.spillBytes || 0, warnings: info.describe?.warnings || [] },
    inputBytes: entries.reduce((a, e) => a + e.file.size, 0), nFiles: entries.length, storage: await storageInfo() };
}
async function storageInfo() {
  try { const e = await navigator.storage.estimate(); return { free: e.quota - e.usage, quota: e.quota }; } catch (_) { return null; }
}

// ---- what we found -----------------------------------------------------------------------------
const SAY_CLASS = { certain: 'ok', partial: 'warn', ambiguous: 'warn', incomplete: 'bad', unknown: 'bad' };
/** The three lines (plus "Not used"), as detect.js wrote them. */
function renderSay(say, verdict) {
  const v = $('verdict');
  v.className = 'say ' + (SAY_CLASS[verdict] || 'bad');
  v.replaceChildren();
  const line = (lbl, text, cls) => { if (text) v.append(el('p', { class: cls }, el('span', { class: 'lbl', text: lbl + ' ' }), el('span', { text }))); };
  say = say || {};
  line('Found:', say.found, 'found');
  line('Not found:', say.notFound, 'notfound');
  line('Do this:', say.todo, 'todo');
  line('Not used:', say.unused, 'unused');
}

function renderFound() {
  const rep = det.rep;
  renderSay(rep.say || { found: rep.message }, rep.verdict);
  const box = $('cands'); box.replaceChildren();
  $('cand-detail').replaceChildren(); $('warnings').replaceChildren(); show('size-line', false);
  show('more-row', true);
  const cs = rep.candidates;
  // where "Add more files..." puts files: the dataset's folder (not inside a .zip, which cannot take more files)
  const into = (c) => {
    const p = (c && ((c.missing || [])[0]?.into ?? (c.lacks || [])[0]?.into ?? c.root)) || '';
    return p.split('/').some((s) => /\.(zip|tar|tgz|tar\.gz)$/i.test(s)) ? '' : p;
  };
  addInto = into(cs[0]);
  if (cs.length > 1) {
    const fs = el('fieldset', {}, el('legend', { text: 'Which one should be prepared?' }));
    const ul = el('ul', { class: 'cand-list' });
    let def = cs.findIndex((c) => c.status === 'complete');
    if (def < 0) def = 0;
    cs.forEach((c, i) => {
      const r = el('input', { type: 'radio', name: 'cand', value: String(i), checked: i === def });
      r.addEventListener('change', () => { addInto = into(c); pickCandidate(i); });
      const note = c.status !== 'complete' ? ' - something is missing' : (c.lacks || []).length ? ' - some parts are missing' : '';
      ul.append(el('li', {}, el('label', { class: 'radio' }, r, ` ${c.label}`,
        el('span', { class: 'muted', text: `${c.root ? ` in '${baseName(c.root)}'` : ''}${note}` }))));
    });
    fs.append(ul); box.append(fs);
    addInto = into(cs[def]);
    pickCandidate(def);
  } else if (cs.length === 1) pickCandidate(0);
  else show('save', false);
  show('found');
}

function pickCandidate(i) {
  candIndex = i;
  cand = JSON.parse(JSON.stringify(det.rep.candidates[i]));
  const blocked = renderCandidate();
  if (det.rep.candidates.length > 1) {
    // the one picked says its own lines under the list
    const s = cand.say;
    if (s && (s.notFound || cand.status !== 'complete')) {
      $('cand-detail').prepend(el('p', { class: 'todo' }, el('span', { class: 'lbl', text: 'Do this: ' }), el('span', { text: cap(s.todo) })));
    }
  }
  const runnable = !blocked && cand.status === 'complete';
  show('save', runnable);
  if (runnable) { renderOptions(); updateEstimate(); }
}

/** The found / not found list and the choices; true when the dataset cannot be prepared as it is. */
function renderCandidate() {
  const c = cand, box = $('cand-detail'); box.replaceChildren();
  const ul = el('ul', { class: 'ev' });
  for (const e of c.evidence) ul.append(el('li', { class: 'found', text: `${cap(e.what)}: ${e.where === '.' ? 'in what you chose' : e.where}${e.detail ? ` (${e.detail})` : ''}` }));
  // what is not found is said once, in the message above
  // the image the run tiles, opened by the worker: one that cannot be opened stops here
  const f = det.factsIndex === candIndex ? det.facts : null;
  let blocked = false;
  if (f && f.error) {
    const img = c.args.image || c.args.src || 'The image';
    ul.append(el('li', { class: 'missing', text: `${baseName(Array.isArray(img) ? img[0] : img)} could not be opened. Copy it again, then choose it again.` }));
    blocked = true;
  }
  if (ul.children.length) box.append(ul);
  for (const [k, ch] of c.choices.entries()) {
    const d = el('div', { class: 'choice', role: 'group', 'aria-label': 'A choice to make' }, el('p', { text: cap(ch.why) }));
    if (ch.arg) {
      // a list argument (probe kits, sheets): tick one or more; otherwise pick one
      const many = (LIST_ARGS[c.kind] || []).includes(ch.arg);
      const boxes = [];
      const sync = () => {
        const on = boxes.filter((b) => b.checked).map((b) => b.value);
        if (many) cand.args[ch.arg] = on.length ? on : undefined; else cand.args[ch.arg] = on[0];
        if (cand.args[ch.arg] === undefined) delete cand.args[ch.arg];
        updateEstimate();
      };
      ch.options.forEach((o, j) => {
        const r = el('input', { type: many ? 'checkbox' : 'radio', name: 'choice' + k, value: o.path, checked: j === 0 });
        r.addEventListener('change', sync);
        boxes.push(r);
        d.append(el('label', { class: 'radio' }, r, ` ${o.path}`, o.note ? el('span', { class: 'muted', text: ` (${o.note})` }) : null));
      });
      setChoice(ch.arg, ch.options[0].path);
    }
    box.append(d);
  }
  // the size of the image, when the worker opened it
  if (f && !f.error && f.width) {
    $('size-line').textContent = `Size: ${fmtNum(f.width)} x ${fmtNum(f.height)} pixels.`;
    show('size-line');
  }
  const warn = $('warnings'); warn.replaceChildren();
  for (const w of (f && f.warnings) || []) warn.append(el('li', { text: String(w) }));
  return blocked;
}

const LIST_ARGS = { geomx: ['pkc', 'annotation', 'image'], rnaseq: ['obs'] };
function setChoice(arg, path) {
  cand.args[arg] = (LIST_ARGS[cand.kind] || []).includes(arg) ? [path] : path;
}
function filesForPicking(exts = null) {
  return items.map((i) => i.path).filter((p) => !exts || exts.test(p)).sort(natural.compare);
}

// ---- name and options ----------------------------------------------------------------------------
// shown: the dataset name; the pixel size only when the image has none; behind "More options" your own UMAP /
// clusters and drawings (GeoJSON). The engine's other options keep their defaults (tests can set them).
const MORE_SHOWN = ['userClusters', 'overlays'];
const FIELD_ID = { pixelSize: 'o-px' };
const fid = (key) => FIELD_ID[key] || 'o-' + key;
let prefill = {};

function defaultId() {
  if (STUB) return suggestId(stub.entries.length === 1 ? stub.entries[0].name : (items[0].path.split('/').length > 1 ? items[0].path.split('/')[0] : 'image'));
  const root = cand.root || '';
  const name = root ? baseName(root) : (cand.args.src || items[0]?.path || 'dataset');
  let id = suggestId(baseName(typeof name === 'string' ? name : name[0]).replace(/\.(zip|tar|tgz|tar\.gz)$/i, ''));
  if (/^(outs|data|extracted|download)$/i.test(id) && root.includes('/')) id = suggestId(root.split('/').slice(-2, -1)[0]);
  // a download's name without the part that only says what kind of file it is (..._binned_outputs.tar.gz, ..._outs.zip)
  return id.replace(/_(binned_outputs|segmented_outputs|outs)$/i, '') || id;
}
function currentFacts() { return det && det.factsIndex === candIndex ? det.facts : null; }

function renderOptions() {
  const basic = $('opt-basic'), more = $('opt-more');
  basic.replaceChildren(); more.replaceChildren();
  const f = currentFacts();
  prefill = { id: defaultId() };
  const opts = optionsFor(cand.kind);
  for (const o of opts) {
    if (o.key === 'id') basic.append(field(o));
    else if (o.key === 'pixelSize' && f && !f.error && f.width && !f.pixelSizeUm) basic.append(field({ ...o, help: 'The image does not say it. Leave it empty if you do not know.' }));
    else if (!STUB && MORE_SHOWN.includes(o.key)) more.append(field(o));
  }
  $('opt-more-wrap').hidden = !more.children.length;
  show('opt-error', false);
  $('save-how').textContent = outKind() === 'folder' ? 'When you click Start, choose the folder to save it in.'
    : HAS_SAVE_PICKER ? 'When you click Start, choose where to save the .zip file.' : 'It is saved as one .zip file, which you download at the end.';
}

function field(o) {
  const id = fid(o.key);
  const hint = o.help ? el('p', { class: 'hint', id: id + '-hint', text: cap(o.help) + (/[.?!]$/.test(o.help) ? '' : '.') }) : null;
  const val = prefill[o.key] ?? o.default;
  let input;
  switch (o.type) {
    case 'overlays': {
      const files = filesForPicking(/\.(geo)?json$/i).filter((p) => !/(^|\/)(manifest|datasets|scalefactors_json|experiment\.xenium)/i.test(p));
      const box = el('div', { class: 'field', id }, el('span', { class: 'flabel', text: o.label }));
      if (!files.length) box.append(el('p', { class: 'hint', text: "Add your .geojson files with 'Add more files...' to choose them here." }));
      for (const p of files) box.append(el('label', { class: 'check' }, el('input', { type: 'checkbox', value: p, 'data-overlay': '1' }), el('span', { text: p })));
      return box;
    }
    case 'userclusters': {
      const csvs = filesForPicking(/\.(csv|tsv|txt)(\.gz)?$/i);
      const box = el('div', { class: 'field', id }, el('span', { class: 'flabel', text: o.label }));
      if (!csvs.length) { box.append(el('p', { class: 'hint', text: "Add your CSV files with 'Add more files...' to choose them here." })); return box; }
      const u = el('select', { id: id + '-umap' }, el('option', { value: '', text: '(no UMAP file)' }));
      for (const p of csvs) u.append(el('option', { value: p, text: p }));
      box.append(el('label', { for: id + '-umap', text: 'UMAP file (barcode, x, y)' }), u, el('p', { class: 'hint', text: 'Cluster files (barcode, then one column per clustering):' }));
      for (const p of csvs) box.append(el('label', { class: 'check' }, el('input', { type: 'checkbox', value: p, 'data-obs': '1' }), el('span', { text: p })));
      return box;
    }
    default: {
      input = el('input', { id, type: o.type === 'number' ? 'number' : 'text', autocomplete: 'off', spellcheck: 'false' });
      if (o.type === 'number') { input.step = 'any'; input.inputMode = 'decimal'; if (o.min != null) input.min = String(o.min); }
      if (val != null && val !== '') input.value = String(val);
    }
  }
  if (hint) input.setAttribute('aria-describedby', id + '-hint');
  input.addEventListener('change', updateEstimate);
  if (o.key === 'id') input.addEventListener('blur', () => { input.value = suggestId(input.value); });
  const label = o.key === 'id' ? 'Dataset name' : o.label;
  return el('div', { class: 'field' }, el('label', { for: id, text: label }), input, hint);
}

/** The options as normalizeOptions() wants them: only what is on the page (and, in tests, window.__tilerOptions). */
function readOptions() {
  const out = {};
  if (STUB) out.fmt = 'png';
  const px = $('o-px');
  if (px && px.value.trim() !== '') out.pixelSize = Number(px.value.trim());
  const ov = $('o-overlays');
  if (ov) {
    const pick = [...ov.querySelectorAll('input[data-overlay]:checked')].map((i) => i.value);
    if (pick.length) out.overlays = pick.map((p) => ({ label: baseName(p).replace(/\.(geo)?json$/i, ''), path: p }));
  }
  const uc = $('o-userClusters');
  if (uc) {
    const umap = $('o-userClusters-umap')?.value || null;
    const obs = [...uc.querySelectorAll('input[data-obs]:checked')].map((i) => i.value);
    if (umap || obs.length) out.userClusters = { umap, obs };
  }
  if (TEST && window.__tilerOptions) Object.assign(out, window.__tilerOptions);
  return out;
}

function updateEstimate() {
  if (!cand || $('save').hidden) return;
  let o;
  try { o = normalizeOptions(cand.kind, { ...readOptions(), id: $('o-id')?.value || 'x' }); show('opt-error', false); }
  catch (e) { $('opt-error').textContent = e.message; show('opt-error'); return; }
  const f = currentFacts();
  const est = $('estimate');
  est.className = 'estimate';
  if (STUB) {
    const e = stub.runner.estimate(stub.info, stub.plan, { fmt: o.fmt, workers: Math.min(3, stub.info.nchannels), needsStats: stub.plan.needsStatsPass });
    est.textContent = `Expect about ${fmtNum(e.tiles)} tiles, roughly ${fmtBytes(e.bytes)}, and ${fmtRoughTime(e.seconds)}.`;
    return;
  }
  const archiveBytes = items.filter((i) => /\.(tar\.gz|tgz|zip)$/i.test(i.path)).reduce((a, i) => a + i.file.size, 0);
  const e = estimateSpace({ kind: cand.kind, width: f?.width, height: f?.height, nchannels: f?.nchannels, fmt: o.fmt || 'jpg', tile: o.tile || 1024, isRgb: !!f?.isRgb,
    inputBytes: det.inputBytes, archiveBytes, spillBytes: f?.spill || 0, noTranscripts: !!o.noTranscripts, noCells: !!o.noCells, bins: o.bins || null });
  let t = `Expect ${e.text}.`;
  // a warning only when the room is short: a .zip is built with the browser's own storage, which can be small
  const st = det.storage;
  if (outKind() === 'zip' && st) {
    const need = e.scratchBytes + (HAS_SAVE_PICKER ? 0 : e.outputBytes);
    if (need > st.free) {
      t += ` This browser has room for only about ${fmtBytes(st.free)} of the ${fmtBytes(need)} it needs. Free some disk space, or use Chrome or Edge, which save into a folder.`;
      est.className = 'estimate banner warn';
    }
  }
  est.textContent = t;
}

// ---- running -------------------------------------------------------------------------------
let beforeUnload = null;
function armUnload(on) {
  if (on && !beforeUnload) { beforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; }; addEventListener('beforeunload', beforeUnload); }
  if (!on && beforeUnload) { removeEventListener('beforeunload', beforeUnload); beforeUnload = null; }
}

function canRun() {
  if (!cand) return 'Choose your data first.';
  if (cand.status !== 'complete') return 'Something is missing: see step 2.';
  for (const ch of cand.choices) if (ch.arg && cand.args[ch.arg] == null) return 'Make the choice in step 2 first.';
  return null;
}

async function onStart() {
  if (running) return;              // a second click while the first one is still opening the picker
  running = true;
  $('start').disabled = true;
  $('start-note').textContent = '';
  try { await startRun(); }
  finally { running = false; runCtl = null; $('start').disabled = false; }
}

async function startRun() {
  const why = canRun();
  if (why) { $('start-note').textContent = why; return; }
  let options;
  try { options = readOptions(); options.id = suggestId($('o-id').value || prefill.id); normalizeOptions(cand.kind, options); }
  catch (e) { $('opt-error').textContent = e.message; show('opt-error'); return; }
  const kind = outKind();

  // the pickers must be opened straight from the click
  let output;
  try {
    if (kind === 'folder') {
      const handle = await window.showDirectoryPicker({ id: 'tiler-out', mode: 'readwrite' });
      output = { kind: 'folder', handle };
    } else if (HAS_SAVE_PICKER) {
      const handle = await window.showSaveFilePicker({ suggestedName: options.id + '.zip', id: 'tiler-out',
        types: [{ description: 'Zip file', accept: { 'application/zip': ['.zip'] } }] });
      output = { kind: 'zip', handle };
    } else output = { kind: 'zip' };
  } catch (e) {
    if (e.name === 'AbortError') { $('start-note').textContent = 'No place was chosen, nothing started.'; return; }
    console.warn(e);
    $('start-note').textContent = 'That place could not be used. Click Start and choose another one.'; return;
  }
  let resumeNote = '';
  if (output.kind === 'folder') {
    try { await (await output.handle.getDirectoryHandle(options.id)).getFileHandle('manifest.json'); resumeNote = `A finished "${options.id}" is already in that folder: it is made again.`; }
    catch (_) {
      try { await output.handle.getDirectoryHandle(options.id); resumeNote = `An unfinished "${options.id}" is in that folder: work already done there is kept.`; } catch (_) { /* new */ }
    }
  }

  for (const id of ['choose', 'save', 'found', 'error', 'done']) show(id, false);
  show('run'); $('h-run').focus?.();
  $('cancel').disabled = false;
  armUnload(true);
  tellSoda({ running: true, id: options.id });
  try {
    const res = STUB ? await stubRun(options, output) : await realRun(options, output, resumeNote);
    armUnload(false); show('run', false); show('choose');
    showDone(res);
    tellSoda({ running: false, result: 'done', id: options.id });
  } catch (e) {
    armUnload(false); show('run', false); show('choose');
    const cancelled = e?.name === 'AbortError' || e?.kind === 'cancelled';
    tellSoda({ running: false, result: cancelled ? 'cancelled' : 'error', id: options.id });
    if (cancelled) {
      show('found'); show('save');
      $('start-note').textContent = output.kind === 'folder'
        ? 'Cancelled. What was already made stays in the folder; start again with the same folder to carry on.'
        : 'Cancelled. Nothing was kept.';
    } else showError(e, output.kind);
  }
}

/** One row of the step list: { li, bar, name, time }. */
function stepRow(steps, key, words) {
  if (steps.has(key)) return steps.get(key);
  const bar = el('progress', { max: '1000', 'aria-label': words });
  bar.removeAttribute('value');            // indeterminate until a number arrives
  const icon = el('span', { class: 'st-icon', 'aria-hidden': 'true', text: BUSY });
  const name = el('span', { class: 'st-name', text: words });
  const time = el('span', { class: 'st-time', text: '' });
  const r = { li: el('li', { class: 'working' }, icon, name, bar, time), icon, name, bar, time, t: performance.now(), spent: 0, frac: 0 };
  $('steps').append(r.li); steps.set(key, r);
  return r;
}
function stepDone(r, seconds) {
  r.li.className = 'done'; r.icon.textContent = OK; r.bar.value = 1000; r.frac = 1;
  r.time.textContent = fmtTime(seconds);
}

async function realRun(options, output, resumeNote) {
  $('steps').replaceChildren();
  $('run-note').textContent = resumeNote;
  const steps = new Map();
  const t0 = performance.now();
  let current = null;
  const previews = new Map();
  const tick = () => {
    let left = '';
    const r = current && steps.get(current);
    if (r && r.frac > 0.02 && r.frac < 1) left = `  |  This step: about ${fmtTime(((performance.now() - r.t) / 1000) * (1 - r.frac) / r.frac)} left`;
    $('stats-line').textContent = `Time so far: ${fmtTime((performance.now() - t0) / 1000)}${left}`;
  };
  const timer = setInterval(tick, 1000);
  handlers.progress = (e) => {
    const words = STEP_WORDS[e.step] || e.step;
    if (e.state === 'start') {
      const r = stepRow(steps, e.step, words); r.t = performance.now(); r.frac = 0;
      r.li.className = 'working'; r.icon.textContent = BUSY;
      r.name.textContent = words + (e.note ? ` (${e.note})` : '');
      current = e.step;
    } else if (e.state === 'done') {
      const r = stepRow(steps, e.step, words); r.spent += (performance.now() - r.t) / 1000;
      stepDone(r, r.spent);
      if (current === e.step) current = null;
    } else if (e.state === 'progress') {
      const r = stepRow(steps, e.step, words);
      // `overall`: the tiles step of a 16-bit or float image, whose brightness is measured first (pool.js)
      const f = typeof e.overall === 'number' ? e.overall : e.total ? e.done / e.total : (typeof e.frac === 'number' ? e.frac : null);
      if (f != null && isFinite(f)) { r.frac = Math.max(0, Math.min(1, f)); r.bar.value = Math.round(r.frac * 1000); }
      // a 16-bit or float image: every channel's brightness is measured before its tiles are made
      const measuring = e.channels && e.measured < e.channels - 1e-9;
      if (measuring && !(e.done > 0)) r.time.textContent = `measuring ${Math.floor((100 * e.measured) / e.channels)} %`;
      else if (e.total) r.time.textContent = `${fmtNum(e.done)} / ${fmtNum(e.total)}`;
    }
    tick();
  };
  handlers.preview = (m) => { if (!previews.has(m.c)) previews.set(m.c, { bytes: m.bytes, ext: m.ext }); };
  // the run's WARNING lines (data left out, a guess made) are shown on the All done card, not only in the console
  const warnings = [];
  handlers.log = (m) => {
    console.debug(m.text);
    const t = String(m.text || '');
    if (/\bWARNING\b/.test(t) && !/numpy|last bit/.test(t) && warnings.length < 8) {
      warnings.push(t.replace(/^\s*\[[^\]]*\]\s*/, '').replace(/^\s*WARNING:?\s*/, ''));
    }
  };
  runCtl = { abort: () => worker().postMessage({ type: 'cancel' }) };
  try {
    const m = await ask({ type: 'run', cand, options, output });
    return { manifest: m.manifest, summary: m.summary, output: m.output, catalogWarning: m.catalogWarning || null, warnings, previews, id: options.id };
  } finally { clearInterval(timer); handlers.progress = handlers.preview = () => {}; }
}

// stub mode: the old image-only runner, shown in the same step list
async function stubRun(options, output) {
  const { runExport } = await import('./runner.js');
  $('steps').replaceChildren();
  $('run-note').textContent = '';
  const steps = new Map();
  const r = stepRow(steps, 'tiles', STEP_WORDS.tiles);
  const ctl = new AbortController();
  runCtl = ctl;
  const o = normalizeOptions(cand.kind, options);
  const info = stub.info;
  const res = await runExport({
    engine: stub.engine, files: stub.entries, output, stub: true, signal: ctl.signal,
    opts: { id: o.id, label: o.label || o.id, fmt: o.fmt, pixelSizeUm: options.pixelSize ?? info.pixelSizeUm ?? null, workers: Math.min(3, info.nchannels), tile: 1024 },
    onEvent: (e) => {
      if (e.type === 'phase') { r.name.textContent = `${STEP_WORDS.tiles} (${e.text.replace(/\.+$/, '')})`; return; }
      if (e.type !== 'progress') return;
      r.frac = e.overall; r.bar.value = Math.round(e.overall * 1000);
      r.time.textContent = `${fmtNum(e.written)} tiles`;
      $('stats-line').textContent = `Time so far: ${fmtTime(e.elapsed)}  |  Time left: ${e.eta == null ? 'working it out...' : 'about ' + fmtTime(e.eta)}`;
    },
  });
  stepDone(r, res.summary?.seconds);
  return { ...res, stubSummary: res.summary };
}

function showError(e, outputKind) {
  const refused = e?.kind === 'refused';
  if (refused) console.warn(e.message); else console.error(e);
  $('error-title').textContent = refused ? 'This data cannot be prepared as it is' : e?.kind === 'space' ? 'Not enough room' : 'Something went wrong';
  const where = e?.channelName ? `Channel "${e.channelName}" (number ${e.channel + 1}) stopped with this message: ` : '';
  $('error-msg').textContent = where + String(e?.message || e).replace(/^\[[\w-]+\]\s*/, '');
  // what to do: a refusal says it in its message; only a real failure gets "try again"
  $('error-help').textContent = refused ? ''
    : outputKind === 'folder' ? 'Click Back, then Start, and choose the same folder: work already done there is kept. If it stops again, send the details below to whoever runs your SODA site.'
      : 'Click Back, then Start to try again. If it stops again, send the details below to whoever runs your SODA site.';
  const stack = refused ? '' : (e?.stack2 || e?.stack || '');
  $('error-stack').textContent = stack; $('error-more').hidden = !stack;
  show('error');
  $('error').scrollIntoView?.({ block: 'nearest' });
}

// ---- done ----------------------------------------------------------------------------------
function parseColor(c) {
  if (Array.isArray(c)) return c.slice(0, 3).map((v) => (v <= 1 && c.every((x) => x <= 1)) ? Math.round(v * 255) : v);
  if (typeof c === 'string') {
    let m = /^#?([0-9a-f]{6})$/i.exec(c.trim()); if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
    m = /^#?([0-9a-f]{3})$/i.exec(c.trim()); if (m) return [0, 1, 2].map((i) => parseInt(m[1][i] + m[1][i], 16));
    m = /(\d+)\D+(\d+)\D+(\d+)/.exec(c); if (m) return [+m[1], +m[2], +m[3]];
  }
  return [255, 255, 255];
}

async function drawPreviews(res) {
  const box = $('previews'); box.replaceChildren();
  const chans = res.manifest.image?.channels || [];
  const rgb = res.manifest.image && chans.length === 1 && /rgb/i.test(JSON.stringify(res.manifest.image.mode || ''));
  let sum = null, size = null, n = 0;
  for (const [c, p] of [...res.previews.entries()].sort((a, b) => a[0] - b[0])) {
    try {
      const bmp = await createImageBitmap(new Blob([p.bytes], { type: p.ext === 'jpg' ? 'image/jpeg' : 'image/png' }));
      const cv = el('canvas', { role: 'img', 'aria-label': 'Smallest tile of ' + (chans[c]?.name ?? 'channel ' + (c + 1)) });
      cv.width = bmp.width; cv.height = bmp.height;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      if (!rgb) {
        const im = ctx.getImageData(0, 0, cv.width, cv.height), px = im.data;
        const [r, g, b] = parseColor(chans[c]?.color);
        if (!sum || size !== px.length) { sum = new Uint16Array(px.length); size = px.length; }
        for (let i = 0; i < px.length; i += 4) {
          const v = px[i];
          const R = v * r / 255, G = v * g / 255, B = v * b / 255;
          px[i] = R; px[i + 1] = G; px[i + 2] = B; px[i + 3] = 255;
          sum[i] += R; sum[i + 1] += G; sum[i + 2] += B;
        }
        ctx.putImageData(im, 0, 0);
      }
      n++;
      box.append(el('figure', { class: 'pv' }, cv, el('figcaption', { text: chans[c]?.name ?? 'Channel ' + (c + 1) })));
    } catch (e) { console.warn('preview failed for channel', c, e); }
  }
  if (sum && n > 1) {
    const first = box.querySelector('canvas');
    const cv = el('canvas', { role: 'img', 'aria-label': 'All channels together' });
    cv.width = first.width; cv.height = first.height;
    const ctx = cv.getContext('2d');
    const im = ctx.createImageData(cv.width, cv.height);
    for (let i = 0; i < sum.length; i += 4) {
      im.data[i] = Math.min(255, sum[i]); im.data[i + 1] = Math.min(255, sum[i + 1]); im.data[i + 2] = Math.min(255, sum[i + 2]); im.data[i + 3] = 255;
    }
    ctx.putImageData(im, 0, 0);
    box.append(el('figure', { class: 'pv' }, cv, el('figcaption', { text: 'All together' })));
  }
  show('quick', box.children.length > 0);
}

let zipUrl = null;
function showDone(res) {
  const s = res.summary;
  $('done-summary').textContent = res.stubSummary
    ? `Finished in ${fmtTime(s.seconds)}: ${fmtNum(s.written)} tiles written (${fmtBytes(s.bytes)}).`
    : `Finished in ${fmtTime(s.seconds)}: ${fmtNum(s.files)} files saved (${fmtBytes(s.bytes)}).`;
  const dw = $('done-warn');
  const warn = [...(res.catalogWarning ? [res.catalogWarning] : []),
    ...((res.warnings || []).length ? ['Check these before you share it:', ...res.warnings.map((w) => '• ' + w)] : [])];
  dw.style.whiteSpace = 'pre-line';
  dw.textContent = warn.join('\n'); dw.hidden = !warn.length;
  $('next-id').textContent = res.id;
  if (zipUrl) { URL.revokeObjectURL(zipUrl); zipUrl = null; }
  const zl = $('zip-link');
  if (res.output.kind === 'zip' && res.output.file) {
    zipUrl = URL.createObjectURL(res.output.file);
    zl.hidden = false; zl.href = zipUrl; zl.download = res.output.fileName; zl.textContent = `Download ${res.output.fileName} (${fmtBytes(res.output.file.size)})`;
    show('done-zip');
  } else if (res.output.kind === 'zip') {
    $('done-zip').hidden = false; zl.hidden = true;
    $('done-zip').querySelector('p').textContent = 'The .zip file was saved where you chose. Unzip it. You get a folder named after your dataset.';
  } else show('done-zip', false);
  show('done');
  $('h-done').focus?.();
  drawPreviews(res);
}

// ---- wiring --------------------------------------------------------------------------------
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', onDrop);
drop.addEventListener('click', (e) => { if (!running && (e.target === drop || e.target.tagName === 'P')) $('in-file').click(); });
drop.addEventListener('keydown', (e) => { if (!running && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); $('in-file').click(); } });
$('pick-file').addEventListener('click', (e) => { e.stopPropagation(); if (!running) $('in-file').click(); });
$('pick-folder').addEventListener('click', (e) => { e.stopPropagation(); pickFolder(); });
$('in-file').addEventListener('change', (e) => { const l = e.target.files; if (l.length) setItems(fromFileList(l)); e.target.value = ''; });
// an empty folder still says so (Firefox and Safari give no files for it)
$('in-folder').addEventListener('change', (e) => { setItems(fromFileList(e.target.files)); e.target.value = ''; });
$('in-more').addEventListener('change', (e) => { const l = e.target.files; if (l.length) setItems(fromFileList(l), { add: true }); e.target.value = ''; });
$('add-more').addEventListener('click', () => { if (!running) $('in-more').click(); });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { if (!drop.contains(e.target)) e.preventDefault(); });
$('start').addEventListener('click', onStart);
$('cancel').addEventListener('click', () => { $('cancel').disabled = true; $('run-note').textContent = 'Cancelling...'; runCtl?.abort(); });
$('error-back').addEventListener('click', () => { show('error', false); show('found'); show('save', !!cand && cand.status === 'complete'); });
$('again').addEventListener('click', () => {
  show('done', false); show('found', false); items = []; det = null; cand = null; setStatus(''); window.scrollTo({ top: 0 });
  if (W) W.postMessage({ type: 'reset' });          // the temporary files of the last dataset go
});
addEventListener('pagehide', () => { if (W && !running) W.postMessage({ type: 'reset' }); });

// leftover temporary files from a tab that was closed mid-run
scratchCleanup('tiler-scratch').catch(() => {});

// ---- test hook (?test=1) ---------------------------------------------------------------------
// window.__tilerOptions: engine options merged into a page run; window.__tilerOutput: 'zip' | 'folder'
if (TEST) {
  let testCtl = null;
  window.__tiler = {
    engineIsStub: STUB,
    // The image-only runner (runner.js), as before: run(files: File[], opts)
    //   -> { manifest, files: Map<path, Uint8Array> } (sink 'memory', default) | { manifest, opfsDir, files } (sink 'opfs')
    //    | { manifest, opfsZip, zipBytes } (sink 'zip', staged in OPFS)
    async run(fileList, opts = {}) {
      const { loadEngine, runExport, sanitizeId } = await import('./runner.js');
      const eng = await loadEngine({ stub: STUB });
      let entries = Array.from(fileList).map((f) => ({ file: f, name: f.name }));
      if (fileList.length > 1 && opts.sortFiles) entries = entries.filter((e) => isTiffName(e.name)).sort((a, b) => natural.compare(a.name, b.name));
      testCtl = new AbortController();
      if (opts.cancelAfterMs != null) setTimeout(() => testCtl?.abort(), opts.cancelAfterMs);
      const sink = opts.sink || 'memory';
      const output = sink === 'opfs' ? { kind: 'opfs', name: opts.opfsName || 'tiler-test', sync: !!opts.sync, reset: opts.reset !== false }
        : sink === 'zip' ? { kind: 'zip' } : sink === 'discard' ? { kind: 'discard' } : { kind: 'memory' };
      const res = await runExport({
        engine: eng, files: entries, stub: STUB, signal: testCtl.signal, output,
        opts: { id: opts.id || sanitizeId(entries[0].name), label: opts.label, fmt: opts.fmt, tile: opts.tile,
                workers: opts.workers, pixelSizeUm: opts.pixelSizeUm, rgbSplit: opts.rgbSplit, names: opts.names },
        onEvent: (e) => { if (e.type === 'progress') window.__tilerLast = e; },
      });
      const base = { manifest: res.manifest, summary: res.summary, previews: res.previews.size };
      if (sink === 'opfs') return { ...base, opfsDir: res.output.opfsDir, files: res.output.files };
      if (sink === 'zip') return { ...base, opfsZip: 'tiler-zip/' + res.output.fileName, zipBytes: res.output.file.size };
      return { ...base, files: res.output.files };
    },
    cancel() { testCtl?.abort(); },
    // The whole pipeline in its own worker, as the page runs it:
    //   pipeline(files: File[], { paths (tree paths, parallel to files), kind, overrides, pick, options, output: 'hash' | 'memory'
    //            | 'discard' | 'opfs', created, workers, inProcess, cancelAfterMs })
    //   -> { rep, cand, manifest, summary, output, steps, logs } | { error: { kind, name, message, stack }, rep, logs }
    async pipeline(files, o = {}) {
      const w = new Worker(new URL('./pipeline-worker.js', import.meta.url), { type: 'module', name: 'pipeline-test' });
      const logs = [], steps = [];
      let pend = null;
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'log') { logs.push(m.text); if (logs.length > 400) logs.shift(); }
        else if (m.type === 'progress') { if (m.state !== 'progress') steps.push([m.step, m.state, +m.elapsed.toFixed(2)]); }
        else if (m.type === 'detected' || m.type === 'done') pend?.res(m);
        else if (m.type === 'error') pend?.rej(m);
      };
      const call = (msg) => new Promise((res, rej) => { pend = { res, rej }; w.postMessage(msg); });
      let rep = null;
      try {
        const its = Array.from(files).map((f, i) => ({ path: (o.paths && o.paths[i]) || f.name, file: f }));
        const d = await call({ type: 'detect', items: its, kind: o.kind || null, overrides: o.overrides || {} });
        rep = d.rep;
        let c = o.pick != null ? rep.candidates[o.pick] : (['certain', 'partial'].includes(rep.verdict) ? rep.candidates[0] : rep.candidates.find((x) => x.status === 'complete'));
        if (!c) return { rep, error: { kind: 'detect', message: rep.message }, logs };
        c = JSON.parse(JSON.stringify(c));
        for (const ch of c.choices) if (ch.arg && !(ch.arg in c.args)) c.args[ch.arg] = (LIST_ARGS[c.kind] || []).includes(ch.arg) ? [ch.options[0].path] : ch.options[0].path;
        const output = typeof o.output === 'object' ? o.output : { kind: o.output || 'hash', name: o.opfsName };
        if (o.cancelAfterMs != null) setTimeout(() => w.postMessage({ type: 'cancel' }), o.cancelAfterMs);
        const r = await call({ type: 'run', cand: c, options: { ...o.options, id: (o.options && o.options.id) || 'dataset' }, output, created: o.created || null,
          workers: o.workers || null, inProcess: !!o.inProcess });
        return { rep, cand: c, manifest: r.manifest, summary: r.summary, output: r.output, catalogWarning: r.catalogWarning || null, steps, logs };
      } catch (e) {
        return { rep, error: { kind: e.kind, name: e.name, message: e.message, stack: e.stack }, steps, logs };
      } finally {
        // remove this run's temporary files, as the page does on "Do another dataset"
        await new Promise((res) => { w.onmessage = (e) => { if (e.data.type === 'reset-done') res(); }; w.postMessage({ type: 'reset' }); setTimeout(res, 5000); });
        w.terminate();
      }
    },
    // read an OPFS file as base64 (for the zip check)
    async readOpfsBase64(path) {
      const b = await opfsReadFile(path); let s = '';
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
      return btoa(s);
    },
    async clearOpfs() {
      const root = await navigator.storage.getDirectory();
      for await (const [name] of root.entries()) await root.removeEntry(name, { recursive: true });
    },
    async listOpfs(prefix = '') {
      const { listTree } = await import('./src/sinks/fsaccess.js');
      const root = await navigator.storage.getDirectory();
      return [...(await listTree(root)).entries()].filter(([p]) => p.startsWith(prefix));
    },
  };
}
