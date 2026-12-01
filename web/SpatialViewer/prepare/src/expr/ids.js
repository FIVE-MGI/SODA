// Per-layer id list (reference/soda-main/layerids.py): expr/<key>/ids.txt.gz, one id per row of positions.bin.
// Gate 1 (the platform's id format, a full match) is ported; gate 2 (deid.py sample-ID patterns) is not
// (docs/DECISIONS.md). gzip comes from CompressionStream, which has no level setting: the decompressed text
// is identical to SODA's, the compressed bytes (and so the manifest "bytes") are not.

export const FILE = 'ids.txt.gz';
export const SKIP_KINDS = new Set(['rois', 'protein']);
export const FORMATS = {
  visium_hd: String.raw`s_\d{3}um_\d{5}_\d{5}-1`,
  visium: String.raw`[ACGT]{16}-\d{1,3}`,
  xenium: String.raw`[a-p]{8}-\d{1,3}|\d{1,12}`,
  cosmx: String.raw`c_\d{1,6}_\d{1,6}_\d{1,9}|\d{1,9}_\d{1,6}`,
  merscope: String.raw`\d{1,40}`,
  stereoseq: String.raw`\d{1,9}_\d{1,9}|\d{1,20}`,
};
// Python re.match(...\Z) on str: \d is any Unicode digit -> the u flag with \p{Nd}
const FULL = Object.fromEntries(Object.entries(FORMATS).map(([k, v]) => [k, new RegExp(`^(?:${v.replace(/\\d/g, '\\p{Nd}')})$`, 'u')]));
const CTRL = /[\x00-\x1f\x7f]/;

export const columnFor = (layer) => (layer.kind === 'cells' ? 'cell_id' : 'barcode');

export function platformOf(datasetKind, meta) {
  const kind = String(datasetKind || '').toLowerCase();
  const plat = String(meta.platform || '').toLowerCase();
  if (plat in FORMATS) return plat;
  if (kind === 'visium') return meta.binSizeUm ? 'visium_hd' : 'visium';
  if (kind in FORMATS) return kind;
  return null;
}

/** layerids.problem without the deid gate: [kind, reason] or null. */
export function problem(ids, platform) {
  if (platform in FULL) {
    const rx = FULL[platform];
    let bad = 0;
    for (const i of ids) if (!rx.test(i)) bad++;
    if (bad) return ['mismatch', `${bad} of ${ids.length} ids do not match the ${platform} id format (${FORMATS[platform]}); a sample or run name in the ids, or a merge prefix, would be published`];
  } else {
    let bad = 0;
    for (const i of ids) if (CTRL.test(i)) bad++;
    if (bad) return ['shape', `${bad} of ${ids.length} ids hold a line break or another control character, so the one-id-per-line list would not line up with the rows (${platform || 'no known id format'})`];
  }
  return null;
}

export async function gzip(bytes) {
  const cs = new CompressionStream('gzip');
  const out = new Response(new Blob([bytes]).stream().pipeThrough(cs));
  return new Uint8Array(await out.arrayBuffer());
}

/** layerids.plan for one layer: the ids to write, or null (no barcodes / skipped kind / failed gate). */
export function planIds(layer, datasetKind, { strict = false, log = () => {} } = {}) {
  if (SKIP_KINDS.has(layer.meta.kind)) return null;
  const ids = layer.rowIds();
  if (!ids) { log(`[ids] ${layer.key}: no barcodes in the cache, no id list`); return null; }
  const platform = platformOf(datasetKind, layer.meta);
  const why = problem(ids, platform);
  if (why) {
    if (strict) throw new Error(`[ids] REFUSING to write ${layer.key}/${FILE}: ${why[1]}. Nothing was written.`);
    log(`[ids] *** ${layer.key}: barcode / cell id list LEFT OUT of the export: ${why[1]}. The export goes on without it.`);
    return null;
  }
  return ids;
}

/** layerids.write_ids: writes <dir>/ids.txt.gz; returns the manifest entry. */
export async function writeIds(ids, sink, dir, meta, log = () => {}) {
  const txt = ids.join('\n') + '\n';
  const data = await gzip(new TextEncoder().encode(txt));
  await sink.write(`${dir}/${FILE}`, data);
  log(`[ids] ${meta.key}: ${ids.length} ${columnFor(meta)}s, ${(data.length / 1e3).toFixed(1)} kB`);
  return { file: FILE, n: ids.length, bytes: data.length, column: columnFor(meta) };
}
