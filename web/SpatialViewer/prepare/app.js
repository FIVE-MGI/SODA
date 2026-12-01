// The page: choose data -> "We found ..." -> settings -> where to save -> progress -> done.
// The work runs in web/pipeline-worker.js (src/pipeline: detection, every format, SODA's static tree).
// ?stub=1 (development) runs the old image-only path (runner.js + dev-stub.js) behind the same page.
import { KINDS, KIND_WORDS, NEEDS } from './src/pipeline/detect.js';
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
// The SODA page this one sits in (prepare/ is a folder of SODA's page): the address the next steps name.
const SODA_URL = EMBED ? new URL('../', location.href).href : null;

if (EMBED) {
  document.title = 'Prepare your data - SODA';
  $('title').textContent = 'Prepare your data';
  $('lead').textContent = 'Turn your files into a dataset SODA can open: microscope images, Visium, Xenium, MERSCOPE, CosMx, '
    + 'Stereo-seq, GeoMx, single-cell RNA-seq, AnnData, OME-Zarr and SpatialData. It all happens in this browser tab: '
    + 'your files are not uploaded anywhere.';
  $('keep-open').textContent = 'Keep this browser tab open. You can switch to View, Analyze or Share meanwhile: the work carries on here.';
  $('foot-text').textContent = "This writes the same files as SODA's own prepare.py and export. Nothing is sent anywhere.";
}
// Firefox and Safari cannot write into a folder on this computer: say so before anything is chosen.
if (!HAS_DIR_PICKER) {
  $('browser-note').textContent = 'In this browser the result can only be saved as one .zip file, which you unzip afterwards. '
    + 'Google Chrome or Microsoft Edge on a computer can save it straight into a folder instead: faster, less disk space, '
    + 'and a run that was stopped carries on where it was.';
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
let detectAsk = { kind: null, overrides: {} };
let stub = null;           // stub mode: { engine, entries, info, plan }
let detectToken = 0;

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
  W.onerror = (e) => { const p = pending; pending = null; p?.reject(Object.assign(new Error(e.message || 'the worker stopped'), { kind: 'bug' })); W = null; };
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
  if (!HAS_DIR_PICKER) return $('in-folder').click();
  try {
    const h = await window.showDirectoryPicker({ id: 'tiler-in' });
    setStatus('Listing the folder...');
    setItems(await handleItems(h, h.name + '/', []));
  } catch (e) { if (e.name !== 'AbortError') setStatus('Could not open that folder: ' + e.message, true); }
}

function setItems(list, { add = false } = {}) {
  list = list.filter((it) => !baseName(it.path).startsWith('.'));
  if (add) {
    const have = new Set(items.map((i) => i.path));
    items = items.concat(list.filter((i) => !have.has(i.path)));
  } else {
    items = list;
    detectAsk = { kind: null, overrides: {} };
  }
  runDetect();
}

