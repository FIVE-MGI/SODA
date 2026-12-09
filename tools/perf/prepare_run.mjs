// Runs the Prepare tab's pipeline (web/SpatialViewer/prepare/src) from the command line with Node.js, writing an
// export folder. This is how the paper timed the Prepare step (REPRODUCE.md, section 10). From the repository folder:
//
//   node --max-old-space-size=32768 tools/perf/prepare_run.mjs --case <id> --out export --scratch-root scratch
//   node tools/perf/prepare_run.mjs <file or folder> [more ...] --id <id> [--kind <kind>] [--pick N] [--detect-only] [--out <root>]
//
// --case takes the inputs and options of one dataset from tools/perf/prepare_cases.json (paths under data/, as in
// REPRODUCE.md section 9). Writes <out>/<id>/ (the dataset folder) and <out>/<id>.run.json (seconds, peak memory, steps).
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { readFile, writeFile, mkdir, rename, access, unlink } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeItems, nodeScratch, nodeSource } from './prepare_node_inputs.mjs';
import { openInputs } from '../../web/SpatialViewer/prepare/src/input/index.js';
import { meterScratch, ioClock } from '../../web/SpatialViewer/prepare/src/sinks/scratch.js';
import { detect, chosenCandidate, runPipeline, parseFlags, suggestId, updateCatalog, nodeFolder, estimateSpace, explainError } from '../../web/SpatialViewer/prepare/src/pipeline/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(readFileSync(join(HERE, 'prepare_cases.json'), 'utf8'));
const argv = process.argv.slice(2);
const take = (f) => { const i = argv.indexOf(f); if (i < 0) return null; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const flag = (f) => { const i = argv.indexOf(f); if (i < 0) return false; argv.splice(i, 1); return true; };

const caseId = take('--case');
const outRoot = take('--out') || CASES.out;
const pick = take('--pick');
const detectOnly = flag('--detect-only');
const umap = flag('--umap');
const collection = flag('--collection');
const keepScratch = flag('--keep-scratch');
const scratchRoot = take('--scratch-root') || 'scratch';
let id = take('--id');
let inputs, kind, options, overrides = {};
if (caseId) {
  const c = CASES.cases.find((x) => x.id === caseId);
  if (!c) { console.error(`unknown case ${caseId}`); process.exit(2); }
  inputs = c.inputs; kind = c.kind; options = { ...c.options }; overrides = c.args || {};
  id = id || c.id;
  if (umap) { options.noUmap = false; id += '_umap'; }
  const p = parseFlags(argv); Object.assign(options, p.options);
} else {
  const p = parseFlags(argv);
  options = p.options; kind = options.kind || null; delete options.kind;
  inputs = p.rest.filter((a) => !a.startsWith('--'));
  if (!inputs.length) { console.error('usage: run.mjs <file or folder> ... --id <id> [options] | --case <id>'); process.exit(2); }
}

// ---- items: each input under its own name; files the options point at (overlays, your clusters, an image)
// that are not inside an input are added under _extra/
const items = [];
for (const p of inputs) items.push(...nodeItems(p));
const extra = (p) => {
  if (!p) return p;
  const abs = p.replace(/\\/g, '/');
  for (const it of items) if (it.source.path && it.source.path.replace(/\\/g, '/') === abs) return it.path;
  const tp = `_extra/${basename(p)}`;
  items.push({ path: tp, source: nodeSource(p) });
  return tp;
};
if (options.overlays) options.overlays = options.overlays.map((o) => ({ ...o, path: extra(o.path) }));
if (options.userClusters) options.userClusters = { ...options.userClusters, umap: extra(options.userClusters.umap), obs: (options.userClusters.obs || []).map(extra) };
if (options.image && existsSync(options.image)) options.image = extra(options.image);

const scratchDir = join(scratchRoot, id || 'detect');
rmSync(scratchDir, { recursive: true, force: true });
const scratch = meterScratch(nodeScratch(scratchDir));   // counts the peak temporary space (src/pipeline/space.js)
let peak = 0;
const sample = () => { const r = process.memoryUsage().rss; if (r > peak) peak = r; };
const timer = setInterval(sample, 100); timer.unref();
const t0 = Date.now();
const lines = [];
const timeline = [];
const stamp = (label) => timeline.push([+((Date.now() - t0) / 1000).toFixed(3), label, Math.round(ioClock.scratchWMs), Math.round(ioClock.scratchRMs), Math.round(ioClock.outMs)]);
ioClock.onMark = (label) => stamp('mark ' + label);
const log = (m) => { stamp(m); lines.push(`${((Date.now() - t0) / 1000).toFixed(1).padStart(7)}s ${m}`); console.log(m); };

const tree = await openInputs(items, { scratch });
const rep = await detect(tree, { kind, overrides, log });
console.log(`[detect] ${rep.verdict}: ${rep.message}  (${rep.scan.files} files, ${rep.scan.seconds.toFixed(2)} s)`);
rep.candidates.forEach((c, i) => {
  console.log(`  [${i}] ${c.kind} ${c.variant} ${c.status} root=${c.root || '.'} args=${JSON.stringify(c.args)}`);
  for (const e of c.evidence) console.log(`        found ${e.what}: ${e.where}${e.detail ? ` (${e.detail})` : ''}`);
  for (const m of c.missing) console.log(`        MISSING ${m.what}`);
  for (const ch of c.choices) console.log(`        CHOICE ${ch.why}: ${ch.options.map((o) => o.path).join(' | ')}`);
  for (const n of c.notes) console.log(`        note: ${n}`);
});
if (detectOnly) { await tree.close(); rmSync(scratchDir, { recursive: true, force: true }); process.exit(0); }
let cand = chosenCandidate(rep, pick != null ? Number(pick) : null);
if (!cand && rep.candidates.length && !rep.candidates[0].missing.length && rep.verdict === 'ambiguous' && rep.reason === 'open-choice') {
  cand = rep.candidates[0];
  for (const ch of cand.choices) if (ch.arg && !(ch.arg in cand.args)) { cand.args[ch.arg] = ch.options[0].path; log(`[detect] ${ch.arg}: the first of the choices, ${ch.options[0].path}`); }
}
if (!cand) { console.error('[run] nothing to run: give --kind and / or --pick N'); process.exit(3); }
if (!id) id = suggestId(basename(cand.root || inputs[0]));
options.id = id;

const dest = join(outRoot, id);
if (!flag('--resume')) rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
const made = new Set();
const sink = {
  async has(rel) { try { await access(join(dest, rel)); return true; } catch { return false; } },
  async read(rel) { return new Uint8Array(await readFile(join(dest, rel))); },
  async remove(rel) { try { await unlink(join(dest, rel)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } },
  async write(rel, bytes) {
    const full = join(dest, rel), d = dirname(full);
    if (!made.has(d)) { await mkdir(d, { recursive: true }); made.add(d); }
    const tw = performance.now();
    await writeFile(full + '.part', bytes); await rename(full + '.part', full);
    ioClock.outMs += performance.now() - tw; ioClock.outBytes += bytes.length;
  },
};
const inputBytes = tree.list().reduce((a, i) => a + (i.size || 0), 0);
let lastP = 0;
const created = take('--created');
let r;
try {
  r = await runPipeline({ tree, cand, options, sink, scratch, log, created: created || undefined,
    onProgress: (e) => {
      if (e.state === 'start') log(`[step] ${e.step}${e.note ? ` (${e.note})` : ''}`);
      else if (e.state === 'progress' && e.total && Date.now() - lastP > 10000) { lastP = Date.now(); log(`[step] ${e.step} ${e.done}/${e.total}`); }
      sample();
    } });
} catch (e) {
  // a reader's own refusal (SODA stops with the same message): reported, not a crash
  await tree.close().catch(() => {});
  const refused = explainError(e).kind === 'refused';
  writeFileSync(join(outRoot, `${id}.run.json`), JSON.stringify({ id, kind: cand.kind, refused: refused ? e.message : null, error: refused ? null : String(e?.stack || e) }, null, 1));
  writeFileSync(join(outRoot, `${id}.run.log`), lines.join('\n') + `\n${e?.name}: ${e?.message}\n`);
  if (!keepScratch) rmSync(scratchDir, { recursive: true, force: true });
  if (refused) { console.log(`[run] ${id}: stopped by the reader: ${e.message}`); process.exit(4); }
  throw e;
}
await tree.close();
sample();
function dirBytes(d) {
  let n = 0;
  for (const ent of readdirSync(d, { withFileTypes: true })) n += ent.isDirectory() ? dirBytes(join(d, ent.name)) : statSync(join(d, ent.name)).size;
  return n;
}
const est = estimateSpace({ kind: cand.kind, width: r.manifest.image?.width, height: r.manifest.image?.height,
  nchannels: r.manifest.image?.channels.length, fmt: options.fmt || 'jpg', tile: options.tile || 1024, inputBytes,
  isRgb: (r.manifest.image?.channels || []).map((c) => c.color).join() === '#ff0000,#00ff00,#0000ff',
  noTranscripts: !!options.noTranscripts, noCells: !!options.noCells, bins: options.bins || null });
if (collection) await updateCatalog(await nodeFolder(outRoot), { log });
const row = { id, kind: cand.kind, seconds: +((Date.now() - t0) / 1000).toFixed(1), steps: r.steps, peakRssMb: Math.round(peak / 1e6),
  maxRssMb: Math.round(process.resourceUsage().maxRSS * 1024 / 1e6), inputBytes, estimate: est, heap: process.execArgv.join(' '),
  scratch: scratch.stats(), outputBytes: dirBytes(dest), timeline };
writeFileSync(join(outRoot, `${id}.run.json`), JSON.stringify(row, null, 1));
writeFileSync(join(outRoot, `${id}.run.log`), lines.join('\n') + '\n');
console.log(`[run] ${id}: ${row.seconds} s, peak RSS ${row.peakRssMb} MB, peak temporary space ${(row.scratch.peakBytes / 1e6).toFixed(1)} MB `
  + `(estimate ${(est.scratchBytes / 1e6).toFixed(0)} MB), output ${(row.outputBytes / 1e6).toFixed(1)} MB (estimate ${(est.outputBytes / 1e6).toFixed(0)} MB) -> ${dest}`);
if (!keepScratch) rmSync(scratchDir, { recursive: true, force: true });
