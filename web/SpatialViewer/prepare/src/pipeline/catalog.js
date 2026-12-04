// datasets.json of an export folder (a "collection"), as reference/soda-main/catalog.py builds it: datasets
// already listed keep their order and hand edits, new ones are appended, ones whose folder is gone are dropped.
//
//   const out = await updateCatalog(folder, { title, log })
//     folder: { dirs(): Promise<string[]>, readText(path): Promise<string|null>, writeText(path, text) }
//     (nodeFolder(path) / handleFolder(dirHandle) below make one)

export const CATALOG = 'datasets.json';
export const FORMAT_VERSION = 1;
export const GROUP_BY_KIND = {
  visium: 'Spatial transcriptomics', xenium: 'Spatial transcriptomics', cosmx: 'Spatial transcriptomics', merscope: 'Spatial transcriptomics',
  element: 'Spatial proteomics',
  stereoseq: 'Spatial transcriptomics', geomx: 'Spatial transcriptomics', rnaseq: 'Single-cell RNA-seq', tiff: 'Images', akoya: 'Images',
  anndata: 'Spatial transcriptomics', spatialdata: 'Spatial transcriptomics', omezarr: 'Images',
};
/** datasets.json could not be read or written: the run itself is fine, so the page shows this as a one-line warning. */
export class CatalogProblem extends Error { constructor(msg) { super(msg); this.name = 'CatalogProblem'; } }

export function groupFor(m) {
  const kind = m.kind || '';
  if (['tiff', 'akoya', 'omezarr'].includes(kind) && (m.expr || []).some((e) => e.kind === 'protein')) return 'Protein images';
  return GROUP_BY_KIND[kind] || 'Other';
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** catalog.build without the file counts. found: Map(folder name -> manifest), oldText: datasets.json or null. */
export function mergeCatalog(oldText, found, { title = null, fresh = false, now = new Date(), log = () => {} } = {}) {
  let old = { datasets: [] };
  if (oldText != null && !fresh) {
    try { old = JSON.parse(oldText.replace(/^﻿/, '')); } catch (e) {
      throw new CatalogProblem(`${CATALOG} in that folder could not be read (${e.message}), so it was not updated. Your dataset is saved.`);
    }
  }
  const entries = [], kept = new Set();
  for (const e0 of old.datasets || []) {
    const did = e0.id;
    if (found.has(did) && !kept.has(did)) { entries.push({ ...e0, kind: found.get(did).kind ?? e0.kind ?? '' }); kept.add(did); }
    else if (!found.has(did)) log(`[catalog] dropped ${did}: its folder is gone`);
  }
  for (const [did, m] of found) {
    if (kept.has(did)) continue;
    entries.push({ id: did, label: m.label || did, group: groupFor(m), kind: m.kind ?? '' });
    log(`[catalog] added ${did} (${entries[entries.length - 1].group})`);
  }
  for (const e of entries) { delete e.files; delete e.bytes; }
  const out = { soda: FORMAT_VERSION };
  const t = title != null ? title : old.title;
  if (t) out.title = t;
  for (const [k, v] of Object.entries(old)) if (!['soda', 'title', 'datasets', 'updated'].includes(k)) out[k] = v;
  if (out.default && !entries.some((e) => e.id === out.default)) log(`[catalog] note: "default" names '${out.default}', which is not in this folder; the page will open the first dataset instead`);
  out.datasets = entries;
  out.updated = stamp(now);
  return out;
}

export async function updateCatalog(folder, { title = null, fresh = false, log = () => {} } = {}) {
  const names = (await folder.dirs()).sort();
  const found = new Map();
  for (const name of names) {
    const text = await folder.readText(`${name}/manifest.json`);
    if (text == null) continue;
    let m;
    try { m = JSON.parse(text); } catch (e) { log(`[catalog] skipped ${name}: manifest.json unreadable (${e.message})`); continue; }
    if (!m || typeof m !== 'object' || m.static !== true) { log(`[catalog] skipped ${name}: its manifest.json is not a SODA dataset`); continue; }
    if (m.id && m.id !== name) log(`[catalog] note: folder ${name} holds a manifest with id '${m.id}'; the folder name is what the page uses`);
    found.set(name, m);
  }
  if (!found.size) throw new CatalogProblem('no dataset folders (with a manifest.json) in this folder');
  const out = mergeCatalog(await folder.readText(CATALOG), found, { title, fresh, log });
  await folder.writeText(CATALOG, JSON.stringify(out, null, 1) + '\n');
  log(`[catalog] wrote ${CATALOG} (${out.datasets.length} dataset(s))`);
  return out;
}

/** A folder on disk (Node). */
export async function nodeFolder(root) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  return {
    async dirs() { return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); },
    async readText(p) { const f = path.join(root, p); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; },
    async writeText(p, text) { fs.writeFileSync(path.join(root, p), text, 'utf8'); },
  };
}

/** A FileSystemDirectoryHandle (browser: the folder the user picked). */
export function handleFolder(dir) {
  const fileAt = async (p) => {
    const parts = p.split('/');
    let d = dir;
    try {
      for (const s of parts.slice(0, -1)) d = await d.getDirectoryHandle(s);
      return await d.getFileHandle(parts[parts.length - 1]);
    } catch (_) { return null; }
  };
  return {
    async dirs() { const out = []; for await (const [n, h] of dir.entries()) if (h.kind === 'directory') out.push(n); return out; },
    async readText(p) { const h = await fileAt(p); return h ? (await h.getFile()).text() : null; },
    async writeText(p, text) {
      const h = await dir.getFileHandle(p, { create: true });
      const w = await h.createWritable();
      await w.write(text); await w.close();
    },
  };
}