// ---- detection -------------------------------------------------------------------------------
async function runDetect() {
  const token = ++detectToken;
  det = null; cand = null; candIndex = -1; stub = null;
  for (const id of ['found', 'options', 'save', 'run', 'error', 'done']) show(id, false);
  if (!items.length) return setStatus('Nothing was chosen (or only hidden files).', true);
  const total = items.reduce((a, i) => a + i.file.size, 0);
  setStatus(`Looking at ${fmtNum(items.length)} file${items.length > 1 ? 's' : ''} (${fmtBytes(total)})...`);
  try {
    const m = STUB ? await stubDetect() : await ask({ type: 'detect', items, kind: detectAsk.kind, overrides: detectAsk.overrides });
    if (token !== detectToken) return;
    det = m;
    setStatus('');
    renderFound();
  } catch (e) {
    if (token !== detectToken) return;
    console.error(e);
    setStatus(`Sorry, these files could not be read: ${e.message}`, true);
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
  if (!arr.length) throw new Error('no TIFF files found (development mode reads images only)');
  const engine = await loadEngine({ stub: true });
  const entries = arr.map((i) => ({ file: i.file, name: baseName(i.path) }));
  const { info, plan } = await inspectInputs(engine, entries);
  stub = { engine, entries, info, plan, runner };
  const one = entries.length === 1;
  const c = { kind: one ? 'tiff' : 'akoya', variant: '', label: one ? 'one image file' : 'one TIFF per marker', root: '', status: 'complete',
    evidence: [{ what: one ? 'image' : 'images', where: one ? entries[0].name : `${entries.length} files`, detail: '' }], missing: [], choices: [], notes: [],
    args: { src: one ? entries[0].name : '' }, info: {} };
  return { rep: { verdict: 'certain', message: `this is ${c.label}`, candidates: [c] }, factsIndex: 0,
    facts: { width: info.width, height: info.height, nchannels: info.nchannels, names: info.names, dtype: info.dtype, pixelSizeUm: info.pixelSizeUm,
      compression: info.describe?.compression ?? null, layout: info.describe?.layout ?? null, spill: info.spillBytes || 0, warnings: info.describe?.warnings || [],
      colors: plan.colors || [] },
    inputBytes: entries.reduce((a, e) => a + e.file.size, 0), nFiles: entries.length, storage: await storageInfo() };
}
async function storageInfo() {
  try { const e = await navigator.storage.estimate(); return { free: e.quota - e.usage, quota: e.quota }; } catch (_) { return null; }
}

const VERDICT_CLASS = { certain: 'ok', ambiguous: 'warn', incomplete: 'bad', unknown: 'bad' };
function filesForPicking(exts = null) {
  return items.map((i) => i.path).filter((p) => !exts || exts.test(p)).sort(natural.compare);
}

function renderFound() {
  const rep = det.rep;
  const v = $('verdict');
  v.className = 'verdict ' + (VERDICT_CLASS[rep.verdict] || 'bad');
  v.textContent = rep.verdict === 'certain' ? `We found: ${rep.label || rep.candidates[0]?.label}.`
    : rep.verdict === 'ambiguous' && rep.reason === 'open-choice' ? `We found: ${rep.label || rep.candidates[0]?.label}. One thing needs your choice (below).`
    : rep.verdict === 'ambiguous' ? `We found more than one possibility. ${cap(rep.message)}.`
    : rep.verdict === 'incomplete' ? `Something is missing. ${cap(rep.message)}.`
    : `We could not tell what this is. ${cap(rep.message)}.`;

  const box = $('cands'); box.replaceChildren();
  const cs = rep.candidates;
  if (cs.length > 1) {
    const fs = el('fieldset', {}, el('legend', { text: 'Which one should be prepared?' }));
    const ul = el('ul', { class: 'cand-list' });
    let def = cs.findIndex((c) => c.status === 'complete');
    if (def < 0) def = 0;
    cs.forEach((c, i) => {
      const r = el('input', { type: 'radio', name: 'cand', value: String(i), checked: i === (candIndex >= 0 ? candIndex : def) });
      r.addEventListener('change', () => pickCandidate(i));
      ul.append(el('li', {}, el('label', { class: 'radio' }, r, ` ${c.label}`,
        el('span', { class: 'muted', text: ` in ${c.root || 'what you chose'}${c.status !== 'complete' ? ' (something is missing)' : ''}` }))));
    });
    fs.append(ul); box.append(fs);
    pickCandidate(candIndex >= 0 ? candIndex : def);
  } else if (cs.length === 1) pickCandidate(0);
  else {
    $('cand-detail').replaceChildren();
    for (const id of ['facts', 'channels', 'warnings']) $(id).replaceChildren();
    show('channels-wrap', false); show('spill-note', false);
    show('options', false); show('save', false);
  }
  // the "this data is" list
  const kp = $('kind-pick'); kp.replaceChildren(el('option', { value: '', text: '(let the page decide)' }));
  for (const k of KINDS) kp.append(el('option', { value: k, text: KIND_WORDS[k] || k, selected: detectAsk.kind === k }));
  $('not-right').open = rep.verdict !== 'certain';
  show('found');
}

function pickCandidate(i) {
  candIndex = i;
  cand = JSON.parse(JSON.stringify(det.rep.candidates[i]));
  renderCandidate();
  renderOptions();
  show('options'); show('save');
  updateEstimate();
}

function renderCandidate() {
  const c = cand, box = $('cand-detail'); box.replaceChildren();
  const ul = el('ul', { class: 'ev' });
  for (const e of c.evidence) ul.append(el('li', { class: 'found', text: `${cap(e.what)}: ${e.where === '.' ? 'in what you chose' : e.where}${e.detail ? ` (${e.detail})` : ''}` }));
  for (const m of c.missing) {
    const li = el('li', { class: 'missing' }, el('span', { text: `Missing: ${m.what}.${m.fix ? ` To fix: ${m.fix}.` : ''}` }));
    if (m.arg) li.append(filePicker(m.arg, 'Or choose it from your files:'));
    ul.append(li);
  }
  for (const n of c.notes) ul.append(el('li', { class: 'note', text: cap(n) }));
  box.append(ul);
  for (const [k, ch] of c.choices.entries()) {
    const d = el('div', { class: 'choice', role: 'group', 'aria-label': 'A choice to make' }, el('p', { text: cap(ch.why) + (ch.arg ? '' : '.') }));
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
      if (many) d.append(el('p', { class: 'hint', text: 'Tick one or more. Each panel may be ticked only once.' }));
      setChoice(ch.arg, ch.options[0].path);
    }
    box.append(d);
  }
  if (!c.evidence.length && c.status !== 'complete' && NEEDS[c.kind]) box.append(el('p', { class: 'muted', text: `It needs: ${NEEDS[c.kind]}.` }));

  // facts about the image, when it is a file the worker opened
  const facts = $('facts'); facts.replaceChildren();
  const add = (k, val) => facts.append(el('dt', { text: k }), el('dd', { text: val }));
  const f = det.factsIndex === candIndex ? det.facts : null;
  add('Files', `${fmtNum(det.nFiles)} file${det.nFiles > 1 ? 's' : ''}, ${fmtBytes(det.inputBytes)} in total`);
  add('Kind', KIND_WORDS[c.kind] || c.kind);
  const ol = $('channels'); ol.replaceChildren();
  const warn = $('warnings'); warn.replaceChildren();
  if (f && !f.error && f.width) {
    add('Size', `${fmtNum(f.width)} x ${fmtNum(f.height)} pixels (${(f.width * f.height / 1e6).toFixed(0)} megapixels)`);
    add('Channels', String(f.nchannels));
    const bits = { uint8: 8, int8: 8, uint16: 16, int16: 16, uint32: 32, int32: 32, float32: 32, float64: 64 }[f.dtype] || '?';
    add('Numbers per pixel', `${bits}-bit ${/float/.test(f.dtype) ? 'decimal' : 'whole'} numbers (${f.dtype})`);
    if (f.compression) add('Compression', Array.isArray(f.compression) ? [...new Set(f.compression)].join(', ') : String(f.compression));
    if (f.layout) add('Stored as', typeof f.layout === 'string' ? f.layout : JSON.stringify(f.layout));
    add('Pixel size', f.pixelSizeUm ? `${f.pixelSizeUm} µm (from the file)` : 'not in the file');
    (f.names || []).forEach((n, i) => {
      const sw = el('span', { class: 'sw' }); if (f.colors?.[i]) sw.style.background = f.colors[i];
      ol.append(el('li', {}, sw, el('span', { text: `${i + 1}. ${n}` })));
    });
    for (const w of f.warnings || []) warn.append(el('li', { text: String(w) }));
  } else if (f && f.error) warn.append(el('li', { text: `The image could not be opened: ${f.error}` }));
  show('channels-wrap', ol.children.length > 0);
  const sn = $('spill-note');
  if (f && f.spill > 0) {
    let t = `This image is stored as one big compressed block, so it needs about ${fmtBytes(f.spill)} of temporary space while it works: in this browser's own storage when there is room there, otherwise in a hidden temporary folder inside the folder you save to. It is removed when finished or cancelled.`;
    if (det.storage) t += ` This browser lets the page keep about ${fmtBytes(det.storage.free)} in its own storage.`
      + (det.storage.free < f.spill * 1.1 ? ' That is not enough here, so save to a folder on a disk with room.' : '');
    sn.textContent = t; sn.hidden = false;
  } else sn.hidden = true;
}

