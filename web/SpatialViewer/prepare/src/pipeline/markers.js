// The marker lists SODA ships (reference/soda-main-viewer/markers, copied into src/pipeline/markers/): the
// suggested cell type names. Loaded from next to this module in Node (fs) and in the browser (fetch).

export const MARKER_FILES = ['rna_generic.json', 'protein_generic.json', 'brain.json', 'nerve.json', 'akoya_nerve.json'];
const cache = new Map();

/** { set, file: 'markers/<name>' } for a bundled list name, or for { name, text } the user gave. */
export async function loadMarkers(which) {
  if (which && typeof which === 'object') return { set: JSON.parse(which.text), file: `markers/${which.name}` };
  const name = String(which);
  if (!MARKER_FILES.includes(name)) throw new Error(`unknown marker list ${name}: one of ${MARKER_FILES.join(', ')}`);
  if (!cache.has(name)) {
    const url = new URL(`./markers/${name}`, import.meta.url);
    let text;
    if (url.protocol === 'file:') {
      const { readFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      text = readFileSync(fileURLToPath(url), 'utf8');
    } else {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`could not load ${url} (${r.status})`);
      text = await r.text();
    }
    cache.set(name, JSON.parse(text));
  }
  return { set: cache.get(name), file: `markers/${name}` };
}

/** export.py's default by modality: protein grid / protein cells -> protein_generic, RNA layers -> rna_generic. */
export const defaultMarkers = (modality) => (modality === 'protein' ? 'protein_generic.json' : 'rna_generic.json');
