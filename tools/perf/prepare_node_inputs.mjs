// Node twins for the Prepare tab's input layer (used by tools/perf/prepare_run.mjs; the browser gives File objects / directory handles):
//   nodeSource(path)        ByteSource with read() AND readSync() over a file (fd opened lazily)
//   nodeItems(path)         items for openInputs(): a folder -> one item per file, path = '<folder>/<rel>'
//   nodeScratch(dir)        scratch store (same interface as src/sinks/scratch-opfs.js, plus readSync)
//   peakRss()               sampled peak RSS in MB (call startRss() first)
import fs from 'node:fs';
import path from 'node:path';

export function nodeSource(p, name = path.basename(p)) {
  const size = fs.statSync(p).size;
  let fd = null;
  const getFd = () => (fd ??= fs.openSync(p, 'r'));
  const readSync = (offset, length) => {
    if (length <= 0 || offset >= size) return new Uint8Array(0);
    const n = Math.min(length, size - offset);
    const buf = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const r = fs.readSync(getFd(), buf, got, n - got, offset + got);
      if (r === 0) break;
      got += r;
    }
    return got === n ? buf : buf.subarray(0, got);
  };
  return {
    name, size, path: p,
    readSync,
    read(offset, length) {
      if (length <= 0 || offset >= size) return Promise.resolve(new Uint8Array(0));
      const n = Math.min(length, size - offset);
      const buf = new Uint8Array(n);
      return new Promise((resolve, reject) => {
        let got = 0;
        const step = () => fs.read(getFd(), buf, got, n - got, offset + got, (err, r) => {
          if (err) return reject(err);
          got += r;
          if (r === 0 || got === n) resolve(got === n ? buf : buf.subarray(0, got)); else step();
        });
        step();
      });
    },
    async close() { if (fd != null) { fs.closeSync(fd); fd = null; } },
  };
}

/** Items for openInputs(). A folder becomes one item per file with path '<folder name>/<relative>'. */
export function nodeItems(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return [{ path: path.basename(p), source: nodeSource(p) }];
  const top = path.basename(p);
  const out = [];
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, ent.name);
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile()) out.push({ path: top + '/' + r, source: nodeSource(abs, ent.name) });
    }
  };
  walk(p, '');
  return out;
}

/** Scratch store over a temporary folder. */
export function nodeScratch(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir,
    async create(name, byteLength) {
      const file = path.join(dir, String(name).replace(/[^A-Za-z0-9._-]/g, '_'));
      let fd = fs.openSync(file, 'w+');
      void byteLength;
      return {
        path: file,
        async write(offset, bytes) { let o = 0; while (o < bytes.length) o += fs.writeSync(fd, bytes, o, bytes.length - o, offset + o); },
        async read(offset, length) { return this.readSync(offset, length); },
        readSync(offset, length) {
          const buf = new Uint8Array(length);
          let got = 0;
          while (got < length) { const r = fs.readSync(fd, buf, got, length - got, offset + got); if (!r) break; got += r; }
          return got === length ? buf : buf.subarray(0, got);
        },
        async close() { if (fd != null) { fs.closeSync(fd); fd = null; } },
        async remove() { await this.close(); try { fs.unlinkSync(file); } catch (_) {} },
      };
    },
  };
}

let peak = 0, timer = null;
export function startRss(ms = 50) {
  peak = process.memoryUsage.rss();
  timer = setInterval(() => { const r = process.memoryUsage.rss(); if (r > peak) peak = r; }, ms);
  timer.unref();
}
export function peakRss() {
  const r = process.memoryUsage.rss(); if (r > peak) peak = r;
  return Math.round(peak / 1048576);
}
export function resetRss() { peak = process.memoryUsage.rss(); }