const LIST_ARGS = { geomx: ['pkc', 'annotation', 'image'], rnaseq: ['obs'] };
function setChoice(arg, path) {
  cand.args[arg] = (LIST_ARGS[cand.kind] || []).includes(arg) ? [path] : path;
}
function filePicker(arg, text) {
  const sel = el('select', { 'aria-label': `File to use for ${arg}` }, el('option', { value: '', text: '(choose a file)' }));
  for (const p of filesForPicking()) sel.append(el('option', { value: p, text: p }));
  const go = el('button', { type: 'button', class: 'btn', text: 'Use it' });
  go.addEventListener('click', () => {
    if (!sel.value) return;
    const list = (LIST_ARGS[cand.kind] || []).includes(arg);
    detectAsk = { kind: cand.kind, overrides: { ...detectAsk.overrides, [arg]: list ? [sel.value] : sel.value } };
    runDetect();
  });
  return el('div', { class: 'fix' }, el('span', { text }), sel, go);
}

// ---- options ---------------------------------------------------------------------------------
const FIELD_ID = { pixelSize: 'o-px' };
const fid = (key) => FIELD_ID[key] || 'o-' + key;
let prefill = {};

function defaultId() {
  if (STUB) return suggestId(stub.entries.length === 1 ? stub.entries[0].name : (items[0].path.split('/').length > 1 ? items[0].path.split('/')[0] : 'image'));
  const root = cand.root || '';
  const name = root ? baseName(root) : (cand.args.src || items[0]?.path || 'dataset');
  let id = suggestId(baseName(typeof name === 'string' ? name : name[0]));
  if (/^(outs|data|extracted|download)$/i.test(id) && root.includes('/')) id = suggestId(root.split('/').slice(-2, -1)[0]);
  return id;
}

function renderOptions() {
  const basic = $('opt-basic'), more = $('opt-more');
  basic.replaceChildren(); more.replaceChildren();
  const f = det.factsIndex === candIndex ? det.facts : null;
  prefill = { id: defaultId() };
  prefill.label = prefill.id;
  if (STUB) prefill.fmt = 'png';
  if (f && f.pixelSizeUm && ['tiff', 'akoya'].includes(cand.kind)) prefill.pixelSize = f.pixelSizeUm;
  for (const o of optionsFor(cand.kind)) {
    if (STUB && !['id', 'label', 'pixelSize', 'fmt'].includes(o.key)) continue;
    (o.more ? more : basic).append(field(o));
  }
  $('opt-more-wrap').hidden = !more.children.length;
  show('opt-error', false);
}

