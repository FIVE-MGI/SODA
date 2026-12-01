// ByteSource helpers for the input layer. A ByteSource (src/io.js) is
//   { name, size, read(offset, length): Promise<Uint8Array>, readSync?(offset, length): Uint8Array }
// readSync is OPTIONAL: present where a synchronous read exists (a File inside a Web Worker via
// FileReaderSync, a Node file via fs.readSync, an OPFS sync access handle, bytes in memory).
// Only the HDF5 reader needs it (the HDF5 C library reads synchronously).
import { fromBytes as ioFromBytes } from '../io.js';
import { jsGunzipStream } from './inflate.js';

const HAS_FRS = typeof FileReaderSync !== 'undefined';
let frs = null;

/** Lazy ByteSource over a File/Blob; adds readSync when running in a worker (FileReaderSync). */
export function blobSource(blob, name) {
  const nm = name ?? blob.name ?? '';
  const src = {
    name: nm,
    size: blob.size,
    async read(offset, length) {
      if (length <= 0 || offset >= blob.size) return new Uint8Array(0);
      const end = Math.min(blob.size, offset + length);
      return new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    },
  };
  if (HAS_FRS) {
    src.readSync = (offset, length) => {
      if (length <= 0 || offset >= blob.size) return new Uint8Array(0);
      frs ??= new FileReaderSync();
      const end = Math.min(blob.size, offset + length);
      return new Uint8Array(frs.readAsArrayBuffer(blob.slice(offset, end)));
    };
  }
  return src;
}

/** ByteSource over bytes in memory (with readSync). */
export function bytesSource(bytes, name = '') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const src = ioFromBytes(u8, name);
  src.readSync = (offset, length) => {
    const end = Math.min(u8.length, offset + Math.max(0, length));
    return u8.subarray(Math.min(offset, end), end);
  };
  src.bytes = u8;
  return src;
}

/** A window [start, start+size) of a parent ByteSource (keeps readSync if the parent has it). */
export function sliceSource(parent, start, size, name) {
  const clamp = (offset, length) => {
    if (length <= 0 || offset >= size) return [0, 0];
    return [start + offset, Math.min(length, size - offset)];
  };
  const src = {
    name: name ?? parent.name,
    size,
    async read(offset, length) {
      const [o, n] = clamp(offset, length);
      if (n === 0) return new Uint8Array(0);
      return parent.read(o, n);
    },
  };
  if (typeof parent.readSync === 'function') {
    src.readSync = (offset, length) => {
      const [o, n] = clamp(offset, length);
      if (n === 0) return new Uint8Array(0);
      return parent.readSync(o, n);
    };
  }
  return src;
}

/** ByteSource over a scratch file (from opts.scratch.create). readSync is used when the scratch file has it. */
export function scratchSource(file, size, name) {
  const src = {
    name, size,
    async read(offset, length) {
      if (length <= 0 || offset >= size) return new Uint8Array(0);
      return file.read(offset, Math.min(length, size - offset));
    },
    scratchFile: file,
  };
  if (typeof file.readSync === 'function') {
    src.readSync = (offset, length) => {
      if (length <= 0 || offset >= size) return new Uint8Array(0);
      return file.readSync(offset, Math.min(length, size - offset));
    };
  }
  return src;
}

/**
 * ReadableStream<Uint8Array> over a ByteSource, sequential reads of `chunk` bytes with one read
 * in flight ahead of the consumer. Bounded memory: at most ~2 chunks alive.
 */
export function sourceStream(src, { chunk = 4 << 20, start = 0, end = src.size, signal } = {}) {
  let pos = start;
  let ahead = null;
  const next = () => {
    if (pos >= end) return null;
    const n = Math.min(chunk, end - pos);
    const p = src.read(pos, n);
    pos += n;
    return p;
  };
  return new ReadableStream({
    start() { ahead = next(); },
    async pull(controller) {
      if (signal?.aborted) { controller.error(signal.reason ?? new Error('aborted')); return; }
      if (!ahead) { controller.close(); return; }
      const cur = await ahead;
      ahead = next();
      if (cur.length === 0) { controller.close(); return; }
      controller.enqueue(cur);
    },
    cancel() { ahead = null; pos = end; },
  }, { highWaterMark: 1 });
}

/**
 * Pipe a byte stream through gzip decompression (native DecompressionStream). Chrome/Edge reject
 * concatenated gzip members ("Junk found after end of compressed data"); use gunzipFrom(factory)
 * when the source can be re-opened, which falls back to a pure-JS decoder in that case.
 */
export function gunzip(stream) {
  return gatedStream(stream, new DecompressionStream('gzip'));
}

/** ReadableStream form of gatedPipe (bounded memory around a native Compression/DecompressionStream). */
export function gatedStream(raw, ts, opts) {
  const rd = gatedPipe(raw, ts, opts);
  return new ReadableStream({
    async pull(ctl) { const { value, done } = await rd.read(); if (done) ctl.close(); else ctl.enqueue(value); },
    cancel(reason) { return rd.cancel(reason); },
  }, { highWaterMark: 1 });
}

