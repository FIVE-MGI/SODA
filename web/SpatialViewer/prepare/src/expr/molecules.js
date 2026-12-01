// Single molecules (reference/soda-main/molecules.py): per gene, uint16 qx,qy per molecule in a seeded
// random order (one np.random.default_rng(42), consumed gene by gene in listing order), packed like expr/
// (genepack.py). molecules/index.json + molecules/genepack/*.pack + the manifest `molecules` block.
//
//   const w = new MoleculeWriter(geneNames, [W, H], pixelSizeUm, { keep, scratch, budgetBytes });
//   w.add(geneIds, xUm, yUm, n)   one batch that passed the platform's quality filter (any typed arrays)
//   const block = await w.finish(sink, meta)        writes molecules/ straight in its exported form
//
// Memory: 4 bytes per kept molecule; with a scratch store, gene buffers are spilled once they pass
// budgetBytes and read back gene by gene at finish (each gene's molecules stay in input order). finish()
// goes over the genes twice (hash, then write) so the packs need neither memory nor scratch of their own.

import { rint, Grow } from './num.js';
import { defaultRng } from './pcg64.js';
import { pyDumps, pyFloat, utf8 } from './pyjson.js';
import { TwoPassPackWriter, withIndex } from './genepack.js';

export const DIR = 'molecules';
export const FORMAT = 'xy-uint16';
export const Q = 65535;
export const SEED = 42;

export class MoleculeWriter {
  constructor(geneNames, imageSize, pixelSizeUm, { keep = null, scratch = null, budgetBytes = 256 << 20, log = () => {} } = {}) {
    this.names = geneNames.map(String);
    this.G = this.names.length;
    this.keep = keep ? Uint8Array.from(keep, (v) => (v ? 1 : 0)) : new Uint8Array(this.G).fill(1);
    if (this.keep.length !== this.G) throw new Error('keep must have one entry per gene name');
    this.W = +imageSize[0]; this.H = +imageSize[1];
    if (!(this.W > 0 && this.H > 0 && pixelSizeUm && pixelSizeUm > 0)) throw new Error(`molecules need the image size and pixel size (got ${imageSize}, ${pixelSizeUm})`);
    this.px = +pixelSizeUm;
    this.sx = this.W / Q; this.sy = this.H / Q;
    this.parts = Array.from({ length: this.G }, () => null);   // Grow(Uint32Array) per gene
    this.counts = new Float64Array(this.G);
    this.stats = { read: 0, controls: 0, outside: 0, badGene: 0 };
    this.scratch = scratch; this.budget = budgetBytes; this.held = 0;
    this.spill = null;       // { file, bytes, segs: [[gene, offset, n], ...] }
    this.rowsRead = 0;
    this.log = log;
  }

  /** molecules.MoleculeWriter.add */
  async add(geneIds, xUm, yUm, n = geneIds.length) {
    const { px, W, H, sx, sy, G, keep } = this;
    this.stats.read += n;
    for (let i = 0; i < n; i++) {
      const g = geneIds[i];
      if (!(g >= 0 && g < G)) { this.stats.badGene++; continue; }
      if (!keep[g]) { this.stats.controls++; continue; }
      const x = xUm[i] / px, y = yUm[i] / px;
      if (!(x >= 0 && x <= W && y >= 0 && y <= H)) { this.stats.outside++; continue; }
      const qx = Math.min(rint(x / sx), Q), qy = Math.min(rint(y / sy), Q);
      let p = this.parts[g];
      if (!p) p = this.parts[g] = new Grow(Uint32Array, 256);
      p.push((qx | (qy << 16)) >>> 0);
      this.counts[g]++;
    }
    this.held += n * 4;
    if (this.scratch && this.held > this.budget) await this._spill();
  }