function field(o) {
  const id = fid(o.key);
  const hint = o.help ? el('p', { class: 'hint', id: id + '-hint', text: cap(o.help) + '.' }) : null;
  const val = prefill[o.key] ?? o.default;
  let input;
  switch (o.type) {
    case 'bool': {
      input = el('input', { type: 'checkbox', id, checked: !!val, 'aria-describedby': hint ? id + '-hint' : null });
      input.addEventListener('change', updateEstimate);
      return el('div', { class: 'field' }, el('label', { class: 'check' }, input, el('span', { text: o.label })), hint);
    }
    case 'select': {
      input = el('select', { id });
      for (const c of o.choices) input.append(el('option', { value: c, text: c === '' ? '(none)' : c, selected: c === val }));
      break;
    }
    case 'path': {
      input = el('select', { id }, el('option', { value: '', text: '(the one we found)' }));
      for (const p of filesForPicking()) input.append(el('option', { value: p, text: p }));
      break;
    }
    case 'overlays': {
      const files = filesForPicking(/\.(geo)?json$/i).filter((p) => !/(^|\/)(manifest|datasets|scalefactors_json|experiment\.xenium)/i.test(p));
      const box = el('div', { class: 'field', id }, el('span', { class: 'flabel', text: o.label }));
      if (!files.length) box.append(el('p', { class: 'hint', text: 'Add .geojson files to your data (step 1) to choose them here.' }));
      for (const p of files) box.append(el('label', { class: 'check' }, el('input', { type: 'checkbox', value: p, 'data-overlay': '1' }), el('span', { text: p })));
      if (hint) box.append(hint);
      return box;
    }
    case 'userclusters': {
      const csvs = filesForPicking(/\.(csv|tsv|txt)(\.gz)?$/i);
      const box = el('div', { class: 'field', id }, el('span', { class: 'flabel', text: o.label }));
      if (!csvs.length) { box.append(el('p', { class: 'hint', text: 'Add your CSV files to your data (step 1) to choose them here.' })); return box; }
      const u = el('select', { id: id + '-umap' }, el('option', { value: '', text: '(no UMAP file)' }));
      for (const p of csvs) u.append(el('option', { value: p, text: p }));
      box.append(el('label', { for: id + '-umap', text: 'UMAP file (barcode, x, y)' }), u, el('p', { class: 'hint', text: 'Cluster files (barcode, then one column per clustering):' }));
      for (const p of csvs) box.append(el('label', { class: 'check' }, el('input', { type: 'checkbox', value: p, 'data-obs': '1' }), el('span', { text: p })));
      if (hint) box.append(hint);
      return box;
    }
    default: {
      input = el('input', { id, type: o.type === 'number' ? 'number' : 'text', autocomplete: 'off', spellcheck: 'false' });
      if (o.type === 'number') { input.step = 'any'; input.inputMode = 'decimal'; if (o.min != null) input.min = String(o.min); }
      if (val != null && val !== '') input.value = String(val);
      if (o.type === 'number' && val == null) input.placeholder = 'automatic';
    }
  }
  if (hint) input.setAttribute('aria-describedby', id + '-hint');
  input.addEventListener('change', updateEstimate);
  if (o.key === 'id') {
    input.addEventListener('input', () => { input.dataset.touched = '1'; });
    input.addEventListener('blur', () => { input.value = suggestId(input.value); });
  }
  return el('div', { class: 'field' }, el('label', { for: id, text: o.label }), input, hint);
}

/** The options as normalizeOptions() wants them; only what the user set (or the file said) is sent. */
function readOptions() {
  const out = {};
  for (const o of optionsFor(cand.kind)) {
    const node = $(fid(o.key));
    if (!node) continue;
    if (o.type === 'bool') { if (node.checked !== !!o.default) out[o.key] = node.checked; continue; }
    if (o.type === 'overlays') {
      const pick = [...node.querySelectorAll('input[data-overlay]:checked')].map((i) => i.value);
      if (pick.length) out.overlays = pick.map((p) => ({ label: baseName(p).replace(/\.(geo)?json$/i, ''), path: p }));
      continue;
    }
    if (o.type === 'userclusters') {
      const umap = $(fid(o.key) + '-umap')?.value || null;
      const obs = [...node.querySelectorAll('input[data-obs]:checked')].map((i) => i.value);
      if (umap || obs.length) out.userClusters = { umap, obs };
      continue;
    }
    let v = node.value.trim();
    if (v === '') continue;
    if (o.key === 'pixelSize' && prefill.pixelSize != null && Number(v) === prefill.pixelSize) continue;  // the file's own value: SODA reads it itself
    out[o.key] = o.type === 'number' ? Number(v) : v;
  }
  return out;
}

function currentFacts() { return det && det.factsIndex === candIndex ? det.facts : null; }

