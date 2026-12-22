// OME-Zarr images as SODA input: stdformats.plan_omezarr (reference/soda-main/stdformats.py, AGPL-3.0).
//
//   const P = await planOmezarr({ tree, src, opts, log })   opts: series, z, channels ('a,b,c')
//   P.source, P.colors, P.pixelSizeUm, P.block; P.finish() -> { layers: [] } (the image only)
//
// SODA's export adds the protein grid layer (protgrid.py) for omezarr as for tiff; that layer is not built here
// (the reference runs with --grid-um 0, see assembleManifest in src/pyramid/index.js).

import { openImage } from './ngff.js';
import { Plan } from './common.js';

export async function planOmezarr({ tree, src, opts = {}, log = () => {} } = {}) {
  const tag = 'omezarr';
  const { img, note } = await openImage(tree, src, opts.series ?? null, tag);
  const names = opts.channels ? String(opts.channels).split(',').map((s) => s.trim()) : null;
  const P = new Plan(tag);
  P.source = await img.source({ z: opts.z ?? null, names, kind: tag, log });
  P.colors = img.isRgb ? null : img.colors;
  P.pixelSizeUm = img.pixelSizeUm;
  P.block = { ngffVersion: img.version || null, channels: img.nC, zPlanes: img.nZ, zPlane: img.nZ > 1 ? P.source.z : null,
    levels: img.levelPaths.length, dtype: img.dtype };
  log(`[${tag}] NGFF ${img.version || '?'}${note ? ', ' + note : ''}: ${img.width} x ${img.height} px, ${img.nC} channel(s) `
    + `(${P.source.names.slice(0, 12).join(', ')}${img.nC > 12 ? ' ...' : ''}), ${img.dtype}, ${img.levelPaths.length} level(s)`
    + (img.nZ > 1 ? `, z-plane ${P.source.z} of ${img.nZ}` : ''));
  if (img.pixelSizeUm) log(`[${tag}] pixel size ${img.pixelSizeUm.toFixed(4)} µm from the level-0 scale`);
  else log(`[${tag}] no pixel size in the file (${img.pixelNote}): give --pixel-size for the scale bar and protein squares`);
  P.finish = async () => ({ layers: [], userSpecs: new Map(), molecules: null, moleculesMeta: null });
  return P;
}