  async _spill() {
    if (!this.spill) this.spill = { file: await this.scratch.create(`molecules-${Date.now()}`, 0), bytes: 0, segs: [] };
    const s = this.spill;
    for (let g = 0; g < this.G; g++) {
      const p = this.parts[g];
      if (!p || !p.n) continue;
      const v = p.view();
      await s.file.write(s.bytes, new Uint8Array(v.buffer, v.byteOffset, v.length * 4).slice());
      s.segs.push([g, s.bytes, v.length]);
      s.bytes += v.length * 4;
      this.parts[g] = null;
    }
    this.held = 0;
  }

  async _gene(g, drop = true) {
    const n = this.counts[g];
    const out = new Uint32Array(n);
    let o = 0;
    if (this.spill) for (const [gg, off, k] of this.spill.segs) if (gg === g) {
      const b = await this.spill.file.read(off, k * 4);
      out.set(new Uint32Array(b.slice().buffer), o); o += k;
    }
    const p = this.parts[g];
    if (p) { out.set(p.view(), o); o += p.n; if (drop) this.parts[g] = null; }
    return out;
  }

  /**
   * molecules.finish + molecules.export_molecules in one: shuffle each gene, pack, write
   * molecules/index.json. meta: extra index fields after "excluded" (platform, source, read, ...).
   * Returns the manifest `molecules` block with its genePack.
   */
  async finish(sink, meta = {}) {
    // two passes over the genes (TwoPassPackWriter): hash + lay out, then write the packs straight to the sink,
    // so they are never held whole in memory nor copied to scratch; the shuffle replays from the same seed
    const pw = new TwoPassPackWriter(sink, DIR, { unit: 4, log: this.log });
    const genes = [];
    const where = new Map();
    let total = 0, nbytes = 0;
    if (this.spill) this.spill.segs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const pass of [1, 2]) {
      const rng = defaultRng(SEED);
      const put = new Set();
      for (let g = 0; g < this.G; g++) {
        if (!this.keep[g]) continue;
        const name = this.names[g];
        const n = this.counts[g];
        if (pass === 1) genes.push({ n: name, c: n });
        if (!n) continue;
        const a = await this._gene(g, pass === 2);
        const perm = rng.permutation(n);
        const buf = new Uint32Array(n);
        for (let i = 0; i < n; i++) buf[i] = a[perm[i]];
        // the cache writes molecules/gene/<NAME>.bin per name; export packs them once per name (first wins)
        const bytes = new Uint8Array(buf.buffer);
        if (pass === 1) {
          if (!where.has(name)) where.set(name, pw.plan(name, bytes));
          total += n;
          nbytes += n * 4;
        } else if (!put.has(name)) { put.add(name); await pw.put(bytes); }
      }
    }
    if (this.spill) { await this.spill.file.remove(); this.spill = null; }
    const pack = await pw.finish();
    const index = {
      format: FORMAT, n: total, nGenes: genes.length,
      bounds: [pyFloat(0), pyFloat(0), pyFloat(this.W), pyFloat(this.H)], scale: [pyFloat(this.sx), pyFloat(this.sy)],
      units: 'full-resolution image pixels', pixelSizeUm: pyFloat(this.px),
      order: 'seeded random: any prefix is a uniform sample of the gene',
      excluded: { controls: this.stats.controls, outsideImage: this.stats.outside, unknownGeneId: this.stats.badGene },
      ...meta, genes: withIndex(genes, where),
    };
    await sink.write(`${DIR}/index.json`, utf8(pyDumps(index, { compact: true })));
    const block = { dir: DIR, format: FORMAT, n: total, nGenes: genes.length, bytes: nbytes };
    for (const k of ['qvMin', 'platform']) if (k in meta) block[k] = meta[k];
    if (pack) block.genePack = pack;
    this.log(`[molecules] ${total} molecules of ${genes.length} genes, ${(nbytes / 1e6).toFixed(1)} MB (${this.stats.controls} control, ${this.stats.outside} outside the image left out)`);
    return block;
  }
}