function updateEstimate() {
  if (!cand) return;
  // output choices
  const folderRadio = document.querySelector('input[name=out][value=folder]');
  const zipRadio = document.querySelector('input[name=out][value=zip]');
  if (!folderRadio.dataset.init) {
    folderRadio.dataset.init = '1';
    folderRadio.disabled = !HAS_DIR_PICKER;
    $('out-folder-label').style.opacity = HAS_DIR_PICKER ? '' : '.55';
    if (!HAS_DIR_PICKER) $('out-folder-label').querySelector('.muted').textContent = '(not available in this browser: use Chrome or Edge for this)';
    (HAS_DIR_PICKER ? folderRadio : zipRadio).checked = true;
    $('zip-note').textContent = HAS_DIR_PICKER ? '(works everywhere; unzip it afterwards)'
      : (HAS_SAVE_PICKER ? '(you will choose where to save it; unzip it afterwards)' : '(your browser will download it when finished; unzip it afterwards)');
  }
  let o;
  try { o = normalizeOptions(cand.kind, { ...readOptions(), id: $('o-id')?.value || 'x' }); show('opt-error', false); }
  catch (e) { $('opt-error').textContent = e.message; show('opt-error'); return; }
  const f = currentFacts();
  if (STUB) {
    const e = stub.runner.estimate(stub.info, stub.plan, { fmt: o.fmt, workers: Math.min(3, stub.info.nchannels), needsStats: stub.plan.needsStatsPass });
    $('estimate').textContent = `Expect about ${fmtNum(e.tiles)} tiles, roughly ${fmtBytes(e.bytes)} in total, and ${fmtRoughTime(e.seconds)} (a rough guess; the real speed shows once it starts).`;
  } else {
    const archiveBytes = items.filter((i) => /\.(tar\.gz|tgz|zip)$/i.test(i.path)).reduce((a, i) => a + i.file.size, 0);
    const e = estimateSpace({ kind: cand.kind, width: f?.width, height: f?.height, nchannels: f?.nchannels, fmt: o.fmt || 'jpg', tile: o.tile || 1024, isRgb: !!f?.isRgb,
      inputBytes: det.inputBytes, archiveBytes, spillBytes: f?.spill || 0, noTranscripts: !!o.noTranscripts, noCells: !!o.noCells, bins: o.bins || null });
    $('estimate').textContent = `Expect ${e.text}.`;
    const st = det.storage;
    const toFolder = document.querySelector('input[name=out][value=folder]').checked;
    let t, warn = false;
    if (toFolder) {
      // src/sinks/scratch.js 'auto': the browser's storage while it has room (keeping 10% / at least 1 GiB free), then
      // the output folder's .tiler-tmp
      const room = st ? Math.max(0, st.free - Math.max(2 ** 30, 0.1 * st.free)) : 0;
      t = `The result needs about ${fmtBytes(e.outputBytes)} in the folder you choose. `
        + `The work also needs up to ${fmtBytes(e.scratchBytes)} of temporary files. They go first into this browser's own storage, which is on the disk `
        + 'the browser keeps its profile on (usually C:, often the fastest disk), because writing them next to the result is slower, very much so on a network drive. ';
      if (!st) t += 'This browser does not say how much room it has there, so they go into a hidden folder named .tiler-tmp inside the folder you choose. ';
      else if (room >= e.scratchBytes) t += `The browser lets this page keep about ${fmtBytes(st.free)} there, which is enough. `
        + 'If it runs short anyway, the rest move into a hidden folder named .tiler-tmp inside the folder you choose and the work carries on. ';
      else t += `The browser lets this page keep only about ${fmtBytes(st.free)} there (some of it stays free on purpose), so `
        + `${room > 0 ? 'the rest' : 'they'} go into a hidden folder named .tiler-tmp inside the folder you choose. `;
      t += `To be safe, have about ${fmtBytes(e.outputBytes + e.scratchBytes)} free on the folder's disk (this page cannot see how full it is). `
        + 'The temporary files are removed when the work finishes or is cancelled.';
    } else {
      const staged = !HAS_SAVE_PICKER;        // no save picker: the zip itself is built in the browser's storage too
      const need = e.scratchBytes + (staged ? e.outputBytes : 0);
      t = `The .zip needs about ${fmtBytes(e.outputBytes)}. Up to ${fmtBytes(need)} of temporary space${staged ? ' (the .zip is built there too)' : ''} comes from this browser's own storage, `
        + 'which is on the disk the browser keeps its profile on (usually C:)';
      t += st ? `; the browser lets this page use about ${fmtBytes(st.free)} there.` : '.';
      if (st && need > st.free) { warn = true; t += ' That is not enough: choose "A folder on this computer" on a disk with room instead.'; }
    }
    $('space-note').textContent = t;
    $('space-note').className = warn ? 'banner warn' : 'muted small';
  }
  syncCollection();
}
function syncCollection() {
  const folder = document.querySelector('input[name=out][value=folder]').checked;
  $('o-collection').disabled = !folder || STUB;
  $('collection-label').style.opacity = folder && !STUB ? '' : '.55';
}