const JUNK = /junk|trailing|after the end|after end|extra data/i;
/**
 * gunzip a re-openable stream: native first; if the native decoder rejects a multi-member file,
 * re-open the source and continue with the JS decoder (jsGunzipStream), skipping what was already
 * produced. mode: 'auto' (default) | 'native' | 'js'.
 */
export function gunzipFrom(factory, { mode = 'auto' } = {}) {
  let reader = null, produced = 0, cur = mode === 'js' ? 'js' : 'native';
  const open = async () => {
    const raw = await factory();
    reader = cur === 'native' ? gatedPipe(raw, new DecompressionStream('gzip')) : raw.pipeThrough(jsGunzipStream({ skip: produced })).getReader();
  };
  return new ReadableStream({
    async pull(ctl) {
      for (;;) {
        if (!reader) await open();
        try {
          const { value, done } = await reader.read();
          if (done) { ctl.close(); return; }
          produced += value.length;
          ctl.enqueue(value);
          return;
        } catch (e) {
          if (cur === 'native' && mode === 'auto' && JUNK.test(String(e && e.message))) { cur = 'js'; reader = null; continue; }
          throw e;
        }
      }
    },
    cancel(reason) { return reader?.cancel(reason); },
  }, { highWaterMark: 1 });
}

/**
 * raw.pipeThrough(ts) with bounded memory even when ts does not apply backpressure to its writable side
 * (Node's DecompressionStream swallows all input and queues the output: ~1 GB RSS on a 15.9 GB .tar.gz).
 * Input is fed in `piece`-byte slices only while less than `high` bytes of output wait to be read.
 * Returns a reader-like { read(), cancel() }.
 */
export function gatedPipe(raw, ts, { high = 16 << 20, piece = 256 << 10 } = {}) {
  const rr = raw.getReader(), w = ts.writable.getWriter(), r = ts.readable.getReader();
  const q = []; let qBytes = 0, outDone = false, err = null, closed = false;
  let wakeFeed = null, wakeOut = null, wakeRead = null;
  const ping = (f) => { if (f) f(); };
  const notifyAll = () => { ping(wakeFeed); ping(wakeOut); ping(wakeRead); wakeFeed = wakeOut = wakeRead = null; };
  const fail = (e) => { if (!err) err = e; notifyAll(); };
  (async () => {   // feeder
    try {
      for (;;) {
        const { value, done } = await rr.read();
        if (done) break;
        for (let o = 0; o < value.length; o += piece) {
          while (qBytes >= high && !err && !closed) await new Promise((res) => { wakeFeed = res; });
          if (err || closed) return;
          try { await w.write(value.subarray(o, o + piece)); } catch (_) { return; }   // the readable side reports the error
        }
      }
      try { await w.close(); } catch (_) {}
    } catch (e) { fail(e); try { await w.abort(e); } catch (_) {} }
  })();
  (async () => {   // output collector
    try {
      for (;;) {
        while (qBytes >= high && !err && !closed) await new Promise((res) => { wakeOut = res; });
        if (err || closed) return;
        const { value, done } = await r.read();
        if (done) { outDone = true; ping(wakeRead); wakeRead = null; return; }
        q.push(value); qBytes += value.length;
        ping(wakeRead); wakeRead = null;
      }
    } catch (e) { fail(e); }
  })();
  return {
    async read() {
      for (;;) {
        if (q.length) {
          const value = q.shift(); qBytes -= value.length;
          ping(wakeFeed); ping(wakeOut); wakeFeed = wakeOut = null;
          return { value, done: false };
        }
        if (err) throw err;
        if (outDone) return { value: undefined, done: true };
        await new Promise((res) => { wakeRead = res; });
      }
    },
    async cancel(reason) {
      closed = true; notifyAll();
      await Promise.allSettled([rr.cancel(reason), r.cancel(reason), w.abort(reason)]);
    },
  };
}

/** Read a whole ByteSource into memory. Refuses above maxBytes (default 512 MiB). */
export async function readAll(src, { maxBytes = 512 << 20 } = {}) {
  if (src.size > maxBytes) throw new Error(`${src.name}: ${src.size} bytes is too big to load whole (limit ${maxBytes})`);
  if (src.bytes instanceof Uint8Array && src.bytes.length === src.size) return src.bytes;
  if (src.size === 0) return new Uint8Array(0);
  const out = await src.read(0, src.size);
  if (out.length !== src.size) throw new Error(`${src.name}: short read (${out.length} of ${src.size})`);
  return out;
}

/** Collect a stream into one Uint8Array. Refuses above maxBytes. */
export async function streamToBytes(stream, { maxBytes = 512 << 20 } = {}) {
  const parts = []; let n = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > maxBytes) throw new Error(`stream is larger than ${maxBytes} bytes; refusing to load it whole`);
      parts.push(value);
    }
  } finally { reader.releaseLock?.(); }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const utf8 = new TextDecoder('utf-8');
/** UTF-8 decode (BOM stripped). */
export function decodeText(bytes) {
  let s = utf8.decode(bytes);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s;
}

/** True when the name says gzip. */
export const isGzName = (name) => /\.(gz|tgz)$/i.test(name);