// ---- running -------------------------------------------------------------------------------
let beforeUnload = null;
function armUnload(on) {
  if (on && !beforeUnload) { beforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; }; addEventListener('beforeunload', beforeUnload); }
  if (!on && beforeUnload) { removeEventListener('beforeunload', beforeUnload); beforeUnload = null; }
}
let runCtl = null, running = false;

function canRun() {
  if (!cand) return 'Choose your data first.';
  if (cand.status !== 'complete') return 'Something is missing (see step 2). Add the missing files first.';
  for (const ch of cand.choices) if (ch.arg && cand.args[ch.arg] == null) return 'Please make the choice in step 2 first.';
  return null;
}

async function onStart() {
  if (running) return;
  const why = canRun();
  if (why) { $('start-note').textContent = why; return; }
  let options;
  try { options = readOptions(); options.id = suggestId($('o-id').value || prefill.id); normalizeOptions(cand.kind, options); }
  catch (e) { $('start-note').textContent = e.message; $('opt-error').textContent = e.message; show('opt-error'); return; }
  const outKind = document.querySelector('input[name=out]:checked').value;

  // the pickers must be opened straight from the click
  let output;
  try {
    if (outKind === 'folder') {
      const handle = await window.showDirectoryPicker({ id: 'tiler-out', mode: 'readwrite' });
      output = { kind: 'folder', handle, collection: $('o-collection').checked };
    } else if (HAS_SAVE_PICKER) {
      const handle = await window.showSaveFilePicker({ suggestedName: options.id + '.zip', id: 'tiler-out',
        types: [{ description: 'Zip file', accept: { 'application/zip': ['.zip'] } }] });
      output = { kind: 'zip', handle };
    } else output = { kind: 'zip' };
  } catch (e) {
    if (e.name === 'AbortError') { $('start-note').textContent = 'No place was chosen, nothing started.'; return; }
    $('start-note').textContent = 'Could not use that place: ' + e.message; return;
  }
  let resumeNote = '';
  if (output.kind === 'folder') {
    try { await (await output.handle.getDirectoryHandle(options.id)).getFileHandle('manifest.json'); resumeNote = `A finished "${options.id}" is already in that folder: it is made again.`; }
    catch (_) {
      try { await output.handle.getDirectoryHandle(options.id); resumeNote = `An unfinished "${options.id}" is in that folder: work already done there is kept.`; } catch (_) { /* new */ }
    }
  }

  for (const id of ['save', 'options', 'found', 'error', 'done']) show(id, false);
  show('run'); $('h-run').focus?.();
  $('cancel').disabled = false;
  armUnload(true);
  running = true;
  tellSoda({ running: true, id: options.id });
  try {
    const res = STUB ? await stubRun(options, output) : await realRun(options, output, resumeNote);
    armUnload(false); show('run', false);
    showDone(res);
    tellSoda({ running: false, result: 'done', id: options.id });
  } catch (e) {
    armUnload(false); show('run', false);
    tellSoda({ running: false, result: e?.name === 'AbortError' || e?.kind === 'cancelled' ? 'cancelled' : 'error', id: options.id });
    if (e?.name === 'AbortError' || e?.kind === 'cancelled') {
      show('found'); show('options'); show('save');
      $('start-note').textContent = outKind === 'folder'
        ? 'Cancelled. What was already made stays in the folder; start again with the same folder to carry on.'
        : 'Cancelled. Nothing was kept.';
    } else showError(e, outKind);
  } finally { running = false; runCtl = null; }
}

async function realRun(options, output, resumeNote) {
  $('all-row').hidden = true; $('chan-bars').replaceChildren(); $('steps').replaceChildren();
  $('phase').textContent = resumeNote || 'Starting...';
  const steps = new Map();
  const t0 = performance.now();
  let current = null;
  const previews = new Map();
  const row = (name) => {
    if (steps.has(name)) return steps.get(name);
    const bar = el('progress', { max: '1000', 'aria-label': STEP_WORDS[name] || name });
    bar.removeAttribute('value');            // indeterminate until a number arrives
    const r = { li: el('li', { class: 'working' }, el('span', { class: 'st-icon', 'aria-hidden': 'true', text: '…' }),
      el('span', { class: 'st-name', text: STEP_WORDS[name] || name }), bar, el('span', { class: 'st-time', text: '' })), bar, t: performance.now(), spent: 0 };
    $('steps').append(r.li); steps.set(name, r);
    return r;
  };
  const tick = () => {
    const el2 = (performance.now() - t0) / 1000;
    let left = '';
    if (current) {
      const r = steps.get(current);
      const f = r && r.frac;
      if (f > 0.02 && f < 1) left = `  |  This step: about ${fmtTime(((performance.now() - r.t) / 1000) * (1 - f) / f)} left`;
    }
    $('stats-line').textContent = `Time so far: ${fmtTime(el2)}${left}`;
  };
  const timer = setInterval(tick, 1000);
  handlers.progress = (e) => {
    if (e.state === 'start') {
      const r = row(e.step); r.t = performance.now(); r.frac = 0;
      r.li.className = 'working'; r.li.firstChild.textContent = '…';
      current = e.step;
      $('phase').textContent = (STEP_WORDS[e.step] || e.step) + (e.note ? ` (${e.note})` : '') + '...';
    } else if (e.state === 'done') {
      const r = row(e.step); r.spent += (performance.now() - r.t) / 1000;
      r.li.className = 'done'; r.li.firstChild.textContent = '✓'; r.bar.value = 1000; r.frac = 1;
      r.li.lastChild.textContent = fmtTime(r.spent);
      if (current === e.step) current = null;
    } else if (e.state === 'progress') {
      const r = row(e.step);
      const f = e.total ? e.done / e.total : (typeof e.frac === 'number' ? e.frac : null);
      if (f != null && isFinite(f)) { r.frac = Math.max(0, Math.min(1, f)); r.bar.value = Math.round(r.frac * 1000); }
      if (e.total) r.li.lastChild.textContent = `${fmtNum(e.done)} / ${fmtNum(e.total)}`;
    }
    tick();
  };
  handlers.preview = (m) => { if (!previews.has(m.c)) previews.set(m.c, { bytes: m.bytes, ext: m.ext }); };
  handlers.log = (m) => { console.debug(m.text); };
  runCtl = { abort: () => worker().postMessage({ type: 'cancel' }) };
  try {
    const m = await ask({ type: 'run', cand, options, output });
    return { manifest: m.manifest, summary: m.summary, output: m.output, catalog: m.catalog, previews, id: options.id };
  } finally { clearInterval(timer); handlers.progress = handlers.preview = () => {}; }
}

// stub mode: the old image-only runner, with its per-channel bars
async function stubRun(options, output) {
  const { runExport } = await import('./runner.js');
  $('all-row').hidden = false; $('steps').replaceChildren();
  const info = stub.info;
  const box = $('chan-bars'); box.replaceChildren();
  info.names.forEach((n, i) => box.append(el('div', { class: 'bar-row' },
    el('label', { class: 'bar-label', for: 'cb' + i, title: n, text: n }), el('progress', { id: 'cb' + i, max: '100', value: '0' }), el('span', { class: 'pct', id: 'cp' + i, text: '0%' }))));
  $('phase').textContent = 'Starting...';
  const ctl = new AbortController();
  runCtl = ctl;
  const o = normalizeOptions(cand.kind, options);
  const res = await runExport({
    engine: stub.engine, files: stub.entries, output, stub: true, signal: ctl.signal,
    opts: { id: o.id, label: o.label || o.id, fmt: o.fmt, pixelSizeUm: options.pixelSize ?? info.pixelSizeUm ?? null, workers: Math.min(3, info.nchannels), tile: 1024 },
    onEvent: (e) => {
      if (e.type === 'phase') { $('phase').textContent = e.text; return; }
      if (e.type !== 'progress') return;
      const pct = Math.round(e.overall * 100);
      $('bar-all').value = pct; $('pct-all').textContent = pct + '%';
      $('stats-line').textContent = `Time so far: ${fmtTime(e.elapsed)}  |  Time left: ${e.eta == null ? 'working it out...' : 'about ' + fmtTime(e.eta)}  |  Tiles written: ${fmtNum(e.written)}`;
      e.channels.forEach((c, i) => { const p = $('cb' + i); if (p) { p.value = Math.round(c.frac * 100); $('cp' + i).textContent = c.state === 'error' ? 'failed' : p.value + '%'; } });
    },
  });
  return { ...res, stubSummary: res.summary };
}

function showError(e, outKind) {
  const refused = e?.kind === 'refused';
  if (refused) console.warn(e.message); else console.error(e);
  $('error-title').textContent = refused ? 'This data cannot be prepared as it is' : e?.kind === 'space' ? 'Not enough room' : 'Something went wrong';
  const where = e?.channelName ? `Channel "${e.channelName}" (number ${e.channel + 1}) stopped with this message: ` : '';
  $('error-msg').textContent = where + String(e?.message || e).replace(/^\[[\w-]+\]\s*/, '');
  $('error-help').textContent = (refused ? 'SODA\'s own prepare.py stops on this data with the same message. ' : '')
    + (outKind === 'folder'
      ? 'Nothing was uploaded anywhere. The folder has no manifest.json yet, so it is not finished; start again with the same folder to carry on.'
      : 'Nothing was uploaded anywhere, and no zip file was kept.');
  const stack = e?.stack2 || (refused ? '' : e?.stack) || '';
  $('error-stack').textContent = stack; $('error-more').hidden = !stack || refused;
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
  if (res.stubSummary) {
    $('done-summary').textContent = `Finished in ${fmtTime(s.seconds)}: ${fmtNum(s.written)} tiles written (${fmtBytes(s.bytes)}) for ${s.channels} channel${s.channels > 1 ? 's' : ''}.`;
  } else {
    $('done-summary').textContent = `Finished in ${fmtTime(s.seconds)}: ${fmtNum(s.files)} files written (${fmtBytes(s.bytes)})`
      + (s.tiles ? `, ${fmtNum(s.tiles)} of them picture tiles` : '') + '.';
  }
  if (s.scratch && s.scratch.peakBytes > 0) {
    const sc = s.scratch;
    let where;
    if (sc.where === 'folder') where = ` (${fmtBytes(sc.peakFolder)} of it in the output folder's .tiler-tmp, now removed).`;
    else if (sc.where === 'auto' && sc.peakFolder > 0) where = ` (at most ${fmtBytes(sc.peakOpfs)} in the browser's storage and ${fmtBytes(sc.peakFolder)} in the output folder's .tiler-tmp`
      + `${sc.moved ? `, where ${fmtNum(sc.moved)} file${sc.moved > 1 ? 's' : ''} moved when the browser's storage ran short` : ''}; all removed now).`;
    else where = " (in the browser's storage, now removed).";
    $('done-summary').textContent += ` Temporary space used at most: ${fmtBytes(sc.peakBytes)}` + where;
  }
  const sk = $('done-skipped');
  if (s.skipped) { sk.textContent = `${fmtNum(s.skipped)} tiles were already in the folder from an earlier try and were kept.`; sk.hidden = false; } else sk.hidden = true;
  $('next-id').textContent = res.id;
  $('next-link').textContent = `${SODA_URL || ''}?data=<web address of that folder>&ds=${res.id}`;
  const cat = $('done-catalog');
  if (res.catalog) {
    const n = res.catalog.datasets?.length ?? res.catalog.n ?? null;
    cat.textContent = `datasets.json in that folder was updated${n != null ? `; it now lists ${n} dataset${n === 1 ? '' : 's'}` : ''}. With it, ?data=<web address of that folder> alone opens the list.`;
    cat.hidden = false;
  } else cat.hidden = true;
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
drop.addEventListener('click', (e) => { if (e.target === drop || e.target.tagName === 'P') $('in-file').click(); });
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('in-file').click(); } });
$('pick-file').addEventListener('click', (e) => { e.stopPropagation(); $('in-file').click(); });
$('pick-folder').addEventListener('click', (e) => { e.stopPropagation(); pickFolder(); });
$('in-file').addEventListener('change', (e) => { const l = e.target.files; if (l.length) setItems(fromFileList(l)); e.target.value = ''; });
$('in-folder').addEventListener('change', (e) => { const l = e.target.files; if (l.length) setItems(fromFileList(l)); e.target.value = ''; });
$('in-more').addEventListener('change', (e) => { const l = e.target.files; if (l.length) setItems(fromFileList(l), { add: true }); e.target.value = ''; });
$('add-more').addEventListener('click', () => $('in-more').click());
$('kind-go').addEventListener('click', () => { detectAsk = { kind: $('kind-pick').value || null, overrides: {} }; runDetect(); });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { if (!drop.contains(e.target)) e.preventDefault(); });
document.querySelectorAll('input[name=out]').forEach((r) => r.addEventListener('change', () => { if (STUB) syncCollection(); else updateEstimate(); }));
$('start').addEventListener('click', onStart);
$('cancel').addEventListener('click', () => { $('cancel').disabled = true; $('phase').textContent = 'Cancelling...'; runCtl?.abort(); });
$('error-back').addEventListener('click', () => { show('error', false); show('found'); show('options'); show('save'); });
$('again').addEventListener('click', () => {
  show('done', false); items = []; det = null; cand = null; setStatus(''); window.scrollTo({ top: 0 });
  if (W) W.postMessage({ type: 'reset' });          // the temporary files of the last dataset go
});
addEventListener('pagehide', () => { if (W && !running) W.postMessage({ type: 'reset' }); });

// leftover temporary files from a tab that was closed mid-run
scratchCleanup('tiler-scratch').catch(() => {});

// ---- test hook (?test=1) ---------------------------------------------------------------------
if (params.has('test')) {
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
        let c = o.pick != null ? rep.candidates[o.pick] : (rep.verdict === 'certain' ? rep.candidates[0] : rep.candidates.find((x) => x.status === 'complete'));
        if (!c) return { rep, error: { kind: 'detect', message: rep.message }, logs };
        c = JSON.parse(JSON.stringify(c));
        for (const ch of c.choices) if (ch.arg && !(ch.arg in c.args)) c.args[ch.arg] = (LIST_ARGS[c.kind] || []).includes(ch.arg) ? [ch.options[0].path] : ch.options[0].path;
        const output = typeof o.output === 'object' ? o.output : { kind: o.output || 'hash', name: o.opfsName };
        if (o.cancelAfterMs != null) setTimeout(() => w.postMessage({ type: 'cancel' }), o.cancelAfterMs);
        const r = await call({ type: 'run', cand: c, options: { ...o.options, id: (o.options && o.options.id) || 'dataset' }, output, created: o.created || null,
          workers: o.workers || null, inProcess: !!o.inProcess });
        return { rep, cand: c, manifest: r.manifest, summary: r.summary, output: r.output, steps, logs };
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
